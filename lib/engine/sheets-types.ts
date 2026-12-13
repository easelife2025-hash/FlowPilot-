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

export type SheetsReportingPeriodMode =
  | 'today_vs_yesterday'
  | 'this_week_vs_last_week'
  | 'month_to_date_vs_prior'
  | 'custom_split'
  | 'all_rows';

export type SheetsReportDestinationType =
  | 'in_app'
  | 'sheets_tab'
  | 'drive_doc'
  | 'gmail_email';

export interface SheetsColumnRoleMapping {
  dateColumn?: string;
  dateColIndex?: number;
  revenueColumn?: string;
  revenueColIndex?: number;
  orderIdColumn?: string;
  orderIdColIndex?: number;
  quantityColumn?: string;
  quantityColIndex?: number;
  categoryColumn?: string;
  categoryColIndex?: number;
  extraNumericColumns: { header: string; colIndex: number }[];
  mappingMethod: 'ai_and_heuristic' | 'heuristic';
  reasoning?: string;
}

export interface SheetsStructureBaseline {
  workflowId: string;
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTab: string;
  headers: string[];
  normalizedHeaders: string[];
  criticalColumns: {
    dateColumn?: string;
    revenueColumn?: string;
    orderIdColumn?: string;
    categoryColumn?: string;
  };
  updatedAtMs: number;
}

export interface SheetsStructureChangeAlert {
  detected: boolean;
  pausedWorkflow: boolean;
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTab: string;
  expectedHeaders: string[];
  actualHeaders: string[];
  missingColumns: string[];
  addedColumns: string[];
  movedColumns: { column: string; expectedIndex: number; actualIndex: number }[];
  summary: string;
  detectedAtMs: number;
}

export interface SheetsDataValidationReport {
  totalRowsInspected: number;
  validDataRows: number;
  excludedRowCount: number;
  missingValueCount: number;
  invalidDateCount: number;
  invalidNumericCount: number;
  zeroOrNegativeMetricCount: number;
  excludedRowSamples: { rowNumber: number; reason: string }[];
  warnings: string[];
}

export interface SheetsCalculatedMetric {
  id: string;
  label: string;
  currentValue: number | null;
  previousValue: number | null;
  formattedCurrent: string;
  formattedPrevious: string;
  absoluteChange: number | null;
  percentChange: number | null;
  formulaDescription: string;
  sourceColumn?: string;
  sampleSizeCurrent: number;
  sampleSizePrevious: number;
}

export interface SheetsUnusualChange {
  severity: 'info' | 'warning' | 'alert';
  title: string;
  description: string;
  metricId?: string;
  percentChange?: number;
  rowNumbers?: number[];
}

export interface SheetsSavedDestinationResult {
  destination: SheetsReportDestinationType;
  status: 'saved' | 'skipped' | 'failed';
  targetLabel: string;
  resourceId?: string;
  webViewLink?: string;
  detail: string;
}

export interface SheetsAutomatedReport {
  reportId: string;
  generatedAtMs: number;
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTab: string;
  timeZone: string;
  comparisonPeriod: SheetsReportingPeriodMode;
  currentPeriodLabel: string;
  previousPeriodLabel: string;
  sourceDataRange: {
    headerRangeA1: string;
    fullRangeA1: string;
    rowsScanned: number;
    currentPeriodRows: number;
    previousPeriodRows: number;
  };
  columnMapping: SheetsColumnRoleMapping;
  validation: SheetsDataValidationReport;
  metrics: SheetsCalculatedMetric[];
  calculationsUsed: string[];
  groupBreakdown?: {
    groupColumn: string;
    groups: {
      groupValue: string;
      currentCount: number;
      previousCount: number;
      currentRevenue: number;
      previousRevenue: number;
      percentChange: number | null;
    }[];
  };
  unusualChanges: SheetsUnusualChange[];
  headline: string;
  narrative: string;
  markdownReport: string;
  savedDestinations: SheetsSavedDestinationResult[];
  notificationSent: boolean;
}

