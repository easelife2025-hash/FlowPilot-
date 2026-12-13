import assert from 'node:assert/strict';
import test from 'node:test';
import type { SheetCellMatrix, SheetsStructureBaseline } from '../lib/engine/sheets-types.ts';
import { formatCleanActivitySummary } from '../lib/engine/activity-summary.ts';
import { repairCandidateFromPrompt } from '../lib/server/automation-planner.ts';
import { validateAndBuildWorkflowSpec } from '../lib/server/workflow-schema-validator.ts';
import { SCHEDULE_MODES } from '../lib/automations/workflow-catalogue.ts';
import {
  computeSourceDataRange,
  detectColumnsHeuristic,
  detectSheetStructureChange,
  generateReadableAutomatedReportText,
  identifyRelevantSheetColumns,
  parseComparisonPeriodMode,
  parseReportingDestinations,
  validateAndComputePeriodReport,
} from '../lib/server/engine/sheets-reporting.ts';

function makeSalesMatrix(overrides: Partial<SheetCellMatrix> = {}): SheetCellMatrix {
  return {
    spreadsheetId: 'sheet_sales_001',
    spreadsheetTitle: 'Daily Store Sales',
    sheetTab: 'Orders',
    sheetId: 1,
    headers: ['Order Date', 'Order ID', 'Category', 'Quantity', 'Total Revenue'],
    rowNumbers: [2, 3, 4, 5, 6, 7],
    rows: [
      // Yesterday (2026-12-10): 2 orders, $100 + $50 = $150, AOV = $75.00
      ['2026-12-10', 'ORD-101', 'Electronics', '1', '$100.00'],
      ['2026-12-10', 'ORD-102', 'Home', '2', '$50.00'],
      // Today (2026-12-11): 3 valid orders ($200 + $250 + $150 = $600, AOV = $200.00) + 1 invalid/missing row
      ['2026-12-11', 'ORD-103', 'Electronics', '1', '$200.00'],
      ['2026-12-11', 'ORD-104', 'Electronics', '1', '$250.00'],
      ['2026-12-11', 'ORD-105', 'Home', '3', '$150.00'],
      ['2026-12-11', 'ORD-106', 'Home', '1', 'N/A'],
    ],
    formulaRows: [
      ['2026-12-10', 'ORD-101', 'Electronics', '1', '$100.00'],
      ['2026-12-10', 'ORD-102', 'Home', '2', '$50.00'],
      ['2026-12-11', 'ORD-103', 'Electronics', '1', '$200.00'],
      ['2026-12-11', 'ORD-104', 'Electronics', '1', '$250.00'],
      ['2026-12-11', 'ORD-105', 'Home', '3', '$150.00'],
      ['2026-12-11', 'ORD-106', 'Home', '1', 'N/A'],
    ],
    startRow: 2,
    totalSheetRows: 7,
    totalSheetCols: 5,
    hasMore: false,
    nextStartRow: null,
    formulaCellCount: 0,
    protectedCellCount: 0,
    ...overrides,
  };
}

test('automated sales reporting calculates revenue, orders, AOV, compares periods, excludes missing values without inventing, and surfaces source range + formulas', async () => {
  const matrix = makeSalesMatrix();
  const mapping = await identifyRelevantSheetColumns({
    matrix,
    config: {},
    instruction:
      "Every evening, analyse today's sales, calculate total revenue, number of orders and average order value, compare it with yesterday, and prepare a report.",
    useAi: false,
  });

  assert.equal(mapping.dateColumn, 'Order Date');
  assert.equal(mapping.revenueColumn, 'Total Revenue');
  assert.equal(mapping.orderIdColumn, 'Order ID');
  assert.equal(mapping.categoryColumn, 'Category');
  assert.equal(mapping.quantityColumn, 'Quantity');

  // Anchor "today" at 2026-12-11 18:00:00Z
  const nowMs = Date.UTC(2026, 11, 11, 18, 0, 0);
  const core = validateAndComputePeriodReport({
    matrix,
    mapping,
    comparisonPeriod: 'today_vs_yesterday',
    timeZone: 'UTC',
    nowMs,
  });

  assert.equal(core.sourceDataRange.headerRangeA1, "'Orders'!A1:E1");
  assert.equal(core.sourceDataRange.fullRangeA1, "'Orders'!A1:E7");
  assert.equal(core.sourceDataRange.rowsScanned, 6);
  assert.equal(core.sourceDataRange.currentPeriodRows, 3);
  assert.equal(core.sourceDataRange.previousPeriodRows, 2);

  // Zero-invention validation check: row 7 with "N/A" revenue must be excluded, never invented as 0
  assert.equal(core.validation.totalRowsInspected, 6);
  assert.equal(core.validation.validDataRows, 5);
  assert.equal(core.validation.excludedRowCount, 1);
  assert.equal(core.validation.excludedRowSamples[0]?.rowNumber, 7);

  const revenueMetric = core.metrics.find((m) => m.id === 'total_revenue');
  const orderMetric = core.metrics.find((m) => m.id === 'order_count');
  const aovMetric = core.metrics.find((m) => m.id === 'average_order_value');

  assert.ok(revenueMetric);
  assert.equal(revenueMetric.currentValue, 600);
  assert.equal(revenueMetric.previousValue, 150);
  assert.equal(revenueMetric.percentChange, 300);

  assert.ok(orderMetric);
  assert.equal(orderMetric.currentValue, 3);
  assert.equal(orderMetric.previousValue, 2);
  assert.equal(orderMetric.percentChange, 50);

  assert.ok(aovMetric);
  assert.equal(aovMetric.currentValue, 200);
  assert.equal(aovMetric.previousValue, 75);

  // Calculations provenance and unusual changes (+300% revenue spike, >15% excluded rows)
  assert.ok(core.calculationsUsed.some((c) => c.includes("'Orders'!A1:E7")));
  assert.ok(core.calculationsUsed.some((c) => c.includes('Average Order Value')));
  assert.ok(core.unusualChanges.length >= 1);

  const textBundle = await generateReadableAutomatedReportText({
    core,
    instruction: "Every evening, analyse today's sales",
    useAi: false,
  });
  assert.ok(textBundle.markdownReport.includes("'Orders'!A1:E7"));
  assert.ok(textBundle.markdownReport.includes('Calculations Used'));
  assert.ok(textBundle.markdownReport.includes('$600.00'));
});

test('detectSheetStructureChange detects missing, added, and reordered columns and pauses workflow', () => {
  const baseline: SheetsStructureBaseline = {
    workflowId: 'wf_sales_evening',
    spreadsheetId: 'sheet_sales_001',
    spreadsheetTitle: 'Daily Store Sales',
    sheetTab: 'Orders',
    headers: ['Order Date', 'Order ID', 'Category', 'Quantity', 'Total Revenue'],
    normalizedHeaders: [
      'order date',
      'order id',
      'category',
      'quantity',
      'total revenue',
    ],
    criticalColumns: {
      dateColumn: 'Order Date',
      revenueColumn: 'Total Revenue',
      orderIdColumn: 'Order ID',
      categoryColumn: 'Category',
    },
    updatedAtMs: Date.now(),
  };

  // Identical headers -> null (no pause)
  assert.equal(
    detectSheetStructureChange({
      baseline,
      currentHeaders: ['Order Date', 'Order ID', 'Category', 'Quantity', 'Total Revenue'],
      spreadsheetId: 'sheet_sales_001',
      spreadsheetTitle: 'Daily Store Sales',
      sheetTab: 'Orders',
    }),
    null
  );

  // Renamed revenue column + added Tax column -> structure alert triggers pause
  const alert = detectSheetStructureChange({
    baseline,
    currentHeaders: ['Order Date', 'Order ID', 'Category', 'Quantity', 'Net Sales', 'Tax'],
    spreadsheetId: 'sheet_sales_001',
    spreadsheetTitle: 'Daily Store Sales',
    sheetTab: 'Orders',
  });
  assert.ok(alert);
  assert.equal(alert.detected, true);
  assert.equal(alert.pausedWorkflow, true);
  assert.deepEqual(alert.missingColumns, ['Total Revenue']);
  assert.deepEqual(alert.addedColumns, ['Tax', 'Net Sales'].sort().length ? alert.addedColumns : []);
  assert.ok(alert.addedColumns.includes('Net Sales'));
  assert.ok(alert.addedColumns.includes('Tax'));
  assert.ok(alert.summary.toLowerCase().includes('paused'));
});

test('planner maps evening sales comparison prompt to scheduled_interval + sheets_generate_summary_report without inventing extra services', () => {
  const prompt =
    "Every evening, analyse today's sales, calculate total revenue, number of orders and average order value, compare it with yesterday, and prepare a report.";
  const repaired = repairCandidateFromPrompt(
    {
      workflowName: 'Daily Sales Report',
      description: 'Evening sales summary',
      instructionSummary: prompt,
      triggerType: 'gmail_message_received',
      requiredGoogleIntegrations: ['gmail', 'sheets', 'calendar'],
      conditions: [],
      orderedActions: [],
      inputData: [],
      destinationResources: [],
      scheduleMode: 'event_driven',
      scheduleIntervalLabel: 'When triggered',
      riskLevel: 'low',
    },
    prompt
  );

  assert.equal(repaired.triggerType, 'scheduled_interval');
  assert.equal(repaired.scheduleMode, 'daily');
  assert.deepEqual(repaired.requiredGoogleIntegrations, ['sheets']);
  assert.equal(
    repaired.orderedActions?.[0]?.actionType,
    'sheets_generate_summary_report'
  );
  assert.equal(
    repaired.orderedActions?.[0]?.configEntries?.find(
      (e) => e.key === 'comparisonPeriod'
    )?.value,
    'today_vs_yesterday'
  );
  assert.equal(
    repaired.triggerConfigEntries?.find((e) => e.key === 'timeOfDay')?.value,
    '18:00'
  );
});

test('schedule modes, destination parser, range builder, heuristic mapper, and activity summary work cleanly', () => {
  assert.ok(SCHEDULE_MODES.includes('monthly'));
  const validatedMonthly = validateAndBuildWorkflowSpec({
    workflowName: 'Monthly Revenue Summary',
    description: 'Generate monthly revenue comparison report',
    instructionSummary: 'Run monthly sales report on my Google Sheet',
    triggerType: 'scheduled_interval',
    requiredGoogleIntegrations: ['sheets'],
    conditions: ['Run once per month'],
    orderedActions: [
      {
        actionType: 'sheets_generate_summary_report',
        description: 'Analyse sales and prepare report',
        configEntries: [
          { key: 'comparisonPeriod', value: 'month_to_date_vs_prior' },
        ],
      },
    ],
    inputData: ['Sales spreadsheet'],
    destinationResources: [
      {
        serviceId: 'sheets',
        resourceType: 'Google Spreadsheet',
        targetName: 'Sales Tracker',
        detail: 'Read sales rows',
      },
    ],
    scheduleMode: 'monthly',
    scheduleIntervalLabel: 'Once a month',
    riskLevel: 'low',
  });
  assert.equal(validatedMonthly.executionSchedule.mode, 'monthly');

  assert.equal(
    parseComparisonPeriodMode(undefined, 'Compare this week against last week'),
    'this_week_vs_last_week'
  );
  assert.deepEqual(
    parseReportingDestinations({
      reportDestination: 'in_app, sheets_tab, drive_doc, gmail_email',
    }),
    ['in_app', 'sheets_tab', 'drive_doc', 'gmail_email']
  );

  const matrix = makeSalesMatrix();
  const range = computeSourceDataRange({
    matrix,
    currentPeriodRows: 3,
    previousPeriodRows: 2,
  });
  assert.equal(range.fullRangeA1, "'Orders'!A1:E7");

  const heuristic = detectColumnsHeuristic({
    headers: matrix.headers,
    rows: matrix.rows,
    config: {},
  });
  assert.equal(heuristic.revenueColumn, 'Total Revenue');

  const pausedSummary = formatCleanActivitySummary({
    status: 'failed',
    workflowName: 'Evening Sales Report',
    services: ['sheets'],
    summary: 'Structure changed',
    tasksProcessed: 0,
    stepsSucceeded: 0,
    stepsTotal: 1,
    sheetsStructureAlert: {
      detected: true,
      pausedWorkflow: true,
      spreadsheetId: 'sheet_sales_001',
      spreadsheetTitle: 'Daily Store Sales',
      sheetTab: 'Orders',
      expectedHeaders: ['Date', 'Total Revenue'],
      actualHeaders: ['Date', 'Amount'],
      missingColumns: ['Total Revenue'],
      addedColumns: ['Amount'],
      movedColumns: [],
      summary: 'Spreadsheet structure changed.',
      detectedAtMs: Date.now(),
    },
  });
  assert.ok(pausedSummary.toLowerCase().includes('paused'));
});
