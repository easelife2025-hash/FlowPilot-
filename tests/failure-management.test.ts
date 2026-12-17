import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFailureNotificationPayload,
  classifyFailure,
  computeExponentialBackoffMs,
  formatRetryCountdownLabel,
  isAutoRetryEligible,
  resolveMaxAttemptsFromSpec,
  shouldAutoPauseWorkflowOnFailure,
} from '@/lib/engine/failure-management';
import { formatCleanActivitySummary } from '@/lib/engine/activity-summary';
import { verifyGmailReplyOrSendAlreadySentRemote } from '@/lib/server/engine/google-executor';
import { executeApprovedDriveOperations } from '@/lib/server/engine/drive-automation';
import { deliverAutomatedReportToDestinations } from '@/lib/server/engine/sheets-reporting';
import { applyApprovedSheetsPlan } from '@/lib/server/engine/sheets-automation';
import type { SheetsPreviewPlan } from '@/lib/engine/sheets-types';

test('classifyFailure detects all 8 required failure categories with clear guidance', () => {
  const api429 = classifyFailure({
    message: 'Rate Limit Exceeded (userRateLimitExceeded)',
    httpStatus: 429,
    serviceId: 'gmail',
  });
  assert.equal(api429.category, 'google_api_error');
  assert.equal(api429.autoRetryEligible, true);
  assert.equal(api429.isPermanent, false);

  const expired = classifyFailure({
    message: 'Token has been expired or revoked (invalid_grant)',
    httpStatus: 401,
    serviceId: 'drive',
  });
  assert.equal(expired.category, 'expired_authorization');
  assert.equal(expired.autoRetryEligible, false);
  assert.equal(expired.isPermanent, true);
  assert.match(expired.remediation, /Connected Services/i);

  const perm = classifyFailure({
    message: 'Google Sheets lacks the OAuth permission required (insufficientPermissions)',
    httpStatus: 403,
    serviceId: 'sheets',
  });
  assert.equal(perm.category, 'permission_denied');
  assert.equal(perm.autoRetryEligible, false);
  assert.equal(perm.isPermanent, true);

  const net = classifyFailure({
    message: 'Network error communicating with Google Calendar: fetch failed (ECONNRESET)',
    httpStatus: 503,
    serviceId: 'calendar',
  });
  assert.equal(net.category, 'network_failure');
  assert.equal(net.autoRetryEligible, true);
  assert.equal(net.isPermanent, false);

  const invalid = classifyFailure({
    message: 'Persisted workflow failed strict schema validation (missing target sheet)',
    httpStatus: 400,
    code: 'INVALID_WORKFLOW_SCHEMA',
  });
  assert.equal(invalid.category, 'invalid_data');
  assert.equal(invalid.autoRetryEligible, false);
  assert.equal(invalid.isPermanent, true);

  const missing = classifyFailure({
    message: 'File not found: requested entity was not found in Drive.',
    httpStatus: 404,
    serviceId: 'drive',
  });
  assert.equal(missing.category, 'missing_file');
  assert.equal(missing.autoRetryEligible, false);
  assert.equal(missing.isPermanent, true);

  const structure = classifyFailure({
    message: 'Spreadsheet columns changed compared to saved baseline.',
    sheetsStructureAlert: true,
    serviceId: 'sheets',
  });
  assert.equal(structure.category, 'sheets_structure_changed');
  assert.equal(structure.autoRetryEligible, false);
  assert.equal(structure.isPermanent, true);

  const duplicate = classifyFailure({
    message: 'Duplicate execution attempt blocked because a run is already queued.',
    duplicateSkipped: true,
  });
  assert.equal(duplicate.category, 'duplicate_execution');
  assert.equal(duplicate.autoRetryEligible, false);
  assert.equal(duplicate.isPermanent, true);
});

test('permanent permission, validation, daily quota, and auth errors never auto-retry indefinitely', () => {
  assert.equal(
    isAutoRetryEligible('expired_authorization', { httpStatus: 401 }),
    false
  );
  assert.equal(
    isAutoRetryEligible('permission_denied', { httpStatus: 403 }),
    false
  );
  assert.equal(isAutoRetryEligible('invalid_data', { httpStatus: 400 }), false);
  assert.equal(isAutoRetryEligible('missing_file', { httpStatus: 404 }), false);
  assert.equal(isAutoRetryEligible('sheets_structure_changed'), false);
  assert.equal(isAutoRetryEligible('duplicate_execution'), false);
  assert.equal(
    isAutoRetryEligible('google_api_error', {
      httpStatus: 429,
      message: 'Google Drive daily API quota was reached (dailyLimitExceeded).',
    }),
    false
  );
  assert.equal(
    isAutoRetryEligible('google_api_error', { httpStatus: 503, retryableHint: true }),
    true
  );
  assert.equal(isAutoRetryEligible('network_failure', { httpStatus: 504 }), true);
});

test('shouldAutoPauseWorkflowOnFailure pauses workflows on persistent auth, permission, missing file, and structure changes', () => {
  assert.equal(
    shouldAutoPauseWorkflowOnFailure(
      classifyFailure({ message: 'invalid_grant', httpStatus: 401 })
    ),
    true
  );
  assert.equal(
    shouldAutoPauseWorkflowOnFailure(
      classifyFailure({ message: 'insufficientPermissions', httpStatus: 403 })
    ),
    true
  );
  assert.equal(
    shouldAutoPauseWorkflowOnFailure(
      classifyFailure({ message: 'File not found', httpStatus: 404 })
    ),
    true
  );
  assert.equal(
    shouldAutoPauseWorkflowOnFailure(
      classifyFailure({
        message: 'Columns changed',
        sheetsStructureAlert: true,
      })
    ),
    true
  );
  assert.equal(
    shouldAutoPauseWorkflowOnFailure(
      classifyFailure({ message: 'Rate limit', httpStatus: 429 })
    ),
    false
  );
  assert.equal(
    shouldAutoPauseWorkflowOnFailure(
      classifyFailure({ message: 'ECONNRESET', httpStatus: 503 })
    ),
    false
  );
  assert.equal(
    shouldAutoPauseWorkflowOnFailure(
      classifyFailure({ message: 'Duplicate run skipped', duplicateSkipped: true })
    ),
    false
  );
});

test('computeExponentialBackoffMs scales exponentially, honors retryAfterMs, and caps at maxDelayMs', () => {
  assert.equal(computeExponentialBackoffMs(1), 15_000);
  assert.equal(computeExponentialBackoffMs(2), 30_000);
  assert.equal(computeExponentialBackoffMs(3), 60_000);
  assert.equal(computeExponentialBackoffMs(4), 120_000);
  assert.equal(computeExponentialBackoffMs(5), 240_000);
  assert.equal(computeExponentialBackoffMs(6), 300_000);
  assert.equal(computeExponentialBackoffMs(1, { retryAfterMs: 45_000 }), 45_000);
  assert.equal(computeExponentialBackoffMs(2, { retryAfterMs: 900_000 }), 300_000);
});

test('resolveMaxAttemptsFromSpec clamps configurable retry limits between 0 and 5 retries (1 to 6 total attempts)', () => {
  assert.equal(resolveMaxAttemptsFromSpec(undefined), 3);
  assert.equal(resolveMaxAttemptsFromSpec({ maxRetries: 0 }), 1);
  assert.equal(resolveMaxAttemptsFromSpec({ maxRetries: 2 }), 3);
  assert.equal(resolveMaxAttemptsFromSpec({ maxRetries: 5 }), 6);
  assert.equal(resolveMaxAttemptsFromSpec({ maxRetries: 12 }), 6);
  assert.equal(resolveMaxAttemptsFromSpec({ maxRetries: -3 }), 1);
});

test('failure notifications and activity summaries preserve clear diagnostics & checkpoint notes', () => {
  const classification = classifyFailure({
    message: 'Google Drive access was revoked.',
    httpStatus: 401,
    serviceId: 'drive',
  });
  const payload = buildFailureNotificationPayload({
    workflowName: 'Monthly Invoice Filing',
    classification,
    failedStepLabel: 'Save PDF attachment to Drive',
    attemptCount: 1,
    maxAttempts: 3,
    errorDetail: 'Google Drive access was revoked.',
    workflowPaused: true,
  });
  assert.match(payload.title, /Monthly Invoice Filing: Expired authorization/);
  assert.match(payload.title, /\(Paused\)/);
  assert.match(payload.message, /Save PDF attachment to Drive/);
  assert.match(payload.message, /Workflow paused safely/i);
  assert.match(payload.destinationSummary, /Checkpoint preserved/);
  assert.match(payload.destinationSummary, /Workflow paused/i);

  const summary = formatCleanActivitySummary({
    status: 'failed',
    workflowName: 'Monthly Invoice Filing',
    services: ['gmail', 'drive'],
    summary: '',
    tasksProcessed: 0,
    stepsSucceeded: 1,
    stepsTotal: 3,
    failedStepLabel: 'Save PDF attachment to Drive',
    failureClassification: classification,
  });
  assert.match(summary, /Expired authorization/);
  assert.match(summary, /Save PDF attachment to Drive/);

  assert.equal(
    formatRetryCountdownLabel(100_000, 75_000),
    'Next retry in ~25s'
  );
  assert.equal(
    formatRetryCountdownLabel(250_000, 100_000),
    'Next retry in ~3m'
  );
});

test('verifyGmailReplyOrSendAlreadySentRemote detects sent messages via X-FlowPilot-Idempotency before retrying irreversible send', async () => {
  const matchViaThread = await verifyGmailReplyOrSendAlreadySentRemote({
    apiFetch: async ({ url }) => {
      if (url.includes('/threads/thread_123')) {
        return new Response(
          JSON.stringify({
            messages: [
              {
                id: 'msg_in',
                labelIds: ['INBOX'],
                payload: {
                  headers: [{ name: 'Message-ID', value: '<orig@example.com>' }],
                },
              },
              {
                id: 'msg_sent_1',
                labelIds: ['SENT'],
                payload: {
                  headers: [
                    { name: 'X-FlowPilot-Idempotency', value: 'wf_1:gmail_send:msg_in' },
                    { name: 'In-Reply-To', value: '<orig@example.com>' },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    },
    grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    idempotencyHeaderValue: 'wf_1:gmail_send:msg_in',
    threadId: 'thread_123',
    targetMessageIdHeader: '<orig@example.com>',
  });

  assert.deepEqual(matchViaThread, { id: 'msg_sent_1', source: 'thread_metadata' });

  const matchViaSentSearch = await verifyGmailReplyOrSendAlreadySentRemote({
    apiFetch: async ({ url }) => {
      if (url.includes('/messages?')) {
        return new Response(
          JSON.stringify({ messages: [{ id: 'sent_fallback_9' }] }),
          { status: 200 }
        );
      }
      if (url.includes('/messages/sent_fallback_9')) {
        return new Response(
          JSON.stringify({
            id: 'sent_fallback_9',
            labelIds: ['SENT'],
            payload: {
              headers: [
                { name: 'X-FlowPilot-Idempotency', value: 'wf_2:gmail_send:msg_x' },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    },
    grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    idempotencyHeaderValue: 'wf_2:gmail_send:msg_x',
    toAddress: 'vendor@example.com',
  });

  assert.deepEqual(matchViaSentSearch, {
    id: 'sent_fallback_9',
    source: 'sent_search',
  });
});

test('executeApprovedDriveOperations checks live Drive metadata before repeating moves/renames on retry', async () => {
  const patchCalls: string[] = [];
  const res = await executeApprovedDriveOperations(
    async ({ url, method }) => {
      if ((!method || method === 'GET') && url.includes('/files?')) {
        return new Response(
          JSON.stringify({
            files: [{ id: 'folder_target_1', name: 'Invoices', parents: [] }],
          }),
          { status: 200 }
        );
      }
      if ((!method || method === 'GET') && url.includes('/files/file_already_moved')) {
        return new Response(
          JSON.stringify({
            id: 'file_already_moved',
            name: 'Invoice-2026-01.pdf',
            parents: ['folder_target_1'],
            trashed: false,
          }),
          { status: 200 }
        );
      }
      if (method === 'PATCH') {
        patchCalls.push(url);
        return new Response(JSON.stringify({ id: 'unexpected' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
    [
      {
        fileId: 'file_already_moved',
        currentName: 'scan001.pdf',
        proposedName: 'Invoice-2026-01.pdf',
        mimeType: 'application/pdf',
        category: 'pdf',
        currentParentIds: ['folder_inbox'],
        targetFolderId: 'folder_target_1',
        targetFolderName: 'My Drive / Invoices',
        actionKind: 'move_and_rename',
        userDecision: 'assign',
        ownedByMe: true,
        ownerEmails: [],
        canMove: true,
        canRename: true,
      },
    ]
  );

  assert.equal(patchCalls.length, 0);
  assert.equal(res.applied.length, 1);
  assert.equal(res.errors.length, 0);
});

test('applyApprovedSheetsPlan verifies remote spreadsheet rows before retrying append mutations', async () => {
  let appendCalls = 0;
  const plan: SheetsPreviewPlan = {
    planId: 'plan_1',
    planHash: 'hash_1',
    operationType: 'append_rows',
    spreadsheetId: 'sheet_123',
    spreadsheetTitle: 'Invoices',
    sheetTab: 'Sheet1',
    cellChanges: [],
    appendedRows: [
      {
        rowId: 'append_1',
        values: ['Northstar Digital', 'INV-001', '11800'],
        duplicateStatus: 'unique',
      },
    ],
    skippedFormulaCount: 0,
    skippedProtectedCount: 0,
    skippedDuplicateCount: 0,
    readyChangeCount: 1,
    warnings: [],
    summary: 'Append invoice row',
    createdAtMs: Date.now(),
  };

  const memoryStore = new Map<string, string>();
  const result = await applyApprovedSheetsPlan({
    uid: 'user_1',
    source: 'workflow',
    executionId: 'exec_retry_1',
    skipAuditLog: true,
    idempotencyStore: {
      acquire: async (key: string) => {
        const existing = memoryStore.get(key);
        if (existing === 'committed') return 'already_committed';
        if (existing === 'in_progress') return 'in_progress';
        memoryStore.set(key, 'in_progress');
        return 'acquired';
      },
      commit: async (key: string) => {
        memoryStore.set(key, 'committed');
      },
      release: async (key: string) => {
        memoryStore.delete(key);
      },
    },
    apiFetch: async ({ url, method }) => {
      if ((!method || method === 'GET') && url.includes('/values/')) {
        return new Response(
          JSON.stringify({
            values: [
              ['Vendor', 'Invoice #', 'Amount'],
              ['Northstar Digital', 'INV-001', '11800'],
            ],
          }),
          { status: 200 }
        );
      }
      if (method === 'POST' && url.includes(':append')) {
        appendCalls += 1;
        return new Response(JSON.stringify({ updates: { updatedRows: 1 } }), {
          status: 200,
        });
      }
      return new Response('{}', { status: 404 });
    },
    plan,
  });

  assert.equal(appendCalls, 0);
  assert.equal(result.rowsAppended, 0);
  assert.equal(result.applied, true);
});

test('deliverAutomatedReportToDestinations checks remote Gmail sent history and Drive uploads before repeating on retry', async () => {
  let gmailSendCalls = 0;
  let driveUploadCalls = 0;

  const results = await deliverAutomatedReportToDestinations({
    uid: 'user_1',
    workflowId: 'wf_report_1',
    executionId: 'exec_report_1',
    report: {
      reportId: 'rep_runtime_1',
      generatedAtMs: Date.now(),
      spreadsheetId: 'sheet_rep',
      spreadsheetTitle: 'Monthly KPIs',
      sheetTab: 'Data',
      timeZone: 'UTC',
      comparisonPeriod: 'this_week_vs_last_week',
      currentPeriodLabel: 'This Week',
      previousPeriodLabel: 'Last Week',
      sourceDataRange: {
        headerRangeA1: 'Data!A1:Z1',
        fullRangeA1: 'Data!A1:Z42',
        rowsScanned: 42,
        currentPeriodRows: 21,
        previousPeriodRows: 21,
      },
      columnMapping: {
        extraNumericColumns: [],
        mappingMethod: 'heuristic',
      },
      validation: {
        totalRowsInspected: 42,
        validDataRows: 42,
        excludedRowCount: 0,
        missingValueCount: 0,
        invalidDateCount: 0,
        invalidNumericCount: 0,
        zeroOrNegativeMetricCount: 0,
        excludedRowSamples: [],
        warnings: [],
      },
      metrics: [
        {
          id: 'total_rows',
          label: 'Total Rows',
          currentValue: 42,
          previousValue: 38,
          formattedCurrent: '42',
          formattedPrevious: '38',
          absoluteChange: 4,
          percentChange: 10.5,
          formulaDescription: 'Count of rows',
          sampleSizeCurrent: 21,
          sampleSizePrevious: 21,
        },
      ],
      calculationsUsed: ['COUNT'],
      unusualChanges: [],
      headline: 'Monthly KPIs Summary',
      narrative: 'Revenue increased 12%.',
      markdownReport: '# Monthly KPIs Summary\n\nRevenue increased 12%.',
      savedDestinations: [],
      notificationSent: false,
    },
    destinations: ['drive_doc', 'gmail_email'],
    config: { destinationTarget: 'owner@example.com' },
    makeSheetsFetcher: () => async () => new Response('{}', { status: 200 }),
    makeDriveFetcher: () => async ({ url, method }) => {
      if ((!method || method === 'GET') && url.includes('flowpilotExecutionId')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'drive_doc_existing_1',
                name: 'Monthly KPIs Summary.md',
                webViewLink: 'https://drive.google.com/file/d/drive_doc_existing_1',
              },
            ],
          }),
          { status: 200 }
        );
      }
      if ((!method || method === 'GET') && url.includes('/drive/v3/files?')) {
        return new Response(
          JSON.stringify({
            files: [{ id: 'folder_reports_1', name: 'FlowPilot Reports', parents: [] }],
          }),
          { status: 200 }
        );
      }
      if (method === 'POST' && url.includes('/upload/drive/v3/files')) {
        driveUploadCalls += 1;
      }
      return new Response('{}', { status: 404 });
    },
    verifyGmailReportNotAlreadySent: async () => ({ id: 'gmail_sent_existing_1' }),
    sendGmailRaw: async () => {
      gmailSendCalls += 1;
      return { id: 'should_not_run' };
    },
  });

  assert.equal(driveUploadCalls, 0);
  assert.equal(gmailSendCalls, 0);
  assert.equal(results.length, 2);
  assert.equal(results[0].resourceId, 'drive_doc_existing_1');
  assert.equal(results[1].resourceId, 'gmail_sent_existing_1');
});

