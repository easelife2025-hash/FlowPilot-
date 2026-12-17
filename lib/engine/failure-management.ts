import type { GoogleServiceId } from '@/lib/integrations/google/catalog';
import type {
  FailureCategory,
  FailureClassificationInfo,
} from '@/lib/engine/types';
import type { ErrorHandlingSpec } from '@/lib/automations/planner-types';

export interface FailureClassificationInput {
  message: string;
  httpStatus?: number;
  code?: string;
  serviceId?: GoogleServiceId;
  retryableHint?: boolean;
  sheetsStructureAlert?: boolean;
  duplicateSkipped?: boolean;
}

const PERMANENT_CATEGORIES = new Set<FailureCategory>([
  'expired_authorization',
  'permission_denied',
  'invalid_data',
  'missing_file',
  'sheets_structure_changed',
  'duplicate_execution',
]);

function isDailyQuotaExhausted(message: string): boolean {
  return /daily.*limit|daily.*quota|dailylimitexceeded/i.test(message);
}

function getServiceLabel(serviceId?: GoogleServiceId): string {
  switch (serviceId) {
    case 'gmail':
      return 'Gmail';
    case 'drive':
      return 'Google Drive';
    case 'sheets':
      return 'Google Sheets';
    case 'calendar':
      return 'Google Calendar';
    default:
      return 'Google Workspace';
  }
}

export function isAutoRetryEligible(
  category: FailureCategory,
  options?: { httpStatus?: number; message?: string; retryableHint?: boolean }
): boolean {
  if (PERMANENT_CATEGORIES.has(category)) {
    return false;
  }
  const msg = options?.message ?? '';
  if (isDailyQuotaExhausted(msg)) {
    return false;
  }
  if (category === 'network_failure') {
    return true;
  }
  if (category === 'google_api_error') {
    if (options?.retryableHint === false) {
      return false;
    }
    const status = options?.httpStatus;
    if (typeof status === 'number') {
      return status === 408 || status === 429 || (status >= 500 && status <= 599);
    }
    return true;
  }
  return false;
}

const AUTO_PAUSE_CATEGORIES = new Set<FailureCategory>([
  'expired_authorization',
  'permission_denied',
  'missing_file',
  'sheets_structure_changed',
]);

/**
 * Permanent account/configuration failures that will keep failing on every
 * subsequent scheduled or event trigger until the user intervenes.
 */
export function shouldAutoPauseWorkflowOnFailure(
  classification?: Pick<FailureClassificationInfo, 'category'> | null
): boolean {
  if (!classification) return false;
  return AUTO_PAUSE_CATEGORIES.has(classification.category);
}

/**
 * Classifies any execution, validation, authorization, or Google Workspace API error
 * into one of the 8 reliable failure categories with clear plain-English guidance.
 */
export function classifyFailure(
  input: FailureClassificationInput
): FailureClassificationInfo {
  const message = (input.message || '').trim() || 'An unexpected error occurred.';
  const lower = message.toLowerCase();
  const codeUpper = (input.code || '').toUpperCase();
  const httpStatus = input.httpStatus;
  const serviceId = input.serviceId;
  const svcLabel = getServiceLabel(serviceId);

  // 1. Spreadsheet structure changes
  if (
    input.sheetsStructureAlert ||
    /spreadsheet columns? changed|header.*structure.*changed|sheets_structure_changed|column baseline mismatch/i.test(
      message
    )
  ) {
    return {
      category: 'sheets_structure_changed',
      label: 'Spreadsheet structure changed',
      explanation:
        'Spreadsheet column headers changed compared to your saved workflow baseline, so FlowPilot paused safely to avoid writing into the wrong columns.',
      remediation:
        'Review the new column structure in Execution Details and accept the updated baseline or adjust your workflow mapping before resuming.',
      autoRetryEligible: false,
      isPermanent: true,
      shouldAutoPause: true,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      serviceId: serviceId ?? 'sheets',
    };
  }

  // 2. Duplicate execution attempts
  if (
    input.duplicateSkipped ||
    codeUpper === 'DUPLICATE_EXECUTION' ||
    codeUpper === 'ALREADY_IN_PROGRESS' ||
    codeUpper === 'ALREADY_COMPLETED' ||
    /already queued or running|duplicate execution|already committed under this idempotency|already replied to earlier|already filed|duplicate trigger/i.test(
      message
    )
  ) {
    return {
      category: 'duplicate_execution',
      label: 'Duplicate execution blocked',
      explanation:
        'FlowPilot detected an overlapping run or already-completed action and blocked the duplicate attempt to prevent repeating emails, uploads, rows, or events.',
      remediation:
        'No action is required if the original run succeeded; inspect the existing run in Activity before triggering another run manually.',
      autoRetryEligible: false,
      isPermanent: true,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(serviceId ? { serviceId } : {}),
    };
  }

  // 3. Expired authorization (401 / revoked token / refresh failure)
  if (
    httpStatus === 401 ||
    codeUpper === 'EXPIRED_AUTHORIZATION' ||
    codeUpper === 'TOKEN_REVOKED' ||
    /invalid_grant|token has been expired|token refresh failed|access was revoked|expired authorization|no active access token|unauthorized|unauthenticated/i.test(
      lower
    )
  ) {
    return {
      category: 'expired_authorization',
      label: 'Expired authorization',
      explanation: `Your ${svcLabel} authorization token expired or was revoked, so FlowPilot cannot access your account automatically.`,
      remediation: `Open Connected Services to reconnect ${svcLabel}, then click Retry safely to resume from your saved checkpoint.`,
      autoRetryEligible: false,
      isPermanent: true,
      shouldAutoPause: true,
      httpStatus: httpStatus ?? 401,
      ...(serviceId ? { serviceId } : {}),
    };
  }

  // 4. Permission problems (403 / missing scopes / ownership / insufficient permissions)
  if (
    (httpStatus === 403 && !/rate limit|quota exceeded/i.test(lower)) ||
    codeUpper === 'GOOGLE_PERMISSIONS_MISSING' ||
    codeUpper === 'OWNERSHIP_MISMATCH' ||
    codeUpper === 'FIRESTORE_PERMISSION_DENIED' ||
    /missing required permissions|insufficient.*permission|insufficient authentication scopes|missing oauth permissions|permission denied|forbidden|lacks the oauth permission|ownership check failed|not have permission|access denied/i.test(
      lower
    )
  ) {
    return {
      category: 'permission_denied',
      label: 'Permission problem',
      explanation: `${svcLabel} rejected the request because required permissions or file/calendar sharing access are missing.`,
      remediation:
        'Grant the requested Google Workspace permissions in Connected Services or verify Editor/Writer sharing access on the target resource, then retry safely.',
      autoRetryEligible: false,
      isPermanent: true,
      shouldAutoPause: true,
      httpStatus: httpStatus ?? 403,
      ...(serviceId ? { serviceId } : {}),
    };
  }

  // 5. Missing files, folders, spreadsheets, calendars, or workflows (404)
  if (
    httpStatus === 404 ||
    codeUpper === 'WORKFLOW_NOT_FOUND' ||
    codeUpper === 'EXECUTION_NOT_FOUND' ||
    /file not found|folder not found|spreadsheet.*not found|worksheet.*not found|calendar.*not found|event.*not found|requested entity was not found|does not exist or has been deleted|was deleted or moved to trash/i.test(
      lower
    )
  ) {
    return {
      category: 'missing_file',
      label: 'Missing file or resource',
      explanation: `The target ${svcLabel} file, folder, spreadsheet, or calendar event could not be found at its saved location.`,
      remediation:
        'Restore the missing file/resource or update your workflow target in Automations, then click Retry safely.',
      autoRetryEligible: false,
      isPermanent: true,
      shouldAutoPause: true,
      httpStatus: httpStatus ?? 404,
      ...(serviceId ? { serviceId } : {}),
    };
  }

  // 6. Invalid data, schema validation, incomplete config, or unparseable input
  if (
    httpStatus === 400 ||
    codeUpper === 'INVALID_WORKFLOW_SCHEMA' ||
    codeUpper === 'INCOMPLETE_WORKFLOW' ||
    codeUpper === 'DISALLOWED_ACTION' ||
    codeUpper === 'DISALLOWED_TRIGGER' ||
    codeUpper === 'INVALID_WORKFLOW_ID' ||
    codeUpper === 'WORKFLOW_NOT_ACTIVE' ||
    codeUpper === 'WORKFLOW_PAUSED' ||
    /failed strict schema validation|invalid_argument|invalid value|malformed|cannot parse|missing required configuration|no valid recipient|incomplete:|did not contain readable|invalid date|validation failed/i.test(
      lower
    )
  ) {
    return {
      category: 'invalid_data',
      label: 'Invalid or incomplete data',
      explanation:
        'The workflow received invalid input data or has an incomplete/invalid field configuration that cannot be processed safely.',
      remediation:
        'Inspect the step error below, correct the workflow settings or source data format, and run again manually.',
      autoRetryEligible: false,
      isPermanent: true,
      httpStatus: httpStatus ?? 400,
      ...(serviceId ? { serviceId } : {}),
    };
  }

  // 7. Network failures & execution timeouts (transient)
  if (
    httpStatus === 408 ||
    httpStatus === 502 ||
    httpStatus === 504 ||
    /network error|fetch failed|enotfound|econnreset|econnrefused|etimedout|ehostunreach|socket hang up|timed out|exceeded the \d+s worker budget|dns|connection failed/i.test(
      lower
    )
  ) {
    return {
      category: 'network_failure',
      label: 'Network failure',
      explanation: `A temporary network interruption or timeout occurred while contacting ${svcLabel}.`,
      remediation:
        'Automatic retry uses exponential backoff. Completed steps remain saved in your checkpoint.',
      autoRetryEligible: true,
      isPermanent: false,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(serviceId ? { serviceId } : {}),
    };
  }

  // 8. Google API errors (429 rate-limit/quota, 5xx upstream, Gemini, or API rejection)
  const dailyExhausted = isDailyQuotaExhausted(message);
  const autoRetry = isAutoRetryEligible('google_api_error', {
    httpStatus,
    message,
    retryableHint: input.retryableHint,
  });

  if (dailyExhausted) {
    return {
      category: 'google_api_error',
      label: 'Google API daily quota reached',
      explanation: `${svcLabel} reported that its daily API quota limit was reached for your account.`,
      remediation:
        'Wait for the daily Google API quota window to reset, then click Retry safely to finish remaining steps.',
      autoRetryEligible: false,
      isPermanent: true,
      httpStatus: httpStatus ?? 429,
      ...(serviceId ? { serviceId } : {}),
    };
  }

  if (autoRetry) {
    return {
      category: 'google_api_error',
      label: 'Temporary Google API error',
      explanation: `${svcLabel} returned a temporary rate-limit or server availability error.`,
      remediation:
        'FlowPilot will automatically retry with exponential backoff while skipping already-completed steps.',
      autoRetryEligible: true,
      isPermanent: false,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(serviceId ? { serviceId } : {}),
    };
  }

  return {
    category: 'google_api_error',
    label: 'Google API error',
    explanation: `${svcLabel} returned an error that could not be resolved automatically.`,
    remediation:
      'Review the error detail below, adjust your workflow or Google resource if needed, and click Retry safely.',
    autoRetryEligible: false,
    isPermanent: true,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(serviceId ? { serviceId } : {}),
  };
}

/**
 * Exponential backoff delay calculation:
 * attempt 1 -> 15s, attempt 2 -> 30s, attempt 3 -> 60s, attempt 4 -> 120s, capped at 300s (5 min),
 * always honoring explicit upstream `retryAfterMs`.
 */
export function computeExponentialBackoffMs(
  attemptNumber: number,
  options?: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    retryAfterMs?: number;
    jitterMs?: number;
  }
): number {
  const safeAttempt = Math.max(1, Math.floor(attemptNumber));
  const baseDelayMs = Math.max(1_000, options?.baseDelayMs ?? 15_000);
  const maxDelayMs = Math.max(baseDelayMs, options?.maxDelayMs ?? 300_000);
  const exponential = Math.min(
    maxDelayMs,
    baseDelayMs * Math.pow(2, safeAttempt - 1)
  );
  const jitter =
    typeof options?.jitterMs === 'number' && options.jitterMs > 0
      ? Math.min(30_000, options.jitterMs)
      : 0;
  return Math.min(
    maxDelayMs,
    Math.max(exponential + jitter, options?.retryAfterMs ?? 0)
  );
}

/**
 * Converts workflow `errorHandling.maxRetries` (0..5 retries after initial attempt)
 * into total execution attempts (`1..6`, default `3` = 1 initial + 2 retries).
 */
export function resolveMaxAttemptsFromSpec(
  errorHandling?: Pick<ErrorHandlingSpec, 'maxRetries'> | null
): number {
  const rawRetries =
    typeof errorHandling?.maxRetries === 'number' &&
    Number.isFinite(errorHandling.maxRetries)
      ? Math.round(errorHandling.maxRetries)
      : 2;
  const clampedRetries = Math.max(0, Math.min(5, rawRetries));
  return 1 + clampedRetries;
}

export function buildFailureNotificationPayload(params: {
  workflowName: string;
  classification: FailureClassificationInfo;
  failedStepLabel?: string;
  attemptCount: number;
  maxAttempts: number;
  errorDetail: string;
  workflowPaused?: boolean;
}): {
  title: string;
  message: string;
  destinationSummary: string;
} {
  const stepPart = params.failedStepLabel
    ? ` at "${params.failedStepLabel}"`
    : '';
  const attemptsPart =
    params.attemptCount > 1
      ? ` after ${params.attemptCount}/${params.maxAttempts} attempts`
      : '';
  const pausedSuffix = params.workflowPaused
    ? ' Workflow paused safely until resolved.'
    : '';
  const title = `${params.workflowName}: ${params.classification.label}${
    params.workflowPaused ? ' (Paused)' : ''
  }`;
  const cleanDetail = params.errorDetail.trim().slice(0, 180);
  const message = `${params.classification.explanation} Stopped${stepPart}${attemptsPart}${
    cleanDetail ? ` (${cleanDetail})` : ''
  }.${pausedSuffix} ${params.classification.remediation}`.slice(0, 480);
  const destinationSummary = `${
    params.workflowPaused ? 'Workflow paused · ' : ''
  }Attempt ${params.attemptCount} of ${params.maxAttempts} · Checkpoint preserved`;

  return { title, message, destinationSummary };
}

export function formatRetryCountdownLabel(
  nextRetryAtMs?: number,
  nowMs = Date.now()
): string | null {
  if (!nextRetryAtMs || !Number.isFinite(nextRetryAtMs)) return null;
  const remainingSec = Math.max(0, Math.ceil((nextRetryAtMs - nowMs) / 1000));
  if (remainingSec <= 5) return 'Retrying shortly';
  if (remainingSec < 60) return `Next retry in ~${remainingSec}s`;
  const mins = Math.ceil(remainingSec / 60);
  return `Next retry in ~${mins}m`;
}
