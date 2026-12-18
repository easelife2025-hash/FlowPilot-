import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatExecutionDuration,
  resolveEffectiveExecutionStatus,
} from '@/lib/engine/activity-summary';
import {
  buildReadableExecutionTimeline,
  filterExecutions,
  summarizeExecutionActionCounts,
} from '@/lib/engine/execution-timeline';
import type { WorkflowExecutionRecord, ActionExecutionLog } from '@/lib/engine/types';

function makeBaseExecution(
  overrides: Partial<WorkflowExecutionRecord> = {}
): WorkflowExecutionRecord {
  const now = new Date('2026-12-17T10:00:00.000Z').getTime();
  return {
    id: 'exec-1',
    uid: 'user-1',
    workflowId: 'wf-1',
    workflowName: 'Automated Invoice Processing',
    queueItemId: 'queue-1',
    triggerType: 'gmail_email_received',
    triggerSource: 'gmail_push_notification',
    triggerFingerprint: 'fp-1',
    services: ['gmail', 'drive', 'sheets'],
    status: 'succeeded',
    attemptCount: 1,
    maxAttempts: 3,
    retryable: false,
    summary: 'Completed invoice processing.',
    tasksProcessed: 1,
    stepsTotal: 4,
    stepsSucceeded: 4,
    stepsSkipped: 0,
    branchDecisions: [],
    queuedAtMs: now - 5000,
    startedAtMs: now - 4200,
    completedAtMs: now,
    updatedAtMs: now,
    ...overrides,
  };
}

describe('buildReadableExecutionTimeline', () => {
  it('builds the complete human-readable invoice workflow timeline', () => {
    const exec = makeBaseExecution({
      actionLogs: [
        {
          id: 'log-1',
          executionId: 'exec-1',
          uid: 'user-1',
          workflowId: 'wf-1',
          stepNumber: 1,
          actionType: 'gmail_search_messages',
          actionLabel: 'Search Gmail',
          serviceId: 'gmail',
          status: 'succeeded',
          idempotencyKey: 'idemp-1',
          detail: 'Searched',
          itemsProcessed: 1,
          attemptNumber: 1,
          durationMs: 100,
          createdAtMs: 1000,
        },
        {
          id: 'log-2',
          executionId: 'exec-1',
          uid: 'user-1',
          workflowId: 'wf-1',
          stepNumber: 2,
          actionType: 'drive_save_attachment',
          actionLabel: 'Save attachment to Drive',
          serviceId: 'drive',
          status: 'succeeded',
          idempotencyKey: 'idemp-2',
          detail: 'Saved',
          itemsProcessed: 1,
          attemptNumber: 1,
          durationMs: 120,
          createdAtMs: 2000,
        },
        {
          id: 'log-3',
          executionId: 'exec-1',
          uid: 'user-1',
          workflowId: 'wf-1',
          stepNumber: 3,
          actionType: 'gmail_extract_fields',
          actionLabel: 'Extract invoice details',
          serviceId: 'gmail',
          status: 'succeeded',
          idempotencyKey: 'idemp-3',
          detail: 'Extracted',
          itemsProcessed: 1,
          attemptNumber: 1,
          durationMs: 150,
          createdAtMs: 3000,
        },
        {
          id: 'log-4',
          executionId: 'exec-1',
          uid: 'user-1',
          workflowId: 'wf-1',
          stepNumber: 4,
          actionType: 'sheets_append_row',
          actionLabel: 'Update Expenses sheet',
          serviceId: 'sheets',
          status: 'succeeded',
          idempotencyKey: 'idemp-4',
          detail: 'Updated',
          itemsProcessed: 1,
          attemptNumber: 1,
          durationMs: 200,
          createdAtMs: 4000,
        },
      ] as ActionExecutionLog[],
      attachmentFilingResults: [
        {
          messageId: 'msg-1',
          attachmentId: 'att-1',
          attachmentFilename: 'abc-invoice-101.pdf',
          fileType: 'PDF',
          mimeType: 'application/pdf',
          sender: 'ABC Company',
          senderEmail: 'billing@abc.example',
          emailSubject: 'Invoice #101',
          folderName: 'Invoices',
          folderId: 'folder-1',
          folderPath: 'My Drive / Business / Invoices',
          folderResolution: 'reused',
          routedAsFallback: false,
          status: 'uploaded',
          reason: 'Saved invoice attachment',
        },
      ],
    });

    const timeline = buildReadableExecutionTimeline(exec, {
      forceRebuild: true,
      spreadsheetTitle: 'Expenses',
      extractedRecords: [
        {
          vendor: 'ABC Company',
          invoiceNumber: 'INV-101',
          currency: 'INR',
          currencySymbol: '₹',
          totalAmount: '12500',
          amount: '₹12,500',
        },
      ],
    });

    const titles = timeline.map((step) => step.title);
    assert.deepEqual(titles, [
      'Invoice received from ABC Company.',
      'PDF attachment identified.',
      'Saved to Drive / Business / Invoices.',
      'Invoice amount extracted: ₹12,500.',
      'Expenses spreadsheet updated successfully.',
    ]);
    assert.ok(timeline.every((step) => step.status === 'completed'));
  });

  it('includes failed steps and never treats a run with failed actions as completed', () => {
    const exec = makeBaseExecution({
      status: 'succeeded',
      failedActionCount: 1,
      failedStepLabel: 'Update Expenses sheet',
      errorDetail: 'Missing write permission on spreadsheet',
      actionLogs: [
        {
          id: 'log-1',
          executionId: 'exec-1',
          uid: 'user-1',
          workflowId: 'wf-1',
          stepNumber: 1,
          actionType: 'gmail_search_messages',
          actionLabel: 'Search Gmail',
          serviceId: 'gmail',
          status: 'succeeded',
          idempotencyKey: 'idemp-1',
          detail: 'Searched',
          itemsProcessed: 1,
          attemptNumber: 1,
          durationMs: 100,
          createdAtMs: 1000,
        },
        {
          id: 'log-2',
          executionId: 'exec-1',
          uid: 'user-1',
          workflowId: 'wf-1',
          stepNumber: 2,
          actionType: 'sheets_append_row',
          actionLabel: 'Update Expenses sheet',
          serviceId: 'sheets',
          status: 'failed',
          idempotencyKey: 'idemp-2',
          detail: 'Failed',
          itemsProcessed: 0,
          attemptNumber: 1,
          durationMs: 100,
          error: 'Missing write permission on spreadsheet',
          createdAtMs: 2000,
        },
      ] as ActionExecutionLog[],
    });

    assert.equal(resolveEffectiveExecutionStatus(exec), 'failed');

    const timeline = buildReadableExecutionTimeline(exec, { forceRebuild: true });
    assert.ok(timeline.some((entry) => entry.status === 'completed'));
    assert.ok(
      timeline.some(
        (entry) =>
          entry.status === 'failed' &&
          entry.title.includes('Update Expenses sheet failed')
      )
    );
  });

  it('includes pending approval steps when awaiting approval', () => {
    const exec = makeBaseExecution({
      status: 'awaiting_approval',
      stepsTotal: 2,
      stepsSucceeded: 1,
      actionLogs: [
        {
          id: 'log-1',
          executionId: 'exec-1',
          uid: 'user-1',
          workflowId: 'wf-1',
          stepNumber: 1,
          actionType: 'gmail_search_messages',
          actionLabel: 'Check inbox',
          serviceId: 'gmail',
          status: 'succeeded',
          idempotencyKey: 'idemp-1',
          detail: 'Checked',
          itemsProcessed: 1,
          attemptNumber: 1,
          durationMs: 100,
          createdAtMs: 1000,
        },
      ] as ActionExecutionLog[],
    });

    const timeline = buildReadableExecutionTimeline(exec, {
      forceRebuild: true,
      pendingApprovalTasks: [
        {
          id: 'task-1',
          uid: 'user-1',
          workflowId: 'wf-1',
          executionId: 'exec-1',
          workflowName: 'Automated Invoice Processing',
          actionType: 'gmail_send_email',
          actionLabel: 'Send confirmation email',
          serviceId: 'gmail',
          category: 'send_emails',
          summary: 'Confirm before sending reply to ABC Company.',
          targetResource: 'ABC Company',
          status: 'pending',
          createdAtMs: 2000,
          updatedAtMs: 2000,
        },
      ],
    });

    assert.ok(
      timeline.some(
        (item) =>
          item.status === 'awaiting_approval' &&
          item.title.includes('Waiting for approval: Send confirmation email')
      )
    );
  });
});

describe('resolveEffectiveExecutionStatus invariant', () => {
  it('downgrades succeeded status to failed when any required output failed', () => {
    assert.equal(
      resolveEffectiveExecutionStatus({
        status: 'succeeded',
        driveReport: {
          searchedCount: 5,
          sharedDrivesChecked: 0,
          fileTypesIdentified: {},
          contentReadCount: 5,
          classifiedCount: 5,
          suggestedNamesCount: 0,
          appliedCount: 4,
          skippedPermissionCount: 0,
          errorCount: 1,
          classifications: [],
          duplicateGroups: [],
          oldOrUnusedFiles: [],
          plannedOperations: [],
          permissionErrors: ['Insufficient permissions for 1 file'],
        },
      }),
      'failed'
    );

    assert.equal(
      resolveEffectiveExecutionStatus({
        status: 'succeeded',
        calendarReport: {
          calendarId: 'primary',
          calendarName: 'Primary Calendar',
          createdCount: 1,
          updatedCount: 0,
          cancelledCount: 0,
          skippedCount: 0,
          failedCount: 1,
          appliedChanges: [
            {
              opId: 'op-1',
              kind: 'create',
              calendarId: 'primary',
              calendarName: 'Primary Calendar',
              timeZone: 'UTC',
              title: 'Follow-up Meeting',
              status: 'failed',
              attendeesNotified: 0,
              sendUpdates: 'none',
              isRecurring: false,
              error: 'Calendar slot unavailable',
            },
          ],
          summary: '1 event failed',
          timeZone: 'UTC',
          operationKind: 'create_event',
          eventsReadCount: 1,
          upcomingMeetingsCount: 0,
          conflictCount: 0,
          suggestedSlotCount: 0,
          reminderUpdatedCount: 0,
          attendeesNotifiedCount: 0,
          availabilityChecked: false,
          upcomingEvents: [],
          conflicts: [],
          suggestedSlots: [],
          generatedAtMs: 1000,
        },
      }),
      'failed'
    );

    assert.equal(
      resolveEffectiveExecutionStatus({
        status: 'succeeded',
        sheetsAutomatedReport: {
          reportId: 'rep-1',
          spreadsheetId: 'sheet-1',
          spreadsheetTitle: 'Expenses',
          sheetTab: 'Summary',
          generatedAtMs: 1000,
          headline: 'Monthly Summary',
          metrics: [],
          unusualChanges: [],
          savedDestinations: [
            {
              destination: 'gmail_email',
              targetLabel: 'Finance Inbox',
              status: 'failed',
              detail: 'Recipient bounced',
            },
          ],
          timeZone: 'UTC',
          comparisonPeriod: 'this_week_vs_last_week',
          currentPeriodLabel: 'This Week',
          previousPeriodLabel: 'Last Week',
          sourceDataRange: {
            headerRangeA1: 'A1:Z1',
            fullRangeA1: 'A1:Z100',
            rowsScanned: 100,
            currentPeriodRows: 50,
            previousPeriodRows: 50,
          },
          columnMapping: { extraNumericColumns: [], mappingMethod: 'heuristic' },
          validation: {
            totalRowsInspected: 100,
            validDataRows: 100,
            excludedRowCount: 0,
            missingValueCount: 0,
            invalidDateCount: 0,
            invalidNumericCount: 0,
            zeroOrNegativeMetricCount: 0,
            excludedRowSamples: [],
            warnings: [],
          },
          calculationsUsed: [],
          narrative: 'Narrative',
          markdownReport: 'Markdown',
          notificationSent: false,
        },
      }),
      'failed'
    );
  });

  it('reclassifies legacy waiting-for-approval summaries out of succeeded', () => {
    assert.equal(
      resolveEffectiveExecutionStatus({
        status: 'succeeded',
        summary: 'Waiting for your approval before applying changes.',
      }),
      'awaiting_approval'
    );
  });
});

describe('summarizeExecutionActionCounts & duration formatting', () => {
  it('accurately counts completed, failed, pending approval, and skipped steps', () => {
    const exec = makeBaseExecution({
      status: 'awaiting_approval',
      stepsSucceeded: 2,
      stepsSkipped: 1,
      failedActionCount: 0,
      durationMs: 3400,
      timeline: [
        { id: 't1', status: 'completed', title: 'Step 1.' },
        { id: 't2', status: 'completed', title: 'Step 2.' },
        { id: 't3', status: 'skipped', title: 'Duplicate skipped.' },
        { id: 't4', status: 'awaiting_approval', title: 'Waiting for approval.' },
      ],
    });

    const counts = summarizeExecutionActionCounts(exec);
    assert.equal(counts.completedCount, 2);
    assert.equal(counts.skippedCount, 1);
    assert.equal(counts.pendingApprovalCount, 1);
    assert.equal(counts.failedCount, 0);
    assert.equal(counts.durationMs, 3400);
    assert.equal(formatExecutionDuration(undefined, undefined, 3400), '3s');
    assert.equal(formatExecutionDuration(undefined, undefined, 450), '0.5s');
  });
});

describe('filterExecutions', () => {
  const nowMs = new Date('2026-12-17T12:00:00.000Z').getTime();
  const dayMs = 86_400_000;

  const executions: WorkflowExecutionRecord[] = [
    makeBaseExecution({
      id: 'exec-ok',
      workflowName: 'Daily Expense Filing',
      services: ['gmail', 'drive', 'sheets'],
      status: 'succeeded',
      startedAtMs: nowMs - 3600_000,
      completedAtMs: nowMs - 3590_000,
    }),
    makeBaseExecution({
      id: 'exec-fail-masked',
      workflowName: 'Calendar Sync',
      services: ['calendar'],
      status: 'succeeded',
      failedActionCount: 1,
      failedStepLabel: 'Create calendar event',
      startedAtMs: nowMs - 3 * dayMs,
      completedAtMs: nowMs - 3 * dayMs + 2000,
    }),
    makeBaseExecution({
      id: 'exec-running',
      workflowName: 'Drive Cleanup',
      services: ['drive'],
      status: 'queued',
      startedAtMs: nowMs - 10 * dayMs,
      completedAtMs: undefined,
    }),
    makeBaseExecution({
      id: 'exec-approval',
      workflowName: 'Vendor Reply Drafts',
      services: ['gmail'],
      status: 'awaiting_approval',
      startedAtMs: nowMs - 40 * dayMs,
      completedAtMs: nowMs - 40 * dayMs + 1500,
    }),
  ];

  it('filters accurately by status including running+queued and invariant-enforced failures', () => {
    assert.deepEqual(
      filterExecutions(executions, {
        status: 'succeeded',
        service: 'all',
        datePreset: 'all',
        nowMs,
      }).map((e) => e.id),
      ['exec-ok']
    );

    assert.deepEqual(
      filterExecutions(executions, {
        status: 'failed',
        service: 'all',
        datePreset: 'all',
        nowMs,
      }).map((e) => e.id),
      ['exec-fail-masked']
    );

    assert.deepEqual(
      filterExecutions(executions, {
        status: 'running',
        service: 'all',
        datePreset: 'all',
        nowMs,
      }).map((e) => e.id),
      ['exec-running']
    );

    assert.deepEqual(
      filterExecutions(executions, {
        status: 'awaiting_approval',
        service: 'all',
        datePreset: 'all',
        nowMs,
      }).map((e) => e.id),
      ['exec-approval']
    );
  });

  it('filters by Google service and date range presets/custom range', () => {
    assert.deepEqual(
      filterExecutions(executions, {
        status: 'all',
        service: 'drive',
        datePreset: 'all',
        nowMs,
      }).map((e) => e.id),
      ['exec-ok', 'exec-running']
    );

    assert.deepEqual(
      filterExecutions(executions, {
        status: 'all',
        service: 'all',
        datePreset: 'today',
        nowMs,
      }).map((e) => e.id),
      ['exec-ok']
    );

    assert.deepEqual(
      filterExecutions(executions, {
        status: 'all',
        service: 'all',
        datePreset: 'last_7_days',
        nowMs,
      }).map((e) => e.id),
      ['exec-ok', 'exec-fail-masked']
    );

    assert.deepEqual(
      filterExecutions(executions, {
        status: 'all',
        service: 'all',
        datePreset: 'last_30_days',
        nowMs,
      }).map((e) => e.id),
      ['exec-ok', 'exec-fail-masked', 'exec-running']
    );

    assert.deepEqual(
      filterExecutions(executions, {
        status: 'all',
        service: 'all',
        datePreset: 'custom',
        fromDate: '2026-12-13',
        toDate: '2026-12-15',
        nowMs,
      }).map((e) => e.id),
      ['exec-fail-masked']
    );
  });
});
