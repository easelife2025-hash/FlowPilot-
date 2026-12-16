import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFailureNotificationPayload,
  classifyFailure,
  computeExponentialBackoffMs,
  formatRetryCountdownLabel,
  isAutoRetryEligible,
  resolveMaxAttemptsFromSpec,
} from '@/lib/engine/failure-management';
import { formatCleanActivitySummary } from '@/lib/engine/activity-summary';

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
  });
  assert.match(payload.title, /Monthly Invoice Filing: Expired authorization/);
  assert.match(payload.message, /Save PDF attachment to Drive/);
  assert.match(payload.destinationSummary, /Checkpoint preserved/);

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
