import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyApprovedSheetsPlan,
  columnIndexToLetter,
  compareWorksheets,
  computeSheetsPlanHash,
  detectSheetDuplicates,
  extractSpreadsheetIdFromInput,
  formatA1Cell,
  generateSheetSummaryReport,
  identifyMissingValues,
  isCellProtected,
  letterToColumnIndex,
  listUserSpreadsheets,
  parseA1CellRef,
  planAppendRows,
  planCleanInconsistentData,
  planSelectedCellUpdates,
  planSheetCalculations,
  planStandardizeDatesAndNumbers,
  quoteSheetTab,
  readWorksheetDataPaginated,
  type SheetsApiFetcher,
  type SheetsApiRequest,
  type SheetsIdempotencyStore,
} from '../lib/server/engine/sheets-automation.ts';
import type { SheetCellMatrix, SheetProtectedRangeInfo } from '../lib/engine/sheets-types.ts';
import { hasSatisfiedGoogleScope } from '../lib/integrations/google/catalog.ts';
import { validateAndBuildWorkflowSpec } from '../lib/server/workflow-schema-validator.ts';
import { repairCandidateFromPrompt } from '../lib/server/automation-planner.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeMatrix(overrides: Partial<SheetCellMatrix> = {}): SheetCellMatrix {
  return {
    spreadsheetId: 'sheet_id_1234567890',
    spreadsheetTitle: '2026 Operations Ledger',
    sheetTab: 'Expenses Q4',
    sheetId: 42,
    headers: ['Date', 'Client', 'Email', 'Amount', 'Approved', 'Tax Total'],
    rowNumbers: [2, 3, 4],
    rows: [
      ['12/10/2026', '  Acme   Corp ', 'ALICE@ACME.COM ', '$1,250.50', 'true', '250.10'],
      ['Dec 11, 2026', 'Beta LLC', 'bob@beta.io', '(450)', 'N', '0'],
      ['2026-12-12', 'acme corp', 'alice@acme.com', '1250.5', 'yes', '250.10'],
    ],
    formulaRows: [
      ['12/10/2026', '  Acme   Corp ', 'ALICE@ACME.COM ', '$1,250.50', 'true', '=D2*0.2'],
      ['Dec 11, 2026', 'Beta LLC', 'bob@beta.io', '(450)', 'N', '0'],
      ['2026-12-12', 'acme corp', 'alice@acme.com', '1250.5', 'yes', '=D4*0.2'],
    ],
    startRow: 2,
    totalSheetRows: 100,
    totalSheetCols: 6,
    hasMore: false,
    nextStartRow: null,
    formulaCellCount: 2,
    protectedCellCount: 0,
    ...overrides,
  };
}

function makeMemoryIdempotencyStore(): SheetsIdempotencyStore {
  const states = new Map<string, 'in_progress' | 'committed'>();
  return {
    async acquire(key) {
      const cur = states.get(key);
      if (cur === 'committed') return 'already_committed';
      if (cur === 'in_progress') return 'in_progress';
      states.set(key, 'in_progress');
      return 'acquired';
    },
    async commit(key) {
      states.set(key, 'committed');
    },
    async release(key) {
      states.delete(key);
    },
  };
}

test('A1 notation and Google Sheets URL helpers handle edge cases accurately', () => {
  assert.equal(columnIndexToLetter(0), 'A');
  assert.equal(columnIndexToLetter(25), 'Z');
  assert.equal(columnIndexToLetter(26), 'AA');
  assert.equal(letterToColumnIndex('A'), 0);
  assert.equal(letterToColumnIndex('AA'), 26);

  assert.equal(quoteSheetTab('Expenses Q4'), "'Expenses Q4'");
  assert.equal(quoteSheetTab("O'Brien's Sheet"), "'O''Brien''s Sheet'");
  assert.equal(formatA1Cell('Expenses Q4', 12, 2), "'Expenses Q4'!C12");

  const parsed = parseA1CellRef("'Expenses Q4'!$D$14");
  assert.deepEqual(parsed, {
    sheetTab: 'Expenses Q4',
    colIndex: 3,
    rowNumber: 14,
    cellOnly: 'D14',
  });

  assert.equal(
    extractSpreadsheetIdFromInput(
      'https://docs.google.com/spreadsheets/d/1AbCDefGhIjKlMnOpQrStUvWxYz_0987654321/edit#gid=123'
    ),
    '1AbCDefGhIjKlMnOpQrStUvWxYz_0987654321'
  );

  const protectedRanges: SheetProtectedRangeInfo[] = [
    {
      sheetId: 42,
      rangeA1: "'Expenses Q4'!D2:D5",
      startRow: 1, // row 2 (0-based)
      endRow: 5,
      startCol: 3, // col D (0-based)
      endCol: 4,
      warningOnly: false,
    },
    {
      sheetId: 42,
      rangeA1: "'Expenses Q4'!A1:B1",
      startRow: 0,
      endRow: 1,
      startCol: 0,
      endCol: 2,
      warningOnly: true, // warningOnly should not block edits
    },
  ];

  assert.equal(isCellProtected(2, 3, 42, protectedRanges), true);
  assert.equal(isCellProtected(2, 2, 42, protectedRanges), false);
  assert.equal(isCellProtected(1, 0, 42, protectedRanges), false);
});

test('hasSatisfiedGoogleScope recognizes spreadsheets.readonly <= spreadsheets hierarchy', () => {
  assert.equal(
    hasSatisfiedGoogleScope(
      ['https://www.googleapis.com/auth/spreadsheets'],
      'https://www.googleapis.com/auth/spreadsheets.readonly'
    ),
    true
  );
  assert.equal(
    hasSatisfiedGoogleScope(
      ['https://www.googleapis.com/auth/spreadsheets.readonly'],
      'https://www.googleapis.com/auth/spreadsheets'
    ),
    false
  );
});

test('listUserSpreadsheets queries Drive v3 spreadsheet mimeType with pagination', async () => {
  const requests: SheetsApiRequest[] = [];
  const apiFetch: SheetsApiFetcher = async (req) => {
    requests.push(req);
    return jsonResponse({
      nextPageToken: 'page_2_token',
      files: [
        {
          id: 'sp_1',
          name: 'Q4 Invoices',
          modifiedTime: '2026-12-10T10:00:00Z',
          webViewLink: 'https://docs.google.com/spreadsheets/d/sp_1/edit',
          owners: [{ displayName: 'Finance Team' }],
        },
      ],
    });
  };

  const res = await listUserSpreadsheets(apiFetch, {
    query: 'Invoices',
    pageSize: 20,
    pageToken: 'page_1_token',
  });

  assert.equal(res.nextPageToken, 'page_2_token');
  assert.equal(res.spreadsheets.length, 1);
  assert.equal(res.spreadsheets[0].name, 'Q4 Invoices');
  assert.match(requests[0].url, /mimeType%3D%27application%2Fvnd\.google-apps\.spreadsheet%27/);
  assert.match(requests[0].url, /pageToken=page_1_token/);
});

test('readWorksheetDataPaginated fetches display + formula batches, chunks >400 rows, and counts protected/formula cells', async () => {
  const calls: string[] = [];
  const apiFetch: SheetsApiFetcher = async (req) => {
    calls.push(req.url);
    if (!req.url.includes('values:batchGet')) {
      return jsonResponse({
        spreadsheetId: 'sp_big',
        properties: { title: 'Large Dataset Sheet', locale: 'en_US' },
        sheets: [
          {
            properties: {
              sheetId: 7,
              title: 'Master Ledger',
              index: 0,
              gridProperties: { rowCount: 1500, columnCount: 4 },
            },
            protectedRanges: [
              {
                protectedRangeId: 99,
                warningOnly: false,
                range: {
                  sheetId: 7,
                  startRowIndex: 1,
                  endRowIndex: 3,
                  startColumnIndex: 2,
                  endColumnIndex: 3,
                },
              },
            ],
          },
        ],
      });
    }

    const isFormula = req.url.includes('valueRenderOption=FORMULA');
    const urlObj = new URL(req.url);
    const requestedRanges = urlObj.searchParams.getAll('ranges');
    // Header range + 2 chunks (2..401, 402..501) when maxRows=500
    assert.equal(requestedRanges.length, 3);

    const chunk1Rows = Array.from({ length: 400 }, (_, i) => [
      `ID-${i + 2}`,
      'Client',
      isFormula && i === 0 ? '=A2&"-TAG"' : '100',
      'Active',
    ]);
    const chunk2Rows = Array.from({ length: 100 }, (_, i) => [
      `ID-${i + 402}`,
      'Client',
      '200',
      'Active',
    ]);

    return jsonResponse({
      valueRanges: [
        { values: [['ID', 'Name', 'Amount', 'Status']] },
        { values: chunk1Rows },
        { values: chunk2Rows },
      ],
    });
  };

  const { metadata, matrix } = await readWorksheetDataPaginated(apiFetch, {
    spreadsheetId: 'sp_big',
    sheetTab: 'Master Ledger',
    startRow: 2,
    maxRows: 500,
  });

  assert.equal(metadata.title, 'Large Dataset Sheet');
  assert.equal(matrix.sheetTab, 'Master Ledger');
  assert.equal(matrix.rows.length, 500);
  assert.equal(matrix.hasMore, true);
  assert.equal(matrix.nextStartRow, 502);
  assert.equal(matrix.formulaCellCount, 1);
  assert.equal(matrix.protectedCellCount, 2); // rows 2 and 3 col C
  assert.equal(matrix.formulaRows[0][2], '=A2&"-TAG"');
  assert.equal(calls.filter((u) => u.includes('values:batchGet')).length, 2);
});

test('detectSheetDuplicates groups normalized records and skips protected/formula cells when flagging', () => {
  const matrix = makeMatrix();
  const protectedRanges: SheetProtectedRangeInfo[] = [
    {
      sheetId: 42,
      rangeA1: "'Expenses Q4'!G4:G4",
      startRow: 3, // row 4 (0-based)
      endRow: 4,
      startCol: 6, // col G (new Duplicate Status column index 6)
      endCol: 7,
      warningOnly: false,
    },
  ];

  const { report, preview } = detectSheetDuplicates({
    matrix,
    keyColumns: ['Client'],
    flagInColumnName: 'Duplicate Status',
    protectedRanges,
  });

  assert.equal(report.duplicateRowCount, 1);
  assert.equal(report.groups.length, 1);
  assert.deepEqual(report.groups[0].rowNumbers, [2, 4]);
  // Row 4 col G is protected -> should produce skip_protected, header still planned
  const row4Change = preview.cellChanges.find((c) => c.rowNumber === 4);
  assert.equal(row4Change?.actionKind, 'skip_protected');
  assert.equal(row4Change?.selected, false);
  assert.equal(preview.skippedProtectedCount, 1);
});

test('identifyMissingValues counts blanks & placeholders and ignores formula cells', () => {
  const matrix = makeMatrix({
    rows: [
      ['2026-12-10', 'Acme', 'a@acme.com', '', 'Yes', '200'],
      ['2026-12-11', 'TBD', 'N/A', '500', 'No', '100'],
    ],
    formulaRows: [
      ['2026-12-10', 'Acme', 'a@acme.com', '=SUM(F2)', 'Yes', '200'],
      ['2026-12-11', 'TBD', 'N/A', '500', 'No', '100'],
    ],
  });

  const { report } = identifyMissingValues({ matrix });
  // Amount row 2 is a formula so ignored; Client row 3 ("TBD") + Email row 3 ("N/A") = 2 missing
  assert.equal(report.totalMissingCount, 2);
  assert.deepEqual(
    report.missingCells.map((c) => `${c.columnHeader}:${c.rawValue}`),
    ['Client:TBD', 'Email:N/A']
  );
});

test('planCleanInconsistentData cleans whitespace/emails/booleans and preserves formulas & protected ranges', () => {
  const matrix = makeMatrix();
  const protectedRanges: SheetProtectedRangeInfo[] = [
    {
      sheetId: 42,
      rangeA1: "'Expenses Q4'!B2:B2",
      startRow: 1,
      endRow: 2,
      startCol: 1, // Client col on row 2
      endCol: 2,
      warningOnly: false,
    },
  ];

  const preview = planCleanInconsistentData({
    matrix,
    protectedRanges,
  });

  const clientRow2 = preview.cellChanges.find(
    (c) => c.rowNumber === 2 && c.columnHeader === 'Client'
  );
  assert.equal(clientRow2?.actionKind, 'skip_protected');
  assert.equal(clientRow2?.selected, false);

  const emailRow2 = preview.cellChanges.find(
    (c) => c.rowNumber === 2 && c.columnHeader === 'Email'
  );
  assert.equal(emailRow2?.proposedValue, 'alice@acme.com');
  assert.equal(emailRow2?.actionKind, 'clean');

  const boolRow3 = preview.cellChanges.find(
    (c) => c.rowNumber === 3 && c.columnHeader === 'Approved'
  );
  assert.equal(boolRow3?.proposedValue, 'No');

  // Tax Total row 2 holds a formula, must never be rewritten
  const taxRow2 = preview.cellChanges.find(
    (c) => c.rowNumber === 2 && c.columnHeader === 'Tax Total'
  );
  assert.equal(taxRow2, undefined);
});

test('planStandardizeDatesAndNumbers normalizes dates to ISO and currency/negatives safely', () => {
  const matrix = makeMatrix();
  const preview = planStandardizeDatesAndNumbers({
    matrix,
    dateColumns: ['Date'],
    numberColumns: ['Amount'],
    dateFormat: 'YYYY-MM-DD',
    numberFormat: 'fixed_2',
  });

  const dRow2 = preview.cellChanges.find(
    (c) => c.rowNumber === 2 && c.columnHeader === 'Date'
  );
  const dRow3 = preview.cellChanges.find(
    (c) => c.rowNumber === 3 && c.columnHeader === 'Date'
  );
  const aRow2 = preview.cellChanges.find(
    (c) => c.rowNumber === 2 && c.columnHeader === 'Amount'
  );
  const aRow3 = preview.cellChanges.find(
    (c) => c.rowNumber === 3 && c.columnHeader === 'Amount'
  );

  assert.equal(dRow2?.proposedValue, '2026-12-10');
  assert.equal(dRow3?.proposedValue, '2026-12-11');
  assert.equal(aRow2?.proposedValue, '1250.50');
  assert.equal(aRow3?.proposedValue, '-450.00');
});

test('planSelectedCellUpdates & planAppendRows protect formulas, protected ranges, and prevent duplicate appends', () => {
  const matrix = makeMatrix();
  const protectedRanges: SheetProtectedRangeInfo[] = [
    {
      sheetId: 42,
      rangeA1: "'Expenses Q4'!C3:C3",
      startRow: 2,
      endRow: 3,
      startCol: 2,
      endCol: 3,
      warningOnly: false,
    },
  ];

  const updatePreview = planSelectedCellUpdates({
    matrix,
    edits: [
      { a1Notation: 'F2', newValue: '999' }, // formula cell!
      { a1Notation: 'C3', newValue: 'new@beta.io' }, // protected!
      { a1Notation: 'C4', newValue: 'alice.new@acme.com' }, // editable!
    ],
    protectedRanges,
  });

  assert.equal(updatePreview.skippedFormulaCount, 1);
  assert.equal(updatePreview.skippedProtectedCount, 1);
  assert.equal(updatePreview.readyChangeCount, 1);
  assert.equal(
    updatePreview.cellChanges.find((c) => c.rowNumber === 4 && c.colIndex === 2)?.actionKind,
    'update'
  );

  const appendPreview = planAppendRows({
    matrix,
    dedupeColumns: ['Email'],
    newRows: [
      { Date: '2026-12-13', Client: 'Acme Corp', Email: 'ALICE@ACME.COM', Amount: '100', Approved: 'Yes' }, // duplicate
      { Date: '2026-12-14', Client: 'Gamma Inc', Email: 'carol@gamma.io', Amount: '800', Approved: 'Yes' }, // unique
      { Date: '2026-12-15', Client: 'Gamma Inc', Email: 'carol@gamma.io', Amount: '800', Approved: 'Yes' }, // duplicate within batch!
    ],
  });

  assert.equal(appendPreview.skippedDuplicateCount, 2);
  assert.equal(appendPreview.readyChangeCount, 1);
  assert.equal(appendPreview.appendedRows[1].values[2], 'carol@gamma.io');
});

test('planSheetCalculations & generateSheetSummaryReport preserve existing formulas and build summary metrics', () => {
  const matrix = makeMatrix();

  const rowCalc = planSheetCalculations({
    matrix,
    mode: 'row_formula',
    rowFormulaColumnName: 'Tax Total',
    rowFormulaTemplate: '=D{row}*0.25',
  });
  // Row 2 and 4 hold =D2*0.2 / =D4*0.2 formulas -> skipped; only row 3 gets planned
  assert.equal(rowCalc.skippedFormulaCount, 2);
  assert.equal(rowCalc.readyChangeCount, 1);
  assert.equal(
    rowCalc.cellChanges.find((c) => c.rowNumber === 3)?.proposedValue,
    '=D3*0.25'
  );

  const footerCalc = planSheetCalculations({
    matrix,
    mode: 'summary_footer',
    targetColumns: ['Amount'],
    operations: ['SUM', 'AVERAGE'],
  });
  assert.equal(footerCalc.readyChangeCount, 4); // 2 label cells + 2 formula cells at row 6 & 7
  const sumCell = footerCalc.cellChanges.find((c) =>
    c.proposedValue.startsWith('=SUM(')
  );
  assert.equal(sumCell?.proposedValue, '=SUM(D2:D4)');

  const { report } = generateSheetSummaryReport({
    matrix,
    groupBy: 'Approved',
    summaryTabName: 'Q4 Summary',
  });
  assert.equal(report.totalRows, 3);
  const amountStat = report.columnStats.find((s) => s.columnHeader === 'Amount');
  assert.equal(amountStat?.sum, 2051);
  assert.equal(report.summaryTabProposal?.tabName, 'Q4 Summary');
  assert.ok(report.groupBreakdown && report.groupBreakdown.groups.length >= 2);
});

test('compareWorksheets diffs headers, added rows, removed rows, and modified cell values', () => {
  const left = makeMatrix({
    sheetTab: 'Nov Ledger',
    headers: ['ID', 'Client', 'Amount'],
    rowNumbers: [2, 3],
    rows: [
      ['101', 'Acme', '500'],
      ['102', 'Beta', '300'],
    ],
  });
  const right = makeMatrix({
    sheetTab: 'Dec Ledger',
    headers: ['ID', 'Client', 'Amount', 'Notes'],
    rowNumbers: [2, 3],
    rows: [
      ['101', 'Acme', '650', 'Increased'],
      ['103', 'Gamma', '900', 'New client'],
    ],
  });

  const { comparison } = compareWorksheets({
    left,
    right,
    keyColumns: ['ID'],
  });

  assert.deepEqual(comparison.headerDiffs.rightOnly, ['Notes']);
  assert.equal(comparison.removedRows.length, 1);
  assert.equal(comparison.removedRows[0].key, '102');
  assert.equal(comparison.addedRows.length, 1);
  assert.equal(comparison.addedRows[0].key, '103');
  assert.equal(comparison.modifiedCells.length, 1);
  assert.equal(comparison.modifiedCells[0].leftValue, '500');
  assert.equal(comparison.modifiedCells[0].rightValue, '650');
});

test('applyApprovedSheetsPlan guards formula/protected cells, chunks >200 batchUpdate writes, writes summary tab, and enforces idempotency', async () => {
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  const apiFetch: SheetsApiFetcher = async (req) => {
    const parsedBody = req.body ? JSON.parse(req.body) : undefined;
    calls.push({ url: req.url, method: req.method, body: parsedBody });
    if (req.url.includes('?fields=')) {
      return jsonResponse({
        spreadsheetId: 'sp_apply',
        properties: { title: 'Apply Sheet' },
        sheets: [{ properties: { sheetId: 1, title: 'Data' } }],
      });
    }
    return jsonResponse({ ok: true });
  };

  // Build 250 safe edits + 1 formula + 1 protected cell
  const manyMatrix = makeMatrix({
    spreadsheetId: 'sp_apply',
    spreadsheetTitle: 'Apply Sheet',
    sheetTab: 'Data',
    headers: ['Name', 'FormulaCol'],
    rowNumbers: Array.from({ length: 252 }, (_, i) => i + 2),
    rows: Array.from({ length: 252 }, (_, i) => [`  user ${i} `, '100']),
    formulaRows: Array.from({ length: 252 }, (_, i) =>
      i === 0 ? ['=UPPER("x")', '100'] : [`  user ${i} `, '100']
    ),
  });
  const protectedRanges: SheetProtectedRangeInfo[] = [
    {
      sheetId: 1,
      rangeA1: 'Data!A3:A3',
      startRow: 2, // row 3
      endRow: 3,
      startCol: 0,
      endCol: 1,
      warningOnly: false,
    },
  ];
  // Use matrix sheetId 1
  manyMatrix.sheetId = 1;

  const plan = planCleanInconsistentData({
    matrix: manyMatrix,
    targetColumns: ['Name'],
    protectedRanges,
  });

  // Even if someone forcibly submits ALL changeIds including skipped ones, server must filter them out
  const allChangeIds = plan.cellChanges.map((c) => c.changeId);
  const store = makeMemoryIdempotencyStore();

  const firstApply = await applyApprovedSheetsPlan({
    uid: 'user-1',
    apiFetch,
    plan,
    approvedChangeIds: allChangeIds,
    source: 'workbench',
    idempotencyStore: store,
    skipAuditLog: true,
  });

  assert.equal(firstApply.applied, true);
  assert.equal(firstApply.cellsModified, 250);
  const batchUpdateCalls = calls.filter((c) => c.url.includes('values:batchUpdate'));
  assert.equal(batchUpdateCalls.length, 2); // 200 + 50 chunks!
  const writtenRanges = batchUpdateCalls.flatMap((c) =>
    ((c.body as { data: Array<{ range: string }> }).data).map((d) => d.range)
  );
  assert.equal(writtenRanges.includes("'Data'!A2"), false); // formula skipped
  assert.equal(writtenRanges.includes("'Data'!A3"), false); // protected skipped

  // Re-running with same plan & idempotency store must return alreadyApplied=true with 0 writes
  const secondApply = await applyApprovedSheetsPlan({
    uid: 'user-1',
    apiFetch,
    plan,
    approvedChangeIds: allChangeIds,
    source: 'workbench',
    idempotencyStore: store,
    skipAuditLog: true,
  });
  assert.equal(secondApply.applied, false);
  assert.equal(secondApply.alreadyApplied, true);
  assert.equal(
    calls.filter((c) => c.url.includes('values:batchUpdate')).length,
    2
  );
  assert.ok(computeSheetsPlanHash(plan).length === 24);
});

test('workflow validator & planner support full Google Sheets action catalogue', () => {
  const prompt =
    'Read spreadsheet expenses tab, detect duplicate records, standardize dates, and generate summary report';
  const repaired = repairCandidateFromPrompt(
    {
      workflowName: 'Monthly Sheet Audit & Clean',
      instructionSummary: prompt,
      triggerType: 'sheets_row_added_or_updated',
      triggerConfigEntries: [],
      conditions: [],
      requiredGoogleIntegrations: ['sheets'],
      orderedActions: [],
      destinationResources: [],
      scheduleMode: 'daily',
      scheduleIntervalLabel: 'Daily check',
      scheduleFrequencySummary: 'Runs once per day.',
    },
    prompt
  );

  const inferredActions = (repaired.orderedActions ?? []).map((a) => a.actionType);
  assert.ok(inferredActions.includes('sheets_read_data'));
  assert.ok(inferredActions.includes('sheets_clean_or_deduplicate'));
  assert.ok(inferredActions.includes('sheets_generate_summary_report'));

  const validated = validateAndBuildWorkflowSpec({
    workflowName: 'Monthly Sheet Audit & Clean',
    instructionSummary: 'Clean inconsistent data, update cells, and compare spreadsheet tabs.',
    triggerType: 'sheets_row_added_or_updated',
    triggerConfigEntries: [{ key: 'spreadsheetId', value: '1AbCDefGhIjKlMnOpQrStUvWxYz' }],
    conditions: [],
    requiredGoogleIntegrations: ['sheets'],
    orderedActions: [
      {
        actionType: 'sheets_read_data',
        description: 'Read target tab with pagination and formula detection.',
        configEntries: [
          { key: 'spreadsheetId', value: '1AbCDefGhIjKlMnOpQrStUvWxYz' },
          { key: 'sheetTab', value: 'Expenses' },
          { key: 'maxRows', value: 500 },
        ],
      },
      {
        actionType: 'sheets_update_cells',
        description: 'Update selected cells with preview approval.',
        configEntries: [
          { key: 'spreadsheetId', value: '1AbCDefGhIjKlMnOpQrStUvWxYz' },
          { key: 'sheetTab', value: 'Expenses' },
          { key: 'targetCell', value: 'D2' },
          { key: 'cellValue', value: 'Reviewed' },
        ],
      },
      {
        actionType: 'sheets_compare_data',
        description: 'Compare Expenses tab with Expenses Archive.',
        configEntries: [
          { key: 'spreadsheetId', value: '1AbCDefGhIjKlMnOpQrStUvWxYz' },
          { key: 'sheetTab', value: 'Expenses' },
          { key: 'compareSpreadsheetId', value: '1AbCDefGhIjKlMnOpQrStUvWxYz' },
          { key: 'compareSheetTab', value: 'Expenses Archive' },
          { key: 'keyColumns', value: 'Invoice ID' },
        ],
      },
    ],
    destinationResources: [
      {
        serviceId: 'sheets',
        resourceType: 'Google Sheet',
        targetName: 'Expenses',
        detail: 'Target spreadsheet tab.',
      },
    ],
    scheduleMode: 'daily',
    scheduleIntervalLabel: 'Daily check',
    scheduleFrequencySummary: 'Runs once per day.',
  });

  assert.equal(validated.orderedActions.length, 3);
  assert.equal(validated.orderedActions[1].actionType, 'sheets_update_cells');
  assert.equal(validated.orderedActions[2].actionType, 'sheets_compare_data');
});
