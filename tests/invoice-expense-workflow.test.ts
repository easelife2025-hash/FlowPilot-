import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  detectAttachmentOnlyReplyConstraint,
  extractGmailConstraintsFromText,
} from '../lib/automations/prompt-constraints.ts';
import {
  DEFAULT_INVOICE_SHEET_COLUMNS,
  formatInvoiceExecutionNarrative,
} from '../lib/automations/invoice-config.ts';
import { repairCandidateFromPrompt } from '../lib/server/automation-planner.ts';
import { extractPureLiteralReplyBody } from '../lib/server/engine/gmail-intelligence.ts';
import { extractSpreadsheetOrCsvAttachmentText } from '../lib/server/engine/google-executor.ts';
import { summarizeSheetsPreviewPlainEnglish } from '../lib/engine/sheets-summary-helper.ts';
import { formatCleanActivitySummary } from '../lib/engine/activity-summary.ts';
import {
  validateAndBuildWorkflowSpec,
  type RawCandidateWorkflowInput,
} from '../lib/server/workflow-schema-validator.ts';

const USER_PROMPT =
  'Whenever I receive an pdf, spreadsheet , csv scan it and see is it professional or personal in Gmail, save its PDF attachment to my Drive, extract the invoice date and amount, and add the details to my expense spreadsheet. And start working immediately at the time it arrives. And send \'Received\'" replyto sender who only sended with attachment. Not every mail';

function buildMinimalZip(entries: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.from(entry.content, 'utf8');
    const compressed = zlib.deflateRawSync(rawBuf);

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    localParts.push(localHeader, compressed);
    centralParts.push(centralHeader);
    offset += localHeader.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

test('detects auto-send, attachment-only reply constraint, and exact literal reply body on invoice prompt', () => {
  const constraints = extractGmailConstraintsFromText(USER_PROMPT);
  assert.equal(constraints.autoSend, true);
  assert.equal(constraints.allMatching, true);
  assert.equal(detectAttachmentOnlyReplyConstraint(USER_PROMPT), true);
  assert.equal(extractPureLiteralReplyBody(USER_PROMPT), 'Received');

  const draftPrompt =
    'Whenever I receive a PDF invoice, make a draft reply saying Received only to senders with attachments.';
  const draftConstraints = extractGmailConstraintsFromText(draftPrompt);
  assert.notEqual(draftConstraints.autoSend, true);
  assert.equal(detectAttachmentOnlyReplyConstraint(draftPrompt), true);
});

test('repairCandidateFromPrompt builds clean multi-step workflow without IF/ELSE threshold rules', () => {
  const repaired = repairCandidateFromPrompt(
    {
      workflowName: 'Expense Invoice Tracker',
      requiredGoogleIntegrations: ['gmail', 'drive', 'sheets'],
      orderedActions: [],
    },
    USER_PROMPT
  );

  assert.equal(repaired.conditionLogic, undefined);
  assert.equal(repaired.triggerType, 'gmail_attachment_received');

  const trigEntries = new Map(
    (repaired.triggerConfigEntries ?? []).map((e) => [String(e.key), e.value])
  );
  assert.equal(trigEntries.get('attachmentTypes'), 'pdf, spreadsheet, csv');

  const steps = repaired.orderedActions ?? [];
  const stepTypes = steps.map((s) => s.actionType);
  assert.ok(stepTypes.includes('gmail_search_messages'));
  assert.ok(stepTypes.includes('gmail_classify_and_label'));
  assert.ok(stepTypes.includes('gmail_extract_fields'));
  assert.ok(stepTypes.includes('drive_save_attachment'));
  assert.ok(stepTypes.includes('sheets_append_row'));
  assert.ok(stepTypes.includes('gmail_send_email'));
  assert.equal(stepTypes.includes('gmail_create_draft'), false);

  const classifyStep = steps.find(
    (s) => s.actionType === 'gmail_classify_and_label'
  );
  const classifyCfg = new Map(
    (classifyStep?.configEntries ?? []).map((e) => [String(e.key), e.value])
  );
  assert.equal(classifyCfg.get('categories'), 'Professional, Personal');

  const driveStep = steps.find((s) => s.actionType === 'drive_save_attachment');
  const driveCfg = new Map(
    (driveStep?.configEntries ?? []).map((e) => [String(e.key), e.value])
  );
  assert.equal(driveCfg.get('attachmentTypes'), 'pdf');

  const sheetsStep = steps.find((s) => s.actionType === 'sheets_append_row');
  const sheetsCfg = new Map(
    (sheetsStep?.configEntries ?? []).map((e) => [String(e.key), e.value])
  );
  assert.equal(sheetsCfg.get('spreadsheetName'), 'Expenses');

  const sendStep = steps.find((s) => s.actionType === 'gmail_send_email');
  const sendCfg = new Map(
    (sendStep?.configEntries ?? []).map((e) => [String(e.key), e.value])
  );
  assert.equal(sendCfg.get('autoSend'), true);
  assert.equal(sendCfg.get('attachmentOnly'), true);
  assert.equal(sendCfg.get('sendBody'), 'Received');

  // When user asks for draft explicitly, keeps gmail_create_draft instead of gmail_send_email
  const draftRepaired = repairCandidateFromPrompt(
    {
      workflowName: 'Draft Reply Expense Workflow',
      requiredGoogleIntegrations: ['gmail', 'drive', 'sheets'],
      orderedActions: [],
    },
    'Whenever I receive a PDF invoice, save it to Drive, add to Expenses sheet, and create a draft reply "Received" only to senders with attachment.'
  );
  const draftTypes = (draftRepaired.orderedActions ?? []).map((s) => s.actionType);
  assert.ok(draftTypes.includes('gmail_create_draft'));
  assert.equal(draftTypes.includes('gmail_send_email'), false);
});

test('extractSpreadsheetOrCsvAttachmentText parses both CSV and compressed XLSX spreadsheets', () => {
  const csvText = extractSpreadsheetOrCsvAttachmentText(
    'expenses.csv',
    Buffer.from('Invoice Date,Vendor,Total Amount\n2026-12-10,Acme Ltd,₹4500\n', 'utf8')
  );
  assert.match(csvText, /Acme Ltd/);
  assert.match(csvText, /4500/);

  const xlsxBuf = buildMinimalZip([
    {
      name: 'xl/sharedStrings.xml',
      content:
        '<?xml version="1.0"?><sst><si><t>Vendor</t></si><si><t>Amount</t></si><si><t>Globex Corp</t></si></sst>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content:
        '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row r="2"><c t="s"><v>2</v></c><c><v>1299.5</v></c></row></sheetData></worksheet>',
    },
  ]);

  const xlsxText = extractSpreadsheetOrCsvAttachmentText('feb-expenses.xlsx', xlsxBuf);
  assert.match(xlsxText, /Vendor \| Amount/);
  assert.match(xlsxText, /Globex Corp \| 1299\.5/);
});

test('plain-English Sheets summary, Category column, and combined Activity summaries are user-friendly', () => {
  assert.ok(DEFAULT_INVOICE_SHEET_COLUMNS.includes('Category'));

  const calcPlain = summarizeSheetsPreviewPlainEnglish({
    operationType: 'generate_calculations',
    spreadsheetTitle: 'Business Financial & Operations Tracker',
    sheetTab: "Overview & KPIs",
    readyChangeCount: 20,
    cellChanges: [],
    appendedRows: [],
    skippedFormulaCount: 27,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
  });
  assert.match(calcPlain.headline, /20 summary calculation cells/i);
  assert.match(calcPlain.plainExplanation, /Totals|SUM|AVERAGE/i);
  assert.match(calcPlain.safetyNote, /27 existing formulas preserved/i);

  const appendPlain = summarizeSheetsPreviewPlainEnglish({
    operationType: 'append_rows',
    spreadsheetTitle: 'Expenses',
    sheetTab: 'Sheet1',
    readyChangeCount: 1,
    cellChanges: [],
    appendedRows: [
      {
        rowId: 'row-2',
        values: ['k1', 'INV-9', 'Acme', 'Professional', '2026-12-10', '', 'INR', '₹12,500'],
        duplicateStatus: 'unique',
      },
    ],
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
  });
  assert.match(appendPlain.headline, /Added 1 new expense row/i);

  const narrative = formatInvoiceExecutionNarrative({
    workflowName: 'Expense Scanner',
    isInvoiceWorkflow: true,
    finalStatus: 'succeeded',
    records: [
      {
        vendor: 'Acme Studio',
        category: 'Professional',
        formattedAmount: '₹12,500',
        isInvoice: 'yes',
      },
    ],
    savedPdfCount: 1,
    rowsAddedCount: 1,
    duplicatesSkippedCount: 0,
    unclearCount: 0,
    sentReplyCount: 1,
    spreadsheetTitle: 'Expenses',
  });
  assert.equal(
    narrative,
    'Invoice from Acme Studio received (Professional) → PDF saved → ₹12,500 extracted → Expenses spreadsheet updated → confirmation reply sent.'
  );

  const activityOut = formatCleanActivitySummary({
    status: 'succeeded',
    workflowName: 'Expense Scanner',
    services: ['gmail', 'drive', 'sheets'],
    summary: narrative ?? '',
    tasksProcessed: 1,
    stepsSucceeded: 6,
    stepsTotal: 6,
    savedDriveFiles: [
      {
        messageId: 'm1',
        fileId: 'f1',
        fileName: 'inv.pdf',
        folderName: 'Invoices',
      },
    ],
    sheetsPreview: {
      planId: 'p1',
      planHash: 'h1',
      operationType: 'append_rows',
      spreadsheetId: 's1',
      spreadsheetTitle: 'Expenses',
      sheetTab: 'Sheet1',
      cellChanges: [],
      appendedRows: [{ rowId: 'r2', values: ['Acme', '₹12,500'], duplicateStatus: 'unique' }],
      skippedFormulaCount: 0,
      skippedProtectedCount: 0,
      skippedDuplicateCount: 0,
      readyChangeCount: 1,
      warnings: [],
      summary: 'Added 1 new row.',
      createdAtMs: Date.now(),
    },
  });
  assert.equal(activityOut, '1 file saved to Drive and 1 row added to Expenses.');
});

test('validateAndBuildWorkflowSpec preserves picked Drive/Sheets destinations, drops conditionLogic, and keeps auto-send ready', () => {
  const repaired = repairCandidateFromPrompt(
    {
      workflowName: 'Expense Invoice Tracker',
      description: 'Scan invoices, file to Drive, log in Expenses, reply Received.',
      instructionSummary: USER_PROMPT,
      requiredGoogleIntegrations: ['gmail', 'drive', 'sheets'],
      conditions: ['Only process emails with PDF, spreadsheet, or CSV attachments'],
      orderedActions: [],
    },
    USER_PROMPT
  );

  // Simulate user picking a specific Drive folder & existing Google Sheet in Review
  const pickedActions = (repaired.orderedActions ?? []).map((act) => {
    if (act.actionType === 'drive_save_attachment') {
      return {
        ...act,
        configEntries: [
          ...(act.configEntries ?? []),
          { key: 'destinationFolderId', value: 'drive_folder_xyz' },
          { key: 'destinationFolder', value: 'My Finance / 2026 Invoices' },
        ],
      };
    }
    if (act.actionType === 'sheets_append_row') {
      return {
        ...act,
        configEntries: [
          ...(act.configEntries ?? []),
          { key: 'spreadsheetId', value: 'sheet_id_abc' },
          { key: 'spreadsheetName', value: 'Company Expense Ledger' },
        ],
      };
    }
    return act;
  });

  const built = validateAndBuildWorkflowSpec({
    ...(repaired as RawCandidateWorkflowInput),
    workflowName: 'Expense Invoice Tracker',
    description: 'Scan invoices, file to Drive, log in Expenses, reply Received.',
    instructionSummary: USER_PROMPT,
    requiredGoogleIntegrations: ['gmail', 'drive', 'sheets'],
    conditions: ['Only process emails with PDF, spreadsheet, or CSV attachments'],
    orderedActions: pickedActions,
  });

  assert.equal(built.conditionLogic, undefined);
  assert.equal(built.executionSchedule.mode, 'event_driven');

  const driveStep = built.orderedActions.find(
    (s) => s.actionType === 'drive_save_attachment'
  );
  assert.equal(driveStep?.config.destinationFolderId, 'drive_folder_xyz');
  assert.equal(driveStep?.config.destinationFolder, 'My Finance / 2026 Invoices');

  const sheetsStep = built.orderedActions.find(
    (s) => s.actionType === 'sheets_append_row'
  );
  assert.equal(sheetsStep?.config.spreadsheetId, 'sheet_id_abc');
  assert.equal(sheetsStep?.config.spreadsheetName, 'Company Expense Ledger');

  const sendStep = built.orderedActions.find(
    (s) => s.actionType === 'gmail_send_email'
  );
  assert.equal(sendStep?.config.autoSend, true);
  assert.equal(sendStep?.config.attachmentOnly, true);
  assert.equal(sendStep?.config.sendBody, 'Received');
});

test('summarizeSheetsPreviewPlainEnglish covers cleanup, duplicate detection, missing values, summary, comparison, and cell edits', () => {
  const cleanSummary = summarizeSheetsPreviewPlainEnglish({
    operationType: 'clean_data',
    spreadsheetTitle: 'Expenses',
    sheetTab: 'Invoices',
    readyChangeCount: 4,
    cellChanges: [],
    appendedRows: [],
    skippedFormulaCount: 2,
    skippedProtectedCount: 1,
    skippedDuplicateCount: 0,
  });
  assert.match(cleanSummary.headline, /4 clean-up edits/i);
  assert.match(cleanSummary.safetyNote, /2 existing formulas preserved/i);
  assert.match(cleanSummary.safetyNote, /1 locked cell untouched/i);

  const dupSummary = summarizeSheetsPreviewPlainEnglish({
    operationType: 'detect_duplicates',
    spreadsheetTitle: 'Expenses',
    sheetTab: 'Invoices',
    readyChangeCount: 0,
    cellChanges: [],
    appendedRows: [],
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
    duplicateReport: {
      totalRowsScanned: 10,
      duplicateRowCount: 3,
      groups: [],
    },
  });
  assert.match(dupSummary.headline, /Found 3 repeated rows/i);

  const missingSummary = summarizeSheetsPreviewPlainEnglish({
    operationType: 'identify_missing',
    spreadsheetTitle: 'Expenses',
    sheetTab: 'Invoices',
    readyChangeCount: 0,
    cellChanges: [],
    appendedRows: [],
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
    missingReport: {
      totalRowsScanned: 10,
      totalCellsChecked: 50,
      totalMissingCount: 5,
      missingCells: [],
      byColumn: [],
    },
  });
  assert.match(missingSummary.headline, /Found 5 blank or missing cells/i);

  const rollupSummary = summarizeSheetsPreviewPlainEnglish({
    operationType: 'create_summary',
    spreadsheetTitle: 'Expenses',
    sheetTab: 'Invoices',
    readyChangeCount: 0,
    cellChanges: [],
    appendedRows: [],
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
    summaryReport: {
      spreadsheetId: 's1',
      spreadsheetTitle: 'Expenses',
      sheetTab: 'Invoices',
      totalRows: 42,
      totalColumns: 6,
      columnStats: [],
      narrative: 'Summary generated.',
    },
  });
  assert.match(rollupSummary.headline, /42 rows/i);

  const cmpSummary = summarizeSheetsPreviewPlainEnglish({
    operationType: 'compare_sheets',
    spreadsheetTitle: 'Expenses',
    sheetTab: 'Dec',
    readyChangeCount: 0,
    cellChanges: [],
    appendedRows: [],
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
    comparisonResult: {
      leftLabel: 'Nov',
      rightLabel: 'Dec',
      keyColumns: ['Vendor'],
      leftRowCount: 10,
      rightRowCount: 11,
      headerDiffs: { leftOnly: [], rightOnly: [], common: ['Vendor', 'Amount'] },
      addedRows: [{ rowNumber: 12, key: 'Acme', values: ['Acme', '500'] }],
      removedRows: [],
      modifiedCells: [],
      unchangedRowCount: 10,
    },
  });
  assert.match(cmpSummary.headline, /Compared "Nov" vs "Dec"/i);
  assert.match(cmpSummary.plainExplanation, /1 added row/i);

  const editSummary = summarizeSheetsPreviewPlainEnglish({
    operationType: 'update_cells',
    spreadsheetTitle: 'Expenses',
    sheetTab: 'Invoices',
    readyChangeCount: 2,
    cellChanges: [],
    appendedRows: [],
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
  });
  assert.match(editSummary.headline, /Prepared 2 cell edits/i);
});
