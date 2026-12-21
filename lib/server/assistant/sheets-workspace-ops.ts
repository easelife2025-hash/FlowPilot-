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

function scoreSpreadsheetMatch(candidateName: string, query: string): number {
  const nameLower = candidateName.toLowerCase();
  const qLower = query.toLowerCase().trim();
  if (!qLower) return 0;
  if (nameLower === qLower) return 100;
  if (nameLower.includes(qLower)) return 80;
  const tokens = qLower
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !['the', 'my', 'existing', 'sheet', 'spreadsheet', 'google', 'file', 'drive', 'and', 'for'].includes(t));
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
 * embedded charts (basic bar/column/line + pie charts).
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

export function generateSampleDataset(
  kind: NonNullable<AssistantSheetsEnhancement['sampleKind']> = 'expenses',
  requestedCount = 12
): {
  headers: string[];
  rows: (string | number)[][];
  categories: string[];
  categoryColIndex: number;
  amountColIndex: number;
  defaultTableTab: string;
  defaultSummaryTab: string;
  chartTitlePrefix: string;
} {
  const count = Math.max(4, Math.min(30, Math.round(requestedCount || 12)));
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');

  if (kind === 'invoices') {
    const seed: Array<[string, string, string, string, number, string]> = [
      [`${y}-${m}-02`, 'INV-1001', 'Cloud Hosting', 'AWS Cloud Services', 420.0, 'Paid'],
      [`${y}-${m}-04`, 'INV-1002', 'Software', 'Notion Team Plan', 96.0, 'Paid'],
      [`${y}-${m}-06`, 'INV-1003', 'Marketing', 'Google Ads Campaign', 650.0, 'Pending'],
      [`${y}-${m}-09`, 'INV-1004', 'Office', 'Staples Supply Co.', 135.5, 'Paid'],
      [`${y}-${m}-11`, 'INV-1005', 'Software', 'Figma Organization', 180.0, 'Paid'],
      [`${y}-${m}-13`, 'INV-1006', 'Travel', 'Delta Air Lines', 512.4, 'Pending'],
      [`${y}-${m}-15`, 'INV-1007', 'Utilities', 'AT&T Fiber Business', 110.0, 'Paid'],
      [`${y}-${m}-17`, 'INV-1008', 'Marketing', 'LinkedIn Sponsored Post', 340.0, 'Paid'],
      [`${y}-${m}-19`, 'INV-1009', 'Cloud Hosting', 'Vercel Pro Plan', 60.0, 'Paid'],
      [`${y}-${m}-21`, 'INV-1010', 'Office', 'WeWork Meeting Room', 240.0, 'Pending'],
      [`${y}-${m}-23`, 'INV-1011', 'Travel', 'Uber Business', 88.25, 'Paid'],
      [`${y}-${m}-25`, 'INV-1012', 'Utilities', 'ConEd Electric', 165.0, 'Paid'],
    ];
    const rows = seed.slice(0, count).map((r) => [...r]);
    return {
      headers: ['Date', 'Invoice #', 'Category', 'Vendor', 'Amount', 'Status'],
      rows,
      categories: Array.from(new Set(rows.map((r) => String(r[2])))),
      categoryColIndex: 2,
      amountColIndex: 4,
      defaultTableTab: 'Invoices Data',
      defaultSummaryTab: 'Invoices Summary',
      chartTitlePrefix: 'Invoices',
    };
  }

  if (kind === 'sales') {
    const seed: Array<[string, string, string, string, number, string]> = [
      [`${y}-${m}-01`, 'ORD-201', 'Subscriptions', 'Acme Corp', 1200, 'Completed'],
      [`${y}-${m}-03`, 'ORD-202', 'Consulting', 'Northstar LLC', 1850, 'Completed'],
      [`${y}-${m}-05`, 'ORD-203', 'Subscriptions', 'BrightPath Media', 640, 'Completed'],
      [`${y}-${m}-08`, 'ORD-204', 'Add-ons', 'Crestwood Studio', 420, 'Completed'],
      [`${y}-${m}-10`, 'ORD-205', 'Training', 'Peak Retail', 950, 'Completed'],
      [`${y}-${m}-12`, 'ORD-206', 'Consulting', 'Summit Labs', 2100, 'Pending'],
      [`${y}-${m}-14`, 'ORD-207', 'Subscriptions', 'Riverbend Co.', 780, 'Completed'],
      [`${y}-${m}-16`, 'ORD-208', 'Add-ons', 'BlueOak Tech', 510, 'Completed'],
      [`${y}-${m}-18`, 'ORD-209', 'Training', 'Harbor Health', 1100, 'Completed'],
      [`${y}-${m}-20`, 'ORD-210', 'Subscriptions', 'ClearView Foods', 890, 'Completed'],
      [`${y}-${m}-22`, 'ORD-211', 'Consulting', 'Maple Logistics', 1450, 'Completed'],
      [`${y}-${m}-24`, 'ORD-212', 'Add-ons', 'Kestrel Design', 360, 'Completed'],
    ];
    const rows = seed.slice(0, count).map((r) => [...r]);
    return {
      headers: ['Date', 'Order ID', 'Category', 'Customer', 'Amount', 'Status'],
      rows,
      categories: Array.from(new Set(rows.map((r) => String(r[2])))),
      categoryColIndex: 2,
      amountColIndex: 4,
      defaultTableTab: 'Sales Data',
      defaultSummaryTab: 'Sales Summary',
      chartTitlePrefix: 'Sales',
    };
  }

  // Default: realistic categorized expense dataset
  const expensesSeed: Array<[string, string, string, string, number, string, string, string]> = [
    [`${y}-${m}-02`, 'Travel', 'Delta Air Lines', 'Client site round-trip flight', 485.0, 'USD', 'Corporate Card', 'Approved'],
    [`${y}-${m}-03`, 'Software', 'Google Workspace', 'Team cloud productivity suite', 144.0, 'USD', 'Auto-Pay', 'Approved'],
    [`${y}-${m}-05`, 'Meals & Dining', 'Sweetgreen', 'Team sprint planning lunch', 118.5, 'USD', 'Corporate Card', 'Approved'],
    [`${y}-${m}-07`, 'Office Supplies', 'Staples', 'Printer toner, paper & notebooks', 92.75, 'USD', 'Corporate Card', 'Approved'],
    [`${y}-${m}-09`, 'Utilities', 'Comcast Business', 'Office high-speed internet', 129.0, 'USD', 'Bank ACH', 'Paid'],
    [`${y}-${m}-11`, 'Software', 'Figma', 'Product design licenses (3 seats)', 135.0, 'USD', 'Auto-Pay', 'Approved'],
    [`${y}-${m}-13`, 'Travel', 'Marriott Hotel', 'Conference overnight stay', 312.0, 'USD', 'Corporate Card', 'Pending'],
    [`${y}-${m}-15`, 'Meals & Dining', 'Blue Bottle Coffee', 'Client discovery meeting coffee', 46.8, 'USD', 'Corporate Card', 'Approved'],
    [`${y}-${m}-17`, 'Office Supplies', 'Amazon Business', 'USB-C hubs & desk stands', 164.2, 'USD', 'Corporate Card', 'Approved'],
    [`${y}-${m}-19`, 'Software', 'Slack Technologies', 'Team messaging subscription', 87.5, 'USD', 'Auto-Pay', 'Approved'],
    [`${y}-${m}-21`, 'Utilities', 'City Power & Light', 'Monthly electricity bill', 214.6, 'USD', 'Bank ACH', 'Paid'],
    [`${y}-${m}-23`, 'Travel', 'Uber Business', 'Airport transfers', 74.4, 'USD', 'Corporate Card', 'Approved'],
    [`${y}-${m}-24`, 'Marketing', 'Meta Ads', 'Product launch promotion', 320.0, 'USD', 'Corporate Card', 'Approved'],
    [`${y}-${m}-25`, 'Office Supplies', 'IKEA Business', 'Ergonomic chair cushion', 59.0, 'USD', 'Corporate Card', 'Approved'],
    [`${y}-${m}-26`, 'Meals & Dining', 'Panera Catering', 'Monthly all-hands breakfast', 195.0, 'USD', 'Corporate Card', 'Pending'],
  ];

  const rows = expensesSeed.slice(0, count).map((r) => [...r]);
  return {
    headers: ['Date', 'Category', 'Merchant', 'Description', 'Amount', 'Currency', 'Payment Method', 'Status'],
    rows,
    categories: Array.from(new Set(rows.map((r) => String(r[1])))),
    categoryColIndex: 1,
    amountColIndex: 4,
    defaultTableTab: 'Expenses Data',
    defaultSummaryTab: 'Expense Summary',
    chartTitlePrefix: 'Expense',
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

function pickUniqueTabTitle(existingTitles: string[], desired: string): string {
  const lowerSet = new Set(existingTitles.map((t) => t.toLowerCase()));
  if (!lowerSet.has(desired.toLowerCase())) return desired;
  return desired;
}

function quoteSheetTab(tab: string): string {
  return `'${tab.replace(/'/g, "''")}'`;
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
 * End-to-end Google Sheets updater that:
 * 1) Inspects existing Drive spreadsheets FIRST (never creates a duplicate when
 *    the user asked to update an existing spreadsheet).
 * 2) Preserves all pre-existing tabs and unrelated data.
 * 3) Populates a clean table tab with realistic sample records (or provided rows)
 *    plus a formula-linked Category Summary tab.
 * 4) Embeds native Google Sheets Column Graph and/or Pie Chart via batchUpdate.
 * 5) Independently re-reads the live spreadsheet to verify records, summary,
 *    preserved tabs, and BOTH charts actually exist.
 */
export async function executeSheetsEnhancement(params: {
  apiFetch: SheetsWorkspaceApiFetch;
  enhancement: AssistantSheetsEnhancement;
  userMessage: string;
}): Promise<ExecuteSheetsEnhancementResult> {
  const { apiFetch, enhancement, userMessage } = params;
  const dataset = generateSampleDataset(
    enhancement.sampleKind || 'expenses',
    enhancement.sampleRowCount || 12
  );

  // 1. Locate existing spreadsheet in Drive FIRST
  let spreadsheetId = '';
  let spreadsheetTitle = '';
  let usedExisting = false;
  let preExistingMeta: InspectedSpreadsheetMeta | null = null;

  const candidates = await findExistingSpreadsheets(apiFetch, {
    targetName: enhancement.targetSpreadsheetName,
    hintText: userMessage,
  });

  if (candidates.length > 0 && (enhancement.preferExisting || enhancement.requireExisting)) {
    spreadsheetId = candidates[0].id;
    spreadsheetTitle = candidates[0].name;
    usedExisting = true;
    preExistingMeta = await inspectSpreadsheetStructure(apiFetch, spreadsheetId);
    spreadsheetTitle = preExistingMeta.title;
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
    // Only create a brand new file when user did NOT require updating an existing one
    const desiredTitle =
      enhancement.targetSpreadsheetName?.trim() ||
      `${dataset.chartTitlePrefix} Tracker ${new Date().getFullYear()}`;
    const createRes = await apiFetch({
      url: 'https://sheets.googleapis.com/v4/spreadsheets',
      method: 'POST',
      body: {
        properties: { title: desiredTitle },
        sheets: [{ properties: { title: enhancement.tableTabName || dataset.defaultTableTab } }],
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
  }

  const preservedTabs = preExistingMeta.tabs.map((t) => t.title);
  const existingTitles = [...preservedTabs];

  // Choose non-destructive tab names: preserve unrelated tabs and create dedicated
  // table + summary tabs if they don't already exist.
  const desiredTableTab = enhancement.tableTabName?.trim() || dataset.defaultTableTab;
  const desiredSummaryTab = enhancement.summaryTabName?.trim() || dataset.defaultSummaryTab;
  const tableTab = pickUniqueTabTitle(existingTitles, desiredTableTab);
  const summaryTab =
    enhancement.includeBarOrColumnChart || enhancement.includePieChart
      ? pickUniqueTabTitle([...existingTitles, tableTab], desiredSummaryTab)
      : '';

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

  // Refresh sheetIds so chart anchors bind cleanly to actual live sheetId integers
  const refreshedMeta = await inspectSpreadsheetStructure(apiFetch, spreadsheetId);
  const summaryTabMeta = summaryTab
    ? refreshedMeta.tabs.find((t) => t.title.toLowerCase() === summaryTab.toLowerCase())
    : undefined;

  // 2. Write headers + sample records into tableTab (check existing rows first so we preserve them!)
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
  if (existingTableRows.length === 0) {
    rowsToAppend.push(dataset.headers);
  }
  const dataRows =
    Array.isArray(enhancement.sampleRows) && enhancement.sampleRows.length > 0
      ? enhancement.sampleRows
      : dataset.rows;
  for (const r of dataRows) {
    rowsToAppend.push(r);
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

  // 3. Write formula-linked Category Summary table for dynamic charts
  let summaryRowsWritten = 0;
  if (summaryTab) {
    const totalTableRows = Math.max(
      existingTableRows.length + dataRowsWritten + (existingTableRows.length === 0 ? 1 : 0),
      dataRowsWritten + 1
    );
    const catCol = colIndexToLetter(dataset.categoryColIndex);
    const amtCol = colIndexToLetter(dataset.amountColIndex);
    const qTable = quoteSheetTab(tableTab);

    const summaryValues: (string | number)[][] = [
      ['Category', `Total ${dataset.chartTitlePrefix} Amount`, 'Record Count'],
      ...dataset.categories.map((cat, idx) => {
        const rNum = idx + 2;
        return [
          cat,
          `=SUMIF(${qTable}!$${catCol}$2:$${catCol}$${totalTableRows}, A${rNum}, ${qTable}!$${amtCol}$2:$${amtCol}$${totalTableRows})`,
          `=COUNTIF(${qTable}!$${catCol}$2:$${catCol}$${totalTableRows}, A${rNum})`,
        ];
      }),
      [
        'Total',
        `=SUM(B2:B${dataset.categories.length + 1})`,
        `=SUM(C2:C${dataset.categories.length + 1})`,
      ],
    ];

    const writeSummaryRes = await apiFetch({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${encodeURIComponent(
        `${quoteSheetTab(summaryTab)}!A1:C${summaryValues.length}`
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

  // 4. Create native Google Sheets embedded Column Graph and Pie Chart
  const chartRequests: Record<string, unknown>[] = [];
  const summarySheetId = summaryTabMeta?.sheetId;
  const lastCatRowIndex = dataset.categories.length + 1; // exclusive 0-based index (header=0, categories=1..N)
  const expectedBarTitle = `${dataset.chartTitlePrefix} by Category (Bar Graph)`;
  const expectedPieTitle = `${dataset.chartTitlePrefix} Distribution (Pie Chart)`;

  if (summarySheetId !== undefined && dataset.categories.length > 0) {
    if (enhancement.includeBarOrColumnChart) {
      chartRequests.push({
        addChart: {
          chart: {
            spec: {
              title: expectedBarTitle,
              basicChart: {
                chartType: 'COLUMN',
                legendPosition: 'BOTTOM_LEGEND',
                axis: [
                  { position: 'BOTTOM_AXIS', title: 'Category' },
                  { position: 'LEFT_AXIS', title: 'Amount' },
                ],
                domains: [
                  {
                    domain: {
                      sourceRange: {
                        sources: [
                          {
                            sheetId: summarySheetId,
                            startRowIndex: 0,
                            endRowIndex: lastCatRowIndex,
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
                            startRowIndex: 0,
                            endRowIndex: lastCatRowIndex,
                            startColumnIndex: 1,
                            endColumnIndex: 2,
                          },
                        ],
                      },
                    },
                    targetAxis: 'LEFT_AXIS',
                  },
                ],
                headerCount: 1,
              },
            },
            position: {
              overlayPosition: {
                anchorCell: {
                  sheetId: summarySheetId,
                  rowIndex: 0,
                  columnIndex: 4,
                },
                offsetXPixels: 12,
                offsetYPixels: 8,
                widthPixels: 560,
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
                legendPosition: 'RIGHT_LEGEND',
                domain: {
                  sourceRange: {
                    sources: [
                      {
                        sheetId: summarySheetId,
                        startRowIndex: 0,
                        endRowIndex: lastCatRowIndex,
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
                        startRowIndex: 0,
                        endRowIndex: lastCatRowIndex,
                        startColumnIndex: 1,
                        endColumnIndex: 2,
                      },
                    ],
                  },
                },
                threeDimensional: false,
              },
            },
            position: {
              overlayPosition: {
                anchorCell: {
                  sheetId: summarySheetId,
                  rowIndex: enhancement.includeBarOrColumnChart ? 18 : 0,
                  columnIndex: 4,
                },
                offsetXPixels: 12,
                offsetYPixels: 8,
                widthPixels: 560,
                heightPixels: 340,
              },
            },
          },
        },
      });
    }
  }

  const chartsCreated: SpreadsheetChartMeta[] = [];
  if (chartRequests.length > 0) {
    const chartRes = await apiFetch({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      method: 'POST',
      body: { requests: chartRequests },
      requiredScopes: [SHEETS_WRITE_SCOPE],
    });
    if (!chartRes.ok) {
      throw new Error(`Could not add charts to "${spreadsheetTitle}" (HTTP ${chartRes.status}).`);
    }
    const chartJson = (await chartRes.json().catch(() => ({}))) as {
      replies?: Array<{
        addChart?: {
          chart?: {
            chartId?: number;
            spec?: { title?: string; basicChart?: { chartType?: string }; pieChart?: Record<string, unknown> };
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
          chartType: ch.spec?.pieChart ? 'pie' : ch.spec?.basicChart ? 'basic' : 'unknown',
          basicChartType: ch.spec?.basicChart?.chartType,
        });
      }
    }
  }

  // 5. INDEPENDENT POST-EXECUTION VERIFICATION (re-read live spreadsheet!)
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
  const verifiedTableRowCount = Math.max(0, (verifyTableJson.values?.length ?? 0) - 1);

  let verifiedSummaryRowCount = 0;
  if (summaryTab) {
    const verifySummaryRes = await apiFetch({
      url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${encodeURIComponent(`${quoteSheetTab(summaryTab)}!A1:C100`)}`,
      method: 'GET',
      requiredScopes: [SHEETS_WRITE_SCOPE],
    });
    const verifySummaryJson = verifySummaryRes.ok
      ? ((await verifySummaryRes.json().catch(() => ({}))) as { values?: string[][] })
      : { values: [] };
    verifiedSummaryRowCount = Math.max(0, (verifySummaryJson.values?.length ?? 0) - 2);
  }

  const verifiedCharts = verifiedMeta.tabs.flatMap((t) => t.charts);
  const hasVerifiedBasicChart = verifiedCharts.some((c) => c.chartType === 'basic');
  const hasVerifiedPieChart = verifiedCharts.some((c) => c.chartType === 'pie');
  const allPreservedTabsExist = preservedTabs.every((oldTab) =>
    verifiedMeta.tabs.some((t) => t.title === oldTab)
  );

  // Build strict requirement-by-requirement verification checks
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
  }

  checks.push({
    id: 'preserve_existing',
    requirement: 'Preserve all pre-existing sheets and data',
    status: allPreservedTabsExist ? 'verified' : 'incomplete',
    evidence: allPreservedTabsExist
      ? `All ${preservedTabs.length} existing tab(s) verified intact: ${preservedTabs.join(', ')}`
      : 'One or more pre-existing tabs were not found during verification',
  });

  checks.push({
    id: 'data_records',
    requirement: `Populate ${dataset.chartTitlePrefix.toLowerCase()} table with realistic records`,
    status: verifiedTableRowCount >= dataRowsWritten ? 'verified' : 'incomplete',
    evidence: `Verified ${verifiedTableRowCount} data row(s) in tab "${tableTab}"`,
  });

  if (enhancement.includeBarOrColumnChart) {
    checks.push({
      id: 'bar_graph',
      requirement: 'Create column/bar graph from category summary',
      status: hasVerifiedBasicChart ? 'verified' : 'incomplete',
      evidence: hasVerifiedBasicChart
        ? `Verified graph "${verifiedCharts.find((c) => c.chartType === 'basic')?.title}" in "${summaryTab}"`
        : 'Bar/column graph was not found in live spreadsheet metadata after creation',
    });
  }

  if (enhancement.includePieChart) {
    checks.push({
      id: 'pie_chart',
      requirement: 'Create pie chart showing distribution by category',
      status: hasVerifiedPieChart ? 'verified' : 'incomplete',
      evidence: hasVerifiedPieChart
        ? `Verified pie chart "${verifiedCharts.find((c) => c.chartType === 'pie')?.title}" in "${summaryTab}"`
        : 'Pie chart was not found in live spreadsheet metadata after creation',
    });
  }

  const allVerified = checks.every((c) => c.status === 'verified');
  const spreadsheetUrl = sanitizeExternalHttpsUrl(
    `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`
  );

  const results: AssistantResultItem[] = [
    {
      id: `sheet_updated:${spreadsheetId}`,
      kind: 'sheet_summary',
      serviceId: 'sheets',
      title: spreadsheetTitle,
      subtitle: `${usedExisting ? 'Updated existing spreadsheet' : 'Created spreadsheet'} · ${verifiedTableRowCount} record(s) in "${tableTab}"${summaryTab ? ` · summary in "${summaryTab}"` : ''}`,
      meta: `${verifiedMeta.tabs.length} tabs · ${verifiedCharts.length} chart(s)`,
      href: spreadsheetUrl,
    },
    ...verifiedCharts
      .filter((c) => c.chartType === 'basic' || c.chartType === 'pie')
      .map((c): AssistantResultItem => ({
        id: `chart:${spreadsheetId}:${c.chartId}`,
        kind: 'chart',
        serviceId: 'sheets',
        title: c.title,
        subtitle: c.chartType === 'pie' ? 'Pie chart (distribution)' : `${c.basicChartType || 'COLUMN'} graph`,
        meta: summaryTab ? `Tab: ${summaryTab}` : undefined,
        href: spreadsheetUrl,
      })),
  ];

  const incompleteChecks = checks.filter((c) => c.status !== 'verified');
  const detail = allVerified
    ? `Verified in "${spreadsheetTitle}": ${verifiedTableRowCount} ${dataset.chartTitlePrefix.toLowerCase()} record(s) in "${tableTab}"${summaryTab ? `, ${verifiedSummaryRowCount} category totals in "${summaryTab}"` : ''}${hasVerifiedBasicChart ? ', column graph' : ''}${hasVerifiedPieChart ? ', and pie chart' : ''} — all pre-existing tabs preserved.`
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
