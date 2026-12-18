import { randomBytes, randomUUID } from 'node:crypto';
import { ThinkingLevel, Type } from '@google/genai';
import { FieldValue } from 'firebase-admin/firestore';
import type { SafeConfigMap } from '@/lib/automations/planner-types';
import type {
  FlowPilotNotificationRecord,
  SheetCellMatrix,
  SheetsAutomatedReport,
  SheetsCalculatedMetric,
  SheetsColumnRoleMapping,
  SheetsDataValidationReport,
  SheetsReportDestinationType,
  SheetsReportingPeriodMode,
  SheetsSavedDestinationResult,
  SheetsStructureBaseline,
  SheetsStructureChangeAlert,
  SheetsUnusualChange,
  SpreadsheetMetadataInfo,
} from '@/lib/engine/types';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import { generateContentWithFallback } from '@/lib/server/gemini-client';
import { safeLogWarn } from '@/lib/server/redact';
import type { DriveApiFetcher } from './drive-automation';
import { resolveOrCreateDriveFolderPathDetailed } from './drive-automation';
import {
  applyApprovedSheetsPlan,
  parseFlexibleDateParts,
  parseFlexibleNumber,
  recordSheetsAuditLog,
  type SheetsApiFetcher,
} from './sheets-automation';

const MISSING_PLACEHOLDERS = new Set([
  '',
  'n/a',
  'na',
  'null',
  'none',
  'nil',
  '-',
  '--',
  'tbd',
  'unknown',
  '#n/a',
  '#ref!',
  '#value!',
  '#div/0!',
]);

function isMissingCellValue(raw: string | undefined): boolean {
  const val = (raw ?? '').trim().toLowerCase();
  return MISSING_PLACEHOLDERS.has(val);
}

export function columnIndexToA1Letter(index: number): string {
  let col = Math.max(0, Math.floor(index)) + 1;
  let result = '';
  while (col > 0) {
    const rem = (col - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    col = Math.floor((col - 1) / 26);
  }
  return result || 'A';
}

export function normalizeHeaderName(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function escapeSheetTabName(tabName: string): string {
  return `'${tabName.replace(/'/g, "''")}'`;
}

export function computeSourceDataRange(params: {
  matrix: SheetCellMatrix;
  currentPeriodRows: number;
  previousPeriodRows: number;
}): SheetsAutomatedReport['sourceDataRange'] {
  const { matrix } = params;
  const colCount = Math.max(1, matrix.headers.length);
  const lastColLetter = columnIndexToA1Letter(colCount - 1);
  const escapedTab = escapeSheetTabName(matrix.sheetTab);
  const lastRowNum =
    matrix.rowNumbers.length > 0
      ? matrix.rowNumbers[matrix.rowNumbers.length - 1]
      : Math.max(1, matrix.rows.length + 1);

  return {
    headerRangeA1: `${escapedTab}!A1:${lastColLetter}1`,
    fullRangeA1: `${escapedTab}!A1:${lastColLetter}${lastRowNum}`,
    rowsScanned: matrix.rows.length,
    currentPeriodRows: params.currentPeriodRows,
    previousPeriodRows: params.previousPeriodRows,
  };
}

export function parseComparisonPeriodMode(
  rawPeriod: unknown,
  instructionText = ''
): SheetsReportingPeriodMode {
  const val = typeof rawPeriod === 'string' ? rawPeriod.trim().toLowerCase() : '';
  if (
    val === 'today_vs_yesterday' ||
    val === 'this_week_vs_last_week' ||
    val === 'month_to_date_vs_prior' ||
    val === 'custom_split' ||
    val === 'all_rows'
  ) {
    return val;
  }

  const lower = instructionText.toLowerCase();
  if (/\b(yesterday|today)\b/.test(lower)) return 'today_vs_yesterday';
  if (/\b(this week|last week|weekly|week[- ]over[- ]week)\b/.test(lower)) {
    return 'this_week_vs_last_week';
  }
  if (/\b(this month|last month|monthly|month[- ]to[- ]date)\b/.test(lower)) {
    return 'month_to_date_vs_prior';
  }
  if (/\b(compare|prior|previous)\b/.test(lower)) {
    return 'today_vs_yesterday';
  }
  return 'today_vs_yesterday';
}

export function parseReportingDestinations(
  config: SafeConfigMap | undefined
): SheetsReportDestinationType[] {
  const result: SheetsReportDestinationType[] = ['in_app'];
  const seen = new Set<SheetsReportDestinationType>(result);

  const pushIfValid = (token: string) => {
    const t = token.trim().toLowerCase();
    if (t === 'sheets_tab' || t === 'sheet_tab' || t === 'sheets') {
      if (!seen.has('sheets_tab')) {
        seen.add('sheets_tab');
        result.push('sheets_tab');
      }
    } else if (t === 'drive_doc' || t === 'drive' || t === 'google_doc') {
      if (!seen.has('drive_doc')) {
        seen.add('drive_doc');
        result.push('drive_doc');
      }
    } else if (t === 'gmail_email' || t === 'gmail' || t === 'email') {
      if (!seen.has('gmail_email')) {
        seen.add('gmail_email');
        result.push('gmail_email');
      }
    }
  };

  const rawDest = config?.reportDestination;
  if (Array.isArray(rawDest)) {
    for (const item of rawDest) {
      if (typeof item === 'string') pushIfValid(item);
    }
  } else if (typeof rawDest === 'string' && rawDest.trim()) {
    for (const part of rawDest.split(/[,;|]+/)) {
      pushIfValid(part);
    }
  }

  if (config?.writeSummaryTab === true && !seen.has('sheets_tab')) {
    seen.add('sheets_tab');
    result.push('sheets_tab');
  }

  return result;
}

function findExactOrMatchedHeader(
  headers: string[],
  candidate: string | undefined
): { header: string; colIndex: number } | null {
  if (!candidate || !candidate.trim()) return null;
  const target = normalizeHeaderName(candidate);
  const exactIdx = headers.findIndex((h) => normalizeHeaderName(h) === target);
  if (exactIdx >= 0) {
    return { header: headers[exactIdx], colIndex: exactIdx };
  }
  return null;
}

export function detectColumnsHeuristic(params: {
  headers: string[];
  rows?: string[][];
  config?: SafeConfigMap;
}): SheetsColumnRoleMapping {
  const { headers, rows = [], config } = params;

  const findByPattern = (patterns: RegExp[]): { header: string; colIndex: number } | null => {
    for (const pattern of patterns) {
      const idx = headers.findIndex((h) => pattern.test(h.trim()));
      if (idx >= 0) return { header: headers[idx], colIndex: idx };
    }
    return null;
  };

  const explicitDate = findExactOrMatchedHeader(
    headers,
    typeof config?.dateColumn === 'string' ? config.dateColumn : undefined
  );
  const dateMatch =
    explicitDate ||
    findByPattern([
      /^order[\s_-]*date$/i,
      /^sale[\s_-]*date$/i,
      /^transaction[\s_-]*date$/i,
      /\b(date|timestamp|created[\s_-]*at|day)\b/i,
    ]);

  const revenueMatch = findByPattern([
    /^(total[\s_-]*)?(revenue|sales|gross[\s_-]*sales|net[\s_-]*sales)$/i,
    /^(order[\s_-]*)?(total|amount|value|subtotal|price)$/i,
    /\b(revenue|sales|amount|total|price|value|income)\b/i,
  ]);

  const orderIdMatch = findByPattern([
    /^(order[\s_-]*id|order[\s_-]*number|order[\s_-]*#|transaction[\s_-]*id|invoice[\s_-]*(id|number|#))$/i,
    /\b(order[\s_-]*(id|no|num)|transaction[\s_-]*id|receipt)\b/i,
  ]);

  const quantityMatch = findByPattern([
    /^(orders|order[\s_-]*count|num[\s_-]*orders|quantity|qty|units|items)$/i,
    /\b(orders|order[\s_-]*count|quantity|qty|units)\b/i,
  ]);

  const explicitGroup = findExactOrMatchedHeader(
    headers,
    typeof config?.groupBy === 'string' ? config.groupBy : undefined
  );
  const categoryMatch =
    explicitGroup ||
    findByPattern([
      /^(category|product|item|channel|region|segment|department|status|store)$/i,
      /\b(category|product|channel|region|segment|status)\b/i,
    ]);

  const extraNumericColumns: { header: string; colIndex: number }[] = [];
  for (let i = 0; i < headers.length; i += 1) {
    if (
      i === dateMatch?.colIndex ||
      i === revenueMatch?.colIndex ||
      i === orderIdMatch?.colIndex ||
      i === quantityMatch?.colIndex ||
      i === categoryMatch?.colIndex
    ) {
      continue;
    }
    if (/\b(id|code|zip|postal|phone|year|month|day)\b/i.test(headers[i])) {
      continue;
    }
    const sampleNums = rows
      .slice(0, 25)
      .map((r) => parseFlexibleNumber(r[i] ?? ''))
      .filter((v): v is number => v !== null);
    if (sampleNums.length > 0 && sampleNums.length >= Math.min(2, rows.length)) {
      extraNumericColumns.push({ header: headers[i], colIndex: i });
    }
  }

  return {
    ...(dateMatch ? { dateColumn: dateMatch.header, dateColIndex: dateMatch.colIndex } : {}),
    ...(revenueMatch
      ? { revenueColumn: revenueMatch.header, revenueColIndex: revenueMatch.colIndex }
      : {}),
    ...(orderIdMatch
      ? { orderIdColumn: orderIdMatch.header, orderIdColIndex: orderIdMatch.colIndex }
      : {}),
    ...(quantityMatch
      ? { quantityColumn: quantityMatch.header, quantityColIndex: quantityMatch.colIndex }
      : {}),
    ...(categoryMatch
      ? { categoryColumn: categoryMatch.header, categoryColIndex: categoryMatch.colIndex }
      : {}),
    extraNumericColumns: extraNumericColumns.slice(0, 6),
    mappingMethod: 'heuristic',
  };
}

export async function identifyRelevantSheetColumns(params: {
  matrix: SheetCellMatrix;
  config?: SafeConfigMap;
  instruction?: string;
  useAi?: boolean;
}): Promise<SheetsColumnRoleMapping> {
  const heuristic = detectColumnsHeuristic({
    headers: params.matrix.headers,
    rows: params.matrix.rows,
    config: params.config,
  });

  const canUseAi =
    params.useAi !== false &&
    params.matrix.headers.length > 0 &&
    Boolean(process.env.GEMINI_API_KEY?.trim()) &&
    process.env.GEMINI_API_KEY?.trim() !== 'MY_GEMINI_API_KEY';

  if (!canUseAi) {
    return heuristic;
  }

  try {
    const sampleRows = params.matrix.rows.slice(0, 4).map((row) =>
      params.matrix.headers.reduce<Record<string, string>>((acc, h, idx) => {
        acc[h] = (row[idx] ?? '').slice(0, 60);
        return acc;
      }, {})
    );

    const prompt = [
      'Map exact spreadsheet column headers to reporting roles.',
      `Spreadsheet: "${params.matrix.spreadsheetTitle}" (Tab: "${params.matrix.sheetTab}")`,
      `Workflow instruction: ${params.instruction || 'Automated spreadsheet reporting'}`,
      `Requested metrics: ${String(params.config?.metrics || 'total revenue, number of orders, average order value')}`,
      `Available exact headers: ${JSON.stringify(params.matrix.headers)}`,
      `Sample rows: ${JSON.stringify(sampleRows)}`,
      'Rules: Return ONLY exact header strings from "Available exact headers", or empty string if no column matches that role. Never invent a column name.',
    ].join('\n');

    const { response } = await generateContentWithFallback(
      {
        contents: prompt,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              dateColumn: { type: Type.STRING },
              revenueColumn: { type: Type.STRING },
              orderIdColumn: { type: Type.STRING },
              quantityColumn: { type: Type.STRING },
              categoryColumn: { type: Type.STRING },
              reasoning: { type: Type.STRING },
            },
          },
        },
      },
      {
        callerContext: 'execution',
        maxRetriesPerModel: 1,
        attemptTimeoutMs: 12_000,
        totalBudgetMs: 18_000,
      }
    );

    const rawText = response.text?.trim();
    if (!rawText) return heuristic;
    const parsed = JSON.parse(rawText) as Record<string, unknown>;

    const resolveValid = (
      val: unknown,
      fallback: { header?: string; colIndex?: number }
    ): { header?: string; colIndex?: number } => {
      if (typeof val === 'string' && val.trim()) {
        const matched = findExactOrMatchedHeader(params.matrix.headers, val);
        if (matched) return { header: matched.header, colIndex: matched.colIndex };
      }
      return fallback;
    };

    const explicitDate = findExactOrMatchedHeader(
      params.matrix.headers,
      typeof params.config?.dateColumn === 'string'
        ? params.config.dateColumn
        : undefined
    );
    const explicitGroup = findExactOrMatchedHeader(
      params.matrix.headers,
      typeof params.config?.groupBy === 'string'
        ? params.config.groupBy
        : undefined
    );

    const dateResolved = explicitDate
      ? { header: explicitDate.header, colIndex: explicitDate.colIndex }
      : resolveValid(parsed.dateColumn, {
          header: heuristic.dateColumn,
          colIndex: heuristic.dateColIndex,
        });
    const revResolved = resolveValid(parsed.revenueColumn, {
      header: heuristic.revenueColumn,
      colIndex: heuristic.revenueColIndex,
    });
    const orderResolved = resolveValid(parsed.orderIdColumn, {
      header: heuristic.orderIdColumn,
      colIndex: heuristic.orderIdColIndex,
    });
    const qtyResolved = resolveValid(parsed.quantityColumn, {
      header: heuristic.quantityColumn,
      colIndex: heuristic.quantityColIndex,
    });
    const catResolved = explicitGroup
      ? { header: explicitGroup.header, colIndex: explicitGroup.colIndex }
      : resolveValid(parsed.categoryColumn, {
          header: heuristic.categoryColumn,
          colIndex: heuristic.categoryColIndex,
        });

    return {
      ...(dateResolved.header
        ? { dateColumn: dateResolved.header, dateColIndex: dateResolved.colIndex }
        : {}),
      ...(revResolved.header
        ? { revenueColumn: revResolved.header, revenueColIndex: revResolved.colIndex }
        : {}),
      ...(orderResolved.header
        ? { orderIdColumn: orderResolved.header, orderIdColIndex: orderResolved.colIndex }
        : {}),
      ...(qtyResolved.header
        ? { quantityColumn: qtyResolved.header, quantityColIndex: qtyResolved.colIndex }
        : {}),
      ...(catResolved.header
        ? { categoryColumn: catResolved.header, categoryColIndex: catResolved.colIndex }
        : {}),
      extraNumericColumns: heuristic.extraNumericColumns,
      mappingMethod: 'ai_and_heuristic',
      reasoning:
        typeof parsed.reasoning === 'string' && parsed.reasoning.trim()
          ? parsed.reasoning.trim().slice(0, 260)
          : undefined,
    };
  } catch {
    return heuristic;
  }
}

export function detectSheetStructureChange(params: {
  baseline: SheetsStructureBaseline;
  currentHeaders: string[];
  spreadsheetId: string;
  spreadsheetTitle: string;
  sheetTab: string;
}): SheetsStructureChangeAlert | null {
  const { baseline, currentHeaders, spreadsheetId, spreadsheetTitle, sheetTab } = params;
  const expectedNorm = baseline.headers.map(normalizeHeaderName);
  const actualNorm = currentHeaders.map(normalizeHeaderName);

  const missingColumns: string[] = [];
  for (let i = 0; i < baseline.headers.length; i += 1) {
    if (!actualNorm.includes(expectedNorm[i])) {
      missingColumns.push(baseline.headers[i]);
    }
  }

  const addedColumns: string[] = [];
  for (let i = 0; i < currentHeaders.length; i += 1) {
    if (!expectedNorm.includes(actualNorm[i])) {
      addedColumns.push(currentHeaders[i]);
    }
  }

  const movedColumns: { column: string; expectedIndex: number; actualIndex: number }[] = [];
  for (let i = 0; i < baseline.headers.length; i += 1) {
    const newIdx = actualNorm.indexOf(expectedNorm[i]);
    if (newIdx >= 0 && newIdx !== i) {
      movedColumns.push({
        column: baseline.headers[i],
        expectedIndex: i,
        actualIndex: newIdx,
      });
    }
  }

  const hasCriticalMissing = Object.values(baseline.criticalColumns)
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .some((critical) => !actualNorm.includes(normalizeHeaderName(critical)));

  const hasSchemaChange =
    hasCriticalMissing ||
    missingColumns.length > 0 ||
    addedColumns.length > 0 ||
    movedColumns.length > 0;

  if (!hasSchemaChange) {
    return null;
  }

  const parts: string[] = [];
  if (missingColumns.length > 0) {
    parts.push(`missing or renamed column(s): ${missingColumns.join(', ')}`);
  }
  if (addedColumns.length > 0) {
    parts.push(`new column(s): ${addedColumns.join(', ')}`);
  }
  if (movedColumns.length > 0) {
    parts.push(
      `reordered column(s): ${movedColumns
        .map((m) => `${m.column} (#${m.expectedIndex + 1} -> #${m.actualIndex + 1})`)
        .join(', ')}`
    );
  }

  return {
    detected: true,
    pausedWorkflow: true,
    spreadsheetId,
    spreadsheetTitle,
    sheetTab,
    expectedHeaders: baseline.headers,
    actualHeaders: currentHeaders,
    missingColumns,
    addedColumns,
    movedColumns,
    summary: `Spreadsheet structure changed on "${spreadsheetTitle}" (${sheetTab}): ${parts.join(
      '; '
    )}. Workflow paused automatically to prevent inaccurate reporting.`,
    detectedAtMs: Date.now(),
  };
}

function getDatePartsInTimeZone(
  ms: number,
  timeZone: string
): { year: number; month: number; day: number } {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = fmt.formatToParts(new Date(ms));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== 'literal') {
        map[p.type] = Number.parseInt(p.value, 10);
      }
    }
    if (map.year && map.month && map.day) {
      return { year: map.year, month: map.month, day: map.day };
    }
  } catch {
    // Fallback to UTC below
  }
  const dt = new Date(ms);
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

function ymdToKey(parts: { year: number; month: number; day: number }): string {
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(
    2,
    '0'
  )}-${String(parts.day).padStart(2, '0')}`;
}

function ymdToEpochDay(parts: { year: number; month: number; day: number }): number {
  return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000);
}

function shiftEpochDayToKey(epochDay: number): string {
  const dt = new Date(epochDay * 86_400_000);
  return ymdToKey({
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  });
}

function detectCurrencySymbolHint(rows: string[][], colIdx: number | undefined): string {
  if (colIdx === undefined) return '$';
  for (const row of rows.slice(0, 40)) {
    const val = (row[colIdx] ?? '').trim();
    if (!val) continue;
    if (val.includes('₹') || /\binr\b/i.test(val)) return '₹';
    if (val.includes('€') || /\beur\b/i.test(val)) return '€';
    if (val.includes('£') || /\bgbp\b/i.test(val)) return '£';
    if (val.includes('$') || /\busd\b/i.test(val)) return '$';
  }
  return '$';
}

function formatMetricValue(
  value: number | null,
  kind: 'currency' | 'integer' | 'decimal',
  currencySymbol = '$'
): string {
  if (value === null || !Number.isFinite(value)) return 'N/A (no valid data)';
  const rounded = Math.round(value * 100) / 100;
  if (kind === 'integer') {
    return Math.round(rounded).toLocaleString('en-US');
  }
  if (kind === 'currency') {
    const absStr = Math.abs(rounded).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    return rounded < 0 ? `-${currencySymbol}${absStr}` : `${currencySymbol}${absStr}`;
  }
  return rounded.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function computePercentChange(
  current: number | null,
  previous: number | null
): number | null {
  if (current === null || previous === null) return null;
  if (previous === 0) return null;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

interface ParsedValidRow {
  rowNumber: number;
  rawRow: string[];
  dateParts: { year: number; month: number; day: number } | null;
  dateKey: string | null;
  epochDay: number | null;
  revenue: number | null;
  orderId: string | null;
  quantity: number | null;
  category: string | null;
  extraNumerics: Record<string, number>;
}

export function validateAndComputePeriodReport(params: {
  matrix: SheetCellMatrix;
  mapping: SheetsColumnRoleMapping;
  comparisonPeriod: SheetsReportingPeriodMode;
  timeZone?: string;
  locale?: string;
  nowMs?: number;
  config?: SafeConfigMap;
  instruction?: string;
}): Omit<
  SheetsAutomatedReport,
  'headline' | 'narrative' | 'markdownReport' | 'savedDestinations' | 'notificationSent'
> {
  const { matrix, mapping, comparisonPeriod } = params;
  const nowMs = params.nowMs ?? Date.now();
  const timeZone = params.timeZone?.trim() || 'UTC';
  const dayFirst =
    typeof params.locale === 'string' &&
    /^(en_GB|en_IN|en_AU|fr|de|es|it|nl|pt)/i.test(params.locale);

  let missingValueCount = 0;
  let invalidDateCount = 0;
  let invalidNumericCount = 0;
  let zeroOrNegativeMetricCount = 0;
  const excludedRowSamples: { rowNumber: number; reason: string }[] = [];
  const validRows: ParsedValidRow[] = [];

  for (let i = 0; i < matrix.rows.length; i += 1) {
    const row = matrix.rows[i] ?? [];
    const rowNumber = matrix.rowNumbers[i] ?? i + 2;

    for (let c = 0; c < matrix.headers.length; c += 1) {
      if (isMissingCellValue(row[c])) {
        missingValueCount += 1;
      }
    }

    let dateParts: { year: number; month: number; day: number } | null = null;
    if (mapping.dateColIndex !== undefined) {
      const rawDate = (row[mapping.dateColIndex] ?? '').trim();
      if (isMissingCellValue(rawDate)) {
        invalidDateCount += 1;
        if (excludedRowSamples.length < 15) {
          excludedRowSamples.push({
            rowNumber,
            reason: `Missing date in "${mapping.dateColumn}"`,
          });
        }
        continue;
      }
      dateParts = parseFlexibleDateParts(rawDate, { dayFirst, allowSerial: true });
      if (!dateParts) {
        invalidDateCount += 1;
        if (excludedRowSamples.length < 15) {
          excludedRowSamples.push({
            rowNumber,
            reason: `Unparseable date "${rawDate.slice(0, 32)}" in "${mapping.dateColumn}"`,
          });
        }
        continue;
      }
    }

    let revenue: number | null = null;
    if (mapping.revenueColIndex !== undefined) {
      const rawRev = (row[mapping.revenueColIndex] ?? '').trim();
      if (isMissingCellValue(rawRev)) {
        invalidNumericCount += 1;
        if (excludedRowSamples.length < 15) {
          excludedRowSamples.push({
            rowNumber,
            reason: `Missing revenue value in "${mapping.revenueColumn}"`,
          });
        }
        continue;
      }
      revenue = parseFlexibleNumber(rawRev);
      if (revenue === null) {
        invalidNumericCount += 1;
        if (excludedRowSamples.length < 15) {
          excludedRowSamples.push({
            rowNumber,
            reason: `Non-numeric value "${rawRev.slice(0, 32)}" in "${mapping.revenueColumn}"`,
          });
        }
        continue;
      }
      if (revenue <= 0) {
        zeroOrNegativeMetricCount += 1;
      }
    }

    let quantity: number | null = null;
    if (mapping.quantityColIndex !== undefined) {
      const rawQty = (row[mapping.quantityColIndex] ?? '').trim();
      if (!isMissingCellValue(rawQty)) {
        const parsedQty = parseFlexibleNumber(rawQty);
        if (parsedQty !== null) quantity = parsedQty;
      }
    }

    const orderId =
      mapping.orderIdColIndex !== undefined &&
      !isMissingCellValue(row[mapping.orderIdColIndex])
        ? row[mapping.orderIdColIndex].trim()
        : null;

    const category =
      mapping.categoryColIndex !== undefined &&
      !isMissingCellValue(row[mapping.categoryColIndex])
        ? row[mapping.categoryColIndex].trim()
        : null;

    const extraNumerics: Record<string, number> = {};
    for (const extra of mapping.extraNumericColumns) {
      const n = parseFlexibleNumber((row[extra.colIndex] ?? '').trim());
      if (n !== null) {
        extraNumerics[extra.header] = n;
      }
    }

    validRows.push({
      rowNumber,
      rawRow: row,
      dateParts,
      dateKey: dateParts ? ymdToKey(dateParts) : null,
      epochDay: dateParts ? ymdToEpochDay(dateParts) : null,
      revenue,
      orderId,
      quantity,
      category,
      extraNumerics,
    });
  }

  const excludedRowCount = matrix.rows.length - validRows.length;
  const validationWarnings: string[] = [];
  if (excludedRowCount > 0) {
    validationWarnings.push(
      `Excluded ${excludedRowCount} row(s) with missing or invalid required values without inventing replacements.`
    );
  }

  const todayParts = getDatePartsInTimeZone(nowMs, timeZone);
  const todayEpoch = ymdToEpochDay(todayParts);
  const todayKey = ymdToKey(todayParts);
  const yesterdayKey = shiftEpochDayToKey(todayEpoch - 1);

  let currentRows: ParsedValidRow[] = [];
  let previousRows: ParsedValidRow[] = [];
  let currentPeriodLabel = 'Current Period';
  let previousPeriodLabel = 'Previous Period';
  let effectiveComparisonPeriod = comparisonPeriod;

  if (mapping.dateColIndex === undefined && comparisonPeriod !== 'all_rows') {
    effectiveComparisonPeriod = 'all_rows';
    validationWarnings.push(
      'No date column was detected in this sheet; calculated aggregate metrics across all valid rows instead of comparing date periods.'
    );
  }

  if (effectiveComparisonPeriod === 'today_vs_yesterday') {
    currentPeriodLabel = `Today (${todayKey})`;
    previousPeriodLabel = `Yesterday (${yesterdayKey})`;
    currentRows = validRows.filter((r) => r.dateKey === todayKey);
    previousRows = validRows.filter((r) => r.dateKey === yesterdayKey);
    if (currentRows.length === 0 && previousRows.length === 0 && validRows.length > 0) {
      const datedKeys = validRows
        .map((r) => r.dateKey)
        .filter((k): k is string => Boolean(k))
        .sort();
      const latestKey = datedKeys[datedKeys.length - 1];
      validationWarnings.push(
        `No rows matched today (${todayKey}) or yesterday (${yesterdayKey}) in timezone ${timeZone}. Latest valid date in sheet is ${latestKey ?? 'unknown'}.`
      );
    }
  } else if (effectiveComparisonPeriod === 'this_week_vs_last_week') {
    const todayDateUtc = new Date(todayEpoch * 86_400_000);
    const dayOfWeekMon0 = (todayDateUtc.getUTCDay() + 6) % 7;
    const startOfThisWeek = todayEpoch - dayOfWeekMon0;
    const startOfLastWeek = startOfThisWeek - 7;
    const endOfLastWeek = startOfThisWeek - 1;
    currentPeriodLabel = `This week (${shiftEpochDayToKey(startOfThisWeek)} to ${todayKey})`;
    previousPeriodLabel = `Last week (${shiftEpochDayToKey(startOfLastWeek)} to ${shiftEpochDayToKey(endOfLastWeek)})`;
    currentRows = validRows.filter(
      (r) => r.epochDay !== null && r.epochDay >= startOfThisWeek && r.epochDay <= todayEpoch
    );
    previousRows = validRows.filter(
      (r) => r.epochDay !== null && r.epochDay >= startOfLastWeek && r.epochDay <= endOfLastWeek
    );
  } else if (effectiveComparisonPeriod === 'month_to_date_vs_prior') {
    const currentYearMonth = todayKey.slice(0, 7);
    const prevMonthDate = new Date(Date.UTC(todayParts.year, todayParts.month - 2, 1));
    const prevYearMonth = `${prevMonthDate.getUTCFullYear()}-${String(
      prevMonthDate.getUTCMonth() + 1
    ).padStart(2, '0')}`;
    currentPeriodLabel = `Month to date (${currentYearMonth})`;
    previousPeriodLabel = `Prior month (${prevYearMonth})`;
    currentRows = validRows.filter((r) => r.dateKey?.startsWith(currentYearMonth));
    previousRows = validRows.filter((r) => r.dateKey?.startsWith(prevYearMonth));
  } else if (effectiveComparisonPeriod === 'custom_split') {
    const distinctSortedDates = Array.from(
      new Set(validRows.map((r) => r.dateKey).filter((k): k is string => Boolean(k)))
    ).sort();
    const mid = Math.ceil(distinctSortedDates.length / 2);
    const recentDates = new Set(distinctSortedDates.slice(mid > 0 ? distinctSortedDates.length - mid : 0));
    const earlierDates = new Set(
      distinctSortedDates.slice(0, distinctSortedDates.length - recentDates.size)
    );
    currentPeriodLabel =
      recentDates.size > 0
        ? `Recent window (${Array.from(recentDates)[0]} to ${Array.from(recentDates).slice(-1)[0]})`
        : 'Recent window';
    previousPeriodLabel =
      earlierDates.size > 0
        ? `Prior window (${Array.from(earlierDates)[0]} to ${Array.from(earlierDates).slice(-1)[0]})`
        : 'Prior window';
    currentRows = validRows.filter((r) => r.dateKey && recentDates.has(r.dateKey));
    previousRows = validRows.filter((r) => r.dateKey && earlierDates.has(r.dateKey));
  } else {
    currentPeriodLabel = 'All valid rows';
    previousPeriodLabel = 'No comparison baseline';
    currentRows = validRows;
    previousRows = [];
  }

  const currencySymbol = detectCurrencySymbolHint(matrix.rows, mapping.revenueColIndex);
  const hasPrevComparison = effectiveComparisonPeriod !== 'all_rows';

  const aggregatePeriod = (rowsSlice: ParsedValidRow[]) => {
    const hasRevenue = mapping.revenueColIndex !== undefined;
    const revValues = rowsSlice
      .map((r) => r.revenue)
      .filter((v): v is number => v !== null);
    const totalRevenue =
      hasRevenue && revValues.length > 0
        ? Math.round(revValues.reduce((a, b) => a + b, 0) * 100) / 100
        : hasRevenue
          ? 0
          : null;

    // Order count: if explicit orderIdColumn exists, count unique non-empty order IDs; otherwise count valid rows
    const orderIds =
      mapping.orderIdColIndex !== undefined
        ? new Set(rowsSlice.map((r) => r.orderId).filter((v): v is string => Boolean(v)))
        : null;
    const orderCount =
      orderIds && orderIds.size > 0 ? orderIds.size : rowsSlice.length;

    const avgOrderValue =
      totalRevenue !== null && orderCount > 0
        ? Math.round((totalRevenue / orderCount) * 100) / 100
        : null;

    const totalUnits =
      mapping.quantityColIndex !== undefined
        ? rowsSlice.reduce((sum, r) => sum + (r.quantity ?? 0), 0)
        : null;

    return {
      totalRevenue,
      orderCount,
      avgOrderValue,
      totalUnits,
      revCount: revValues.length,
    };
  };

  const currAgg = aggregatePeriod(currentRows);
  const prevAgg = aggregatePeriod(previousRows);
  const sourceDataRange = computeSourceDataRange({
    matrix,
    currentPeriodRows: currentRows.length,
    previousPeriodRows: previousRows.length,
  });

  const calculationsUsed: string[] = [];
  const metrics: SheetsCalculatedMetric[] = [];

  if (mapping.revenueColumn) {
    const revFormula = `SUM(valid numeric values in "${mapping.revenueColumn}") across ${sourceDataRange.fullRangeA1}`;
    calculationsUsed.push(`Total Revenue = ${revFormula}`);
    metrics.push({
      id: 'total_revenue',
      label: 'Total Revenue',
      currentValue: currAgg.totalRevenue,
      previousValue: hasPrevComparison ? prevAgg.totalRevenue : null,
      formattedCurrent: formatMetricValue(currAgg.totalRevenue, 'currency', currencySymbol),
      formattedPrevious: hasPrevComparison
        ? formatMetricValue(prevAgg.totalRevenue, 'currency', currencySymbol)
        : '—',
      absoluteChange:
        hasPrevComparison && currAgg.totalRevenue !== null && prevAgg.totalRevenue !== null
          ? Math.round((currAgg.totalRevenue - prevAgg.totalRevenue) * 100) / 100
          : null,
      percentChange: hasPrevComparison
        ? computePercentChange(currAgg.totalRevenue, prevAgg.totalRevenue)
        : null,
      formulaDescription: revFormula,
      sourceColumn: mapping.revenueColumn,
      sampleSizeCurrent: currAgg.revCount,
      sampleSizePrevious: prevAgg.revCount,
    });
  }

  const orderFormula = mapping.orderIdColumn
    ? `COUNT(distinct non-empty "${mapping.orderIdColumn}" in valid rows)`
    : `COUNT(valid rows in ${sourceDataRange.fullRangeA1})`;
  calculationsUsed.push(`Number of Orders = ${orderFormula}`);
  metrics.push({
    id: 'order_count',
    label: 'Number of Orders',
    currentValue: currAgg.orderCount,
    previousValue: hasPrevComparison ? prevAgg.orderCount : null,
    formattedCurrent: formatMetricValue(currAgg.orderCount, 'integer'),
    formattedPrevious: hasPrevComparison
      ? formatMetricValue(prevAgg.orderCount, 'integer')
      : '—',
    absoluteChange: hasPrevComparison ? currAgg.orderCount - prevAgg.orderCount : null,
    percentChange: hasPrevComparison
      ? computePercentChange(currAgg.orderCount, prevAgg.orderCount)
      : null,
    formulaDescription: orderFormula,
    sourceColumn: mapping.orderIdColumn ?? mapping.revenueColumn,
    sampleSizeCurrent: currentRows.length,
    sampleSizePrevious: previousRows.length,
  });

  if (mapping.revenueColumn) {
    const aovFormula = `Total Revenue / Number of Orders (only when Orders > 0; never estimated)`;
    calculationsUsed.push(`Average Order Value = ${aovFormula}`);
    metrics.push({
      id: 'average_order_value',
      label: 'Average Order Value',
      currentValue: currAgg.avgOrderValue,
      previousValue: hasPrevComparison ? prevAgg.avgOrderValue : null,
      formattedCurrent: formatMetricValue(
        currAgg.avgOrderValue,
        'currency',
        currencySymbol
      ),
      formattedPrevious: hasPrevComparison
        ? formatMetricValue(prevAgg.avgOrderValue, 'currency', currencySymbol)
        : '—',
      absoluteChange:
        hasPrevComparison &&
        currAgg.avgOrderValue !== null &&
        prevAgg.avgOrderValue !== null
          ? Math.round((currAgg.avgOrderValue - prevAgg.avgOrderValue) * 100) / 100
          : null,
      percentChange: hasPrevComparison
        ? computePercentChange(currAgg.avgOrderValue, prevAgg.avgOrderValue)
        : null,
      formulaDescription: aovFormula,
      sourceColumn: mapping.revenueColumn,
      sampleSizeCurrent: currAgg.orderCount,
      sampleSizePrevious: prevAgg.orderCount,
    });
  }

  if (mapping.quantityColumn && currAgg.totalUnits !== null) {
    const qtyFormula = `SUM(valid numeric values in "${mapping.quantityColumn}")`;
    calculationsUsed.push(`${mapping.quantityColumn} = ${qtyFormula}`);
    metrics.push({
      id: 'total_units',
      label: mapping.quantityColumn,
      currentValue: currAgg.totalUnits,
      previousValue: hasPrevComparison ? prevAgg.totalUnits : null,
      formattedCurrent: formatMetricValue(currAgg.totalUnits, 'integer'),
      formattedPrevious: hasPrevComparison
        ? formatMetricValue(prevAgg.totalUnits, 'integer')
        : '—',
      absoluteChange:
        hasPrevComparison && prevAgg.totalUnits !== null
          ? currAgg.totalUnits - prevAgg.totalUnits
          : null,
      percentChange: hasPrevComparison
        ? computePercentChange(currAgg.totalUnits, prevAgg.totalUnits)
        : null,
      formulaDescription: qtyFormula,
      sourceColumn: mapping.quantityColumn,
      sampleSizeCurrent: currentRows.length,
      sampleSizePrevious: previousRows.length,
    });
  }

  // Group breakdown when category column exists
  let groupBreakdown: SheetsAutomatedReport['groupBreakdown'];
  if (mapping.categoryColumn) {
    const groupMap = new Map<
      string,
      { currentCount: number; previousCount: number; currentRevenue: number; previousRevenue: number }
    >();
    for (const r of currentRows) {
      const key = r.category || '(Unspecified)';
      const entry = groupMap.get(key) ?? {
        currentCount: 0,
        previousCount: 0,
        currentRevenue: 0,
        previousRevenue: 0,
      };
      entry.currentCount += 1;
      entry.currentRevenue = Math.round((entry.currentRevenue + (r.revenue ?? 0)) * 100) / 100;
      groupMap.set(key, entry);
    }
    for (const r of previousRows) {
      const key = r.category || '(Unspecified)';
      const entry = groupMap.get(key) ?? {
        currentCount: 0,
        previousCount: 0,
        currentRevenue: 0,
        previousRevenue: 0,
      };
      entry.previousCount += 1;
      entry.previousRevenue = Math.round((entry.previousRevenue + (r.revenue ?? 0)) * 100) / 100;
      groupMap.set(key, entry);
    }
    const groups = Array.from(groupMap.entries())
      .sort((a, b) => b[1].currentRevenue - a[1].currentRevenue || b[1].currentCount - a[1].currentCount)
      .slice(0, 12)
      .map(([groupValue, data]) => ({
        groupValue,
        currentCount: data.currentCount,
        previousCount: data.previousCount,
        currentRevenue: data.currentRevenue,
        previousRevenue: data.previousRevenue,
        percentChange: hasPrevComparison
          ? computePercentChange(data.currentRevenue, data.previousRevenue)
          : null,
      }));
    if (groups.length > 0) {
      groupBreakdown = {
        groupColumn: mapping.categoryColumn,
        groups,
      };
    }
  }

  // Step 6: Detect unusual changes deterministically
  const unusualChanges: SheetsUnusualChange[] = [];

  for (const m of metrics) {
    if (hasPrevComparison && m.previousValue !== null && m.previousValue > 0 && m.currentValue === 0) {
      unusualChanges.push({
        severity: 'alert',
        title: `${m.label} dropped to 0`,
        description: `${m.label} fell from ${m.formattedPrevious} (${previousPeriodLabel}) to ${m.formattedCurrent} (${currentPeriodLabel}).`,
        metricId: m.id,
        percentChange: -100,
      });
    } else if (m.percentChange !== null && Math.abs(m.percentChange) >= 25) {
      const absPct = Math.abs(m.percentChange);
      unusualChanges.push({
        severity: absPct >= 50 ? 'alert' : 'warning',
        title: `${m.label} ${m.percentChange >= 0 ? 'surged' : 'dropped'} ${absPct}%`,
        description: `${m.label} changed from ${m.formattedPrevious} to ${m.formattedCurrent} (${
          m.percentChange >= 0 ? '+' : ''
        }${m.percentChange}%).`,
        metricId: m.id,
        percentChange: m.percentChange,
      });
    }
  }

  // Row-level transaction outlier detection
  const currentRevs = currentRows
    .filter((r) => r.revenue !== null)
    .map((r) => ({ rowNumber: r.rowNumber, val: r.revenue as number }));
  if (currentRevs.length >= 4) {
    const sortedVals = [...currentRevs].map((x) => x.val).sort((a, b) => a - b);
    const median = sortedVals[Math.floor(sortedVals.length / 2)];
    if (median > 0) {
      const highOutliers = currentRevs.filter((x) => x.val >= median * 3);
      if (highOutliers.length > 0) {
        unusualChanges.push({
          severity: 'info',
          title: `${highOutliers.length} high-value order outlier(s) detected`,
          description: `Row(s) ${highOutliers
            .slice(0, 5)
            .map((o) => `#${o.rowNumber} (${formatMetricValue(o.val, 'currency', currencySymbol)})`)
            .join(', ')} are >= 3x the median order value (${formatMetricValue(
            median,
            'currency',
            currencySymbol
          )}).`,
          rowNumbers: highOutliers.map((o) => o.rowNumber),
        });
      }
    }
  }

  if (zeroOrNegativeMetricCount > 0) {
    unusualChanges.push({
      severity: 'warning',
      title: `${zeroOrNegativeMetricCount} zero or negative revenue row(s)`,
      description: `Found ${zeroOrNegativeMetricCount} row(s) with <= 0 amount in "${mapping.revenueColumn}" (possible refunds, cancellations, or credits).`,
    });
  }

  if (excludedRowCount > 0) {
    const ratio = matrix.rows.length > 0 ? excludedRowCount / matrix.rows.length : 0;
    unusualChanges.push({
      severity: ratio >= 0.15 ? 'warning' : 'info',
      title: `${excludedRowCount} incomplete row(s) excluded from calculations`,
      description: `Missing/invalid cells detected (${missingValueCount} missing cells, ${invalidDateCount} bad dates, ${invalidNumericCount} non-numeric amounts). No missing values were invented.`,
      rowNumbers: excludedRowSamples.map((s) => s.rowNumber),
    });
  }

  if (groupBreakdown) {
    for (const grp of groupBreakdown.groups) {
      if (grp.percentChange !== null && Math.abs(grp.percentChange) >= 40) {
        unusualChanges.push({
          severity: Math.abs(grp.percentChange) >= 75 ? 'alert' : 'warning',
          title: `${groupBreakdown.groupColumn} "${grp.groupValue}" shifted ${
            grp.percentChange >= 0 ? '+' : ''
          }${grp.percentChange}%`,
          description: `Revenue for "${grp.groupValue}" moved from ${formatMetricValue(
            grp.previousRevenue,
            'currency',
            currencySymbol
          )} to ${formatMetricValue(grp.currentRevenue, 'currency', currencySymbol)}.`,
          percentChange: grp.percentChange,
        });
      }
    }
  }

  return {
    reportId: `shr_${nowMs}_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    generatedAtMs: nowMs,
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    timeZone,
    comparisonPeriod: effectiveComparisonPeriod,
    currentPeriodLabel,
    previousPeriodLabel,
    sourceDataRange,
    columnMapping: mapping,
    validation: {
      totalRowsInspected: matrix.rows.length,
      validDataRows: validRows.length,
      excludedRowCount,
      missingValueCount,
      invalidDateCount,
      invalidNumericCount,
      zeroOrNegativeMetricCount,
      excludedRowSamples,
      warnings: validationWarnings,
    },
    metrics,
    calculationsUsed,
    groupBreakdown,
    unusualChanges,
  };
}

export async function generateReadableAutomatedReportText(params: {
  core: Omit<
    SheetsAutomatedReport,
    'headline' | 'narrative' | 'markdownReport' | 'savedDestinations' | 'notificationSent'
  >;
  instruction?: string;
  useAi?: boolean;
}): Promise<{ headline: string; narrative: string; markdownReport: string }> {
  const { core } = params;
  const revMetric = core.metrics.find((m) => m.id === 'total_revenue');
  const ordMetric = core.metrics.find((m) => m.id === 'order_count');
  const aovMetric = core.metrics.find((m) => m.id === 'average_order_value');

  const headlineParts: string[] = [];
  if (revMetric) {
    const delta =
      revMetric.percentChange !== null
        ? ` (${revMetric.percentChange >= 0 ? '+' : ''}${revMetric.percentChange}% vs ${core.previousPeriodLabel})`
        : '';
    headlineParts.push(`Revenue ${revMetric.formattedCurrent}${delta}`);
  }
  if (ordMetric) {
    headlineParts.push(`${ordMetric.formattedCurrent} orders`);
  }
  if (aovMetric) {
    headlineParts.push(`AOV ${aovMetric.formattedCurrent}`);
  }

  let headline = `${core.spreadsheetTitle} (${core.sheetTab}): ${
    headlineParts.join(' · ') || 'Report ready'
  }`;

  const summarySentences: string[] = [
    `Analysed ${core.sourceDataRange.fullRangeA1} (${core.sourceDataRange.rowsScanned} rows scanned, ${core.validation.validDataRows} valid).`,
  ];
  for (const m of core.metrics) {
    const prevPart =
      m.previousValue !== null
        ? ` vs ${m.formattedPrevious} in ${core.previousPeriodLabel}${
            m.percentChange !== null
              ? ` (${m.percentChange >= 0 ? '+' : ''}${m.percentChange}%)`
              : ''
          }`
        : '';
    summarySentences.push(`${m.label}: ${m.formattedCurrent}${prevPart}.`);
  }
  if (core.unusualChanges.length > 0) {
    summarySentences.push(
      `Notable findings: ${core.unusualChanges
        .slice(0, 3)
        .map((u) => u.title)
        .join('; ')}.`
    );
  }
  if (core.validation.excludedRowCount > 0) {
    summarySentences.push(
      `${core.validation.excludedRowCount} incomplete row(s) were excluded without inventing missing values.`
    );
  }

  let narrative = summarySentences.join(' ');

  const canUseAi =
    params.useAi !== false &&
    Boolean(process.env.GEMINI_API_KEY?.trim()) &&
    process.env.GEMINI_API_KEY?.trim() !== 'MY_GEMINI_API_KEY';

  if (canUseAi) {
    try {
      const groundedFacts = {
        spreadsheetTitle: core.spreadsheetTitle,
        sheetTab: core.sheetTab,
        sourceDataRange: core.sourceDataRange,
        currentPeriodLabel: core.currentPeriodLabel,
        previousPeriodLabel: core.previousPeriodLabel,
        metrics: core.metrics.map((m) => ({
          label: m.label,
          current: m.formattedCurrent,
          previous: m.formattedPrevious,
          percentChange: m.percentChange,
          formula: m.formulaDescription,
        })),
        calculationsUsed: core.calculationsUsed,
        validation: {
          totalRowsInspected: core.validation.totalRowsInspected,
          validDataRows: core.validation.validDataRows,
          excludedRowCount: core.validation.excludedRowCount,
          missingValueCount: core.validation.missingValueCount,
        },
        unusualChanges: core.unusualChanges.map((u) => ({
          severity: u.severity,
          title: u.title,
          description: u.description,
        })),
      };

      const { response } = await generateContentWithFallback(
        {
          contents: [
            'Write a crisp, executive-ready summary headline (1 line, max 120 chars) and narrative (2-4 concise sentences) strictly from the verified spreadsheet metrics JSON below.',
            `User goal: ${params.instruction || 'Automated spreadsheet sales report'}`,
            `Verified JSON: ${JSON.stringify(groundedFacts)}`,
            'CRITICAL RULES: Never invent, estimate, or alter any number, percentage, date, or cell range. Explicitly cite the exact source range and note any excluded missing rows if > 0.',
          ].join('\n\n'),
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                headline: { type: Type.STRING },
                narrative: { type: Type.STRING },
              },
              required: ['headline', 'narrative'],
            },
          },
        },
        {
          callerContext: 'execution',
          maxRetriesPerModel: 1,
          attemptTimeoutMs: 12_000,
          totalBudgetMs: 18_000,
        }
      );

      const text = response.text?.trim();
      if (text) {
        const parsed = JSON.parse(text) as { headline?: unknown; narrative?: unknown };
        if (typeof parsed.headline === 'string' && parsed.headline.trim().length >= 8) {
          headline = parsed.headline.trim().slice(0, 160);
        }
        if (typeof parsed.narrative === 'string' && parsed.narrative.trim().length >= 16) {
          narrative = parsed.narrative.trim().slice(0, 1200);
        }
      }
    } catch {
      // Deterministic grounded narrative already computed above
    }
  }

  const lines: string[] = [
    `# ${headline}`,
    '',
    narrative,
    '',
    '## Source Data Range',
    `- Spreadsheet: **${core.spreadsheetTitle}** (${core.sheetTab})`,
    `- Range analysed: \`${core.sourceDataRange.fullRangeA1}\` (${core.sourceDataRange.rowsScanned} rows scanned; ${core.sourceDataRange.currentPeriodRows} in ${core.currentPeriodLabel}; ${core.sourceDataRange.previousPeriodRows} in ${core.previousPeriodLabel})`,
    `- Timezone: ${core.timeZone}`,
    '',
    '## Key Metrics & Period Comparison',
    '| Metric | Current Period | Previous Period | Change | Formula Used |',
    '| --- | --- | --- | --- | --- |',
    ...core.metrics.map((m) => {
      const pct =
        m.percentChange !== null
          ? `${m.percentChange >= 0 ? '+' : ''}${m.percentChange}%`
          : '—';
      return `| ${m.label} | ${m.formattedCurrent} | ${m.formattedPrevious} | ${pct} | ${m.formulaDescription} |`;
    }),
    '',
    '## Calculations Used & Data Integrity',
    ...core.calculationsUsed.map((c) => `- ${c}`),
    `- Valid data rows: ${core.validation.validDataRows} / ${core.validation.totalRowsInspected} (missing cells: ${core.validation.missingValueCount}, excluded incomplete rows: ${core.validation.excludedRowCount} — no missing values invented).`,
  ];

  if (core.unusualChanges.length > 0) {
    lines.push('', '## Unusual Changes Detected');
    for (const item of core.unusualChanges) {
      lines.push(`- **[${item.severity.toUpperCase()}] ${item.title}**: ${item.description}`);
    }
  }

  if (core.groupBreakdown && core.groupBreakdown.groups.length > 0) {
    lines.push('', `## Breakdown by ${core.groupBreakdown.groupColumn}`);
    for (const grp of core.groupBreakdown.groups) {
      const pct =
        grp.percentChange !== null
          ? ` (${grp.percentChange >= 0 ? '+' : ''}${grp.percentChange}%)`
          : '';
      lines.push(
        `- **${grp.groupValue}**: ${grp.currentCount} orders, revenue ${grp.currentRevenue}${pct}`
      );
    }
  }

  return {
    headline,
    narrative,
    markdownReport: lines.join('\n'),
  };
}

export async function loadSheetStructureBaseline(
  uid: string,
  workflowId: string
): Promise<SheetsStructureBaseline | null> {
  try {
    const db = getAdminFirestore();
    const snap = await db
      .collection('users')
      .doc(uid)
      .collection('sheetsReportBaselines')
      .doc(workflowId)
      .get();
    if (!snap.exists) return null;
    const data = snap.data() as SheetsStructureBaseline | undefined;
    if (!data || !Array.isArray(data.headers)) return null;
    return data;
  } catch {
    return null;
  }
}

export async function saveSheetStructureBaseline(
  uid: string,
  baseline: SheetsStructureBaseline
): Promise<void> {
  const db = getAdminFirestore();
  await db
    .collection('users')
    .doc(uid)
    .collection('sheetsReportBaselines')
    .doc(baseline.workflowId)
    .set({
      ...baseline,
      updatedAt: FieldValue.serverTimestamp(),
    });
}

export async function createFlowPilotNotification(input: {
  uid: string;
  workflowId: string;
  workflowName: string;
  executionId?: string;
  kind: FlowPilotNotificationRecord['kind'];
  title: string;
  message: string;
  destinationSummary?: string;
}): Promise<FlowPilotNotificationRecord> {
  const createdAtMs = Date.now();
  const id = `ntf_${createdAtMs}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const record: FlowPilotNotificationRecord = {
    id,
    uid: input.uid,
    workflowId: input.workflowId,
    workflowName: input.workflowName,
    ...(input.executionId ? { executionId: input.executionId } : {}),
    kind: input.kind,
    title: input.title.slice(0, 160),
    message: input.message.slice(0, 500),
    read: false,
    createdAtMs,
    ...(input.destinationSummary
      ? { destinationSummary: input.destinationSummary.slice(0, 200) }
      : {}),
  };

  try {
    const db = getAdminFirestore();
    await db
      .collection('users')
      .doc(input.uid)
      .collection('notifications')
      .doc(id)
      .set({
        ...record,
        createdAt: FieldValue.serverTimestamp(),
      });
  } catch (err) {
    safeLogWarn('sheets_reporting', 'Failed to persist notification', err);
  }
  return record;
}

export async function listUserNotifications(
  uid: string,
  limit = 25
): Promise<{ notifications: FlowPilotNotificationRecord[]; unreadCount: number }> {
  try {
    const db = getAdminFirestore();
    const snap = await db
      .collection('users')
      .doc(uid)
      .collection('notifications')
      .orderBy('createdAtMs', 'desc')
      .limit(Math.min(Math.max(limit, 1), 60))
      .get();
    const notifications = snap.docs.map((d) => d.data() as FlowPilotNotificationRecord);
    const unreadCount = notifications.filter((n) => !n.read).length;
    return { notifications, unreadCount };
  } catch {
    return { notifications: [], unreadCount: 0 };
  }
}

export async function markUserNotificationsRead(
  uid: string,
  notificationIds?: string[]
): Promise<number> {
  const db = getAdminFirestore();
  const colRef = db.collection('users').doc(uid).collection('notifications');
  let updated = 0;

  if (Array.isArray(notificationIds) && notificationIds.length > 0) {
    const batch = db.batch();
    for (const id of notificationIds.slice(0, 50)) {
      batch.set(colRef.doc(id), { read: true }, { merge: true });
      updated += 1;
    }
    await batch.commit();
    return updated;
  }

  const snap = await colRef.where('read', '==', false).limit(50).get();
  if (snap.empty) return 0;
  const batch = db.batch();
  for (const docSnap of snap.docs) {
    batch.set(docSnap.ref, { read: true }, { merge: true });
    updated += 1;
  }
  await batch.commit();
  return updated;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildReportHtmlDocument(report: SheetsAutomatedReport): string {
  const metricRows = report.metrics
    .map((m) => {
      const pct =
        m.percentChange !== null
          ? `${m.percentChange >= 0 ? '+' : ''}${m.percentChange}%`
          : '—';
      return `<tr>
        <td style="padding:6px 10px;border:1px solid #e5e5e5;"><strong>${escapeHtml(m.label)}</strong></td>
        <td style="padding:6px 10px;border:1px solid #e5e5e5;">${escapeHtml(m.formattedCurrent)}</td>
        <td style="padding:6px 10px;border:1px solid #e5e5e5;">${escapeHtml(m.formattedPrevious)}</td>
        <td style="padding:6px 10px;border:1px solid #e5e5e5;">${escapeHtml(pct)}</td>
        <td style="padding:6px 10px;border:1px solid #e5e5e5;font-size:12px;color:#555;">${escapeHtml(m.formulaDescription)}</td>
      </tr>`;
    })
    .join('\n');

  const unusualHtml =
    report.unusualChanges.length > 0
      ? `<h3>Unusual Changes Detected</h3><ul>${report.unusualChanges
          .map(
            (u) =>
              `<li><strong>[${escapeHtml(u.severity.toUpperCase())}] ${escapeHtml(
                u.title
              )}</strong>: ${escapeHtml(u.description)}</li>`
          )
          .join('')}</ul>`
      : '';

  return `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;color:#111;line-height:1.5;">
  <h2>${escapeHtml(report.headline)}</h2>
  <p>${escapeHtml(report.narrative)}</p>
  <p><strong>Source Data Range:</strong> <code>${escapeHtml(
    report.sourceDataRange.fullRangeA1
  )}</code> on "${escapeHtml(report.spreadsheetTitle)}" (${
    report.sourceDataRange.rowsScanned
  } rows scanned; ${report.sourceDataRange.currentPeriodRows} current vs ${
    report.sourceDataRange.previousPeriodRows
  } previous; Timezone: ${escapeHtml(report.timeZone)})</p>
  <h3>Metrics &amp; Period Comparison (${escapeHtml(report.currentPeriodLabel)} vs ${escapeHtml(
    report.previousPeriodLabel
  )})</h3>
  <table style="border-collapse:collapse;width:100%;max-width:760px;">
    <thead>
      <tr style="background:#f7f7f7;">
        <th style="padding:6px 10px;border:1px solid #e5e5e5;text-align:left;">Metric</th>
        <th style="padding:6px 10px;border:1px solid #e5e5e5;text-align:left;">Current</th>
        <th style="padding:6px 10px;border:1px solid #e5e5e5;text-align:left;">Previous</th>
        <th style="padding:6px 10px;border:1px solid #e5e5e5;text-align:left;">Change</th>
        <th style="padding:6px 10px;border:1px solid #e5e5e5;text-align:left;">Formula</th>
      </tr>
    </thead>
    <tbody>${metricRows}</tbody>
  </table>
  ${unusualHtml}
  <h3>Calculations &amp; Validation</h3>
  <ul>${report.calculationsUsed
    .map((c) => `<li>${escapeHtml(c)}</li>`)
    .join('')}</ul>
  <p><strong>Data integrity:</strong> ${report.validation.validDataRows} valid of ${
    report.validation.totalRowsInspected
  } rows inspected (${report.validation.excludedRowCount} excluded; ${
    report.validation.missingValueCount
  } missing cells; zero missing values invented).</p>
</body>
</html>`;
}

export async function deliverAutomatedReportToDestinations(params: {
  uid: string;
  workflowId: string;
  executionId: string;
  report: SheetsAutomatedReport;
  destinations: SheetsReportDestinationType[];
  config: SafeConfigMap;
  accountEmail?: string;
  makeSheetsFetcher: (scopes: string[]) => SheetsApiFetcher;
  makeDriveFetcher: (scopes: string[]) => DriveApiFetcher;
  sendGmailRaw: (rawMimeBase64Url: string) => Promise<{ id?: string }>;
  verifyGmailReportNotAlreadySent?: (
    idempotencyKey: string,
    toEmail: string
  ) => Promise<{ id: string } | null>;
}): Promise<SheetsSavedDestinationResult[]> {
  const { report, destinations, config } = params;
  const results: SheetsSavedDestinationResult[] = [];

  for (const dest of destinations) {
    if (dest === 'in_app') {
      results.push({
        destination: 'in_app',
        status: 'saved',
        targetLabel: 'FlowPilot Activity & Report Viewer',
        resourceId: report.reportId,
        detail: 'Saved full automated report with source ranges and calculations in FlowPilot.',
      });
      continue;
    }

    if (dest === 'sheets_tab') {
      try {
        const tabName =
          typeof config.summaryTabName === 'string' && config.summaryTabName.trim()
            ? config.summaryTabName.trim().slice(0, 60)
            : `${report.sheetTab} Report`;

        const sheetRows: (string | number)[][] = [
          ['FlowPilot Automated Report', report.spreadsheetTitle, report.sheetTab],
          ['Generated At', new Date(report.generatedAtMs).toISOString(), 'Timezone', report.timeZone],
          ['Source Data Range', report.sourceDataRange.fullRangeA1, 'Rows Scanned', report.sourceDataRange.rowsScanned],
          ['Current Period', report.currentPeriodLabel, 'Previous Period', report.previousPeriodLabel],
          ['Executive Summary', report.narrative],
          [],
          ['Metric', 'Current Value', 'Previous Value', '% Change', 'Formula Used'],
          ...report.metrics.map((m) => [
            m.label,
            m.formattedCurrent,
            m.formattedPrevious,
            m.percentChange !== null ? `${m.percentChange >= 0 ? '+' : ''}${m.percentChange}%` : '—',
            m.formulaDescription,
          ]),
          [],
          ['Validation & Integrity', `Valid rows: ${report.validation.validDataRows}`, `Excluded rows: ${report.validation.excludedRowCount}`, `Missing cells: ${report.validation.missingValueCount}`, 'No missing values invented'],
        ];

        if (report.unusualChanges.length > 0) {
          sheetRows.push([], ['Unusual Changes', 'Severity', 'Detail']);
          for (const u of report.unusualChanges) {
            sheetRows.push([u.title, u.severity.toUpperCase(), u.description]);
          }
        }

        const writeApi = params.makeSheetsFetcher([
          'https://www.googleapis.com/auth/spreadsheets',
        ]);
        const applyRes = await applyApprovedSheetsPlan({
          uid: params.uid,
          apiFetch: writeApi,
          writeSummaryTab: true,
          source: 'workflow',
          executionId: params.executionId,
          workflowId: params.workflowId,
          plan: {
            planId: `report-${params.executionId || report.reportId}`,
            planHash: `report-${params.executionId || report.reportId}`,
            operationType: 'create_summary',
            spreadsheetId: report.spreadsheetId,
            spreadsheetTitle: report.spreadsheetTitle,
            sheetTab: report.sheetTab,
            cellChanges: [],
            appendedRows: [],
            summaryTabPreview: {
              tabName,
              rows: sheetRows,
            },
            skippedFormulaCount: 0,
            skippedProtectedCount: 0,
            skippedDuplicateCount: 0,
            readyChangeCount: sheetRows.length,
            warnings: [],
            summary: report.headline,
            createdAtMs: report.generatedAtMs,
          },
        });

        results.push({
          destination: 'sheets_tab',
          status: 'saved',
          targetLabel: `${report.spreadsheetTitle} / ${applyRes.summaryTabWritten || tabName}`,
          resourceId: report.spreadsheetId,
          detail: `Wrote automated report to Google Sheets tab "${applyRes.summaryTabWritten || tabName}".`,
        });
      } catch (err) {
        results.push({
          destination: 'sheets_tab',
          status: 'failed',
          targetLabel: `${report.spreadsheetTitle} Summary Tab`,
          detail: err instanceof Error ? err.message : 'Failed to write Google Sheets summary tab.',
        });
      }
      continue;
    }

    if (dest === 'drive_doc') {
      try {
        const folderPath =
          typeof config.destinationTarget === 'string' &&
          config.destinationTarget.trim() &&
          !config.destinationTarget.includes('@')
            ? config.destinationTarget.trim()
            : 'FlowPilot Reports';
        const driveWriteScopes = ['https://www.googleapis.com/auth/drive.file'];
        const apiFetch = params.makeDriveFetcher(driveWriteScopes);
        const folderRes = await resolveOrCreateDriveFolderPathDetailed(
          apiFetch,
          folderPath,
          {
            createIfMissing: true,
            includeSharedDrives: true,
            requiredReadScopes: driveWriteScopes,
            requiredWriteScopes: driveWriteScopes,
          }
        );

        const dateStamp = new Date(report.generatedAtMs).toISOString().slice(0, 10);
        const docTitle = `${report.spreadsheetTitle} - ${report.sheetTab} Report (${dateStamp})`;
        const execKey = params.executionId || report.reportId;

        let existingDoc: { id: string; name?: string; webViewLink?: string } | null = null;
        try {
          const safeExec = execKey.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
          const checkParams = new URLSearchParams({
            q: `appProperties has { key='flowpilotExecutionId' and value='${safeExec}' } and trashed = false`,
            pageSize: '1',
            fields: 'files(id,name,webViewLink)',
            supportsAllDrives: 'true',
            includeItemsFromAllDrives: 'true',
          });
          const checkRes = await apiFetch({
            url: `https://www.googleapis.com/drive/v3/files?${checkParams.toString()}`,
            requiredScopes: driveWriteScopes,
          });
          if (checkRes.ok) {
            const checkJson = (await checkRes.json().catch(() => ({}))) as {
              files?: Array<{ id?: string; name?: string; webViewLink?: string }>;
            };
            const first = checkJson.files?.[0];
            if (first?.id) {
              existingDoc = {
                id: first.id,
                name: first.name,
                webViewLink: first.webViewLink,
              };
            }
          }
        } catch {
          // Proceed cleanly if Drive metadata search fails transiently
        }

        if (existingDoc) {
          results.push({
            destination: 'drive_doc',
            status: 'saved',
            targetLabel: `${folderRes?.folderPath || folderPath} / ${existingDoc.name || docTitle}`,
            resourceId: existingDoc.id,
            webViewLink: existingDoc.webViewLink,
            detail: `Reused existing Google Doc report in "${folderRes?.folderPath || folderPath}" (prevented duplicate upload on retry).`,
          });
          continue;
        }

        const boundary = `fp_doc_${randomBytes(10).toString('hex')}`;
        const metadataPart = JSON.stringify({
          name: docTitle,
          mimeType: 'application/vnd.google-apps.document',
          ...(folderRes?.folder?.id ? { parents: [folderRes.folder.id] } : {}),
          appProperties: {
            flowpilotExecutionId: execKey,
            flowpilotReportId: report.reportId,
          },
        });
        const htmlContent = buildReportHtmlDocument(report);
        const multipartBody = Buffer.concat([
          Buffer.from(
            `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataPart}\r\n--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n`,
            'utf8'
          ),
          Buffer.from(htmlContent, 'utf8'),
          Buffer.from(`\r\n--${boundary}--`, 'utf8'),
        ]);

        const uploadRes = await apiFetch({
          url: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink',
          method: 'POST',
          headers: {
            'Content-Type': `multipart/related; boundary=${boundary}`,
          },
          body: multipartBody,
          requiredScopes: driveWriteScopes,
        });

        if (!uploadRes.ok) {
          const text = await uploadRes.text().catch(() => '');
          throw new Error(`Drive report upload failed (${uploadRes.status}): ${text.slice(0, 140)}`);
        }

        const uploaded = (await uploadRes.json().catch(() => ({}))) as {
          id?: string;
          name?: string;
          webViewLink?: string;
        };

        results.push({
          destination: 'drive_doc',
          status: 'saved',
          targetLabel: `${folderRes?.folderPath || folderPath} / ${uploaded.name || docTitle}`,
          resourceId: uploaded.id,
          webViewLink: uploaded.webViewLink,
          detail: `Saved Google Doc report to "${folderRes?.folderPath || folderPath}".`,
        });
      } catch (err) {
        results.push({
          destination: 'drive_doc',
          status: 'failed',
          targetLabel: 'Google Drive Document',
          detail: err instanceof Error ? err.message : 'Failed to save report to Google Drive.',
        });
      }
      continue;
    }

    if (dest === 'gmail_email') {
      try {
        const targetEmail =
          typeof config.destinationTarget === 'string' &&
          config.destinationTarget.includes('@')
            ? config.destinationTarget.trim()
            : params.accountEmail?.trim() || '';
        if (!targetEmail) {
          results.push({
            destination: 'gmail_email',
            status: 'skipped',
            targetLabel: 'Gmail email',
            detail: 'Skipped email delivery because no recipient email address was configured or connected.',
          });
          continue;
        }
        const reportIdemKey = `report-${(params.executionId || report.reportId).slice(0, 28)}`;
        if (params.verifyGmailReportNotAlreadySent) {
          const existingSent = await params
            .verifyGmailReportNotAlreadySent(reportIdemKey, targetEmail)
            .catch(() => null);
          if (existingSent) {
            results.push({
              destination: 'gmail_email',
              status: 'saved',
              targetLabel: targetEmail,
              resourceId: existingSent.id,
              detail: `Skipped duplicate report email to ${targetEmail} (already sent on earlier attempt).`,
            });
            continue;
          }
        }
        const subject = `FlowPilot Report: ${report.spreadsheetTitle} (${report.sheetTab})`.replace(
          /[\r\n]+/g,
          ' '
        );
        const rawMime = Buffer.from(
          [
            `To: ${targetEmail.replace(/[\r\n]+/g, ' ')}`,
            `Subject: ${subject}`,
            `X-FlowPilot-Idempotency: ${reportIdemKey}`,
            'Content-Type: text/plain; charset="UTF-8"',
            '',
            report.markdownReport,
          ].join('\r\n'),
          'utf8'
        ).toString('base64url');
        const sent = await params.sendGmailRaw(rawMime);
        results.push({
          destination: 'gmail_email',
          status: 'saved',
          targetLabel: targetEmail,
          resourceId: sent.id,
          detail: `Emailed formatted report to ${targetEmail}.`,
        });
      } catch (err) {
        results.push({
          destination: 'gmail_email',
          status: 'failed',
          targetLabel: 'Gmail email',
          detail: err instanceof Error ? err.message : 'Failed to send report via Gmail.',
        });
      }
    }
  }

  return results;
}

export async function runAutomatedSheetsReportingPipeline(params: {
  uid: string;
  workflowId: string;
  workflowName: string;
  executionId: string;
  instruction: string;
  config: SafeConfigMap;
  metadata: SpreadsheetMetadataInfo;
  matrix: SheetCellMatrix;
  accountEmail?: string;
  makeSheetsFetcher: (scopes: string[]) => SheetsApiFetcher;
  makeDriveFetcher: (scopes: string[]) => DriveApiFetcher;
  sendGmailRaw: (rawMimeBase64Url: string) => Promise<{ id?: string }>;
  verifyGmailReportNotAlreadySent?: (
    idempotencyKey: string,
    toEmail: string
  ) => Promise<{ id: string } | null>;
}): Promise<
  | {
      status: 'structure_changed_paused';
      alert: SheetsStructureChangeAlert;
    }
  | {
      status: 'completed';
      report: SheetsAutomatedReport;
    }
> {
  const { uid, workflowId, workflowName, executionId, metadata, matrix, config } = params;

  // Step 2: Identify relevant columns
  const mapping = await identifyRelevantSheetColumns({
    matrix,
    config,
    instruction: params.instruction,
    useAi: true,
  });

  // Structure-change guard: check against saved baseline
  const existingBaseline = await loadSheetStructureBaseline(uid, workflowId);
  if (existingBaseline && existingBaseline.spreadsheetId === matrix.spreadsheetId) {
    const structureAlert = detectSheetStructureChange({
      baseline: existingBaseline,
      currentHeaders: matrix.headers,
      spreadsheetId: matrix.spreadsheetId,
      spreadsheetTitle: matrix.spreadsheetTitle,
      sheetTab: matrix.sheetTab,
    });
    if (structureAlert) {
      await createFlowPilotNotification({
        uid,
        workflowId,
        workflowName,
        executionId,
        kind: 'sheets_structure_changed',
        title: `Workflow paused: "${matrix.spreadsheetTitle}" structure changed`,
        message: structureAlert.summary,
      });

      await recordSheetsAuditLog({
        uid,
        source: 'workflow',
        executionId,
        workflowId,
        operationType: 'create_summary',
        spreadsheetId: matrix.spreadsheetId,
        spreadsheetTitle: matrix.spreadsheetTitle,
        sheetTab: matrix.sheetTab,
        status: 'skipped',
        cellsModified: 0,
        rowsAppended: 0,
        skippedFormulas: 0,
        skippedProtected: 0,
        skippedDuplicates: 0,
        summary: structureAlert.summary,
      });

      return {
        status: 'structure_changed_paused',
        alert: structureAlert,
      };
    }
  } else {
    // Save initial schema baseline
    await saveSheetStructureBaseline(uid, {
      workflowId,
      spreadsheetId: matrix.spreadsheetId,
      spreadsheetTitle: matrix.spreadsheetTitle,
      sheetTab: matrix.sheetTab,
      headers: matrix.headers,
      normalizedHeaders: matrix.headers.map(normalizeHeaderName),
      criticalColumns: {
        ...(mapping.dateColumn ? { dateColumn: mapping.dateColumn } : {}),
        ...(mapping.revenueColumn ? { revenueColumn: mapping.revenueColumn } : {}),
        ...(mapping.orderIdColumn ? { orderIdColumn: mapping.orderIdColumn } : {}),
        ...(mapping.categoryColumn ? { categoryColumn: mapping.categoryColumn } : {}),
      },
      updatedAtMs: Date.now(),
    }).catch(() => {});
  }

  // Steps 3-6: Validate data, compute metrics, compare periods, detect unusual changes
  const comparisonPeriod = parseComparisonPeriodMode(
    config.comparisonPeriod,
    params.instruction
  );
  const core = validateAndComputePeriodReport({
    matrix,
    mapping,
    comparisonPeriod,
    timeZone: metadata.timeZone,
    locale: metadata.locale,
    config,
    instruction: params.instruction,
  });

  // Step 7: Generate readable report grounded strictly in verified metrics
  const textBundle = await generateReadableAutomatedReportText({
    core,
    instruction: params.instruction,
    useAi: true,
  });

  const draftReport: SheetsAutomatedReport = {
    ...core,
    ...textBundle,
    savedDestinations: [],
    notificationSent: false,
  };

  // Step 8: Save report to chosen destination(s)
  const destinations = parseReportingDestinations(config);
  const savedDestinations = await deliverAutomatedReportToDestinations({
    uid,
    workflowId,
    executionId,
    report: draftReport,
    destinations,
    config,
    accountEmail: params.accountEmail,
    makeSheetsFetcher: params.makeSheetsFetcher,
    makeDriveFetcher: params.makeDriveFetcher,
    sendGmailRaw: params.sendGmailRaw,
    verifyGmailReportNotAlreadySent: params.verifyGmailReportNotAlreadySent,
  });

  // Step 9: Notify user upon completion
  const savedTargetsSummary = savedDestinations
    .filter((d) => d.status === 'saved')
    .map((d) => d.targetLabel)
    .join(', ');

  await createFlowPilotNotification({
    uid,
    workflowId,
    workflowName,
    executionId,
    kind: 'sheets_report_ready',
    title: `Report ready: ${draftReport.headline}`,
    message: `${draftReport.narrative} Source range: ${draftReport.sourceDataRange.fullRangeA1}.`,
    destinationSummary: savedTargetsSummary || 'Saved in FlowPilot',
  });

  const finalReport: SheetsAutomatedReport = {
    ...draftReport,
    savedDestinations,
    notificationSent: true,
  };

  await recordSheetsAuditLog({
    uid,
    source: 'workflow',
    executionId,
    workflowId,
    operationType: 'create_summary',
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    status: 'applied',
    cellsModified: 0,
    rowsAppended: 0,
    skippedFormulas: matrix.formulaCellCount,
    skippedProtected: matrix.protectedCellCount,
    skippedDuplicates: 0,
    summary: finalReport.headline,
  });

  return {
    status: 'completed',
    report: finalReport,
  };
}
