import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyWorkflowAutomationType,
  computeDashboardAnalytics,
  DEFAULT_TIME_ESTIMATES,
  formatMinutesDuration,
  mergeExecutionsWithActivityFallback,
  mergeTimeEstimateConfigs,
  sanitizeTimeEstimateOverrides,
  type AnalyticsActivityInput,
  type AnalyticsApprovalTaskInput,
  type AnalyticsExecutionRecord,
  type AnalyticsWorkflowInput,
} from '@/lib/engine/dashboard-analytics';

const BASE_NOW = new Date('2026-12-18T14:00:00.000Z').getTime();

function makeWorkflow(
  overrides: Partial<AnalyticsWorkflowInput> = {}
): AnalyticsWorkflowInput {
  return {
    id: 'wf-invoice',
    uid: 'user-1',
    name: 'Invoice Filing & Expense Log',
    instruction: 'Save PDF invoices to Drive and log rows in Expenses sheet',
    services: ['gmail', 'drive', 'sheets'],
    status: 'active',
    triggerType: 'gmail_email_received',
    ...overrides,
  };
}

function makeExec(
  overrides: Partial<AnalyticsExecutionRecord> = {}
): AnalyticsExecutionRecord {
  return {
    id: 'exec-1',
    uid: 'user-1',
    workflowId: 'wf-invoice',
    workflowName: 'Invoice Filing & Expense Log',
    queueItemId: 'q-1',
    triggerType: 'gmail_email_received',
    triggerSource: 'gmail_push_notification',
    triggerFingerprint: 'fp-1',
    services: ['gmail', 'drive', 'sheets'],
    status: 'succeeded',
    attemptCount: 1,
    maxAttempts: 3,
    retryable: false,
    summary: 'Workflow execution completed cleanly.',
    tasksProcessed: 2,
    stepsTotal: 3,
    stepsSucceeded: 3,
    stepsSkipped: 0,
    branchDecisions: [],
    queuedAtMs: BASE_NOW - 3_600_000,
    startedAtMs: BASE_NOW - 3_595_000,
    completedAtMs: BASE_NOW - 3_590_000,
    updatedAtMs: BASE_NOW - 3_590_000,
    ...overrides,
  };
}

describe('Dashboard automation analytics engine', () => {
  it('merges executions and activity fallback without double-counting shared IDs', () => {
    const wf = makeWorkflow();
    const exec = makeExec({ id: 'shared-1', tasksProcessed: 3 });
    const activity: AnalyticsActivityInput[] = [
      {
        id: 'shared-1',
        uid: 'user-1',
        workflowId: 'wf-invoice',
        workflowName: 'Invoice Filing & Expense Log',
        services: ['gmail', 'drive', 'sheets'],
        status: 'succeeded',
        summary: 'Duplicate activity row for same execution ID',
        tasksProcessed: 3,
        executedAtMs: BASE_NOW - 3_590_000,
      },
      {
        id: 'legacy-only-2',
        uid: 'user-1',
        workflowId: 'wf-cal',
        workflowName: 'Calendar Sync',
        services: ['calendar'],
        status: 'succeeded',
        summary: 'Created 1 meeting event',
        tasksProcessed: 1,
        executedAtMs: BASE_NOW - 7_200_000,
      },
    ];

    const merged = mergeExecutionsWithActivityFallback([exec], activity, [wf]);
    assert.equal(merged.length, 2);
    assert.equal(
      merged.filter((item) => item.id === 'shared-1').length,
      1
    );
    assert.equal(merged.find((item) => item.id === 'shared-1')?.tasksProcessed, 3);
    assert.equal(
      merged.find((item) => item.id === 'legacy-only-2')?.automationType,
      'calendar_scheduling'
    );
  });

  it('computes all 7 dashboard metrics accurately without fabricating rates or runtime', () => {
    const workflows: AnalyticsWorkflowInput[] = [
      makeWorkflow({ id: 'wf-1', status: 'active' }),
      makeWorkflow({
        id: 'wf-2',
        name: 'Gmail Auto Reply',
        instruction: 'Draft email replies',
        services: ['gmail'],
        status: 'active',
      }),
      makeWorkflow({
        id: 'wf-3',
        name: 'Drive Cleanup',
        instruction: 'Organize Drive folders',
        services: ['drive'],
        status: 'paused',
      }),
    ];

    const executions: AnalyticsExecutionRecord[] = [
      makeExec({
        id: 'exec-ok-1',
        workflowId: 'wf-1',
        tasksProcessed: 2,
        startedAtMs: BASE_NOW - 20_000,
        completedAtMs: BASE_NOW - 14_000,
      }),
      makeExec({
        id: 'exec-fail-1',
        workflowId: 'wf-2',
        workflowName: 'Gmail Auto Reply',
        services: ['gmail'],
        status: 'failed',
        errorDetail: 'Token expired',
        tasksProcessed: 5,
        startedAtMs: BASE_NOW - 40_000,
        completedAtMs: BASE_NOW - 38_000,
      }),
      makeExec({
        id: 'exec-stealth-fail',
        workflowId: 'wf-2',
        workflowName: 'Gmail Auto Reply',
        services: ['gmail'],
        status: 'succeeded',
        failedActionCount: 1,
        tasksProcessed: 3,
        startedAtMs: BASE_NOW - 50_000,
        completedAtMs: BASE_NOW - 49_000,
      }),
      makeExec({
        id: 'exec-wait-1',
        workflowId: 'wf-3',
        workflowName: 'Drive Cleanup',
        services: ['drive'],
        status: 'awaiting_approval',
        tasksProcessed: 0,
      }),
      makeExec({
        id: 'exec-skip-1',
        workflowId: 'wf-1',
        status: 'skipped',
        tasksProcessed: 0,
      }),
    ];

    const approvalTasks: AnalyticsApprovalTaskInput[] = [
      {
        id: 'task-1',
        workflowId: 'wf-3',
        executionId: 'exec-wait-1',
        serviceId: 'drive',
        status: 'pending',
        createdAtMs: BASE_NOW - 10_000,
      },
      {
        id: 'task-2',
        workflowId: 'wf-2',
        serviceId: 'gmail',
        status: 'pending',
        createdAtMs: BASE_NOW - 5_000,
      },
    ];

    const result = computeDashboardAnalytics({
      workflows,
      executions,
      approvalTasks,
      filters: { datePreset: 'all', service: 'all' },
      nowMs: BASE_NOW,
    });

    assert.equal(result.activeWorkflows, 2);
    assert.equal(result.totalExecutions, 4);
    assert.equal(result.successfulExecutions, 1);
    assert.equal(result.failedExecutions, 2);
    assert.equal(result.pendingApprovals, 2);
    assert.equal(result.skippedChecksCount, 1);
    assert.equal(result.tasksCompleted, 2);
    assert.equal(result.observedSuccessRatePct, 33.3);
    assert.equal(result.estimatedMinutesSaved, 9);
    assert.equal(result.isEstimatedTimeSaved, true);
    assert.equal(result.timeSavedBasisLabel, 'Estimated (not measured)');
    assert.equal(result.measuredRuntimeMs, 9000);
    assert.equal(result.measuredRuntimeCount, 3);
  });

  it('never generates fake completion percentages when zero completed or failed runs exist', () => {
    const result = computeDashboardAnalytics({
      workflows: [makeWorkflow()],
      executions: [],
      approvalTasks: [],
      filters: { datePreset: 'all', service: 'all' },
      nowMs: BASE_NOW,
    });

    assert.equal(result.totalExecutions, 0);
    assert.equal(result.observedSuccessRatePct, null);
    assert.equal(result.estimatedMinutesSaved, 0);
    assert.equal(result.measuredRuntimeCount, 0);
    assert.equal(result.weeklyTotals.totalExecutions, 0);
    assert.equal(result.isEstimatedTimeSaved, true);
  });

  it('supports configurable time-saved estimates per automation type and explicit timing basis labels', () => {
    const executions: AnalyticsExecutionRecord[] = [
      makeExec({
        id: 'exec-report-1',
        workflowId: 'wf-report',
        workflowName: 'Weekly Sales Report',
        services: ['sheets', 'gmail'],
        sheetsSummaryReport: {
          spreadsheetId: 'sheet-1',
          spreadsheetTitle: 'Sales',
          sheetTab: 'Orders',
          totalRows: 42,
          totalColumns: 5,
          columnStats: [],
          narrative: 'Revenue up 10%',
        },
        tasksProcessed: 0,
      }),
    ];

    const customOverrides = sanitizeTimeEstimateOverrides({
      sheets_reporting: {
        minutesPerUnit: 12.5,
        timingBasis: 'measured_baseline',
      },
    });
    const customMap = mergeTimeEstimateConfigs(customOverrides);

    const withMeasured = computeDashboardAnalytics({
      workflows: [
        makeWorkflow({
          id: 'wf-report',
          name: 'Weekly Sales Report',
          instruction: 'Send weekly sales report',
          services: ['sheets', 'gmail'],
        }),
      ],
      executions,
      filters: { datePreset: 'all', service: 'all' },
      timeEstimates: customMap,
      nowMs: BASE_NOW,
    });

    assert.equal(withMeasured.estimatedMinutesSaved, 12.5);
    assert.equal(withMeasured.isEstimatedTimeSaved, false);
    assert.equal(
      withMeasured.timeSavedBasisLabel,
      'Estimated from entered manual benchmarks'
    );
    assert.equal(formatMinutesDuration(75), '1h 15m');
    assert.equal(DEFAULT_TIME_ESTIMATES.invoice_processing.timingBasis, 'estimated');
  });

  it('filters statistics cleanly by date preset, custom range, and Google integration', () => {
    const twoDaysAgo = BASE_NOW - 2 * 86_400_000;
    const tenDaysAgo = BASE_NOW - 10 * 86_400_000;

    const workflows: AnalyticsWorkflowInput[] = [
      makeWorkflow({
        id: 'wf-gmail',
        name: 'Inbox Triage',
        instruction: 'Triage incoming emails and prepare draft replies',
        services: ['gmail'],
        status: 'active',
      }),
      makeWorkflow({
        id: 'wf-cal',
        name: 'Meeting Assistant',
        instruction: 'Find open calendar slots and schedule meetings',
        services: ['calendar'],
        status: 'active',
      }),
    ];

    const executions: AnalyticsExecutionRecord[] = [
      makeExec({
        id: 'recent-gmail',
        workflowId: 'wf-gmail',
        workflowName: 'Inbox Triage',
        services: ['gmail'],
        tasksProcessed: 4,
        queuedAtMs: twoDaysAgo,
        startedAtMs: twoDaysAgo,
        completedAtMs: twoDaysAgo + 2000,
        updatedAtMs: twoDaysAgo + 2000,
      }),
      makeExec({
        id: 'old-cal',
        workflowId: 'wf-cal',
        workflowName: 'Meeting Assistant',
        services: ['calendar'],
        tasksProcessed: 2,
        queuedAtMs: tenDaysAgo,
        startedAtMs: tenDaysAgo,
        completedAtMs: tenDaysAgo + 3000,
        updatedAtMs: tenDaysAgo + 3000,
      }),
    ];

    const last7Gmail = computeDashboardAnalytics({
      workflows,
      executions,
      filters: { datePreset: 'last_7_days', service: 'gmail' },
      nowMs: BASE_NOW,
    });

    assert.equal(last7Gmail.activeWorkflows, 1);
    assert.equal(last7Gmail.totalExecutions, 1);
    assert.equal(last7Gmail.tasksCompleted, 4);
    assert.equal(last7Gmail.estimatedMinutesSaved, 10);

    const customCalendarRange = computeDashboardAnalytics({
      workflows,
      executions,
      filters: {
        datePreset: 'custom',
        fromDate: '2026-12-01',
        toDate: '2026-12-10',
        service: 'calendar',
      },
      nowMs: BASE_NOW,
    });

    assert.equal(customCalendarRange.activeWorkflows, 1);
    assert.equal(customCalendarRange.totalExecutions, 1);
    assert.equal(customCalendarRange.tasksCompleted, 2);
    assert.equal(customCalendarRange.estimatedMinutesSaved, 7);
  });

  it('builds an accurate 7-day weekly execution summary bucketed by day', () => {
    const todayExec = makeExec({
      id: 'd0',
      tasksProcessed: 3,
      queuedAtMs: BASE_NOW - 1000,
      startedAtMs: BASE_NOW - 1000,
    });
    const threeDaysAgoExec = makeExec({
      id: 'd3',
      status: 'failed',
      tasksProcessed: 2,
      queuedAtMs: BASE_NOW - 3 * 86_400_000,
      startedAtMs: BASE_NOW - 3 * 86_400_000,
    });
    const twentyDaysAgoExec = makeExec({
      id: 'd20',
      tasksProcessed: 9,
      queuedAtMs: BASE_NOW - 20 * 86_400_000,
      startedAtMs: BASE_NOW - 20 * 86_400_000,
    });

    const summary = computeDashboardAnalytics({
      workflows: [makeWorkflow()],
      executions: [todayExec, threeDaysAgoExec, twentyDaysAgoExec],
      filters: { datePreset: 'all', service: 'all' },
      nowMs: BASE_NOW,
    });

    assert.equal(summary.weeklySummary.length, 7);
    assert.equal(summary.weeklyTotals.totalExecutions, 2);
    assert.equal(summary.weeklyTotals.successfulExecutions, 1);
    assert.equal(summary.weeklyTotals.failedExecutions, 1);
    assert.equal(summary.weeklyTotals.tasksCompleted, 3);
  });

  it('classifies distinct workflow automation types deterministically', () => {
    assert.equal(
      classifyWorkflowAutomationType(
        makeExec({ workflowName: 'Daily Drive Attachment Archiver', services: ['gmail', 'drive'] })
      ),
      'drive_file_filing'
    );
    assert.equal(
      classifyWorkflowAutomationType(
        makeExec({ workflowName: 'Monthly Customer Sheet Sync', services: ['sheets'] })
      ),
      'sheets_data_sync'
    );
    assert.equal(
      classifyWorkflowAutomationType(
        makeExec({ workflowName: 'Weekly KPI Summary Report', services: ['sheets'] })
      ),
      'sheets_reporting'
    );
  });
});
