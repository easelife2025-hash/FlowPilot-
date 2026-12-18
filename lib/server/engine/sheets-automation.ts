import { createHash, randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import type {
  SheetCellMatrix,
  SheetProtectedRangeInfo,
  SheetsAppendRowPreview,
  SheetsApplyResult,
  SheetsAuditLogEntry,
  SheetsColumnStat,
  SheetsComparisonResult,
  SheetsDateTargetFormat,
  SheetsDuplicateGroup,
  SheetsDuplicateReport,
  SheetsMissingCell,
  SheetsMissingColumnSummary,
  SheetsMissingValueReport,
  SheetsNumberTargetFormat,
  SheetsOperationType,
  SheetsPlannedCellChange,
  SheetsPreviewPlan,
  SheetsSummaryReport,
  SpreadsheetListItem,
  SpreadsheetMetadataInfo,
  WorksheetTabMetadata,
} from '@/lib/engine/sheets-types';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import { safeLogWarn } from '@/lib/server/redact';

export interface SheetsApiRequest {
  url: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT';
  headers?: Record<string, string>;
  body?: string;
  requiredScopes?: string[];
}

export type SheetsApiFetcher = (req: SheetsApiRequest) => Promise<Response>;

const MISSING_PLACEHOLDERS = new Set([
  'n/a',
  'na',
  'none',
  'null',
  'nil',
  'undefined',
  '-',
  '--',
  '—',
  'tbd',
  'unknown',
  '#n/a',
]);

const DEFAULT_PAGE_CHUNK = 400;
const DEFAULT_BATCH_WRITE_CHUNK = 200;

export function columnIndexToLetter(index0: number): string {
  let n = Math.max(0, Math.floor(index0));
  let result = '';
  do {
    result = String.fromCharCode(65 + (n % 26)) + result;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return result;
}

export function letterToColumnIndex(letters: string): number {
  const clean = letters.trim().toUpperCase();
  if (!/^[A-Z]+$/.test(clean)) return -1;
  let col = 0;
  for (let i = 0; i < clean.length; i += 1) {
    col = col * 26 + (clean.charCodeAt(i) - 64);
  }
  return col - 1;
}

export function quoteSheetTab(tabTitle: string): string {
  const clean = (tabTitle || 'Sheet1').trim() || 'Sheet1';
  return `'${clean.replace(/'/g, "''")}'`;
}

export function formatA1Cell(sheetTab: string | null, rowNumber1: number, colIndex0: number): string {
  const coord = `${columnIndexToLetter(colIndex0)}${Math.max(1, Math.floor(rowNumber1))}`;
  return sheetTab ? `${quoteSheetTab(sheetTab)}!${coord}` : coord;
}

export function parseA1CellRef(rawRef: string): {
  sheetTab?: string;
  colIndex: number;
  rowNumber: number;
  cellOnly: string;
} | null {
  const trimmed = rawRef.trim();
  if (!trimmed) return null;

  let sheetTab: string | undefined;
  let cellPart = trimmed;
  const bangIdx = trimmed.lastIndexOf('!');
  if (bangIdx !== -1) {
    const rawSheet = trimmed.slice(0, bangIdx).trim();
    sheetTab = rawSheet.startsWith("'") && rawSheet.endsWith("'")
      ? rawSheet.slice(1, -1).replace(/''/g, "'")
      : rawSheet;
    cellPart = trimmed.slice(bangIdx + 1).trim();
  }

  const match = cellPart.match(/^\$?([A-Za-z]{1,4})\$?(\d{1,7})$/);
  if (!match) return null;
  const colIndex = letterToColumnIndex(match[1]);
  const rowNumber = Number.parseInt(match[2], 10);
  if (colIndex < 0 || !Number.isFinite(rowNumber) || rowNumber < 1) {
    return null;
  }

  return {
    sheetTab,
    colIndex,
    rowNumber,
    cellOnly: `${match[1].toUpperCase()}${rowNumber}`,
  };
}

export function extractSpreadsheetIdFromInput(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return '';
  const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch?.[1]) return urlMatch[1];
  if (/^[a-zA-Z0-9-_]{12,128}$/.test(trimmed)) return trimmed;
  return trimmed;
}

export function isCellProtected(
  rowNumber1Based: number,
  colIndex0Based: number,
  sheetId: number,
  protectedRanges: SheetProtectedRangeInfo[]
): boolean {
  const row0 = rowNumber1Based - 1;
  return protectedRanges.some((pr) => {
    if (pr.sheetId !== sheetId) return false;
    if (pr.warningOnly) return false;
    return (
      row0 >= pr.startRow &&
      row0 < pr.endRow &&
      colIndex0Based >= pr.startCol &&
      colIndex0Based < pr.endCol
    );
  });
}

function escapeDriveQueryString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function listUserSpreadsheets(
  apiFetch: SheetsApiFetcher,
  options?: {
    pageToken?: string;
    pageSize?: number;
    query?: string;
  }
): Promise<{
  spreadsheets: SpreadsheetListItem[];
  nextPageToken: string | null;
}> {
  const pageSize = Math.min(Math.max(options?.pageSize ?? 25, 1), 100);
  const filters = [
    "mimeType='application/vnd.google-apps.spreadsheet'",
    'trashed=false',
  ];
  const cleanSearch = options?.query?.trim();
  if (cleanSearch) {
    filters.push(`name contains '${escapeDriveQueryString(cleanSearch)}'`);
  }

  const params = new URLSearchParams({
    q: filters.join(' and '),
    orderBy: 'modifiedTime desc',
    pageSize: String(pageSize),
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
    fields:
      'nextPageToken,files(id,name,modifiedTime,webViewLink,owners(displayName,emailAddress))',
  });
  if (options?.pageToken?.trim()) {
    params.set('pageToken', options.pageToken.trim());
  }

  const res = await apiFetch({
    url: `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
    requiredScopes: ['https://www.googleapis.com/auth/drive.metadata.readonly'],
  });
  const json = (await res.json().catch(() => ({}))) as {
    nextPageToken?: string;
    files?: Array<{
      id?: string;
      name?: string;
      modifiedTime?: string;
      webViewLink?: string;
      owners?: Array<{ displayName?: string; emailAddress?: string }>;
    }>;
  };

  const spreadsheets: SpreadsheetListItem[] = (json.files ?? [])
    .filter((f): f is { id: string; name?: string; modifiedTime?: string; webViewLink?: string; owners?: Array<{ displayName?: string; emailAddress?: string }> } =>
      Boolean(f.id)
    )
    .map((f) => ({
      id: f.id,
      name: f.name?.trim() || 'Untitled spreadsheet',
      modifiedTime: f.modifiedTime,
      webViewLink: f.webViewLink,
      owners: (f.owners ?? [])
        .map((o) => o.displayName || o.emailAddress)
        .filter((v): v is string => Boolean(v)),
    }));

  return {
    spreadsheets,
    nextPageToken: json.nextPageToken ?? null,
  };
}

export async function getSpreadsheetMetadata(
  apiFetch: SheetsApiFetcher,
  spreadsheetId: string,
  requiredScopes: string[] = ['https://www.googleapis.com/auth/spreadsheets.readonly']
): Promise<SpreadsheetMetadataInfo> {
  const cleanId = extractSpreadsheetIdFromInput(spreadsheetId);
  const fields = [
    'spreadsheetId',
    'spreadsheetUrl',
    'properties(title,locale,timeZone)',
    'sheets(properties(sheetId,title,index,hidden,gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount)),protectedRanges(protectedRangeId,description,warningOnly,range(sheetId,startRowIndex,endRowIndex,startColumnIndex,endColumnIndex)))',
  ].join(',');

  const res = await apiFetch({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      cleanId
    )}?fields=${encodeURIComponent(fields)}`,
    requiredScopes,
  });

  const data = (await res.json().catch(() => ({}))) as {
    spreadsheetId?: string;
    spreadsheetUrl?: string;
    properties?: { title?: string; locale?: string; timeZone?: string };
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        index?: number;
        hidden?: boolean;
        gridProperties?: {
          rowCount?: number;
          columnCount?: number;
          frozenRowCount?: number;
          frozenColumnCount?: number;
        };
      };
      protectedRanges?: Array<{
        protectedRangeId?: number;
        description?: string;
        warningOnly?: boolean;
        range?: {
          sheetId?: number;
          startRowIndex?: number;
          endRowIndex?: number;
          startColumnIndex?: number;
          endColumnIndex?: number;
        };
      }>;
    }>;
  };

  const sheets: WorksheetTabMetadata[] = [];
  const protectedRanges: SheetProtectedRangeInfo[] = [];

  for (const s of data.sheets ?? []) {
    const props = s.properties;
    const sheetId = typeof props?.sheetId === 'number' ? props.sheetId : 0;
    const rowCount = props?.gridProperties?.rowCount ?? 1000;
    const columnCount = props?.gridProperties?.columnCount ?? 26;
    const title = props?.title?.trim() || `Sheet ${(props?.index ?? 0) + 1}`;
    sheets.push({
      sheetId,
      title,
      index: props?.index ?? sheets.length,
      rowCount,
      columnCount,
      frozenRowCount: props?.gridProperties?.frozenRowCount,
      frozenColumnCount: props?.gridProperties?.frozenColumnCount,
      hidden: Boolean(props?.hidden),
    });

    for (const pr of s.protectedRanges ?? []) {
      const r = pr.range;
      const startRow = r?.startRowIndex ?? 0;
      const endRow = r?.endRowIndex ?? rowCount;
      const startCol = r?.startColumnIndex ?? 0;
      const endCol = r?.endColumnIndex ?? columnCount;
      const rangeA1 = `${quoteSheetTab(title)}!${columnIndexToLetter(startCol)}${
        startRow + 1
      }:${columnIndexToLetter(Math.max(startCol, endCol - 1))}${Math.max(
        startRow + 1,
        endRow
      )}`;
      protectedRanges.push({
        protectedRangeId: pr.protectedRangeId,
        sheetId: r?.sheetId ?? sheetId,
        rangeA1,
        startRow,
        endRow,
        startCol,
        endCol,
        warningOnly: Boolean(pr.warningOnly),
        description: pr.description,
      });
    }
  }

  return {
    spreadsheetId: data.spreadsheetId || cleanId,
    title: data.properties?.title?.trim() || 'Untitled spreadsheet',
    spreadsheetUrl: data.spreadsheetUrl,
    locale: data.properties?.locale,
    timeZone: data.properties?.timeZone,
    sheets,
    protectedRanges,
  };
}

function normalizeMatrixRows(rawRows: unknown[][] | undefined, targetWidth: number): string[][] {
  if (!Array.isArray(rawRows)) return [];
  return rawRows.map((row) => {
    const arr = Array.isArray(row) ? row : [];
    const out: string[] = [];
    for (let c = 0; c < targetWidth; c += 1) {
      const cell = c < arr.length ? arr[c] : '';
      out.push(cell === null || cell === undefined ? '' : String(cell));
    }
    return out;
  });
}

function trimTrailingEmptyRows(
  displayRows: string[][],
  formulaRows: string[][],
  startRowNumber: number
): {
  rows: string[][];
  formulaRows: string[][];
  rowNumbers: number[];
} {
  let lastNonEmpty = -1;
  for (let i = 0; i < displayRows.length; i += 1) {
    const hasDisplay = displayRows[i].some((v) => v.trim() !== '');
    const hasFormula = (formulaRows[i] ?? []).some((v) => v.trim() !== '');
    if (hasDisplay || hasFormula) {
      lastNonEmpty = i;
    }
  }
  const sliceLen = lastNonEmpty + 1;
  const rows = displayRows.slice(0, sliceLen);
  const fRows = formulaRows.slice(0, sliceLen);
  const rowNumbers: number[] = [];
  for (let i = 0; i < sliceLen; i += 1) {
    rowNumbers.push(startRowNumber + i);
  }
  return { rows, formulaRows: fRows, rowNumbers };
}

export async function readWorksheetDataPaginated(
  apiFetch: SheetsApiFetcher,
  params: {
    spreadsheetId: string;
    sheetTab?: string;
    startRow?: number;
    maxRows?: number;
    metadata?: SpreadsheetMetadataInfo;
    requiredScopes?: string[];
  }
): Promise<{ metadata: SpreadsheetMetadataInfo; matrix: SheetCellMatrix }> {
  const scopes = params.requiredScopes ?? [
    'https://www.googleapis.com/auth/spreadsheets.readonly',
  ];
  const metadata =
    params.metadata ??
    (await getSpreadsheetMetadata(apiFetch, params.spreadsheetId, scopes));

  const targetSheet =
    (params.sheetTab
      ? metadata.sheets.find(
          (s) => s.title.toLowerCase() === params.sheetTab!.trim().toLowerCase()
        )
      : undefined) ?? metadata.sheets[0];

  if (!targetSheet) {
    throw new Error('Spreadsheet contains no accessible worksheets.');
  }

  const totalCols = Math.min(Math.max(targetSheet.columnCount, 1), 100);
  const totalRows = Math.max(targetSheet.rowCount, 1);
  const lastColLetter = columnIndexToLetter(totalCols - 1);
  const startRow = Math.max(2, Math.floor(params.startRow ?? 2));
  const maxRows = Math.min(Math.max(params.maxRows ?? 500, 1), 2500);
  const endRow = Math.min(totalRows, startRow + maxRows - 1);

  const quotedTab = quoteSheetTab(targetSheet.title);
  const ranges: string[] = [`${quotedTab}!A1:${lastColLetter}1`];
  if (startRow <= endRow) {
    for (let cursor = startRow; cursor <= endRow; cursor += DEFAULT_PAGE_CHUNK) {
      const chunkEnd = Math.min(endRow, cursor + DEFAULT_PAGE_CHUNK - 1);
      ranges.push(`${quotedTab}!A${cursor}:${lastColLetter}${chunkEnd}`);
    }
  }

  const buildBatchUrl = (renderOption: 'FORMATTED_VALUE' | 'FORMULA') => {
    const qs = new URLSearchParams();
    for (const r of ranges) {
      qs.append('ranges', r);
    }
    qs.set('valueRenderOption', renderOption);
    return `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      metadata.spreadsheetId
    )}/values:batchGet?${qs.toString()}`;
  };

  const [displayRes, formulaRes] = await Promise.all([
    apiFetch({ url: buildBatchUrl('FORMATTED_VALUE'), requiredScopes: scopes }),
    apiFetch({ url: buildBatchUrl('FORMULA'), requiredScopes: scopes }),
  ]);

  const displayJson = (await displayRes.json().catch(() => ({}))) as {
    valueRanges?: Array<{ values?: unknown[][] }>;
  };
  const formulaJson = (await formulaRes.json().catch(() => ({}))) as {
    valueRanges?: Array<{ values?: unknown[][] }>;
  };

  const displayRanges = displayJson.valueRanges ?? [];
  const formulaRanges = formulaJson.valueRanges ?? [];

  const rawHeaders = (displayRanges[0]?.values?.[0] ?? []).map((v) =>
    v === null || v === undefined ? '' : String(v).trim()
  );

  let observedCols = rawHeaders.length;
  for (let i = 1; i < displayRanges.length; i += 1) {
    for (const r of displayRanges[i]?.values ?? []) {
      if (Array.isArray(r) && r.length > observedCols) {
        observedCols = r.length;
      }
    }
  }
  const effectiveCols = Math.max(1, Math.min(totalCols, observedCols || 1));
  const headers: string[] = [];
  for (let c = 0; c < effectiveCols; c += 1) {
    headers.push(rawHeaders[c] || `Column ${columnIndexToLetter(c)}`);
  }

  const combinedDisplay: string[][] = [];
  const combinedFormula: string[][] = [];
  for (let i = 1; i < displayRanges.length; i += 1) {
    combinedDisplay.push(
      ...normalizeMatrixRows(displayRanges[i]?.values, effectiveCols)
    );
    combinedFormula.push(
      ...normalizeMatrixRows(formulaRanges[i]?.values, effectiveCols)
    );
  }

  const trimmed = trimTrailingEmptyRows(combinedDisplay, combinedFormula, startRow);

  let formulaCellCount = 0;
  let protectedCellCount = 0;
  for (let rIdx = 0; rIdx < trimmed.rows.length; rIdx += 1) {
    const sheetRowNum = trimmed.rowNumbers[rIdx];
    const fRow = trimmed.formulaRows[rIdx] ?? [];
    for (let cIdx = 0; cIdx < effectiveCols; cIdx += 1) {
      if ((fRow[cIdx] ?? '').trim().startsWith('=')) {
        formulaCellCount += 1;
      }
      if (
        isCellProtected(
          sheetRowNum,
          cIdx,
          targetSheet.sheetId,
          metadata.protectedRanges
        )
      ) {
        protectedCellCount += 1;
      }
    }
  }

  const hasMore = endRow < totalRows && trimmed.rows.length >= maxRows;

  return {
    metadata,
    matrix: {
      spreadsheetId: metadata.spreadsheetId,
      spreadsheetTitle: metadata.title,
      sheetTab: targetSheet.title,
      sheetId: targetSheet.sheetId,
      headers,
      rowNumbers: trimmed.rowNumbers,
      rows: trimmed.rows,
      formulaRows: trimmed.formulaRows,
      startRow,
      totalSheetRows: totalRows,
      totalSheetCols: effectiveCols,
      hasMore,
      nextStartRow: hasMore ? endRow + 1 : null,
      formulaCellCount,
      protectedCellCount,
    },
  };
}

function normalizeCellForCompare(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function resolveColumnIndices(
  headers: string[],
  requestedColumns?: string[]
): number[] {
  if (!requestedColumns || requestedColumns.length === 0) {
    return headers.map((_, idx) => idx);
  }
  const indices: number[] = [];
  const lowerHeaders = headers.map((h) => h.trim().toLowerCase());
  for (const col of requestedColumns) {
    const clean = col.trim();
    if (!clean) continue;
    const exact = lowerHeaders.indexOf(clean.toLowerCase());
    if (exact !== -1) {
      if (!indices.includes(exact)) indices.push(exact);
      continue;
    }
    const letterIdx = letterToColumnIndex(clean);
    if (letterIdx >= 0 && letterIdx < headers.length && !indices.includes(letterIdx)) {
      indices.push(letterIdx);
    }
  }
  return indices.length > 0 ? indices : headers.map((_, idx) => idx);
}

export function computeSheetsPlanHash(
  plan: Omit<SheetsPreviewPlan, 'planHash' | 'createdAtMs' | 'planId'>
): string {
  const payload = {
    operationType: plan.operationType,
    spreadsheetId: plan.spreadsheetId,
    sheetTab: plan.sheetTab,
    cellChanges: plan.cellChanges
      .filter((c) => !c.isFormula && !c.isProtected && c.actionKind !== 'noop')
      .map((c) => ({
        a1Notation: c.a1Notation,
        currentValue: c.currentValue,
        proposedValue: c.proposedValue,
        actionKind: c.actionKind,
      })),
    appendedRows: plan.appendedRows
      .filter((r) => r.duplicateStatus === 'unique')
      .map((r) => r.values),
    summaryTabPreview: plan.summaryTabPreview ?? null,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);
}

function finalizePreviewPlan(
  partial: Omit<SheetsPreviewPlan, 'planId' | 'planHash' | 'createdAtMs'>
): SheetsPreviewPlan {
  const planHash = computeSheetsPlanHash(partial);
  return {
    ...partial,
    planId: `shp_${planHash.slice(0, 12)}`,
    planHash,
    createdAtMs: Date.now(),
  };
}

export function detectSheetDuplicates(params: {
  matrix: SheetCellMatrix;
  keyColumns?: string[];
  flagInColumnName?: string;
  protectedRanges?: SheetProtectedRangeInfo[];
}): {
  report: SheetsDuplicateReport;
  preview: SheetsPreviewPlan;
} {
  const { matrix } = params;
  const colIndices = resolveColumnIndices(matrix.headers, params.keyColumns);
  const matchColumns = colIndices.map((idx) => matrix.headers[idx]);
  const groupsByKey = new Map<
    string,
    { rowNumbers: number[]; sampleRows: { rowNumber: number; values: string[] }[]; keySummary: string }
  >();

  for (let r = 0; r < matrix.rows.length; r += 1) {
    const row = matrix.rows[r];
    const rowNumber = matrix.rowNumbers[r] ?? r + 2;
    const parts = colIndices.map((cIdx) => normalizeCellForCompare(row[cIdx] ?? ''));
    if (parts.every((p) => p === '')) continue;
    const key = parts.join('||');
    const existing = groupsByKey.get(key);
    const summaryLabel = colIndices
      .map((cIdx) => `${matrix.headers[cIdx]}="${(row[cIdx] ?? '').trim() || '(empty)'}"`)
      .join(', ');
    if (existing) {
      existing.rowNumbers.push(rowNumber);
      if (existing.sampleRows.length < 4) {
        existing.sampleRows.push({ rowNumber, values: row });
      }
    } else {
      groupsByKey.set(key, {
        rowNumbers: [rowNumber],
        sampleRows: [{ rowNumber, values: row }],
        keySummary: summaryLabel,
      });
    }
  }

  const groups: SheetsDuplicateGroup[] = [];
  let duplicateRowCount = 0;
  for (const [, entry] of groupsByKey.entries()) {
    if (entry.rowNumbers.length > 1) {
      duplicateRowCount += entry.rowNumbers.length - 1;
      groups.push({
        groupId: `dup_${groups.length + 1}`,
        keySummary: entry.keySummary,
        matchColumns,
        rowNumbers: entry.rowNumbers,
        sampleRows: entry.sampleRows,
      });
    }
  }

  const report: SheetsDuplicateReport = {
    totalRowsScanned: matrix.rows.length,
    duplicateRowCount,
    groups,
  };

  const cellChanges: SheetsPlannedCellChange[] = [];
  let skippedFormulaCount = 0;
  let skippedProtectedCount = 0;

  if (params.flagInColumnName?.trim() && groups.length > 0) {
    const flagColName = params.flagInColumnName.trim();
    const existingColIdx = matrix.headers.findIndex(
      (h) => h.trim().toLowerCase() === flagColName.toLowerCase()
    );
    const targetColIdx = existingColIdx >= 0 ? existingColIdx : matrix.headers.length;

    if (existingColIdx < 0) {
      const headerCell = formatA1Cell(matrix.sheetTab, 1, targetColIdx);
      const headerProtected = isCellProtected(
        1,
        targetColIdx,
        matrix.sheetId,
        params.protectedRanges ?? []
      );
      if (headerProtected) {
        skippedProtectedCount += 1;
      } else {
        cellChanges.push({
          changeId: `chg_hdr_${targetColIdx}`,
          a1Notation: headerCell,
          sheetTab: matrix.sheetTab,
          rowNumber: 1,
          colIndex: targetColIdx,
          columnHeader: flagColName,
          currentValue: '',
          proposedValue: flagColName,
          isFormula: false,
          isProtected: false,
          actionKind: 'dedupe_flag',
          reason: `Add "${flagColName}" header column`,
          selected: true,
        });
      }
    }

    for (const grp of groups) {
      const firstRowNum = grp.rowNumbers[0];
      for (const dupRowNum of grp.rowNumbers.slice(1)) {
        const rowOffset = matrix.rowNumbers.indexOf(dupRowNum);
        const currentValue =
          rowOffset >= 0 ? matrix.rows[rowOffset]?.[targetColIdx] ?? '' : '';
        const currentFormula =
          rowOffset >= 0 ? matrix.formulaRows[rowOffset]?.[targetColIdx] ?? '' : '';
        const isFormula = currentFormula.trim().startsWith('=');
        const isProtected = isCellProtected(
          dupRowNum,
          targetColIdx,
          matrix.sheetId,
          params.protectedRanges ?? []
        );
        const proposedValue = `Duplicate of Row ${firstRowNum}`;
        if (currentValue.trim() === proposedValue) continue;
        if (isFormula) {
          skippedFormulaCount += 1;
        } else if (isProtected) {
          skippedProtectedCount += 1;
        }
        cellChanges.push({
          changeId: `chg_dup_${dupRowNum}_${targetColIdx}`,
          a1Notation: formatA1Cell(matrix.sheetTab, dupRowNum, targetColIdx),
          sheetTab: matrix.sheetTab,
          rowNumber: dupRowNum,
          colIndex: targetColIdx,
          columnHeader: flagColName,
          currentValue,
          ...(isFormula ? { currentFormula } : {}),
          proposedValue,
          isFormula,
          isProtected,
          actionKind: isFormula
            ? 'skip_formula'
            : isProtected
              ? 'skip_protected'
              : 'dedupe_flag',
          reason: isFormula
            ? 'Skipped because cell contains an existing formula.'
            : isProtected
              ? 'Skipped because cell is inside a protected range.'
              : `Flag duplicate record matching Row ${firstRowNum}`,
          selected: !isFormula && !isProtected,
        });
      }
    }
  }

  const readyChangeCount = cellChanges.filter(
    (c) => !c.isFormula && !c.isProtected && c.actionKind !== 'noop'
  ).length;

  const preview = finalizePreviewPlan({
    operationType: 'detect_duplicates',
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    cellChanges,
    appendedRows: [],
    duplicateReport: report,
    skippedFormulaCount,
    skippedProtectedCount,
    skippedDuplicateCount: 0,
    readyChangeCount,
    warnings: [],
    summary:
      groups.length === 0
        ? `Scanned ${matrix.rows.length} row(s) on "${matrix.sheetTab}" — no duplicate records found.`
        : `Detected ${duplicateRowCount} duplicate row(s) across ${groups.length} group(s) on "${matrix.sheetTab}".`,
  });

  return { report, preview };
}

export function identifyMissingValues(params: {
  matrix: SheetCellMatrix;
  requiredColumns?: string[];
}): {
  report: SheetsMissingValueReport;
  preview: SheetsPreviewPlan;
} {
  const { matrix } = params;
  const colIndices = resolveColumnIndices(matrix.headers, params.requiredColumns);
  const missingCells: SheetsMissingCell[] = [];
  const countsByCol = new Map<number, number>();
  for (const idx of colIndices) {
    countsByCol.set(idx, 0);
  }

  for (let r = 0; r < matrix.rows.length; r += 1) {
    const row = matrix.rows[r];
    const fRow = matrix.formulaRows[r] ?? [];
    const rowNumber = matrix.rowNumbers[r] ?? r + 2;
    for (const cIdx of colIndices) {
      const rawFormula = (fRow[cIdx] ?? '').trim();
      if (rawFormula.startsWith('=')) continue;
      const val = (row[cIdx] ?? '').trim();
      const lower = val.toLowerCase();
      if (val === '' || MISSING_PLACEHOLDERS.has(lower)) {
        countsByCol.set(cIdx, (countsByCol.get(cIdx) ?? 0) + 1);
        if (missingCells.length < 300) {
          missingCells.push({
            a1Notation: formatA1Cell(matrix.sheetTab, rowNumber, cIdx),
            rowNumber,
            colIndex: cIdx,
            columnHeader: matrix.headers[cIdx],
            rawValue: val,
            category: val === '' ? 'empty' : 'placeholder',
          });
        }
      }
    }
  }

  const totalRowsScanned = matrix.rows.length;
  const byColumn: SheetsMissingColumnSummary[] = colIndices.map((cIdx) => {
    const missingCount = countsByCol.get(cIdx) ?? 0;
    return {
      columnHeader: matrix.headers[cIdx],
      colIndex: cIdx,
      missingCount,
      totalCount: totalRowsScanned,
      missingPct:
        totalRowsScanned > 0
          ? Math.round((missingCount / totalRowsScanned) * 1000) / 10
          : 0,
    };
  });

  const totalMissingCount = Array.from(countsByCol.values()).reduce(
    (acc, n) => acc + n,
    0
  );

  const report: SheetsMissingValueReport = {
    totalRowsScanned,
    totalCellsChecked: totalRowsScanned * colIndices.length,
    totalMissingCount,
    missingCells,
    byColumn,
  };

  const preview = finalizePreviewPlan({
    operationType: 'identify_missing',
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    cellChanges: [],
    appendedRows: [],
    missingReport: report,
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
    readyChangeCount: 0,
    warnings: [],
    summary:
      totalMissingCount === 0
        ? `Checked ${report.totalCellsChecked} cell(s) across ${totalRowsScanned} row(s) — zero missing values found.`
        : `Found ${totalMissingCount} missing or placeholder cell(s) across ${totalRowsScanned} row(s).`,
  });

  return { report, preview };
}

function isEmailHeader(header: string): boolean {
  return /e-?mail|contact mail/i.test(header);
}

function isBooleanString(val: string): boolean {
  return /^(true|false|yes|no|y|n)$/i.test(val.trim());
}

export function planCleanInconsistentData(params: {
  matrix: SheetCellMatrix;
  targetColumns?: string[];
  normalizeEmails?: boolean;
  normalizeBooleans?: boolean;
  protectedRanges?: SheetProtectedRangeInfo[];
}): SheetsPreviewPlan {
  const { matrix } = params;
  const colIndices = resolveColumnIndices(matrix.headers, params.targetColumns);
  const normalizeEmails = params.normalizeEmails !== false;
  const normalizeBooleans = params.normalizeBooleans !== false;

  // Detect columns whose non-empty values are predominantly booleans
  const boolColSet = new Set<number>();
  if (normalizeBooleans) {
    for (const cIdx of colIndices) {
      let nonEmpty = 0;
      let boolCount = 0;
      for (const row of matrix.rows) {
        const val = (row[cIdx] ?? '').trim();
        if (!val) continue;
        nonEmpty += 1;
        if (isBooleanString(val)) boolCount += 1;
      }
      if (nonEmpty >= 2 && boolCount / nonEmpty >= 0.7) {
        boolColSet.add(cIdx);
      }
    }
  }

  const cellChanges: SheetsPlannedCellChange[] = [];
  let skippedFormulaCount = 0;
  let skippedProtectedCount = 0;

  for (let r = 0; r < matrix.rows.length; r += 1) {
    const row = matrix.rows[r];
    const fRow = matrix.formulaRows[r] ?? [];
    const rowNumber = matrix.rowNumbers[r] ?? r + 2;

    for (const cIdx of colIndices) {
      const currentValue = row[cIdx] ?? '';
      const currentFormula = fRow[cIdx] ?? '';
      const isFormula = currentFormula.trim().startsWith('=');
      const isProtected = isCellProtected(
        rowNumber,
        cIdx,
        matrix.sheetId,
        params.protectedRanges ?? []
      );

      if (currentValue === '' && !isFormula) continue;

      let next = currentValue
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .trim()
        .replace(/\s+/g, ' ');
      const header = matrix.headers[cIdx];
      let reason = 'Trim extra spaces & collapse whitespace';

      if (normalizeEmails && (isEmailHeader(header) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(next))) {
        const lowered = next.toLowerCase();
        if (lowered !== next) {
          next = lowered;
          reason = 'Trim whitespace and normalize email casing';
        }
      } else if (boolColSet.has(cIdx) && isBooleanString(next)) {
        const normalizedBool = /^(true|yes|y)$/i.test(next) ? 'Yes' : 'No';
        if (normalizedBool !== next) {
          next = normalizedBool;
          reason = 'Standardize boolean label to Yes/No';
        }
      }

      if (next === currentValue) continue;

      if (isFormula) {
        skippedFormulaCount += 1;
      } else if (isProtected) {
        skippedProtectedCount += 1;
      }

      cellChanges.push({
        changeId: `chg_clean_${rowNumber}_${cIdx}`,
        a1Notation: formatA1Cell(matrix.sheetTab, rowNumber, cIdx),
        sheetTab: matrix.sheetTab,
        rowNumber,
        colIndex: cIdx,
        columnHeader: header,
        currentValue,
        ...(isFormula ? { currentFormula } : {}),
        proposedValue: next,
        isFormula,
        isProtected,
        actionKind: isFormula
          ? 'skip_formula'
          : isProtected
            ? 'skip_protected'
            : 'clean',
        reason: isFormula
          ? 'Formula cell preserved (not overwritten).'
          : isProtected
            ? 'Protected cell preserved (not overwritten).'
            : reason,
        selected: !isFormula && !isProtected,
      });
    }
  }

  const readyChangeCount = cellChanges.filter(
    (c) => !c.isFormula && !c.isProtected
  ).length;

  return finalizePreviewPlan({
    operationType: 'clean_data',
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    cellChanges,
    appendedRows: [],
    skippedFormulaCount,
    skippedProtectedCount,
    skippedDuplicateCount: 0,
    readyChangeCount,
    warnings:
      skippedFormulaCount > 0 || skippedProtectedCount > 0
        ? [
            `Preserved ${skippedFormulaCount} formula cell(s) and ${skippedProtectedCount} protected cell(s).`,
          ]
        : [],
    summary:
      readyChangeCount === 0
        ? `No inconsistent whitespace, casing, or boolean values needed cleaning on "${matrix.sheetTab}".`
        : `Planned ${readyChangeCount} safe cell cleaning update(s) on "${matrix.sheetTab}".`,
  });
}

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function isValidYmd(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function parseFlexibleDateParts(
  raw: string,
  options?: { dayFirst?: boolean; allowSerial?: boolean }
): { year: number; month: number; day: number } | null {
  const s = raw.trim();
  if (!s) return null;

  // ISO YYYY-MM-DD or YYYY/MM/DD (with optional time)
  const iso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (iso) {
    const y = Number(iso[1]);
    const m = Number(iso[2]);
    const d = Number(iso[3]);
    return isValidYmd(y, m, d) ? { year: y, month: m, day: d } : null;
  }

  // DD-MMM-YYYY or DD MMM YYYY
  const dmyText = s.match(/^(\d{1,2})[-\s]+([A-Za-z]+)[-\s,]+(\d{4})$/);
  if (dmyText) {
    const d = Number(dmyText[1]);
    const m = MONTH_MAP[dmyText[2].toLowerCase()];
    const y = Number(dmyText[3]);
    if (m && isValidYmd(y, m, d)) return { year: y, month: m, day: d };
  }

  // MMM DD, YYYY
  const mdyText = s.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (mdyText) {
    const m = MONTH_MAP[mdyText[1].toLowerCase()];
    const d = Number(mdyText[2]);
    const y = Number(mdyText[3]);
    if (m && isValidYmd(y, m, d)) return { year: y, month: m, day: d };
  }

  // Numeric slash/dash dates MM/DD/YYYY or DD/MM/YYYY
  const numeric = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
  if (numeric) {
    const a = Number(numeric[1]);
    const b = Number(numeric[2]);
    let y = Number(numeric[3]);
    if (y < 100) y += y >= 70 ? 1900 : 2000;

    let month: number;
    let day: number;
    if (a > 12) {
      day = a;
      month = b;
    } else if (b > 12) {
      month = a;
      day = b;
    } else if (options?.dayFirst) {
      day = a;
      month = b;
    } else {
      month = a;
      day = b;
    }
    return isValidYmd(y, month, day) ? { year: y, month, day } : null;
  }

  // Google Sheets serial date (between ~1982 and 2064)
  if (options?.allowSerial && /^\d{5}(?:\.\d+)?$/.test(s)) {
    const serial = Math.floor(Number(s));
    if (serial >= 30000 && serial <= 60000) {
      const epochMs = Date.UTC(1899, 11, 30);
      const dt = new Date(epochMs + serial * 86_400_000);
      return {
        year: dt.getUTCFullYear(),
        month: dt.getUTCMonth() + 1,
        day: dt.getUTCDate(),
      };
    }
  }

  return null;
}

export function formatDateParts(
  parts: { year: number; month: number; day: number },
  targetFormat: SheetsDateTargetFormat
): string {
  const yyyy = String(parts.year).padStart(4, '0');
  const mm = String(parts.month).padStart(2, '0');
  const dd = String(parts.day).padStart(2, '0');
  switch (targetFormat) {
    case 'MM/DD/YYYY':
      return `${mm}/${dd}/${yyyy}`;
    case 'DD/MM/YYYY':
      return `${dd}/${mm}/${yyyy}`;
    case 'YYYY-MM-DD':
    default:
      return `${yyyy}-${mm}-${dd}`;
  }
}

export function parseFlexibleNumber(raw: string): number | null {
  let s = raw.trim();
  if (!s) return null;
  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/[$€£¥₹,\s]/g, '').replace(/^USD|^INR|^EUR|^GBP/i, '').trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return null;
  const num = Number(s);
  if (!Number.isFinite(num)) return null;
  return negative ? -Math.abs(num) : num;
}

export function formatStandardNumber(
  num: number,
  targetFormat: SheetsNumberTargetFormat
): string {
  const rounded = Math.round(num * 100) / 100;
  switch (targetFormat) {
    case 'integer':
      return String(Math.round(num));
    case 'fixed_2':
      return rounded.toFixed(2);
    case 'currency_usd':
      return rounded < 0
        ? `-$${Math.abs(rounded).toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}`
        : `$${rounded.toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}`;
    case 'currency_inr':
      return rounded < 0
        ? `-₹${Math.abs(rounded).toLocaleString('en-IN', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}`
        : `₹${rounded.toLocaleString('en-IN', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })}`;
    case 'plain_decimal':
    default:
      return String(rounded);
  }
}

export function planStandardizeDatesAndNumbers(params: {
  matrix: SheetCellMatrix;
  dateColumns?: string[];
  numberColumns?: string[];
  dateFormat?: SheetsDateTargetFormat;
  numberFormat?: SheetsNumberTargetFormat;
  dayFirst?: boolean;
  protectedRanges?: SheetProtectedRangeInfo[];
}): SheetsPreviewPlan {
  const { matrix } = params;
  const dateFormat = params.dateFormat ?? 'YYYY-MM-DD';
  const numberFormat = params.numberFormat ?? 'plain_decimal';

  const explicitDateCols = new Set(
    params.dateColumns?.length
      ? resolveColumnIndices(matrix.headers, params.dateColumns)
      : []
  );
  const explicitNumberCols = new Set(
    params.numberColumns?.length
      ? resolveColumnIndices(matrix.headers, params.numberColumns)
      : []
  );

  // Auto-detect date & numeric columns when not explicitly provided
  if (explicitDateCols.size === 0 && explicitNumberCols.size === 0) {
    for (let c = 0; c < matrix.headers.length; c += 1) {
      const header = matrix.headers[c];
      const looksLikeDateHeader = /date|day|month|due|created|updated|joined|time/i.test(header);
      const looksLikeNumberHeader = /amount|price|cost|total|qty|quantity|revenue|rate|fee|tax|balance|budget|score|hours|count/i.test(header);

      let nonEmpty = 0;
      let dateMatches = 0;
      let numMatches = 0;
      for (const row of matrix.rows) {
        const val = (row[c] ?? '').trim();
        if (!val) continue;
        nonEmpty += 1;
        if (parseFlexibleDateParts(val, { dayFirst: params.dayFirst, allowSerial: looksLikeDateHeader })) {
          dateMatches += 1;
        }
        if (parseFlexibleNumber(val) !== null) {
          numMatches += 1;
        }
      }

      if (nonEmpty > 0 && (looksLikeDateHeader || dateMatches / nonEmpty >= 0.6)) {
        if (dateMatches > 0) explicitDateCols.add(c);
      } else if (
        nonEmpty > 0 &&
        (looksLikeNumberHeader || numMatches / nonEmpty >= 0.7) &&
        !/id|zip|phone|mobile|code|row/i.test(header)
      ) {
        if (numMatches > 0) explicitNumberCols.add(c);
      }
    }
  }

  const cellChanges: SheetsPlannedCellChange[] = [];
  let skippedFormulaCount = 0;
  let skippedProtectedCount = 0;

  for (let r = 0; r < matrix.rows.length; r += 1) {
    const row = matrix.rows[r];
    const fRow = matrix.formulaRows[r] ?? [];
    const rowNumber = matrix.rowNumbers[r] ?? r + 2;

    for (let cIdx = 0; cIdx < matrix.headers.length; cIdx += 1) {
      const currentValue = (row[cIdx] ?? '').trim();
      const currentFormula = (fRow[cIdx] ?? '').trim();
      const isFormula = currentFormula.startsWith('=');
      const isProtected = isCellProtected(
        rowNumber,
        cIdx,
        matrix.sheetId,
        params.protectedRanges ?? []
      );
      if (!currentValue && !isFormula) continue;

      let proposedValue: string | null = null;
      let actionKind: 'standardize_date' | 'standardize_number' | null = null;
      let reason = '';

      if (explicitDateCols.has(cIdx)) {
        const parts = parseFlexibleDateParts(currentValue, {
          dayFirst: params.dayFirst,
          allowSerial: true,
        });
        if (parts) {
          const formatted = formatDateParts(parts, dateFormat);
          if (formatted !== currentValue) {
            proposedValue = formatted;
            actionKind = 'standardize_date';
            reason = `Standardize date to ${dateFormat}`;
          }
        }
      } else if (explicitNumberCols.has(cIdx)) {
        const num = parseFlexibleNumber(currentValue);
        if (num !== null) {
          const formatted = formatStandardNumber(num, numberFormat);
          if (formatted !== currentValue) {
            proposedValue = formatted;
            actionKind = 'standardize_number';
            reason = `Standardize number (${numberFormat})`;
          }
        }
      }

      if (!proposedValue || !actionKind) continue;

      if (isFormula) {
        skippedFormulaCount += 1;
      } else if (isProtected) {
        skippedProtectedCount += 1;
      }

      cellChanges.push({
        changeId: `chg_std_${rowNumber}_${cIdx}`,
        a1Notation: formatA1Cell(matrix.sheetTab, rowNumber, cIdx),
        sheetTab: matrix.sheetTab,
        rowNumber,
        colIndex: cIdx,
        columnHeader: matrix.headers[cIdx],
        currentValue,
        ...(isFormula ? { currentFormula } : {}),
        proposedValue,
        isFormula,
        isProtected,
        actionKind: isFormula
          ? 'skip_formula'
          : isProtected
            ? 'skip_protected'
            : actionKind,
        reason: isFormula
          ? 'Skipped because cell contains an existing formula.'
          : isProtected
            ? 'Skipped because cell is protected.'
            : reason,
        selected: !isFormula && !isProtected,
      });
    }
  }

  const readyChangeCount = cellChanges.filter(
    (c) => !c.isFormula && !c.isProtected
  ).length;

  return finalizePreviewPlan({
    operationType: 'standardize_formats',
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    cellChanges,
    appendedRows: [],
    skippedFormulaCount,
    skippedProtectedCount,
    skippedDuplicateCount: 0,
    readyChangeCount,
    warnings:
      skippedFormulaCount > 0 || skippedProtectedCount > 0
        ? [
            `Preserved ${skippedFormulaCount} formula cell(s) and ${skippedProtectedCount} protected cell(s).`,
          ]
        : [],
    summary:
      readyChangeCount === 0
        ? `All detected dates and numbers on "${matrix.sheetTab}" already match ${dateFormat} / ${numberFormat}.`
        : `Planned ${readyChangeCount} date/number standardization update(s) on "${matrix.sheetTab}".`,
  });
}

export function planSelectedCellUpdates(params: {
  matrix: SheetCellMatrix;
  edits: Array<{ a1Notation: string; newValue: string }>;
  protectedRanges?: SheetProtectedRangeInfo[];
}): SheetsPreviewPlan {
  const { matrix } = params;
  const cellChanges: SheetsPlannedCellChange[] = [];
  const warnings: string[] = [];
  let skippedFormulaCount = 0;
  let skippedProtectedCount = 0;

  for (const edit of params.edits) {
    const parsed = parseA1CellRef(edit.a1Notation);
    if (!parsed) {
      warnings.push(`Ignored invalid A1 reference "${edit.a1Notation}".`);
      continue;
    }
    if (
      parsed.sheetTab &&
      parsed.sheetTab.toLowerCase() !== matrix.sheetTab.toLowerCase()
    ) {
      warnings.push(
        `Ignored "${edit.a1Notation}" because it targets tab "${parsed.sheetTab}" instead of "${matrix.sheetTab}".`
      );
      continue;
    }

    const rowIdx = matrix.rowNumbers.indexOf(parsed.rowNumber);
    const currentValue =
      parsed.rowNumber === 1
        ? matrix.headers[parsed.colIndex] ?? ''
        : rowIdx >= 0
          ? matrix.rows[rowIdx]?.[parsed.colIndex] ?? ''
          : '';
    const currentFormula =
      parsed.rowNumber === 1
        ? ''
        : rowIdx >= 0
          ? matrix.formulaRows[rowIdx]?.[parsed.colIndex] ?? ''
          : '';
    const isFormula = currentFormula.trim().startsWith('=');
    const isProtected = isCellProtected(
      parsed.rowNumber,
      parsed.colIndex,
      matrix.sheetId,
      params.protectedRanges ?? []
    );

    if (isFormula) skippedFormulaCount += 1;
    else if (isProtected) skippedProtectedCount += 1;

    const sameValue = currentValue === edit.newValue && !isFormula;
    cellChanges.push({
      changeId: `chg_upd_${parsed.rowNumber}_${parsed.colIndex}`,
      a1Notation: formatA1Cell(matrix.sheetTab, parsed.rowNumber, parsed.colIndex),
      sheetTab: matrix.sheetTab,
      rowNumber: parsed.rowNumber,
      colIndex: parsed.colIndex,
      columnHeader:
        matrix.headers[parsed.colIndex] ||
        `Column ${columnIndexToLetter(parsed.colIndex)}`,
      currentValue,
      ...(isFormula ? { currentFormula } : {}),
      proposedValue: edit.newValue,
      isFormula,
      isProtected,
      actionKind: isFormula
        ? 'skip_formula'
        : isProtected
          ? 'skip_protected'
          : sameValue
            ? 'noop'
            : 'update',
      reason: isFormula
        ? 'Skipped because target cell holds a formula.'
        : isProtected
          ? 'Skipped because target cell is protected.'
          : sameValue
            ? 'Cell already matches requested value.'
            : 'Selected cell update',
      selected: !isFormula && !isProtected && !sameValue,
    });
  }

  const readyChangeCount = cellChanges.filter(
    (c) => !c.isFormula && !c.isProtected && c.actionKind !== 'noop'
  ).length;

  return finalizePreviewPlan({
    operationType: 'update_cells',
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    cellChanges,
    appendedRows: [],
    skippedFormulaCount,
    skippedProtectedCount,
    skippedDuplicateCount: 0,
    readyChangeCount,
    warnings,
    summary:
      readyChangeCount === 0
        ? `No safe cell updates queued on "${matrix.sheetTab}".`
        : `Previewing ${readyChangeCount} targeted cell update(s) on "${matrix.sheetTab}".`,
  });
}

export function planAppendRows(params: {
  matrix: SheetCellMatrix;
  newRows: Array<string[] | Record<string, string | number | boolean>>;
  dedupeColumns?: string[];
}): SheetsPreviewPlan {
  const { matrix } = params;
  const keyCols = params.dedupeColumns?.length
    ? resolveColumnIndices(matrix.headers, params.dedupeColumns)
    : matrix.headers.map((_, idx) => idx);

  const existingKeys = new Set<string>();
  const rowToKey = (vals: string[]): string =>
    keyCols.map((c) => normalizeCellForCompare(vals[c] ?? '')).join('||');

  for (const row of matrix.rows) {
    const k = rowToKey(row);
    if (k.replace(/\|/g, '') !== '') existingKeys.add(k);
  }

  const appendedRows: SheetsAppendRowPreview[] = [];
  let skippedDuplicateCount = 0;

  params.newRows.forEach((rawRow, idx) => {
    let values: string[];
    if (Array.isArray(rawRow)) {
      values = matrix.headers.map((_, c) =>
        rawRow[c] === null || rawRow[c] === undefined ? '' : String(rawRow[c])
      );
      if (rawRow.length > matrix.headers.length) {
        values.push(...rawRow.slice(matrix.headers.length).map((v) => String(v ?? '')));
      }
    } else {
      const lowerMap = new Map<string, string>();
      for (const [k, v] of Object.entries(rawRow)) {
        lowerMap.set(k.trim().toLowerCase(), v === null || v === undefined ? '' : String(v));
      }
      values = matrix.headers.map((h) => lowerMap.get(h.trim().toLowerCase()) ?? '');
    }

    const key = rowToKey(values);
    const isEmptyRow = key.replace(/\|/g, '') === '';
    const isDuplicate = !isEmptyRow && existingKeys.has(key);
    if (isDuplicate) {
      skippedDuplicateCount += 1;
    } else if (!isEmptyRow) {
      existingKeys.add(key);
    }

    appendedRows.push({
      rowId: `app_${idx + 1}`,
      values,
      duplicateStatus: isDuplicate ? 'duplicate_skipped' : 'unique',
      ...(isDuplicate
        ? { duplicateReason: 'Matches an existing row on the deduplication key.' }
        : {}),
    });
  });

  const readyAppendCount = appendedRows.filter(
    (r) => r.duplicateStatus === 'unique'
  ).length;

  return finalizePreviewPlan({
    operationType: 'append_rows',
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    cellChanges: [],
    appendedRows,
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount,
    readyChangeCount: readyAppendCount,
    warnings: [],
    summary: `Previewing ${readyAppendCount} new row(s) to append to "${matrix.sheetTab}" (${skippedDuplicateCount} duplicate skipped).`,
  });
}

export function planSheetCalculations(params: {
  matrix: SheetCellMatrix;
  mode?: 'summary_footer' | 'row_formula';
  targetColumns?: string[];
  operations?: Array<'SUM' | 'AVERAGE' | 'MIN' | 'MAX' | 'COUNTA'>;
  rowFormulaTemplate?: string;
  rowFormulaColumnName?: string;
  protectedRanges?: SheetProtectedRangeInfo[];
}): SheetsPreviewPlan {
  const { matrix } = params;
  const mode = params.mode ?? 'summary_footer';
  const cellChanges: SheetsPlannedCellChange[] = [];
  let skippedFormulaCount = 0;
  let skippedProtectedCount = 0;
  const lastDataRow =
    matrix.rowNumbers.length > 0
      ? matrix.rowNumbers[matrix.rowNumbers.length - 1]
      : 1;

  if (mode === 'row_formula') {
    const colName = params.rowFormulaColumnName?.trim() || 'Calculated Metric';
    const existingColIdx = matrix.headers.findIndex(
      (h) => h.trim().toLowerCase() === colName.toLowerCase()
    );
    const targetColIdx = existingColIdx >= 0 ? existingColIdx : matrix.headers.length;
    const template = params.rowFormulaTemplate?.trim() || '=SUM(B{row}:C{row})';

    if (existingColIdx < 0) {
      const headerProtected = isCellProtected(
        1,
        targetColIdx,
        matrix.sheetId,
        params.protectedRanges ?? []
      );
      if (headerProtected) {
        skippedProtectedCount += 1;
      } else {
        cellChanges.push({
          changeId: `chg_calc_hdr_${targetColIdx}`,
          a1Notation: formatA1Cell(matrix.sheetTab, 1, targetColIdx),
          sheetTab: matrix.sheetTab,
          rowNumber: 1,
          colIndex: targetColIdx,
          columnHeader: colName,
          currentValue: '',
          proposedValue: colName,
          isFormula: false,
          isProtected: false,
          actionKind: 'calculate',
          reason: `Add calculated column header "${colName}"`,
          selected: true,
        });
      }
    }

    for (let r = 0; r < matrix.rows.length; r += 1) {
      const rowNumber = matrix.rowNumbers[r] ?? r + 2;
      const currentValue = matrix.rows[r]?.[targetColIdx] ?? '';
      const currentFormula = matrix.formulaRows[r]?.[targetColIdx] ?? '';
      const isFormula = currentFormula.trim().startsWith('=');
      const isProtected = isCellProtected(
        rowNumber,
        targetColIdx,
        matrix.sheetId,
        params.protectedRanges ?? []
      );
      const formula = template.replace(/\{row\}/gi, String(rowNumber));

      if (isFormula) skippedFormulaCount += 1;
      else if (isProtected) skippedProtectedCount += 1;

      cellChanges.push({
        changeId: `chg_calc_${rowNumber}_${targetColIdx}`,
        a1Notation: formatA1Cell(matrix.sheetTab, rowNumber, targetColIdx),
        sheetTab: matrix.sheetTab,
        rowNumber,
        colIndex: targetColIdx,
        columnHeader: colName,
        currentValue,
        ...(isFormula ? { currentFormula } : {}),
        proposedValue: formula,
        isFormula,
        isProtected,
        actionKind: isFormula
          ? 'skip_formula'
          : isProtected
            ? 'skip_protected'
            : 'calculate',
        reason: isFormula
          ? 'Skipped because cell already holds a formula.'
          : isProtected
            ? 'Skipped because cell is protected.'
            : `Insert row calculation formula ${formula}`,
        selected: !isFormula && !isProtected,
      });
    }
  } else {
    // Summary footer rows placed cleanly below existing data
    const numericCols: number[] = [];
    const candidateCols = params.targetColumns?.length
      ? resolveColumnIndices(matrix.headers, params.targetColumns)
      : matrix.headers.map((_, idx) => idx);

    for (const cIdx of candidateCols) {
      let numericCount = 0;
      for (const row of matrix.rows) {
        if (parseFlexibleNumber(row[cIdx] ?? '') !== null) {
          numericCount += 1;
        }
      }
      if (numericCount > 0 && !/id|zip|phone|row/i.test(matrix.headers[cIdx])) {
        numericCols.push(cIdx);
      }
    }

    const ops =
      params.operations && params.operations.length > 0
        ? params.operations
        : (['SUM', 'AVERAGE'] as const);
    const startFooterRow = lastDataRow + 2;

    if (matrix.rows.length > 0 && numericCols.length > 0) {
      ops.forEach((op, opIdx) => {
        const footerRow = startFooterRow + opIdx;
        const labelProtected = isCellProtected(
          footerRow,
          0,
          matrix.sheetId,
          params.protectedRanges ?? []
        );
        if (!labelProtected) {
          cellChanges.push({
            changeId: `chg_calc_lbl_${footerRow}`,
            a1Notation: formatA1Cell(matrix.sheetTab, footerRow, 0),
            sheetTab: matrix.sheetTab,
            rowNumber: footerRow,
            colIndex: 0,
            columnHeader: matrix.headers[0] || 'Metric',
            currentValue: '',
            proposedValue: `${op} (Auto)`,
            isFormula: false,
            isProtected: false,
            actionKind: 'calculate',
            reason: `Label for ${op} footer row`,
            selected: true,
          });
        }

        for (const cIdx of numericCols) {
          if (cIdx === 0) continue;
          const colLetter = columnIndexToLetter(cIdx);
          const formula = `=${op}(${colLetter}${matrix.rowNumbers[0] ?? 2}:${colLetter}${lastDataRow})`;
          const isProtected = isCellProtected(
            footerRow,
            cIdx,
            matrix.sheetId,
            params.protectedRanges ?? []
          );
          if (isProtected) skippedProtectedCount += 1;
          cellChanges.push({
            changeId: `chg_calc_${op}_${footerRow}_${cIdx}`,
            a1Notation: formatA1Cell(matrix.sheetTab, footerRow, cIdx),
            sheetTab: matrix.sheetTab,
            rowNumber: footerRow,
            colIndex: cIdx,
            columnHeader: matrix.headers[cIdx],
            currentValue: '',
            proposedValue: formula,
            isFormula: false,
            isProtected,
            actionKind: isProtected ? 'skip_protected' : 'calculate',
            reason: isProtected
              ? 'Skipped because cell is inside a protected range.'
              : `Insert ${op} formula across ${matrix.headers[cIdx]}`,
            selected: !isProtected,
          });
        }
      });
    }
  }

  const readyChangeCount = cellChanges.filter(
    (c) => !c.isFormula && !c.isProtected && c.actionKind === 'calculate'
  ).length;

  return finalizePreviewPlan({
    operationType: 'generate_calculations',
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    cellChanges,
    appendedRows: [],
    calculationPreview: {
      tabName: matrix.sheetTab,
      formulasPlanned: readyChangeCount,
    },
    skippedFormulaCount,
    skippedProtectedCount,
    skippedDuplicateCount: 0,
    readyChangeCount,
    warnings: [],
    summary:
      readyChangeCount === 0
        ? `No numeric columns or target formula cells were available on "${matrix.sheetTab}".`
        : `Prepared ${readyChangeCount} calculation formula cell(s) on "${matrix.sheetTab}" without modifying existing data rows.`,
  });
}

export function generateSheetSummaryReport(params: {
  matrix: SheetCellMatrix;
  groupBy?: string;
  summaryTabName?: string;
}): {
  report: SheetsSummaryReport;
  preview: SheetsPreviewPlan;
} {
  const { matrix } = params;
  const columnStats: SheetsColumnStat[] = [];

  for (let c = 0; c < matrix.headers.length; c += 1) {
    let nonEmptyCount = 0;
    let missingCount = 0;
    const distinct = new Map<string, number>();
    const nums: number[] = [];

    for (const row of matrix.rows) {
      const val = (row[c] ?? '').trim();
      if (!val || MISSING_PLACEHOLDERS.has(val.toLowerCase())) {
        missingCount += 1;
      } else {
        nonEmptyCount += 1;
        distinct.set(val, (distinct.get(val) ?? 0) + 1);
        const n = parseFlexibleNumber(val);
        if (n !== null) nums.push(n);
      }
    }

    const topValues = Array.from(distinct.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([value, count]) => ({ value, count }));

    const stat: SheetsColumnStat = {
      columnHeader: matrix.headers[c],
      colIndex: c,
      nonEmptyCount,
      missingCount,
      distinctCount: distinct.size,
      numericCount: nums.length,
      topValues,
    };

    if (nums.length > 0) {
      const sum = Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100;
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      stat.sum = sum;
      stat.average = Math.round((sum / nums.length) * 100) / 100;
      stat.min = min;
      stat.max = max;
    }

    columnStats.push(stat);
  }

  let groupBreakdown: SheetsSummaryReport['groupBreakdown'];
  if (params.groupBy?.trim()) {
    const gIdx = resolveColumnIndices(matrix.headers, [params.groupBy])[0];
    if (gIdx !== undefined) {
      const numericCols = columnStats.filter((s) => s.numericCount > 0);
      const map = new Map<string, { rowCount: number; metrics: Record<string, number> }>();
      for (const row of matrix.rows) {
        const key = (row[gIdx] ?? '').trim() || '(Blank)';
        const entry = map.get(key) ?? { rowCount: 0, metrics: {} };
        entry.rowCount += 1;
        for (const nc of numericCols) {
          const val = parseFlexibleNumber(row[nc.colIndex] ?? '');
          if (val !== null) {
            entry.metrics[nc.columnHeader] =
              Math.round(((entry.metrics[nc.columnHeader] ?? 0) + val) * 100) / 100;
          }
        }
        map.set(key, entry);
      }
      groupBreakdown = {
        groupColumn: matrix.headers[gIdx],
        groups: Array.from(map.entries())
          .sort((a, b) => b[1].rowCount - a[1].rowCount)
          .slice(0, 25)
          .map(([groupValue, data]) => ({
            groupValue,
            rowCount: data.rowCount,
            metrics: data.metrics,
          })),
      };
    }
  }

  const numericHighlights = columnStats
    .filter((s) => s.sum !== undefined)
    .slice(0, 3)
    .map((s) => `${s.columnHeader}: total ${s.sum} (avg ${s.average})`)
    .join('; ');

  const narrative = `${matrix.spreadsheetTitle} / ${matrix.sheetTab}: ${matrix.rows.length} rows × ${matrix.headers.length} columns (${matrix.formulaCellCount} formulas preserved).${
    numericHighlights ? ` Key totals — ${numericHighlights}.` : ''
  }`;

  const tabName = params.summaryTabName?.trim() || `${matrix.sheetTab} Summary`;
  const summaryRows: (string | number)[][] = [
    ['FlowPilot Summary Report', matrix.spreadsheetTitle, matrix.sheetTab],
    ['Total Rows', matrix.rows.length, 'Total Columns', matrix.headers.length],
    [],
    ['Column', 'Filled', 'Missing', 'Distinct', 'Sum', 'Average', 'Min', 'Max'],
    ...columnStats.map((s) => [
      s.columnHeader,
      s.nonEmptyCount,
      s.missingCount,
      s.distinctCount,
      s.sum ?? '',
      s.average ?? '',
      s.min ?? '',
      s.max ?? '',
    ]),
  ];

  if (groupBreakdown && groupBreakdown.groups.length > 0) {
    const metricCols = Object.keys(groupBreakdown.groups[0].metrics);
    summaryRows.push([], [`Breakdown by ${groupBreakdown.groupColumn}`, 'Row Count', ...metricCols]);
    for (const grp of groupBreakdown.groups) {
      summaryRows.push([
        grp.groupValue,
        grp.rowCount,
        ...metricCols.map((m) => grp.metrics[m] ?? 0),
      ]);
    }
  }

  const report: SheetsSummaryReport = {
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    totalRows: matrix.rows.length,
    totalColumns: matrix.headers.length,
    columnStats,
    groupBreakdown,
    narrative,
    summaryTabProposal: {
      tabName,
      rows: summaryRows,
    },
  };

  const preview = finalizePreviewPlan({
    operationType: 'create_summary',
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    cellChanges: [],
    appendedRows: [],
    summaryTabPreview: report.summaryTabProposal,
    summaryReport: report,
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
    readyChangeCount: summaryRows.length,
    warnings: [],
    summary: narrative,
  });

  return { report, preview };
}

export function compareWorksheets(params: {
  left: SheetCellMatrix;
  right: SheetCellMatrix;
  keyColumns?: string[];
}): {
  comparison: SheetsComparisonResult;
  preview: SheetsPreviewPlan;
} {
  const { left, right } = params;
  const leftHeadersNorm = left.headers.map((h) => h.trim().toLowerCase());
  const rightHeadersNorm = right.headers.map((h) => h.trim().toLowerCase());

  const leftOnly = left.headers.filter(
    (_, i) => !rightHeadersNorm.includes(leftHeadersNorm[i])
  );
  const rightOnly = right.headers.filter(
    (_, i) => !leftHeadersNorm.includes(rightHeadersNorm[i])
  );
  const common = left.headers.filter((_, i) =>
    rightHeadersNorm.includes(leftHeadersNorm[i])
  );

  let effectiveKeyCols = (params.keyColumns ?? []).filter((k) =>
    common.some((c) => c.toLowerCase() === k.trim().toLowerCase())
  );
  if (effectiveKeyCols.length === 0 && common.length > 0) {
    effectiveKeyCols = [common[0]];
  }

  const buildRowKey = (
    matrix: SheetCellMatrix,
    rowIdx: number
  ): string => {
    const row = matrix.rows[rowIdx] ?? [];
    if (effectiveKeyCols.length === 0) {
      return `Row ${matrix.rowNumbers[rowIdx] ?? rowIdx + 2}`;
    }
    const vals = effectiveKeyCols.map((k) => {
      const idx = matrix.headers.findIndex(
        (h) => h.trim().toLowerCase() === k.trim().toLowerCase()
      );
      return idx >= 0 ? normalizeCellForCompare(row[idx] ?? '') : '';
    });
    if (vals.every((v) => v === '')) {
      return `Row ${matrix.rowNumbers[rowIdx] ?? rowIdx + 2}`;
    }
    return vals.join(' | ');
  };

  const leftMap = new Map<string, { rowNumber: number; values: string[] }>();
  for (let i = 0; i < left.rows.length; i += 1) {
    const k = buildRowKey(left, i);
    if (!leftMap.has(k)) {
      leftMap.set(k, {
        rowNumber: left.rowNumbers[i] ?? i + 2,
        values: left.rows[i],
      });
    }
  }

  const rightMap = new Map<string, { rowNumber: number; values: string[] }>();
  for (let i = 0; i < right.rows.length; i += 1) {
    const k = buildRowKey(right, i);
    if (!rightMap.has(k)) {
      rightMap.set(k, {
        rowNumber: right.rowNumbers[i] ?? i + 2,
        values: right.rows[i],
      });
    }
  }

  const addedRows: SheetsComparisonResult['addedRows'] = [];
  const removedRows: SheetsComparisonResult['removedRows'] = [];
  const modifiedCells: SheetsComparisonResult['modifiedCells'] = [];
  let unchangedRowCount = 0;

  for (const [k, lEntry] of leftMap.entries()) {
    const rEntry = rightMap.get(k);
    if (!rEntry) {
      removedRows.push({
        rowNumber: lEntry.rowNumber,
        key: k,
        values: lEntry.values,
      });
      continue;
    }

    let rowDiffs = 0;
    for (const colHeader of common) {
      const lCol = left.headers.findIndex(
        (h) => h.trim().toLowerCase() === colHeader.trim().toLowerCase()
      );
      const rCol = right.headers.findIndex(
        (h) => h.trim().toLowerCase() === colHeader.trim().toLowerCase()
      );
      const lv = (lEntry.values[lCol] ?? '').trim();
      const rv = (rEntry.values[rCol] ?? '').trim();
      if (lv !== rv) {
        rowDiffs += 1;
        modifiedCells.push({
          key: k,
          leftRowNumber: lEntry.rowNumber,
          rightRowNumber: rEntry.rowNumber,
          columnHeader: colHeader,
          leftValue: lv,
          rightValue: rv,
        });
      }
    }
    if (rowDiffs === 0) unchangedRowCount += 1;
  }

  for (const [k, rEntry] of rightMap.entries()) {
    if (!leftMap.has(k)) {
      addedRows.push({
        rowNumber: rEntry.rowNumber,
        key: k,
        values: rEntry.values,
      });
    }
  }

  const comparison: SheetsComparisonResult = {
    leftLabel: `${left.spreadsheetTitle} (${left.sheetTab})`,
    rightLabel: `${right.spreadsheetTitle} (${right.sheetTab})`,
    keyColumns: effectiveKeyCols,
    leftRowCount: left.rows.length,
    rightRowCount: right.rows.length,
    headerDiffs: { leftOnly, rightOnly, common },
    addedRows: addedRows.slice(0, 200),
    removedRows: removedRows.slice(0, 200),
    modifiedCells: modifiedCells.slice(0, 300),
    unchangedRowCount,
  };

  const summary = `Compared "${left.sheetTab}" (${left.rows.length} rows) vs "${right.sheetTab}" (${right.rows.length} rows): ${addedRows.length} added, ${removedRows.length} removed, ${modifiedCells.length} modified cell(s).`;

  const preview = finalizePreviewPlan({
    operationType: 'compare_sheets',
    spreadsheetId: left.spreadsheetId,
    spreadsheetTitle: left.spreadsheetTitle,
    sheetTab: left.sheetTab,
    cellChanges: [],
    appendedRows: [],
    comparisonResult: comparison,
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
    readyChangeCount: 0,
    warnings: [],
    summary,
  });

  return { comparison, preview };
}

export async function recordSheetsAuditLog(entry: {
  uid: string;
  source: 'workbench' | 'workflow';
  executionId?: string;
  workflowId?: string;
  operationType: SheetsOperationType;
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTab: string;
  status: 'previewed' | 'applied' | 'skipped' | 'failed';
  cellsModified: number;
  rowsAppended: number;
  skippedFormulas: number;
  skippedProtected: number;
  skippedDuplicates: number;
  summary: string;
  errorDetail?: string;
  idempotencyKey?: string;
}): Promise<string> {
  const createdAtMs = Date.now();
  const id = `sal_${createdAtMs}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  try {
    const db = getAdminFirestore();
    await db
      .collection('users')
      .doc(entry.uid)
      .collection('sheetsAuditLogs')
      .doc(id)
      .set({
        id,
        uid: entry.uid,
        source: entry.source,
        ...(entry.executionId ? { executionId: entry.executionId } : {}),
        ...(entry.workflowId ? { workflowId: entry.workflowId } : {}),
        operationType: entry.operationType,
        spreadsheetId: entry.spreadsheetId.slice(0, 160),
        spreadsheetTitle: entry.spreadsheetTitle.slice(0, 180),
        sheetTab: entry.sheetTab.slice(0, 80),
        status: entry.status,
        cellsModified: entry.cellsModified,
        rowsAppended: entry.rowsAppended,
        skippedFormulas: entry.skippedFormulas,
        skippedProtected: entry.skippedProtected,
        skippedDuplicates: entry.skippedDuplicates,
        summary: entry.summary.slice(0, 500),
        ...(entry.errorDetail ? { errorDetail: entry.errorDetail.slice(0, 500) } : {}),
        ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey.slice(0, 160) } : {}),
        createdAtMs,
        createdAt: FieldValue.serverTimestamp(),
      });
  } catch (err) {
    safeLogWarn('sheets_automation', 'Failed to persist audit entry', err);
  }
  return id;
}

export async function listUserSheetsAuditLogs(
  uid: string,
  limit = 25
): Promise<SheetsAuditLogEntry[]> {
  try {
    const db = getAdminFirestore();
    const snap = await db
      .collection('users')
      .doc(uid)
      .collection('sheetsAuditLogs')
      .orderBy('createdAtMs', 'desc')
      .limit(Math.min(Math.max(limit, 1), 100))
      .get();

    return snap.docs.map((doc) => doc.data() as SheetsAuditLogEntry);
  } catch {
    return [];
  }
}

export interface SheetsIdempotencyStore {
  acquire(key: string, uid: string): Promise<'acquired' | 'already_committed' | 'in_progress'>;
  commit(key: string, uid: string): Promise<void>;
  release(key: string, uid: string): Promise<void>;
}

export function createFirestoreSheetsIdempotencyStore(): SheetsIdempotencyStore {
  const docRefFor = (uid: string, key: string) =>
    getAdminFirestore()
      .collection('users')
      .doc(uid)
      .collection('idempotencyKeys')
      .doc(createHash('sha256').update(key).digest('hex').slice(0, 40));

  return {
    async acquire(key, uid) {
      const db = getAdminFirestore();
      const ref = docRefFor(uid, key);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          const data = snap.data() as { status?: string; updatedAtMs?: number };
          if (data.status === 'committed') return 'already_committed';
          if (
            data.status === 'in_progress' &&
            Date.now() - (data.updatedAtMs ?? 0) < 60_000
          ) {
            return 'in_progress';
          }
        }
        tx.set(ref, {
          uid,
          kind: 'action',
          status: 'in_progress',
          key,
          updatedAtMs: Date.now(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return 'acquired';
      });
    },
    async commit(key, uid) {
      await docRefFor(uid, key).set(
        {
          uid,
          kind: 'action',
          status: 'committed',
          key,
          updatedAtMs: Date.now(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    },
    async release(key, uid) {
      const db = getAdminFirestore();
      const ref = docRefFor(uid, key);
      await db
        .runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap.exists) return;
          const data = snap.data() as { status?: string };
          if (data.status === 'in_progress') {
            tx.delete(ref);
          }
        })
        .catch(() => {});
    },
  };
}

export async function applyApprovedSheetsPlan(params: {
  uid: string;
  apiFetch: SheetsApiFetcher;
  plan: SheetsPreviewPlan;
  approvedChangeIds?: string[];
  approvedRowIds?: string[];
  writeSummaryTab?: boolean;
  source: 'workbench' | 'workflow';
  executionId?: string;
  workflowId?: string;
  idempotencyStore?: SheetsIdempotencyStore;
  skipAuditLog?: boolean;
}): Promise<SheetsApplyResult> {
  const { uid, apiFetch, plan } = params;
  const writeScopes = ['https://www.googleapis.com/auth/spreadsheets'];

  const approvedChangeSet = params.approvedChangeIds
    ? new Set(params.approvedChangeIds)
    : null;
  const approvedRowSet = params.approvedRowIds
    ? new Set(params.approvedRowIds)
    : null;

  // Enforce server-side protection: NEVER overwrite formula or protected cells
  const safeCellChanges = plan.cellChanges.filter((c) => {
    if (c.isFormula || c.isProtected || c.actionKind === 'noop') return false;
    if (c.actionKind === 'skip_formula' || c.actionKind === 'skip_protected') {
      return false;
    }
    if (approvedChangeSet) return approvedChangeSet.has(c.changeId);
    return c.selected !== false;
  });

  const safeAppendRows = plan.appendedRows.filter((r) => {
    if (r.duplicateStatus !== 'unique') return false;
    if (approvedRowSet) return approvedRowSet.has(r.rowId);
    return true;
  });

  const shouldWriteSummary =
    Boolean(plan.summaryTabPreview) && params.writeSummaryTab !== false;

  const idempotencyKey = `sheets-apply:${uid}:${plan.spreadsheetId}:${plan.sheetTab}:${plan.planHash}`;
  const store = params.idempotencyStore ?? createFirestoreSheetsIdempotencyStore();

  if (
    safeCellChanges.length === 0 &&
    safeAppendRows.length === 0 &&
    !shouldWriteSummary
  ) {
    const auditLogId = params.skipAuditLog
      ? ''
      : await recordSheetsAuditLog({
          uid,
          source: params.source,
          executionId: params.executionId,
          workflowId: params.workflowId,
          operationType: plan.operationType,
          spreadsheetId: plan.spreadsheetId,
          spreadsheetTitle: plan.spreadsheetTitle,
          sheetTab: plan.sheetTab,
          status: 'skipped',
          cellsModified: 0,
          rowsAppended: 0,
          skippedFormulas: plan.skippedFormulaCount,
          skippedProtected: plan.skippedProtectedCount,
          skippedDuplicates: plan.skippedDuplicateCount,
          summary: 'No approved safe changes were selected to write.',
          idempotencyKey,
        });

    return {
      applied: false,
      spreadsheetId: plan.spreadsheetId,
      spreadsheetTitle: plan.spreadsheetTitle,
      sheetTab: plan.sheetTab,
      cellsModified: 0,
      rowsAppended: 0,
      skippedFormulas: plan.skippedFormulaCount,
      skippedProtected: plan.skippedProtectedCount,
      skippedDuplicates: plan.skippedDuplicateCount,
      idempotencyKey,
      auditLogId,
      summary: 'No approved safe changes were selected.',
    };
  }

  const lockStatus = await store.acquire(idempotencyKey, uid);
  if (lockStatus === 'already_committed') {
    return {
      applied: false,
      alreadyApplied: true,
      spreadsheetId: plan.spreadsheetId,
      spreadsheetTitle: plan.spreadsheetTitle,
      sheetTab: plan.sheetTab,
      cellsModified: 0,
      rowsAppended: 0,
      skippedFormulas: plan.skippedFormulaCount,
      skippedProtected: plan.skippedProtectedCount,
      skippedDuplicates: plan.skippedDuplicateCount,
      idempotencyKey,
      auditLogId: '',
      summary: 'This exact Sheets change plan was already applied (idempotency guard prevented duplicate writes).',
    };
  }
  if (lockStatus === 'in_progress') {
    throw new Error('This Sheets update is already in progress. Please wait a moment.');
  }

  let cellsModified = 0;
  let rowsAppended = 0;
  let summaryTabWritten: string | undefined;

  try {
    // 1. Chunked values.batchUpdate for targeted cell edits (preserves formatting & unrelated cells)
    for (let i = 0; i < safeCellChanges.length; i += DEFAULT_BATCH_WRITE_CHUNK) {
      const chunk = safeCellChanges.slice(i, i + DEFAULT_BATCH_WRITE_CHUNK);
      await apiFetch({
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          plan.spreadsheetId
        )}/values:batchUpdate`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: chunk.map((c) => ({
            range: c.a1Notation,
            majorDimension: 'ROWS',
            values: [[c.proposedValue]],
          })),
        }),
        requiredScopes: writeScopes,
      });
      cellsModified += chunk.length;
    }

    // 2. Append unique rows cleanly after verifying against live remote rows
    if (safeAppendRows.length > 0) {
      let rowsStillToAppend = safeAppendRows;
      try {
        const liveRes = await apiFetch({
          url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
            plan.spreadsheetId
          )}/values/${encodeURIComponent(`${quoteSheetTab(plan.sheetTab)}!A1:Z2000`)}`,
          requiredScopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
        });
        if (liveRes.ok) {
          const liveJson = (await liveRes.json().catch(() => ({}))) as {
            values?: unknown[][];
          };
          const remoteRows = Array.isArray(liveJson.values) ? liveJson.values : [];
          const existingFingerprints = new Set<string>();
          const existingLeadKeys = new Set<string>();
          for (const row of remoteRows) {
            if (!Array.isArray(row)) continue;
            const normCells = row.map((v) => String(v ?? '').trim().toLowerCase());
            if (normCells.some(Boolean)) {
              existingFingerprints.add(normCells.join('|'));
              if (normCells[0] && normCells[0].includes(':')) {
                existingLeadKeys.add(normCells[0]);
              }
            }
          }
          rowsStillToAppend = safeAppendRows.filter((r) => {
            const normCells = r.values.map((v) => String(v ?? '').trim().toLowerCase());
            const fp = normCells.join('|');
            if (existingFingerprints.has(fp)) return false;
            if (normCells[0] && existingLeadKeys.has(normCells[0])) return false;
            return true;
          });
        }
      } catch {
        // Proceed if read fails on a freshly created tab without read scope
      }

      for (let i = 0; i < rowsStillToAppend.length; i += DEFAULT_BATCH_WRITE_CHUNK) {
        const chunk = rowsStillToAppend.slice(i, i + DEFAULT_BATCH_WRITE_CHUNK);
        await apiFetch({
          url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
            plan.spreadsheetId
          )}/values/${encodeURIComponent(
            `${quoteSheetTab(plan.sheetTab)}!A:A`
          )}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            majorDimension: 'ROWS',
            values: chunk.map((r) => r.values),
          }),
          requiredScopes: writeScopes,
        });
        rowsAppended += chunk.length;
      }
    }

    // 3. Write dedicated Summary tab if approved
    if (shouldWriteSummary && plan.summaryTabPreview) {
      const tabTitle = plan.summaryTabPreview.tabName.slice(0, 60);
      const meta = await getSpreadsheetMetadata(
        apiFetch,
        plan.spreadsheetId,
        writeScopes
      );
      const exists = meta.sheets.some(
        (s) => s.title.toLowerCase() === tabTitle.toLowerCase()
      );
      if (!exists) {
        await apiFetch({
          url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
            plan.spreadsheetId
          )}:batchUpdate`,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requests: [{ addSheet: { properties: { title: tabTitle } } }],
          }),
          requiredScopes: writeScopes,
        });
      }

      const endCol = columnIndexToLetter(
        Math.max(0, ...plan.summaryTabPreview.rows.map((r) => r.length)) - 1
      );
      const targetRange = `${quoteSheetTab(tabTitle)}!A1:${endCol}${plan.summaryTabPreview.rows.length}`;
      await apiFetch({
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          plan.spreadsheetId
        )}/values/${encodeURIComponent(targetRange)}?valueInputOption=USER_ENTERED`,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          range: targetRange,
          majorDimension: 'ROWS',
          values: plan.summaryTabPreview.rows,
        }),
        requiredScopes: writeScopes,
      });
      summaryTabWritten = tabTitle;
    }

    await store.commit(idempotencyKey, uid);

    const summaryParts: string[] = [];
    if (cellsModified > 0) summaryParts.push(`updated ${cellsModified} cell(s)`);
    if (rowsAppended > 0) summaryParts.push(`appended ${rowsAppended} row(s)`);
    if (summaryTabWritten) summaryParts.push(`wrote summary tab "${summaryTabWritten}"`);
    const summaryText = `Applied to "${plan.spreadsheetTitle}" (${plan.sheetTab}): ${summaryParts.join(', ')}.`;

    const auditLogId = params.skipAuditLog
      ? ''
      : await recordSheetsAuditLog({
          uid,
          source: params.source,
          executionId: params.executionId,
          workflowId: params.workflowId,
          operationType: plan.operationType,
          spreadsheetId: plan.spreadsheetId,
          spreadsheetTitle: plan.spreadsheetTitle,
          sheetTab: plan.sheetTab,
          status: 'applied',
          cellsModified,
          rowsAppended,
          skippedFormulas: plan.skippedFormulaCount,
          skippedProtected: plan.skippedProtectedCount,
          skippedDuplicates: plan.skippedDuplicateCount,
          summary: summaryText,
          idempotencyKey,
        });

    return {
      applied: true,
      spreadsheetId: plan.spreadsheetId,
      spreadsheetTitle: plan.spreadsheetTitle,
      sheetTab: plan.sheetTab,
      cellsModified,
      rowsAppended,
      ...(summaryTabWritten ? { summaryTabWritten } : {}),
      skippedFormulas: plan.skippedFormulaCount,
      skippedProtected: plan.skippedProtectedCount,
      skippedDuplicates: plan.skippedDuplicateCount,
      idempotencyKey,
      auditLogId,
      summary: summaryText,
    };
  } catch (err) {
    await store.release(idempotencyKey, uid).catch(() => {});
    const errMsg = err instanceof Error ? err.message : 'Google Sheets update failed.';
    if (!params.skipAuditLog) {
      await recordSheetsAuditLog({
        uid,
        source: params.source,
        executionId: params.executionId,
        workflowId: params.workflowId,
        operationType: plan.operationType,
        spreadsheetId: plan.spreadsheetId,
        spreadsheetTitle: plan.spreadsheetTitle,
        sheetTab: plan.sheetTab,
        status: 'failed',
        cellsModified,
        rowsAppended,
        skippedFormulas: plan.skippedFormulaCount,
        skippedProtected: plan.skippedProtectedCount,
        skippedDuplicates: plan.skippedDuplicateCount,
        summary: `Failed while applying changes to "${plan.spreadsheetTitle}" (${plan.sheetTab}).`,
        errorDetail: errMsg,
        idempotencyKey,
      });
    }
    throw err;
  }
}
