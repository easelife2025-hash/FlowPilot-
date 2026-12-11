export type SheetsOperationType =
  | 'read'
  | 'append_rows'
  | 'update_cells'
  | 'detect_duplicates'
  | 'identify_missing'
  | 'clean_data'
  | 'standardize_formats'
  | 'generate_calculations'
  | 'create_summary'
  | 'compare_sheets';

export type SheetsDateTargetFormat = 'YYYY-MM-DD' | 'MM/DD/YYYY' | 'DD/MM/YYYY';

export type SheetsNumberTargetFormat =
  | 'plain_decimal'
  | 'fixed_2'
  | 'currency_usd'
  | 'currency_inr'
  | 'integer';

export interface SpreadsheetListItem {
  id: string;
  name: string;
  modifiedTime?: string;
  webViewLink?: string;
  owners?: string[];
}

export interface WorksheetTabMetadata {
  sheetId: number;
  title: string;
  index: number;
  rowCount: number;
  columnCount: number;
  frozenRowCount?: number;
  frozenColumnCount?: number;
  hidden?: boolean;
}

export interface SheetProtectedRangeInfo {
  protectedRangeId?: number;
  sheetId: number;
  rangeA1: string;
  startRow: number;
  endRow: number;
  startCol: number;
  endCol: number;
  warningOnly?: boolean;
  description?: string;
}

export interface SpreadsheetMetadataInfo {
  spreadsheetId: string;
  title: string;
  spreadsheetUrl?: string;
  locale?: string;
  timeZone?: string;
  sheets: WorksheetTabMetadata[];
  protectedRanges: SheetProtectedRangeInfo[];
  truncated?: boolean;
}

export interface SheetCellMatrix {
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTab: string;
  sheetId: number;
  headers: string[];
  /** 1-based sheet row numbers corresponding to each entry in `rows` and `formulaRows` (excluding header row 1 when headerPresent). */
  rowNumbers: number[];
  /** Display-formatted cell values (non-header rows) */
  rows: string[][];
  /** Raw formula / input values (cells starting with '=' preserve exact formula text) */
  formulaRows: string[][];
  startRow: number;
  totalSheetRows: number;
  totalSheetCols: number;
  hasMore: boolean;
  nextStartRow: number | null;
  formulaCellCount: number;
  protectedCellCount: number;
}

export type SheetsPlannedChangeActionKind =
  | 'update'
  | 'clean'
  | 'standardize_date'
  | 'standardize_number'
  | 'calculate'
  | 'dedupe_flag'
  | 'skip_formula'
  | 'skip_protected'
  | 'noop';

export interface SheetsPlannedCellChange {
  changeId: string;
  a1Notation: string;
  sheetTab: string;
  rowNumber: number;
  colIndex: number;
  columnHeader: string;
  currentValue: string;
  currentFormula?: string;
  proposedValue: string;
  isFormula: boolean;
  isProtected: boolean;
  actionKind: SheetsPlannedChangeActionKind;
  reason: string;
  selected?: boolean;
}

export interface SheetsAppendRowPreview {
  rowId: string;
  values: string[];
  duplicateStatus: 'unique' | 'duplicate_skipped';
  duplicateReason?: string;
}

export interface SheetsDuplicateGroup {
  groupId: string;
  keySummary: string;
  matchColumns: string[];
  rowNumbers: number[];
  sampleRows: { rowNumber: number; values: string[] }[];
}

export interface SheetsDuplicateReport {
  totalRowsScanned: number;
  duplicateRowCount: number;
  groups: SheetsDuplicateGroup[];
}

export interface SheetsMissingCell {
  a1Notation: string;
  rowNumber: number;
  colIndex: number;
  columnHeader: string;
  rawValue: string;
  category: 'empty' | 'placeholder';
}

export interface SheetsMissingColumnSummary {
  columnHeader: string;
  colIndex: number;
  missingCount: number;
  totalCount: number;
  missingPct: number;
}

export interface SheetsMissingValueReport {
  totalRowsScanned: number;
  totalCellsChecked: number;
  totalMissingCount: number;
  missingCells: SheetsMissingCell[];
  byColumn: SheetsMissingColumnSummary[];
}

export interface SheetsColumnStat {
  columnHeader: string;
  colIndex: number;
  nonEmptyCount: number;
  missingCount: number;
  distinctCount: number;
  numericCount: number;
  sum?: number;
  average?: number;
  min?: number;
  max?: number;
  topValues?: { value: string; count: number }[];
}

export interface SheetsSummaryReport {
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTab: string;
  totalRows: number;
  totalColumns: number;
  columnStats: SheetsColumnStat[];
  groupBreakdown?: {
    groupColumn: string;
    groups: {
      groupValue: string;
      rowCount: number;
      metrics: Record<string, number>;
    }[];
  };
  narrative: string;
  summaryTabProposal?: {
    tabName: string;
    rows: (string | number)[][];
  };
}

export interface SheetsComparisonResult {
  leftLabel: string;
  rightLabel: string;
  keyColumns: string[];
  leftRowCount: number;
  rightRowCount: number;
  headerDiffs: {
    leftOnly: string[];
    rightOnly: string[];
    common: string[];
  };
  addedRows: { rowNumber: number; key: string; values: string[] }[];
  removedRows: { rowNumber: number; key: string; values: string[] }[];
  modifiedCells: {
    key: string;
    leftRowNumber: number;
    rightRowNumber: number;
    columnHeader: string;
    leftValue: string;
    rightValue: string;
  }[];
  unchangedRowCount: number;
}

export interface SheetsPreviewPlan {
  planId: string;
  planHash: string;
  operationType: SheetsOperationType;
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTab: string;
  cellChanges: SheetsPlannedCellChange[];
  appendedRows: SheetsAppendRowPreview[];
  calculationPreview?: {
    tabName: string;
    formulasPlanned: number;
  };
  summaryTabPreview?: {
    tabName: string;
    rows: (string | number)[][];
  };
  duplicateReport?: SheetsDuplicateReport;
  missingReport?: SheetsMissingValueReport;
  summaryReport?: SheetsSummaryReport;
  comparisonResult?: SheetsComparisonResult;
  skippedFormulaCount: number;
  skippedProtectedCount: number;
  skippedDuplicateCount: number;
  readyChangeCount: number;
  warnings: string[];
  summary: string;
  createdAtMs: number;
}

export interface SheetsApplyResult {
  applied: boolean;
  alreadyApplied?: boolean;
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTab: string;
  cellsModified: number;
  rowsAppended: number;
  summaryTabWritten?: string;
  skippedFormulas: number;
  skippedProtected: number;
  skippedDuplicates: number;
  idempotencyKey: string;
  auditLogId: string;
  summary: string;
}

export interface SheetsAuditLogEntry {
  id: string;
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
  createdAtMs: number;
}
