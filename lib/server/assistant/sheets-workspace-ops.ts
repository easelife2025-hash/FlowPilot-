import type {
  AssistantRequirementCheck,
  AssistantResultItem,
  AssistantSheetsEnhancement,
} from '@/lib/assistant/types';
import { sanitizeExternalHttpsUrl } from '@/lib/assistant/types';
import { googleApiFetch } from '@/lib/server/engine/google-executor';

export interface SpreadsheetChartMeta {
  chartId: number;
  title: string;
  chartType: 'basic' | 'pie' | 'unknown';
  basicChartType?: string;
}

export interface SpreadsheetTabMeta {
  sheetId: number;
  title: string;
  rowCount: number;
  columnCount: number;
  charts: SpreadsheetChartMeta[];
}

export interface InspectedSpreadsheetMeta {
  spreadsheetId: string;
  title: string;
  tabs: SpreadsheetTabMeta[];
}

export interface DriveSpreadsheetCandidate {
  id: string;
  name: string;
  modifiedTime?: string;
  webViewLink?: string;
}

export type SheetsWorkspaceApiFetch = (params: {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
  body?: unknown;
  requiredScopes: string[];
}) => Promise<Response>;

const SHEETS_WRITE_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const DRIVE_META_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export function makeDefaultSheetsWorkspaceFetcher(
  uid: string
): SheetsWorkspaceApiFetch {
  return ({ url, method = 'GET', body, requiredScopes }) =>
    googleApiFetch({
      uid,
      serviceId: 'sheets',
      url,
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      requiredScopes,
    });
}

function currencyFormatPattern(currencyCode?: string): string {
  switch ((currencyCode || 'USD').toUpperCase()) {
    case 'INR':
      return '₹#,##0.00';
    case 'EUR':
      return '€#,##0.00';
    case 'GBP':
      return '£#,##0.00';
    case 'CAD':
      return 'CA$#,##0.00';
    case 'AUD':
      return 'A$#,##0.00';
    default:
      return '$#,##0.00';
  }
}

function scoreSpreadsheetMatch(candidateName: string, query: string): number {
  const nameLower = candidateName.toLowerCase();
  const qLower = query.toLowerCase().trim();
  if (!qLower) return 0;
  if (nameLower === qLower) return 100;
  if (nameLower.includes(qLower)) return 80;
  const tokens = qLower
    .split(/[^a-z0-9]+/)
    .filter(
      (t) =>
        t.length >= 2 &&
        ![
          'the',
          'my',
          'existing',
          'sheet',
          'spreadsheet',
          'google',
          'file',
          'drive',
          'and',
          'for',
        ].includes(t)
    );
  if (tokens.length === 0) return 0;
  let hits = 0;
  for (const token of tokens) {
    if (nameLower.includes(token)) hits += 1;
  }
  return Math.round((hits / tokens.length) * 60);
}

/**
 * Finds existing non-trashed Google Spreadsheets in Drive using exact matching,
 * fuzzy token matching, and recency fallback. Never creates a new file.
 */
export async function findExistingSpreadsheets(
  apiFetch: SheetsWorkspaceApiFetch,
  params: { targetName?: string; hintText?: string }
): Promise<DriveSpreadsheetCandidate[]> {
  const query = `mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
    query
  )}&orderBy=modifiedTime%20desc&pageSize=25&fields=files(id,name,modifiedTime,webViewLink)`;

  const res = await apiFetch({
    url,
    method: 'GET',
    requiredScopes: [DRIVE_META_SCOPE],
  });
  if (!res.ok) {
    throw new Error(`Could not list existing Google Sheets in Drive (HTTP ${res.status}).`);
  }
  const data = (await res.json().catch(() => ({}))) as {
    files?: DriveSpreadsheetCandidate[];
  };
  const files = Array.isArray(data.files) ? data.files.filter((f) => f?.id && f?.name) : [];
  if (files.length === 0) return [];

  const target = params.targetName?.trim() || '';
  const hint = params.hintText?.trim() || '';

  return [...files].sort((a, b) => {
    const scoreA =
      scoreSpreadsheetMatch(a.name, target) * 2 +
      scoreSpreadsheetMatch(a.name, hint);
    const scoreB =
      scoreSpreadsheetMatch(b.name, target) * 2 +
      scoreSpreadsheetMatch(b.name, hint);
    if (scoreA !== scoreB) return scoreB - scoreA;
    return (b.modifiedTime || '').localeCompare(a.modifiedTime || '');
  });
}

/**
 * Reads live spreadsheet metadata including every tab, grid dimensions, and
 * embedded charts (basic bar/column/line + pie/donut charts).
 */
export async function inspectSpreadsheetStructure(
  apiFetch: SheetsWorkspaceApiFetch,
  spreadsheetId: string
): Promise<InspectedSpreadsheetMeta> {
  const fields =
    'spreadsheetId,properties.title,sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)),charts(chartId,spec(title,basicChart.chartType,pieChart.legendPosition)))';
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
    spreadsheetId
  )}?fields=${encodeURIComponent(fields)}`;

  const res = await apiFetch({
    url,
    method: 'GET',
    requiredScopes: [SHEETS_WRITE_SCOPE],
  });
  if (!res.ok) {
    throw new Error(`Could not inspect Google Sheet "${spreadsheetId}" (HTTP ${res.status}).`);
  }
  const raw = (await res.json().catch(() => ({}))) as {
    spreadsheetId?: string;
    properties?: { title?: string };
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        gridProperties?: { rowCount?: number; columnCount?: number };
      };
      charts?: Array<{
        chartId?: number;
        spec?: {
          title?: string;
          basicChart?: { chartType?: string };
          pieChart?: Record<string, unknown>;
        };
      }>;
    }>;
  };

  const tabs: SpreadsheetTabMeta[] = (raw.sheets ?? []).map((s) => ({
    sheetId: s.properties?.sheetId ?? 0,
    title: s.properties?.title || 'Sheet1',
    rowCount: s.properties?.gridProperties?.rowCount ?? 0,
    columnCount: s.properties?.gridProperties?.columnCount ?? 0,
    charts: (s.charts ?? []).map((c) => {
      const hasPie = Boolean(c.spec?.pieChart);
      const hasBasic = Boolean(c.spec?.basicChart);
      return {
        chartId: c.chartId ?? 0,
        title: c.spec?.title || 'Untitled Chart',
        chartType: hasPie ? 'pie' : hasBasic ? 'basic' : 'unknown',
        basicChartType: c.spec?.basicChart?.chartType,
      };
    }),
  }));

  return {
    spreadsheetId: raw.spreadsheetId || spreadsheetId,
    title: raw.properties?.title || 'Google Sheet',
    tabs,
  };
}

function daysInMonth(year: number, month1Based: number): number {
  return new Date(year, month1Based, 0).getDate();
}

function formatDateForMonth(year: number, month1Based: number, day: number): string {
  const clampedDay = Math.max(1, Math.min(daysInMonth(year, month1Based), day));
  return `${year}-${String(month1Based).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

export interface GeneratedDataset {
  headers: string[];
  rows: (string | number)[][];
  categories: string[];
  categoryColIndex: number;
  amountColIndex: number;
  dateColIndex?: number;
  defaultTableTab: string;
  defaultSummaryTab: string;
  defaultSpreadsheetTitle: string;
  chartTitlePrefix: string;
  currencyCode: string;
  reportLabel: string;
}

export function generateSampleDataset(
  kind: NonNullable<AssistantSheetsEnhancement['sampleKind']> = 'expenses',
  requestedCount = 12,
  options?: {
    targetMonth?: number;
    targetYear?: number;
    monthLabel?: string;
    currencyCode?: string;
    customTitle?: string;
    customHeaders?: string[];
    customRows?: (string | number)[][];
    categoryColIndex?: number;
    amountColIndex?: number;
  }
): GeneratedDataset {
  const now = new Date();
  const y = options?.targetYear ?? now.getFullYear();
  const m = options?.targetMonth ?? now.getMonth() + 1;
  const periodLabel = options?.monthLabel || `${MONTH_NAMES[m - 1]} ${y}`;
  const currency = (options?.currencyCode || 'USD').toUpperCase();
  const count = Math.max(4, Math.min(30, Math.round(requestedCount || 12)));

  // Arbitrary custom dataset supplied by Gemini for ANY user topic
  if (
    kind === 'custom' &&
    options?.customHeaders &&
    options.customHeaders.length >= 2 &&
    options.customRows &&
    options.customRows.length >= 2
  ) {
    const headers = options.customHeaders;
    const rows = options.customRows.map((r) => [...r]);
    const categoryColIndex = Math.max(
      0,
      Math.min(headers.length - 1, options.categoryColIndex ?? 0)
    );
    const amountColIndex = Math.max(
      0,
      Math.min(headers.length - 1, options.amountColIndex ?? headers.length - 1)
    );
    const categories = Array.from(
      new Set(
        rows
          .map((r) => String(r[categoryColIndex] ?? '').trim())
          .filter(Boolean)
      )
    ).slice(0, 18);
    const title = options.customTitle?.trim() || `${periodLabel} Report`;
    return {
      headers,
      rows,
      categories,
      categoryColIndex,
      amountColIndex,
      defaultTableTab: 'Data',
      defaultSummaryTab: 'Overview',
      defaultSpreadsheetTitle: title,
      chartTitlePrefix: options.customTitle?.trim() || periodLabel,
      currencyCode: currency,
      reportLabel: title,
    };
  }

  if (kind === 'invoices') {
    const seed: Array<[string, string, string, string, number, string]> = [
      [formatDateForMonth(y, m, 2), 'INV-1001', 'Cloud Hosting', 'AWS Cloud Services', 420.0, 'Paid'],
      [formatDateForMonth(y, m, 4), 'INV-1002', 'Software', 'Notion Team Plan', 96.0, 'Paid'],
      [formatDateForMonth(y, m, 6), 'INV-1003', 'Marketing', 'Google Ads Campaign', 650.0, 'Pending'],
      [formatDateForMonth(y, m, 9), 'INV-1004', 'Office', 'Staples Supply Co.', 135.5, 'Paid'],
      [formatDateForMonth(y, m, 11), 'INV-1005', 'Software', 'Figma Organization', 180.0, 'Paid'],
      [formatDateForMonth(y, m, 13), 'INV-1006', 'Travel', 'Delta Air Lines', 512.4, 'Pending'],
      [formatDateForMonth(y, m, 15), 'INV-1007', 'Utilities', 'AT&T Fiber Business', 110.0, 'Paid'],
      [formatDateForMonth(y, m, 17), 'INV-1008', 'Marketing', 'LinkedIn Sponsored Post', 340.0, 'Paid'],
      [formatDateForMonth(y, m, 19), 'INV-1009', 'Cloud Hosting', 'Vercel Pro Plan', 60.0, 'Paid'],
      [formatDateForMonth(y, m, 21), 'INV-1010', 'Office', 'WeWork Meeting Room', 240.0, 'Pending'],
      [formatDateForMonth(y, m, 23), 'INV-1011', 'Travel', 'Uber Business', 88.25, 'Paid'],
      [formatDateForMonth(y, m, 25), 'INV-1012', 'Utilities', 'ConEd Electric', 165.0, 'Paid'],
    ];
    const rows = seed.slice(0, count).map((r) => [...r]);
    return {
      headers: ['Date', 'Invoice #', 'Category', 'Vendor', 'Amount', 'Status'],
      rows,
      categories: Array.from(new Set(rows.map((r) => String(r[2])))),
      categoryColIndex: 2,
      amountColIndex: 4,
      dateColIndex: 0,
      defaultTableTab: 'Invoices Data',
      defaultSummaryTab: 'Overview',
      defaultSpreadsheetTitle: options?.customTitle?.trim() || `${periodLabel} Invoices Report`,
      chartTitlePrefix: `${periodLabel} Invoices`,
      currencyCode: currency,
      reportLabel: `${periodLabel} Invoices Report`,
    };
  }

  if (kind === 'sales') {
    const seed: Array<[string, string, string, string, number, string]> = [
      [formatDateForMonth(y, m, 1), 'ORD-201', 'Subscriptions', 'Acme Corp', 1200, 'Completed'],
      [formatDateForMonth(y, m, 3), 'ORD-202', 'Consulting', 'Northstar LLC', 1850, 'Completed'],
      [formatDateForMonth(y, m, 5), 'ORD-203', 'Subscriptions', 'BrightPath Media', 640, 'Completed'],
      [formatDateForMonth(y, m, 8), 'ORD-204', 'Add-ons', 'Crestwood Studio', 420, 'Completed'],
      [formatDateForMonth(y, m, 10), 'ORD-205', 'Training', 'Peak Retail', 950, 'Completed'],
      [formatDateForMonth(y, m, 12), 'ORD-206', 'Consulting', 'Summit Labs', 2100, 'Pending'],
      [formatDateForMonth(y, m, 14), 'ORD-207', 'Subscriptions', 'Riverbend Co.', 780, 'Completed'],
      [formatDateForMonth(y, m, 16), 'ORD-208', 'Add-ons', 'BlueOak Tech', 510, 'Completed'],
      [formatDateForMonth(y, m, 18), 'ORD-209', 'Training', 'Harbor Health', 1100, 'Completed'],
      [formatDateForMonth(y, m, 20), 'ORD-210', 'Subscriptions', 'ClearView Foods', 890, 'Completed'],
      [formatDateForMonth(y, m, 22), 'ORD-211', 'Consulting', 'Maple Logistics', 1450, 'Completed'],
      [formatDateForMonth(y, m, 24), 'ORD-212', 'Add-ons', 'Kestrel Design', 360, 'Completed'],
    ];
    const rows = seed.slice(0, count).map((r) => [...r]);
    return {
      headers: ['Date', 'Order ID', 'Category', 'Customer', 'Amount', 'Status'],
      rows,
      categories: Array.from(new Set(rows.map((r) => String(r[2])))),
      categoryColIndex: 2,
      amountColIndex: 4,
      dateColIndex: 0,
      defaultTableTab: 'Sales Data',
      defaultSummaryTab: 'Overview',
      defaultSpreadsheetTitle: options?.customTitle?.trim() || `${periodLabel} Sales Report`,
      chartTitlePrefix: `${periodLabel} Sales`,
      currencyCode: currency,
      reportLabel: `${periodLabel} Sales Report`,
    };
  }

  if (kind === 'budget') {
    const seed: Array<[string, string, string, number, number, string]> = [
      [formatDateForMonth(y, m, 1), 'Housing', 'Monthly Rent', 1600, 1600, 'On Budget'],
      [formatDateForMonth(y, m, 3), 'Groceries', 'Supermarket & Pantry', 550, 512.4, 'Under Budget'],
      [formatDateForMonth(y, m, 6), 'Utilities', 'Electric & Water', 190, 214.6, 'Over Budget'],
      [formatDateForMonth(y, m, 9), 'Transportation', 'Fuel & Transit Pass', 240, 198.5, 'Under Budget'],
      [formatDateForMonth(y, m, 12), 'Dining Out', 'Restaurants & Coffee', 280, 326.0, 'Over Budget'],
      [formatDateForMonth(y, m, 15), 'Software & Apps', 'Cloud & Subscriptions', 120, 118.0, 'On Budget'],
      [formatDateForMonth(y, m, 18), 'Healthcare', 'Insurance & Pharmacy', 300, 265.0, 'Under Budget'],
      [formatDateForMonth(y, m, 22), 'Entertainment', 'Events & Streaming', 150, 134.5, 'Under Budget'],
      [formatDateForMonth(y, m, 25), 'Savings', 'Emergency Fund Transfer', 700, 700, 'On Budget'],
      [formatDateForMonth(y, m, 27), 'Household', 'Supplies & Maintenance', 180, 149.25, 'Under Budget'],
    ];
    const rows = seed.slice(0, count).map((r) => [...r]);
    return {
      headers: ['Date', 'Category', 'Budget Item', 'Planned', 'Actual', 'Status'],
      rows,
      categories: Array.from(new Set(rows.map((r) => String(r[1])))),
      categoryColIndex: 1,
      amountColIndex: 4,
      dateColIndex: 0,
      defaultTableTab: 'Budget Data',
      defaultSummaryTab: 'Overview',
      defaultSpreadsheetTitle: options?.customTitle?.trim() || `${periodLabel} Budget Report`,
      chartTitlePrefix: `${periodLabel} Budget`,
      currencyCode: currency,
      reportLabel: `${periodLabel} Budget Report`,
    };
  }

  // Default: realistic categorized expense dataset strictly matching target month & year
  const expensesSeed: Array<[string, string, string, string, number, string, string, string]> = [
    [formatDateForMonth(y, m, 2), 'Travel', 'Delta Air Lines', 'Client site round-trip flight', 485.0, currency, 'Corporate Card', 'Approved'],
    [formatDateForMonth(y, m, 4), 'Software', 'Google Workspace', 'Team cloud productivity suite', 144.0, currency, 'Auto-Pay', 'Approved'],
    [formatDateForMonth(y, m, 6), 'Meals & Dining', 'Sweetgreen', 'Team sprint planning lunch', 118.5, currency, 'Corporate Card', 'Approved'],
    [formatDateForMonth(y, m, 8), 'Office Supplies', 'Staples', 'Printer toner, paper & notebooks', 92.75, currency, 'Corporate Card', 'Approved'],
    [formatDateForMonth(y, m, 10), 'Utilities', 'Comcast Business', 'Office high-speed internet', 129.0, currency, 'Bank ACH', 'Paid'],
    [formatDateForMonth(y, m, 12), 'Software', 'Figma', 'Product design licenses (3 seats)', 135.0, currency, 'Auto-Pay', 'Approved'],
    [formatDateForMonth(y, m, 14), 'Travel', 'Marriott Hotel', 'Conference overnight stay', 312.0, currency, 'Corporate Card', 'Pending'],
    [formatDateForMonth(y, m, 16), 'Meals & Dining', 'Blue Bottle Coffee', 'Client discovery meeting coffee', 46.8, currency, 'Corporate Card', 'Approved'],
    [formatDateForMonth(y, m, 18), 'Office Supplies', 'Amazon Business', 'USB-C hubs & desk stands', 164.2, currency, 'Corporate Card', 'Approved'],
    [formatDateForMonth(y, m, 20), 'Software', 'Slack Technologies', 'Team messaging subscription', 87.5, currency, 'Auto-Pay', 'Approved'],
    [formatDateForMonth(y, m, 22), 'Utilities', 'City Power & Light', 'Monthly electricity bill', 214.6, currency, 'Bank ACH', 'Paid'],
    [formatDateForMonth(y, m, 24), 'Travel', 'Uber Business', 'Airport transfers', 74.4, currency, 'Corporate Card', 'Approved'],
    [formatDateForMonth(y, m, 25), 'Marketing', 'Meta Ads', 'Product launch promotion', 320.0, currency, 'Corporate Card', 'Approved'],
    [formatDateForMonth(y, m, 27), 'Office Supplies', 'IKEA Business', 'Ergonomic chair cushion', 59.0, currency, 'Corporate Card', 'Approved'],
    [formatDateForMonth(y, m, 28), 'Meals & Dining', 'Panera Catering', 'Monthly all-hands breakfast', 195.0, currency, 'Corporate Card', 'Pending'],
  ];

  const rows = expensesSeed.slice(0, count).map((r) => [...r]);
  return {
    headers: ['Date', 'Category', 'Merchant', 'Description', 'Amount', 'Currency', 'Payment Method', 'Status'],
    rows,
    categories: Array.from(new Set(rows.map((r) => String(r[1])))),
    categoryColIndex: 1,
    amountColIndex: 4,
    dateColIndex: 0,
    defaultTableTab: 'Expenses Data',
    defaultSummaryTab: 'Overview',
    defaultSpreadsheetTitle: options?.customTitle?.trim() || `${periodLabel} Expense Report`,
    chartTitlePrefix: `${periodLabel} Expenses`,
    currencyCode: currency,
    reportLabel: `${periodLabel} Expense Report`,
  };
}

function colIndexToLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function quoteSheetTab(tab: string): string {
  return `'${tab.replace(/'/g, "''")}'`;
}

function rgb(hex: string): { red: number; green: number; blue: number } {
  const clean = hex.replace('#', '');
  return {
    red: Number.parseInt(clean.slice(0, 2), 16) / 255,
    green: Number.parseInt(clean.slice(2, 4), 16) / 255,
    blue: Number.parseInt(clean.slice(4, 6), 16) / 255,
  };
}

export interface ExecuteSheetsEnhancementResult {
  status: 'completed' | 'failed';
  spreadsheetId?: string;
  spreadsheetTitle?: string;
  spreadsheetUrl?: string;
  usedExisting: boolean;
  tableTab?: string;
  summaryTab?: string;
  dataRowsWritten: number;
  summaryRowsWritten: number;
  preservedTabs: string[];
  chartsCreated: SpreadsheetChartMeta[];
  verifiedCharts: SpreadsheetChartMeta[];
  verifiedTableRowCount: number;
  verifiedSummaryRowCount: number;
  checks: AssistantRequirementCheck[];
  results: AssistantResultItem[];
  detail: string;
  recoveryHint?: string;
}

/**
 * Builds a complete, styled, mobile-friendly Google Sheet with:
 * - Tab 1 (`Overview`) when creating new: Title banner, KPI cards, formula-linked
 *   Category Summary Table, AND native embedded Graph + Pie/Donut Chart stacked
 *   cleanly at Column A (immediately visible on mobile & desktop!).
 * - Tab 2 (`Expenses Data` / `{Kind} Data`): Styled records table matching the
 *   requested month/year/topic/currency, auto-fitted column widths, frozen header,
 *   currency formatting, basic filter, and Total row.
 * - When updating an EXISTING spreadsheet: inspects it first (never creates a
 *   duplicate!), preserves ALL pre-existing tabs/data, adds dedicated tabs only if
 *   missing, and returns a `#gid={summarySheetId}` deep-link straight to the charts.
 */
export async function executeSheetsEnhancement(params: {
  apiFetch: SheetsWorkspaceApiFetch;
  enhancement: AssistantSheetsEnhancement;
  userMessage: string;
  onStage?: (stage: {
    stageKey: string;
    label: string;
    detail?: string;
    status: 'in_progress' | 'completed' | 'failed' | 'skipped';
  }) => Promise<void> | void;
}): Promise<ExecuteSheetsEnhancementResult> {
  const { apiFetch, enhancement, userMessage, onStage } = params;
  const dataset = generateSampleDataset(
    enhancement.sampleKind || 'expenses',
    enhancement.sampleRowCount || 12,
    {
      targetMonth: enhancement.targetMonth,
      targetYear: enhancement.targetYear,
      monthLabel: enhancement.monthLabel,
      currencyCode: enhancement.currencyCode,
      customTitle: enhancement.customTitle,
      customHeaders: enhancement.customHeaders,
      customRows: enhancement.sampleRows,
      categoryColIndex: enhancement.categoryColIndex,
      amountColIndex: enhancement.amountColIndex,
    }
  );
  const currencyFmt = currencyFormatPattern(dataset.currencyCode);
  const needsCharts = Boolean(
    enhancement.includeBarOrColumnChart || enhancement.includePieChart
  );

  // 1. Locate existing spreadsheet ONLY when user asked to update an existing one
  let spreadsheetId = '';
  let spreadsheetTitle = '';
  let usedExisting = false;
  let preExistingMeta: InspectedSpreadsheetMeta | null = null;
  let candidates: DriveSpreadsheetCandidate[] = [];

  if (enhancement.preferExisting || enhancement.requireExisting) {
    await onStage?.({
      stageKey: 'sheets_find_existing',
      label: 'Finding existing spreadsheet in Drive',
      detail: enhancement.targetSpreadsheetName
        ? `Searching for "${enhancement.targetSpreadsheetName}"`
        : 'Scanning recent Google Spreadsheets',
      status: 'in_progress',
    });
    candidates = await findExistingSpreadsheets(apiFetch, {
      targetName: enhancement.targetSpreadsheetName,
      hintText: userMessage,
    });
    await onStage?.({
      stageKey: 'sheets_find_existing',
      label: 'Finding existing spreadsheet in Drive',
      detail: candidates.length > 0
        ? `Found "${candidates[0].name}"`
        : 'No matching spreadsheet found in Drive.',
      status: candidates.length > 0 ? 'completed' : 'skipped',
    });
  }

  if (candidates.length > 0 && (enhancement.preferExisting || enhancement.requireExisting)) {
    spreadsheetId = candidates[0].id;
    spreadsheetTitle = candidates[0].name;
    usedExisting = true;
    await onStage?.({
      stageKey: 'sheets_inspect',
      label: 'Inspecting existing spreadsheet structure',
      detail: `Reading tabs and existing charts in "${spreadsheetTitle}"`,
      status: 'in_progress',
    });
    preExistingMeta = await inspectSpreadsheetStructure(apiFetch, spreadsheetId);
    spreadsheetTitle = preExistingMeta.title;
    await onStage?.({
      stageKey: 'sheets_inspect',
      label: 'Inspecting existing spreadsheet structure',
      detail: `Found ${preExistingMeta.tabs.length} existing tab(s).`,
      status: 'completed',
    });
  } else if (enhancement.requireExisting && candidates.length === 0) {
    return {
      status: 'failed',
      usedExisting: false,
      dataRowsWritten: 0,
      summaryRowsWritten: 0,
      preservedTabs: [],
      chartsCreated: [],
      verifiedCharts: [],
      verifiedTableRowCount: 0,
      verifiedSummaryRowCount: 0,
      checks: [
        {
          id: 'existing_spreadsheet',
          requirement: 'Update existing spreadsheet in Google Sheets / Drive',
          status: 'incomplete',
          evidence: 'No existing Google Spreadsheet was found in your Drive account.',
        },
      ],
      results: [],
      detail:
        'I searched Google Drive for an existing spreadsheet to update, but none were found. I did not create a new file because you asked to update an existing one.',
      recoveryHint:
        'Check that Google Drive metadata access is enabled in Connections, or tell me to create a new spreadsheet instead.',
    };
  } else {
    // Create brand new spreadsheet with `Overview` FIRST (index: 0) when charts
    // are requested, so Google Sheets mobile & desktop immediately open on the
    // summary table + bar/column graph + pie chart!
    const desiredTitle =
      enhancement.targetSpreadsheetName?.trim() ||
      enhancement.customTitle?.trim() ||
      dataset.defaultSpreadsheetTitle;
    const summaryTabInitial = enhancement.summaryTabName?.trim() || dataset.defaultSummaryTab;
    const tableTabInitial = enhancement.tableTabName?.trim() || dataset.defaultTableTab;

    const initialSheets = needsCharts
      ? [
          {
            properties: {
              title: summaryTabInitial,
              index: 0,
              gridProperties: { rowCount: 80, columnCount: 10 },
            },
          },
          {
            properties: {
              title: tableTabInitial,
              index: 1,
              gridProperties: { rowCount: 200, columnCount: Math.max(10, dataset.headers.length + 2) },
            },
          },
        ]
      : [
          {
            properties: {
              title: tableTabInitial,
              index: 0,
              gridProperties: { rowCount: 200, columnCount: Math.max(10, dataset.headers.length + 2) },
            },
          },
        ];

    await onStage?.({
      stageKey: 'sheets_create',
      label: 'Creating Google Sheet',
      detail: `Creating "${desiredTitle}" with ${needsCharts ? `"${summaryTabInitial}" tab first` : `"${tableTabInitial}"`}.`,
      status: 'in_progress',
    });
    const createRes = await apiFetch({
      url: 'https://sheets.googleapis.com/v4/spreadsheets',
      method: 'POST',
      body: {
        properties: { title: desiredTitle },
        sheets: initialSheets,
      },
      requiredScopes: [SHEETS_WRITE_SCOPE],
    });
    if (!createRes.ok) {
      throw new Error(`Google Sheets failed to create "${desiredTitle}" (HTTP ${createRes.status}).`);
    }
    const created = (await createRes.json().catch(() => ({}))) as {
      spreadsheetId?: string;
      properties?: { title?: string };
    };
    if (!created.spreadsheetId) {
      throw new Error('Google Sheets API did not return a spreadsheetId.');
    }
    spreadsheetId = created.spreadsheetId;
    spreadsheetTitle = created.properties?.title || desiredTitle;
    usedExisting = false;
    preExistingMeta = await inspectSpreadsheetStructure(apiFetch, spreadsheetId);
    await onStage?.({
      stageKey: 'sheets_create',
      label: 'Creating Google Sheet',
      detail: `Created "${spreadsheetTitle}".`,
      status: 'completed',
    });
  }

  const preservedTabs = preExistingMeta.tabs.map((t) => t.title);
  const existingTitles = [...preservedTabs];

  const tableTab = enhancement.tableTabName?.trim() || dataset.defaultTableTab;
  const baseSummaryName = usedExisting
    ? enhancement.summaryTabName?.trim() ||
      (dataset.defaultTableTab.startsWith('Expenses')
        ? 'Expense Summary'
        : `${dataset.defaultTableTab.replace(/\s+Data$/i, '')} Summary`)
    : enhancement.summaryTabName?.trim() || dataset.defaultSummaryTab;
  let summaryTab = needsCharts ? baseSummaryName : '';
  if (
    usedExisting &&
    summaryTab &&
    preservedTabs.some((t) => t.toLowerCase() === summaryTab.toLowerCase())
  ) {
    let suffix = 2;
    while (
      preservedTabs.some(
        (t) => t.toLowerCase() === `${baseSummaryName} ${suffix}`.toLowerCase()
      )
    ) {
      suffix += 1;
    }
    summaryTab = `${baseSummaryName} ${suffix}`;
  }

  const tabsToAdd: Array<{ addSheet: { properties: { title: string } } }> = [];
  if (!existingTitles.some((t) => t.toLowerCase() === tableTab.toLowerCase())) {
    tabsToAdd.push({ addSheet: { properties: { title: tableTab } } });
    existingTitles.push(tableTab);
  }
  if (
    summaryTab &&
    !existingTitles.some((t) => t.toLowerCase() === summaryTab.toLowerCase())
  ) {
    tabsToAdd.push({ addSheet: { properties: { title: summaryTab } } });
    existingTitles.push(summaryTab);
  }

  if (tabsToAdd.length > 0) {
    const addRes = await apiFetch({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      method: 'POST',
      body: { requests: tabsToAdd },
      requiredScopes: [SHEETS_WRITE_SCOPE],
    });
    if (!addRes.ok) {
      throw new Error(`Could not add dedicated tabs to "${spreadsheetTitle}" (HTTP ${addRes.status}).`);
    }
  }

  // Refresh live sheetIds so formatting & chart anchors target exact tab integers
  const refreshedMeta = await inspectSpreadsheetStructure(apiFetch, spreadsheetId);
  const tableTabMeta = refreshedMeta.tabs.find(
    (t) => t.title.toLowerCase() === tableTab.toLowerCase()
  );
  const summaryTabMeta = summaryTab
    ? refreshedMeta.tabs.find((t) => t.title.toLowerCase() === summaryTab.toLowerCase())
    : undefined;

  // 2. Write headers + sample records into tableTab (preserve existing rows when updating)
  let existingTableRows: string[][] = [];
  const readTableRes = await apiFetch({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId
    )}/values/${encodeURIComponent(`${quoteSheetTab(tableTab)}!A1:Z500`)}`,
    method: 'GET',
    requiredScopes: [SHEETS_WRITE_SCOPE],
  });
  if (readTableRes.ok) {
    const tableJson = (await readTableRes.json().catch(() => ({}))) as {
      values?: string[][];
    };
    existingTableRows = Array.isArray(tableJson.values) ? tableJson.values : [];
  }

  const rowsToAppend: (string | number)[][] = [];
  const startedEmpty = existingTableRows.length === 0;
  if (startedEmpty) {
    rowsToAppend.push(dataset.headers);
  }
  const dataRows = dataset.rows;
  for (const r of dataRows) {
    rowsToAppend.push(r);
  }

  const amtColLetter = colIndexToLetter(dataset.amountColIndex);
  const lastDataRowNumber = existingTableRows.length + rowsToAppend.length;
  const shouldWriteTableTotal = startedEmpty;
  if (shouldWriteTableTotal) {
    const totalRow: (string | number)[] = dataset.headers.map((_, idx) => {
      if (idx === 0) return 'Total';
      if (idx === dataset.amountColIndex) {
        return `=SUM(${amtColLetter}2:${amtColLetter}${lastDataRowNumber})`;
      }
      return '';
    });
    rowsToAppend.push(totalRow);
  }

  const appendRes = await apiFetch({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId
    )}/values/${encodeURIComponent(
      `${quoteSheetTab(tableTab)}!A1`
    )}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    method: 'POST',
    body: { values: rowsToAppend },
    requiredScopes: [SHEETS_WRITE_SCOPE],
  });
  if (!appendRes.ok) {
    throw new Error(`Could not write records into "${tableTab}" (HTTP ${appendRes.status}).`);
  }
  const dataRowsWritten = dataRows.length;

  // 3. Build polished Overview / Summary tab: Banner + KPI row + Category Summary Table
  const SUMMARY_HEADER_ROW_1 = 6; // Row 6 (0-based index 5)
  const SUMMARY_FIRST_DATA_ROW_1 = SUMMARY_HEADER_ROW_1 + 1; // Row 7
  const SUMMARY_LAST_DATA_ROW_1 = SUMMARY_HEADER_ROW_1 + dataset.categories.length;
  const SUMMARY_TOTAL_ROW_1 = SUMMARY_LAST_DATA_ROW_1 + 1;

  let summaryRowsWritten = 0;
  if (summaryTab) {
    const catCol = colIndexToLetter(dataset.categoryColIndex);
    const qTable = quoteSheetTab(tableTab);

    const summaryValues: (string | number)[][] = [
      // Row 1: Report Title Banner
      [dataset.reportLabel, '', '', ''],
      // Row 2: Subtitle
      [`Live category summary, ${enhancement.includeBarOrColumnChart && enhancement.includePieChart ? 'graph & pie chart' : 'chart'} linked directly to "${tableTab}"`, '', '', ''],
      // Row 3: KPI Labels
      ['Total Amount', 'Records', 'Average Entry', 'Top Category'],
      // Row 4: KPI Values (live formulas!)
      [
        `=SUM(B${SUMMARY_FIRST_DATA_ROW_1}:B${SUMMARY_LAST_DATA_ROW_1})`,
        `=SUM(C${SUMMARY_FIRST_DATA_ROW_1}:C${SUMMARY_LAST_DATA_ROW_1})`,
        `=IF(B4>0, A4/B4, 0)`,
        `=INDEX(A${SUMMARY_FIRST_DATA_ROW_1}:A${SUMMARY_LAST_DATA_ROW_1}, MATCH(MAX(B${SUMMARY_FIRST_DATA_ROW_1}:B${SUMMARY_LAST_DATA_ROW_1}), B${SUMMARY_FIRST_DATA_ROW_1}:B${SUMMARY_LAST_DATA_ROW_1}, 0))`,
      ],
      // Row 5: Spacer
      ['', '', '', ''],
      // Row 6: Summary Table Header
      ['Category', 'Total Amount', 'Count', '% of Total'],
      // Rows 7..6+N: Category Formulas
      ...dataset.categories.map((cat, idx) => {
        const rNum = SUMMARY_FIRST_DATA_ROW_1 + idx;
        return [
          cat,
          `=SUMIF(${qTable}!$${catCol}$2:$${catCol}$${lastDataRowNumber}, A${rNum}, ${qTable}!$${amtColLetter}$2:$${amtColLetter}$${lastDataRowNumber})`,
          `=COUNTIF(${qTable}!$${catCol}$2:$${catCol}$${lastDataRowNumber}, A${rNum})`,
          `=IF($B$${SUMMARY_TOTAL_ROW_1}>0, B${rNum}/$B$${SUMMARY_TOTAL_ROW_1}, 0)`,
        ];
      }),
      // Total Row
      [
        'Total',
        `=SUM(B${SUMMARY_FIRST_DATA_ROW_1}:B${SUMMARY_LAST_DATA_ROW_1})`,
        `=SUM(C${SUMMARY_FIRST_DATA_ROW_1}:C${SUMMARY_LAST_DATA_ROW_1})`,
        `=IF(B${SUMMARY_TOTAL_ROW_1}>0, SUM(D${SUMMARY_FIRST_DATA_ROW_1}:D${SUMMARY_LAST_DATA_ROW_1}), 0)`,
      ],
    ];

    const writeSummaryRes = await apiFetch({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${encodeURIComponent(
        `${quoteSheetTab(summaryTab)}!A1:D${summaryValues.length}`
      )}?valueInputOption=USER_ENTERED`,
      method: 'PUT',
      body: { values: summaryValues },
      requiredScopes: [SHEETS_WRITE_SCOPE],
    });
    if (!writeSummaryRes.ok) {
      throw new Error(`Could not write summary table into "${summaryTab}" (HTTP ${writeSummaryRes.status}).`);
    }
    summaryRowsWritten = dataset.categories.length;
  }

  // 4. Create native Google Sheets embedded Column/Bar/Line Graph and Pie/Donut Chart
  // Positioned cleanly at Column A (columnIndex: 0) stacked vertically so BOTH mobile
  // and desktop Google Sheets users immediately see the charts without scrolling sideways!
  const chartRequests: Record<string, unknown>[] = [];
  const summarySheetId = summaryTabMeta?.sheetId;
  const basicChartType = enhancement.chartTypePreference || 'COLUMN';
  const expectedBarTitle = `${dataset.chartTitlePrefix} by Category (${basicChartType === 'LINE' ? 'Line Chart' : basicChartType === 'BAR' ? 'Bar Chart' : 'Bar Graph'})`;
  const expectedPieTitle = `${dataset.chartTitlePrefix} Distribution (${enhancement.isDonut ? 'Donut Chart' : 'Pie Chart'})`;

  const headerRowIdx0 = SUMMARY_HEADER_ROW_1 - 1; // 0-based row 6 -> 5
  const firstDataRowIdx0 = SUMMARY_FIRST_DATA_ROW_1 - 1; // 0-based row 7 -> 6
  const endDataRowIdx0 = SUMMARY_LAST_DATA_ROW_1; // exclusive 0-based

  const firstChartAnchorRow0 = SUMMARY_TOTAL_ROW_1 + 1; // clean 1-row gap below Total
  const secondChartAnchorRow0 = firstChartAnchorRow0 + 19; // clean vertical stack (~380px)

  if (summarySheetId !== undefined && dataset.categories.length > 0) {
    if (enhancement.includeBarOrColumnChart) {
      chartRequests.push({
        addChart: {
          chart: {
            spec: {
              title: expectedBarTitle,
              basicChart: {
                chartType: basicChartType,
                legendPosition: 'NO_LEGEND',
                axis: [
                  {
                    position: basicChartType === 'BAR' ? 'LEFT_AXIS' : 'BOTTOM_AXIS',
                    title: 'Category',
                  },
                  {
                    position: basicChartType === 'BAR' ? 'BOTTOM_AXIS' : 'LEFT_AXIS',
                    title: `Amount (${dataset.currencyCode})`,
                  },
                ],
                domains: [
                  {
                    domain: {
                      sourceRange: {
                        sources: [
                          {
                            sheetId: summarySheetId,
                            startRowIndex: headerRowIdx0,
                            endRowIndex: endDataRowIdx0,
                            startColumnIndex: 0,
                            endColumnIndex: 1,
                          },
                        ],
                      },
                    },
                  },
                ],
                series: [
                  {
                    series: {
                      sourceRange: {
                        sources: [
                          {
                            sheetId: summarySheetId,
                            startRowIndex: headerRowIdx0,
                            endRowIndex: endDataRowIdx0,
                            startColumnIndex: 1,
                            endColumnIndex: 2,
                          },
                        ],
                      },
                    },
                    targetAxis: basicChartType === 'BAR' ? 'BOTTOM_AXIS' : 'LEFT_AXIS',
                    dataLabel: {
                      type: 'DATA',
                      placement: 'OUTSIDE_END',
                    },
                  },
                ],
                headerCount: 1,
              },
            },
            position: {
              overlayPosition: {
                anchorCell: {
                  sheetId: summarySheetId,
                  rowIndex: firstChartAnchorRow0,
                  columnIndex: 0,
                },
                offsetXPixels: 4,
                offsetYPixels: 8,
                widthPixels: 640,
                heightPixels: 340,
              },
            },
          },
        },
      });
    }

    if (enhancement.includePieChart) {
      chartRequests.push({
        addChart: {
          chart: {
            spec: {
              title: expectedPieTitle,
              pieChart: {
                legendPosition: 'LABELED_LEGEND',
                // Pure category + numeric total rows (no header row mixed in) so
                // Google Sheets web & mobile always render clean pie slices!
                domain: {
                  sourceRange: {
                    sources: [
                      {
                        sheetId: summarySheetId,
                        startRowIndex: firstDataRowIdx0,
                        endRowIndex: endDataRowIdx0,
                        startColumnIndex: 0,
                        endColumnIndex: 1,
                      },
                    ],
                  },
                },
                series: {
                  sourceRange: {
                    sources: [
                      {
                        sheetId: summarySheetId,
                        startRowIndex: firstDataRowIdx0,
                        endRowIndex: endDataRowIdx0,
                        startColumnIndex: 1,
                        endColumnIndex: 2,
                      },
                    ],
                  },
                },
                pieHole: enhancement.isDonut ? 0.45 : 0,
                threeDimensional: false,
              },
            },
            position: {
              overlayPosition: {
                anchorCell: {
                  sheetId: summarySheetId,
                  rowIndex: enhancement.includeBarOrColumnChart
                    ? secondChartAnchorRow0
                    : firstChartAnchorRow0,
                  columnIndex: 0,
                },
                offsetXPixels: 4,
                offsetYPixels: 8,
                widthPixels: 640,
                heightPixels: 360,
              },
            },
          },
        },
      });
    }
  }

  const chartsCreated: SpreadsheetChartMeta[] = [];
  if (chartRequests.length > 0) {
    await onStage?.({
      stageKey: 'sheets_add_charts',
      label: 'Creating native charts',
      detail: `Adding ${chartRequests.length} chart(s) to "${summaryTab}".`,
      status: 'in_progress',
    });
    const chartRes = await apiFetch({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      method: 'POST',
      body: { requests: chartRequests },
      requiredScopes: [SHEETS_WRITE_SCOPE],
    });
    if (!chartRes.ok) {
      const errText = await chartRes.text().catch(() => '');
      throw new Error(
        `Could not add charts to "${spreadsheetTitle}" (HTTP ${chartRes.status}${errText ? `: ${errText.slice(0, 140)}` : ''}).`
      );
    }
    const chartJson = (await chartRes.json().catch(() => ({}))) as {
      replies?: Array<{
        addChart?: {
          chart?: {
            chartId?: number;
            spec?: {
              title?: string;
              basicChart?: { chartType?: string };
              pieChart?: Record<string, unknown>;
            };
          };
        };
      }>;
    };
    for (const reply of chartJson.replies ?? []) {
      const ch = reply.addChart?.chart;
      if (ch?.chartId !== undefined) {
        chartsCreated.push({
          chartId: ch.chartId,
          title: ch.spec?.title || 'Chart',
          chartType: ch.spec?.pieChart
            ? 'pie'
            : ch.spec?.basicChart
              ? 'basic'
              : 'unknown',
          basicChartType: ch.spec?.basicChart?.chartType,
        });
      }
    }
  }

  // 4b. Apply clean visual styling (non-fatal if Sheets rejects a cosmetic rule)
  const styleRequests: Record<string, unknown>[] = [];
  const charcoal = rgb('#1C1917');
  const white = rgb('#FFFFFF');
  const warmSubtle = rgb('#FAF9F6');
  const warmSand = rgb('#F3EFEA');
  const terracotta = rgb('#C2481B');
  const mutedText = rgb('#57534E');
  const borderColor = rgb('#E6E3DC');

  if (tableTabMeta?.sheetId !== undefined && startedEmpty) {
    const tId = tableTabMeta.sheetId;
    const numCols = dataset.headers.length;
    // Header style
    styleRequests.push({
      repeatCell: {
        range: { sheetId: tId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: numCols },
        cell: {
          userEnteredFormat: {
            backgroundColor: charcoal,
            textFormat: { foregroundColor: white, bold: true, fontSize: 10 },
            verticalAlignment: 'MIDDLE',
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat,verticalAlignment)',
      },
    });
    // Freeze row 1 + add basic filter
    styleRequests.push({
      updateSheetProperties: {
        properties: { sheetId: tId, gridProperties: { frozenRowCount: 1 } },
        fields: 'gridProperties.frozenRowCount',
      },
    });
    styleRequests.push({
      setBasicFilter: {
        filter: {
          range: {
            sheetId: tId,
            startRowIndex: 0,
            endRowIndex: lastDataRowNumber,
            startColumnIndex: 0,
            endColumnIndex: numCols,
          },
        },
      },
    });
    // Currency format on Amount column
    styleRequests.push({
      repeatCell: {
        range: {
          sheetId: tId,
          startRowIndex: 1,
          endRowIndex: lastDataRowNumber + 1,
          startColumnIndex: dataset.amountColIndex,
          endColumnIndex: dataset.amountColIndex + 1,
        },
        cell: {
          userEnteredFormat: {
            numberFormat: { type: 'CURRENCY', pattern: currencyFmt },
          },
        },
        fields: 'userEnteredFormat.numberFormat',
      },
    });
    // Total row style
    if (shouldWriteTableTotal) {
      styleRequests.push({
        repeatCell: {
          range: {
            sheetId: tId,
            startRowIndex: lastDataRowNumber,
            endRowIndex: lastDataRowNumber + 1,
            startColumnIndex: 0,
            endColumnIndex: numCols,
          },
          cell: {
            userEnteredFormat: {
              backgroundColor: warmSand,
              textFormat: { bold: true },
            },
          },
          fields: 'userEnteredFormat(backgroundColor,textFormat)',
        },
      });
    }
    // Generous column widths so headers/values never truncate like "Payment Methoc"
    dataset.headers.forEach((h, colIdx) => {
      const lower = h.toLowerCase();
      const px = lower.includes('description')
        ? 240
        : lower.includes('merchant') || lower.includes('vendor') || lower.includes('method') || lower.includes('item')
          ? 170
          : lower.includes('category') || lower.includes('customer')
            ? 150
            : lower.includes('amount') || lower.includes('date') || lower.includes('status')
              ? 125
              : Math.max(115, h.length * 10 + 32);
      styleRequests.push({
        updateDimensionProperties: {
          range: { sheetId: tId, dimension: 'COLUMNS', startIndex: colIdx, endIndex: colIdx + 1 },
          properties: { pixelSize: px },
          fields: 'pixelSize',
        },
      });
    });
  }

  if (summarySheetId !== undefined) {
    // Merge title & subtitle banners across A..D
    styleRequests.push({
      mergeCells: {
        range: { sheetId: summarySheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 4 },
        mergeType: 'MERGE_ALL',
      },
    });
    styleRequests.push({
      mergeCells: {
        range: { sheetId: summarySheetId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 4 },
        mergeType: 'MERGE_ALL',
      },
    });
    // Title styling
    styleRequests.push({
      repeatCell: {
        range: { sheetId: summarySheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 4 },
        cell: {
          userEnteredFormat: {
            textFormat: { bold: true, fontSize: 15, foregroundColor: charcoal },
            verticalAlignment: 'MIDDLE',
          },
        },
        fields: 'userEnteredFormat(textFormat,verticalAlignment)',
      },
    });
    // Subtitle styling
    styleRequests.push({
      repeatCell: {
        range: { sheetId: summarySheetId, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 4 },
        cell: {
          userEnteredFormat: {
            textFormat: { fontSize: 9, foregroundColor: mutedText },
          },
        },
        fields: 'userEnteredFormat.textFormat',
      },
    });
    // KPI label & value cards
    styleRequests.push({
      repeatCell: {
        range: { sheetId: summarySheetId, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: 4 },
        cell: {
          userEnteredFormat: {
            backgroundColor: warmSubtle,
            textFormat: { bold: true, fontSize: 9, foregroundColor: mutedText },
            horizontalAlignment: 'LEFT',
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)',
      },
    });
    styleRequests.push({
      repeatCell: {
        range: { sheetId: summarySheetId, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 4 },
        cell: {
          userEnteredFormat: {
            backgroundColor: warmSubtle,
            textFormat: { bold: true, fontSize: 13, foregroundColor: terracotta },
            borders: {
              bottom: { style: 'SOLID', color: borderColor },
            },
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat,borders)',
      },
    });
    // KPI currency formats (A4 & C4)
    styleRequests.push({
      repeatCell: {
        range: { sheetId: summarySheetId, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 1 },
        cell: { userEnteredFormat: { numberFormat: { type: 'CURRENCY', pattern: currencyFmt } } },
        fields: 'userEnteredFormat.numberFormat',
      },
    });
    styleRequests.push({
      repeatCell: {
        range: { sheetId: summarySheetId, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 2, endColumnIndex: 3 },
        cell: { userEnteredFormat: { numberFormat: { type: 'CURRENCY', pattern: currencyFmt } } },
        fields: 'userEnteredFormat.numberFormat',
      },
    });
    // Summary table header (Row 6)
    styleRequests.push({
      repeatCell: {
        range: {
          sheetId: summarySheetId,
          startRowIndex: headerRowIdx0,
          endRowIndex: headerRowIdx0 + 1,
          startColumnIndex: 0,
          endColumnIndex: 4,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: charcoal,
            textFormat: { foregroundColor: white, bold: true, fontSize: 10 },
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat)',
      },
    });
    // Summary currency (Col B) & percent (Col D)
    styleRequests.push({
      repeatCell: {
        range: {
          sheetId: summarySheetId,
          startRowIndex: firstDataRowIdx0,
          endRowIndex: SUMMARY_TOTAL_ROW_1,
          startColumnIndex: 1,
          endColumnIndex: 2,
        },
        cell: { userEnteredFormat: { numberFormat: { type: 'CURRENCY', pattern: currencyFmt } } },
        fields: 'userEnteredFormat.numberFormat',
      },
    });
    styleRequests.push({
      repeatCell: {
        range: {
          sheetId: summarySheetId,
          startRowIndex: firstDataRowIdx0,
          endRowIndex: SUMMARY_TOTAL_ROW_1,
          startColumnIndex: 3,
          endColumnIndex: 4,
        },
        cell: { userEnteredFormat: { numberFormat: { type: 'PERCENT', pattern: '0.0%' } } },
        fields: 'userEnteredFormat.numberFormat',
      },
    });
    // Summary total row
    styleRequests.push({
      repeatCell: {
        range: {
          sheetId: summarySheetId,
          startRowIndex: SUMMARY_TOTAL_ROW_1 - 1,
          endRowIndex: SUMMARY_TOTAL_ROW_1,
          startColumnIndex: 0,
          endColumnIndex: 4,
        },
        cell: {
          userEnteredFormat: {
            backgroundColor: warmSand,
            textFormat: { bold: true },
          },
        },
        fields: 'userEnteredFormat(backgroundColor,textFormat)',
      },
    });
    // Overview column widths (fits ~640px cleanly for stacked charts!)
    [190, 155, 110, 145].forEach((px, colIdx) => {
      styleRequests.push({
        updateDimensionProperties: {
          range: { sheetId: summarySheetId, dimension: 'COLUMNS', startIndex: colIdx, endIndex: colIdx + 1 },
          properties: { pixelSize: px },
          fields: 'pixelSize',
        },
      });
    });
  }

  if (styleRequests.length > 0) {
    try {
      await apiFetch({
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
        method: 'POST',
        body: { requests: styleRequests },
        requiredScopes: [SHEETS_WRITE_SCOPE],
      });
    } catch {
      // Visual polish is best-effort; data + charts are strictly verified below.
    }
  }

  // 5. INDEPENDENT POST-EXECUTION VERIFICATION (re-read live spreadsheet!)
  await onStage?.({
    stageKey: 'sheets_verify',
    label: 'Verifying spreadsheet data and charts',
    detail: `Re-reading live tabs and charts from "${spreadsheetTitle}".`,
    status: 'in_progress',
  });
  const verifiedMeta = await inspectSpreadsheetStructure(apiFetch, spreadsheetId);
  const verifyTableRes = await apiFetch({
    url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId
    )}/values/${encodeURIComponent(`${quoteSheetTab(tableTab)}!A1:Z500`)}`,
    method: 'GET',
    requiredScopes: [SHEETS_WRITE_SCOPE],
  });
  const verifyTableJson = verifyTableRes.ok
    ? ((await verifyTableRes.json().catch(() => ({}))) as { values?: string[][] })
    : { values: [] };
  const verifiedTableValues = verifyTableJson.values ?? [];
  const verifiedTableDataRows = verifiedTableValues
    .slice(1)
    .filter((r) => String(r?.[0] ?? '').trim().toLowerCase() !== 'total');
  const verifiedTableRowCount = verifiedTableDataRows.length;

  // Verify requested month dates actually landed in the table when specified
  const expectedDatePrefix =
    enhancement.targetMonth && dataset.dateColIndex !== undefined
      ? `${enhancement.targetYear ?? new Date().getFullYear()}-${String(enhancement.targetMonth).padStart(2, '0')}-`
      : undefined;
  const monthDatesVerified = expectedDatePrefix
    ? verifiedTableDataRows.some((r) =>
        String(r?.[dataset.dateColIndex!] ?? '').startsWith(expectedDatePrefix)
      )
    : true;

  let verifiedSummaryRowCount = 0;
  if (summaryTab) {
    const verifySummaryRes = await apiFetch({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${encodeURIComponent(
        `${quoteSheetTab(summaryTab)}!A${SUMMARY_FIRST_DATA_ROW_1}:D${SUMMARY_LAST_DATA_ROW_1}`
      )}`,
      method: 'GET',
      requiredScopes: [SHEETS_WRITE_SCOPE],
    });
    const verifySummaryJson = verifySummaryRes.ok
      ? ((await verifySummaryRes.json().catch(() => ({}))) as { values?: string[][] })
      : { values: [] };
    verifiedSummaryRowCount = (verifySummaryJson.values ?? []).filter(
      (r) => String(r?.[0] ?? '').trim().length > 0
    ).length;
  }

  const verifiedCharts = verifiedMeta.tabs.flatMap((t) => t.charts);
  const hasVerifiedBasicChart = verifiedCharts.some((c) => c.chartType === 'basic');
  const hasVerifiedPieChart = verifiedCharts.some((c) => c.chartType === 'pie');
  const allPreservedTabsExist = preservedTabs.every((oldTab) =>
    verifiedMeta.tabs.some((t) => t.title === oldTab)
  );

  const checks: AssistantRequirementCheck[] = [];

  if (enhancement.preferExisting || enhancement.requireExisting) {
    checks.push({
      id: 'existing_spreadsheet',
      requirement: 'Update existing spreadsheet instead of creating a duplicate',
      status: usedExisting ? 'verified' : 'incomplete',
      evidence: usedExisting
        ? `Updated existing spreadsheet "${spreadsheetTitle}"`
        : 'Created a new spreadsheet because no existing one was matched',
    });
    checks.push({
      id: 'preserve_existing',
      requirement: 'Preserve all pre-existing sheets and data',
      status: allPreservedTabsExist ? 'verified' : 'incomplete',
      evidence: allPreservedTabsExist
        ? `All ${preservedTabs.length} existing tab(s) verified intact: ${preservedTabs.join(', ')}`
        : 'One or more pre-existing tabs were not found during verification',
    });
  } else {
    checks.push({
      id: 'created_spreadsheet',
      requirement: enhancement.monthLabel
        ? `Create formatted spreadsheet for ${enhancement.monthLabel}`
        : 'Create formatted spreadsheet with Overview tab first',
      status: spreadsheetId && monthDatesVerified ? 'verified' : 'incomplete',
      evidence: monthDatesVerified
        ? `Created "${spreadsheetTitle}" with tab "${summaryTab || tableTab}" first${expectedDatePrefix ? ` and ${enhancement.monthLabel} dates` : ''}`
        : `Dates did not match requested period (${enhancement.monthLabel})`,
    });
  }

  checks.push({
    id: 'data_records',
    requirement: `Populate table with realistic ${enhancement.monthLabel ? `${enhancement.monthLabel} ` : ''}records`,
    status: verifiedTableRowCount >= dataRowsWritten ? 'verified' : 'incomplete',
    evidence: `Verified ${verifiedTableRowCount} data row(s) in tab "${tableTab}"`,
  });

  if (enhancement.includeBarOrColumnChart) {
    checks.push({
      id: 'bar_graph',
      requirement: `Create ${basicChartType.toLowerCase()} graph from category summary`,
      status: hasVerifiedBasicChart ? 'verified' : 'incomplete',
      evidence: hasVerifiedBasicChart
        ? `Verified graph "${verifiedCharts.find((c) => c.chartType === 'basic')?.title}" on tab "${summaryTab}"`
        : 'Graph was not found in live spreadsheet metadata after creation',
    });
  }

  if (enhancement.includePieChart) {
    checks.push({
      id: 'pie_chart',
      requirement: `Create ${enhancement.isDonut ? 'donut' : 'pie'} chart showing distribution by category`,
      status: hasVerifiedPieChart ? 'verified' : 'incomplete',
      evidence: hasVerifiedPieChart
        ? `Verified ${enhancement.isDonut ? 'donut' : 'pie'} chart "${verifiedCharts.find((c) => c.chartType === 'pie')?.title}" on tab "${summaryTab}"`
        : 'Pie chart was not found in live spreadsheet metadata after creation',
    });
  }

  const allVerified = checks.every((c) => c.status === 'verified');
  const verifiedSummaryTab = summaryTab
    ? verifiedMeta.tabs.find((t) => t.title.toLowerCase() === summaryTab.toLowerCase())
    : undefined;
  const targetGid = verifiedSummaryTab?.sheetId;
  const spreadsheetUrl = sanitizeExternalHttpsUrl(
    `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit${
      targetGid !== undefined ? `#gid=${targetGid}` : ''
    }`
  );

  const results: AssistantResultItem[] = [
    {
      id: `sheet_updated:${spreadsheetId}`,
      kind: 'sheet_summary',
      serviceId: 'sheets',
      title: spreadsheetTitle,
      subtitle: `${usedExisting ? 'Updated existing' : 'Created'} · ${verifiedTableRowCount} record(s) in "${tableTab}"${summaryTab ? ` · open "${summaryTab}" tab for summary & charts` : ''}`,
      meta: `${verifiedMeta.tabs.length} tabs · ${verifiedCharts.length} chart(s)`,
      href: spreadsheetUrl,
    },
    ...verifiedCharts
      .filter((c) => c.chartType === 'basic' || c.chartType === 'pie')
      .map(
        (c): AssistantResultItem => ({
          id: `chart:${spreadsheetId}:${c.chartId}`,
          kind: 'chart',
          serviceId: 'sheets',
          title: c.title,
          subtitle:
            c.chartType === 'pie'
              ? `${enhancement.isDonut ? 'Donut' : 'Pie'} chart (distribution)`
              : `${c.basicChartType || basicChartType} graph`,
          meta: summaryTab ? `Tab: ${summaryTab}` : undefined,
          href: spreadsheetUrl,
        })
      ),
  ];

  const incompleteChecks = checks.filter((c) => c.status !== 'verified');
  const detail = allVerified
    ? `Verified in "${spreadsheetTitle}": ${verifiedTableRowCount} record(s) in "${tableTab}"${summaryTab ? `, ${verifiedSummaryRowCount} category totals on "${summaryTab}"` : ''}${hasVerifiedBasicChart ? `, ${basicChartType.toLowerCase()} graph` : ''}${hasVerifiedPieChart ? `, and ${enhancement.isDonut ? 'donut' : 'pie'} chart` : ''}${usedExisting ? ' — all pre-existing tabs preserved.' : ` — open the "${summaryTab || tableTab}" tab (linked below) to view them.`}`
    : `Updated "${spreadsheetTitle}", but ${incompleteChecks.length} requirement(s) could not be verified: ${incompleteChecks.map((c) => c.requirement).join('; ')}.`;

  return {
    status: allVerified ? 'completed' : 'failed',
    spreadsheetId,
    spreadsheetTitle,
    spreadsheetUrl,
    usedExisting,
    tableTab,
    summaryTab: summaryTab || undefined,
    dataRowsWritten,
    summaryRowsWritten,
    preservedTabs,
    chartsCreated,
    verifiedCharts,
    verifiedTableRowCount,
    verifiedSummaryRowCount,
    checks,
    results,
    detail,
    ...(!allVerified
      ? {
          recoveryHint:
            'Some requested items did not appear in the live Google Sheet readback. Open the sheet link or tap Retry safely.',
        }
      : {}),
  };
}
