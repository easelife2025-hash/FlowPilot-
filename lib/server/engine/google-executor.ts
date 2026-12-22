import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { FieldValue } from 'firebase-admin/firestore';
import type { AssistantErrorSource } from '@/lib/assistant/types';
import {
  GOOGLE_INTEGRATION_BY_ID,
  hasSatisfiedGoogleScope,
  resolveMinimumScopesForService,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import { parseDriveOrganizationRules } from '@/lib/engine/drive-types';
import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
import {
  detectAttachmentOnlyReplyConstraint,
  extractGmailConstraintsFromText,
  sanitizeGmailFilterValue,
} from '@/lib/automations/prompt-constraints';
import {
  actionCreatesApprovalTask,
  getSensitiveCategoriesForAction,
  isGmailAutoSendEnabled,
  isPlaceholderTargetValue,
  type SensitiveApprovalCategory,
} from '@/lib/automations/workflow-review';
import {
  getAlreadyRepliedGmailMessageIds,
  getHandledDriveFileRecords,
  recordDriveFilesHandled,
  recordGmailMessageReplied,
} from './idempotency';
import {
  checkProcessedAttachmentBySha256,
  checkProcessedAttachmentsByMessage,
  recordProcessedEmailAttachment,
  type ProcessedEmailAttachmentDoc,
} from './attachment-ledger';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import { refreshGoogleAccessToken } from '@/lib/server/google-oauth';
import {
  getStoredIntegrationRecord,
  upsertStoredIntegrationRecord,
  type StoredGoogleOAuthRecord,
} from '@/lib/server/oauth-vault';
import { safeLogWarn } from '@/lib/server/redact';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';
import {
  attachmentMatchesGmailFilter,
  isInvoiceRelatedMessage,
  parseFilterTokens,
} from './condition-evaluator';
import {
  GeminiAllModelsExhaustedError,
  GeminiKeyMissingError,
  GeminiServiceUnavailableError,
  extractReadableGeminiErrorMessage,
  isTransientOverloadError,
} from '@/lib/server/gemini-client';
import {
  analyzeGmailImportanceAndCategory,
  draftBatchContextualGmailReplies,
  draftContextualGmailReply,
  draftMultipleContextualGmailReplies,
  extractPureLiteralReplyBody,
  extractStructuredGmailInfo,
  type DraftedGmailOption,
  type PdfAttachmentPayload,
  type TextAttachmentPayload,
} from './gmail-intelligence';
import {
  buildRoutingInputFromGmailItem,
  describeEmailAttachmentFileType,
  extractSenderPartsFromHeader,
  planEmailAttachmentsWithAI,
  type EmailAttachmentRoutingDecision,
  type EmailAttachmentRoutingInput,
} from './gmail-drive-router';
import {
  MAX_GMAIL_ATTACHMENT_BYTES,
  XLSX_MIME_TYPE,
  appendSpreadsheetLinkIfMissing,
  buildRawMimeEmail,
  buildSpreadsheetAttachmentEmailBody,
  buildThankYouFollowUpEmailBody,
  computeRetryBackoffWithJitterMs,
  computeStepIdempotencyHeader,
  extractSpreadsheetSearchHint,
  isThankYouFollowUpEmail,
  isValidGmailMessageId,
  isValidZipArchiveBytes,
  normalizeEmailBodySignOff,
  resolveRealSenderDisplayName,
  sanitizeAttachmentFilename,
  scoreSpreadsheetTitleMatch,
  sendGmailMessageWithSafeRetry,
  shouldAttachSpreadsheetToEmail,
} from './gmail-send-helpers';
import {
  DEFAULT_INVOICE_SHEET_COLUMNS,
  formatInvoiceDriveFilename,
  formatInvoiceFieldLabel,
  parseConfiguredFieldList,
  validateExtractedInvoice,
} from '@/lib/automations/invoice-config';
import {
  buildSheetDuplicateIndex,
  checkProcessedInvoicesLedger,
  computeInvoiceFingerprints,
  isInvoiceRowInSheet,
  recordProcessedInvoiceFingerprints,
} from './invoice-processor';
import { recordWatchSyncCursor } from './gmail-watch';
import {
  buildDriveCompletionNarrative,
  classifyDriveDocumentsWithGemini,
  detectDriveDuplicates,
  evaluateDriveOrganizationRules,
  executeApprovedDriveOperations,
  findDriveFileByChecksumInFolder,
  identifyOldOrUnusedDriveFiles,
  listExistingDriveFoldersWithPaths,
  parseClassificationFolderMapping,
  planDriveOperations,
  preflightDestinationFoldersAndDuplicates,
  readDriveFileMetadataAndContent,
  resolveOrCreateDriveFolderPath,
  resolveOrCreateDriveFolderPathDetailed,
  searchDriveFilesPaginated,
  suggestMeaningfulDriveFilenames,
  summarizeDriveFileTypes,
  type DriveApiFetcher,
} from './drive-automation';
import {
  applyApprovedSheetsPlan,
  compareWorksheets,
  computeSheetsPlanHash,
  detectSheetDuplicates,
  extractSpreadsheetIdFromInput,
  generateSheetSummaryReport,
  getSpreadsheetMetadata,
  identifyMissingValues,
  planCleanInconsistentData,
  planSheetCalculations,
  planSelectedCellUpdates,
  planStandardizeDatesAndNumbers,
  readWorksheetDataPaginated,
  recordSheetsAuditLog,
  type SheetsApiFetcher,
} from './sheets-automation';
import {
  createFlowPilotNotification,
  runAutomatedSheetsReportingPipeline,
} from './sheets-reporting';
import {
  analyzeEmailMeetingRequest,
  applyApprovedCalendarPlan,
  buildCalendarPreviewPlan,
  detectCalendarConflicts,
  findSuitableSlotsForEmailRequest,
  formatIsoOffsetInTimeZone,
  generateSchedulingReplyDraftWithAI,
  normalizeTimeZone,
  parseEmailSchedulingHeuristic,
  pickBestMeetingRequestEmail,
  queryCalendarFreeBusy,
  readCalendarEvents,
  resolveCalendarAccountAndList,
  resolveCalendarSchedulePreferences,
  type CalendarApiFetcher,
} from './calendar-automation';
import type {
  CalendarActionOperationKind,
  CalendarPreviewPlan,
  CalendarSchedulingReplyDraft,
} from '@/lib/engine/calendar-types';
import type {
  SheetCellMatrix,
  SheetsDateTargetFormat,
  SheetsNumberTargetFormat,
  SheetsPreviewPlan,
  SpreadsheetMetadataInfo,
} from '@/lib/engine/sheets-types';
import type {
  FetchedCalendarItem,
  FetchedDriveItem,
  FetchedGmailAttachment,
  FetchedGmailItem,
  FollowupCandidateRecord,
  GmailDriveAttachmentResult,
  WorkflowExecutionContext,
} from './types';

function serviceIdToErrorSource(serviceId: GoogleServiceId): AssistantErrorSource {
  switch (serviceId) {
    case 'gmail':
      return 'gmail_api';
    case 'drive':
      return 'drive_api';
    case 'sheets':
      return 'sheets_api';
    case 'calendar':
      return 'calendar_api';
    default:
      return 'network';
  }
}

export class GoogleExecutorError extends Error {
  httpStatus: number;
  retryable: boolean;
  retryAfterMs?: number;
  serviceId?: GoogleServiceId;
  errorSource?: AssistantErrorSource;

  constructor(
    message: string,
    options?: {
      httpStatus?: number;
      retryable?: boolean;
      retryAfterMs?: number;
      serviceId?: GoogleServiceId;
      errorSource?: AssistantErrorSource;
    }
  ) {
    super(message);
    this.name = 'GoogleExecutorError';
    this.httpStatus = options?.httpStatus ?? 500;
    this.retryable = Boolean(options?.retryable);
    this.retryAfterMs = options?.retryAfterMs;
    this.serviceId = options?.serviceId;
    this.errorSource =
      options?.errorSource ??
      (options?.serviceId ? serviceIdToErrorSource(options.serviceId) : undefined);
  }
}

function toGeminiExecutorError(err: unknown): GoogleExecutorError {
  if (err instanceof GoogleExecutorError) {
    return err;
  }
  if (err instanceof GeminiServiceUnavailableError) {
    const rawDetail = extractReadableGeminiErrorMessage(err.lastError ?? err);
    const hasDistinctCause =
      rawDetail &&
      rawDetail !== err.message &&
      rawDetail.length > 0 &&
      !/^error$/i.test(rawDetail);
    const message = hasDistinctCause
      ? `Gemini AI service unavailable (${rawDetail.slice(0, 180)}). Gmail was not called.`
      : `Gemini AI service unavailable: ${err.message} Gmail was not called.`;
    return new GoogleExecutorError(message, {
      httpStatus: 503,
      retryable: true,
      retryAfterMs: Math.max(10_000, err.retryAfterSeconds * 1000),
      serviceId: 'gmail',
      errorSource: 'gemini_ai',
    });
  }
  if (err instanceof GeminiAllModelsExhaustedError) {
    return new GoogleExecutorError(
      `Gemini AI rate/quota limit reached: ${err.message} Gmail was not called.`,
      {
        httpStatus: 429,
        retryable: true,
        retryAfterMs: Math.max(10_000, err.retryAfterSeconds * 1000),
        serviceId: 'gmail',
        errorSource: 'gemini_ai',
      }
    );
  }
  if (err instanceof GeminiKeyMissingError) {
    return new GoogleExecutorError(
      `Gemini AI configuration error: ${err.message}`,
      {
        httpStatus: 503,
        retryable: false,
        serviceId: 'gmail',
        errorSource: 'gemini_ai',
      }
    );
  }
  const msg = extractReadableGeminiErrorMessage(err);
  const lower = msg.toLowerCase();
  if (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied') ||
    lower.includes('403')
  ) {
    return new GoogleExecutorError(
      'The configured Gemini API key was rejected or lacks permission. Please verify GEMINI_API_KEY in Settings > Secrets.',
      { httpStatus: 403, retryable: false, serviceId: 'gmail', errorSource: 'gemini_ai' }
    );
  }
  if (lower.includes('resource_exhausted') || lower.includes('429') || lower.includes('quota')) {
    return new GoogleExecutorError(`Gemini AI quota error: ${msg}`, {
      httpStatus: 429,
      retryable: true,
      retryAfterMs: 35_000,
      serviceId: 'gmail',
      errorSource: 'gemini_ai',
    });
  }
  const isTransient =
    isTransientOverloadError(err) || lower.includes('network') || lower.includes('timeout');
  return new GoogleExecutorError(`Gemini AI drafting error: ${msg}`, {
    httpStatus: isTransient ? 503 : 500,
    retryable: isTransient,
    retryAfterMs: isTransient ? 15_000 : undefined,
    serviceId: 'gmail',
    errorSource: 'gemini_ai',
  });
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  const seconds = Number.parseInt(trimmed, 10);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(120_000, Math.max(1_000, seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(120_000, Math.max(1_000, delta));
    }
  }
  return undefined;
}

/**
 * Resolves a valid, live OAuth access token for the user & service,
 * verifying granted scopes and auto-refreshing if near expiry.
 */
async function getAuthorizedServiceToken(
  uid: string,
  serviceId: GoogleServiceId,
  requiredScopes: string[] = []
): Promise<{
  record: StoredGoogleOAuthRecord;
  accessToken: string;
  refreshedNow: boolean;
}> {
  const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
  let record = await getStoredIntegrationRecord(uid, serviceId);

  if (!record || (!record.accessToken && !record.refreshToken)) {
    throw new GoogleExecutorError(
      `${def.name} is not connected in the server OAuth vault. Connect ${def.name} first.`,
      { httpStatus: 409, retryable: false, serviceId, errorSource: 'oauth' }
    );
  }

  if (record.uid !== uid) {
    void recordSecurityAuditLog({
      uid,
      category: 'access_control',
      action: 'google_api_ownership_denied',
      outcome: 'blocked',
      serviceId,
      summary: `Blocked ${def.name} API request because integration record owner did not match user.`,
    });
    throw new GoogleExecutorError(
      `Google ${def.name} ownership check failed for this account.`,
      { httpStatus: 403, retryable: false, serviceId, errorSource: 'oauth' }
    );
  }

  if (record.status === 'revoked') {
    void recordSecurityAuditLog({
      uid,
      category: 'google_api',
      action: 'google_api_token_revoked',
      outcome: 'blocked',
      serviceId,
      summary: `Blocked ${def.name} API call because OAuth grant was revoked.`,
    });
    throw new GoogleExecutorError(
      `${def.name} access was revoked. Reconnect ${def.name} in Connections.`,
      { httpStatus: 401, retryable: false, serviceId, errorSource: 'oauth' }
    );
  }

  const granted = new Set(record.grantedScopes ?? []);
  const missingScopes = requiredScopes.filter(
    (s) => !hasSatisfiedGoogleScope(granted, s)
  );
  if (missingScopes.length > 0) {
    void recordSecurityAuditLog({
      uid,
      category: 'google_api',
      action: 'google_api_missing_scope',
      outcome: 'blocked',
      serviceId,
      summary: `Blocked ${def.name} API call missing required scope(s): ${missingScopes.join(', ')}.`,
    });
    throw new GoogleExecutorError(
      `${def.name} is missing required permissions (${missingScopes.join(', ')}). Reconnect ${def.name} with the required permissions enabled.`,
      { httpStatus: 403, retryable: false, serviceId, errorSource: 'oauth' }
    );
  }

  let refreshedNow = false;
  const now = Date.now();
  if (
    !record.accessToken ||
    typeof record.expiresAt !== 'number' ||
    record.expiresAt - now <= 60_000
  ) {
    try {
      record = await refreshGoogleAccessToken(uid, serviceId);
      refreshedNow = true;
    } catch (err) {
      throw new GoogleExecutorError(
        err instanceof Error
          ? err.message
          : `${def.name} token refresh failed.`,
        { httpStatus: 401, retryable: false, serviceId, errorSource: 'oauth' }
      );
    }
  }

  if (!record.accessToken) {
    throw new GoogleExecutorError(
      `No active access token available for ${def.name}.`,
      { httpStatus: 401, retryable: false, serviceId, errorSource: 'oauth' }
    );
  }

  return { record, accessToken: record.accessToken, refreshedNow };
}

const GMAIL_QUOTA_COOLDOWN_KEY = '__flowpilot_gmail_quota_cooldowns__';
const DRIVE_QUOTA_COOLDOWN_KEY = '__flowpilot_drive_quota_cooldowns__';
const SHEETS_QUOTA_COOLDOWN_KEY = '__flowpilot_sheets_quota_cooldowns__';
const GMAIL_MSG_CACHE_KEY = '__flowpilot_gmail_msg_cache__';
const GMAIL_BG_SKIP_CACHE_KEY = '__flowpilot_gmail_bg_skip_cache__';
const GMAIL_DRAFT_SNIPPET_CACHE_KEY = '__flowpilot_gmail_draft_snippet_cache__';

function getGlobalMap<T>(key: string): Map<string, T> {
  const g = globalThis as unknown as Record<string, Map<string, T> | undefined>;
  if (!g[key]) {
    g[key] = new Map<string, T>();
  }
  return g[key]!;
}

/**
 * Executes an authenticated Google API fetch with automatic 401 token refresh,
 * exponential backoff + jitter for idempotent requests, per-user quota cooldowns,
 * configurable request timeouts, and source-attributed structured errors.
 * Non-idempotent requests (e.g. POST messages/send) are NOT blindly retried here
 * so callers can check remote state before retrying to prevent duplicates.
 */
export async function googleApiFetch(params: {
  uid: string;
  serviceId: GoogleServiceId;
  url: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: BodyInit;
  requiredScopes?: string[];
  timeoutMs?: number;
  idempotent?: boolean;
}): Promise<Response> {
  const method = params.method ?? 'GET';
  const isIdempotent = params.idempotent ?? method === 'GET';
  const timeoutMs =
    typeof params.timeoutMs === 'number' && params.timeoutMs >= 2_000
      ? Math.min(90_000, params.timeoutMs)
      : 20_000;
  const defaultErrorSource = serviceIdToErrorSource(params.serviceId);

  if (
    params.serviceId === 'gmail' ||
    params.serviceId === 'drive' ||
    params.serviceId === 'sheets'
  ) {
    const mapKey =
      params.serviceId === 'gmail'
        ? GMAIL_QUOTA_COOLDOWN_KEY
        : params.serviceId === 'drive'
          ? DRIVE_QUOTA_COOLDOWN_KEY
          : SHEETS_QUOTA_COOLDOWN_KEY;
    const cooldowns = getGlobalMap<number>(mapKey);
    const blockedUntil = cooldowns.get(params.uid);
    if (blockedUntil && blockedUntil > Date.now()) {
      const remainingMs = Math.max(10_000, blockedUntil - Date.now());
      throw new GoogleExecutorError(
        `${GOOGLE_INTEGRATION_BY_ID[params.serviceId].name} API per-minute quota is cooling down (~${Math.ceil(
          remainingMs / 1000
        )}s remaining) and will automatically resume.`,
        {
          httpStatus: 429,
          retryable: true,
          retryAfterMs: remainingMs,
          serviceId: params.serviceId,
          errorSource: defaultErrorSource,
        }
      );
    }
    if (blockedUntil && blockedUntil <= Date.now()) {
      cooldowns.delete(params.uid);
    }
  }

  const auth = await getAuthorizedServiceToken(
    params.uid,
    params.serviceId,
    params.requiredScopes
  );

  let currentToken = auth.accessToken;
  let refreshedOn401 = auth.refreshedNow;

  const performRequest = async (token: string): Promise<Response> => {
    const serviceName = GOOGLE_INTEGRATION_BY_ID[params.serviceId].name;
    let parsedTarget: URL;
    try {
      parsedTarget = new URL(params.url);
    } catch {
      throw new GoogleExecutorError(`Invalid target URL for ${serviceName}.`, {
        httpStatus: 400,
        retryable: false,
        serviceId: params.serviceId,
        errorSource: 'validation',
      });
    }
    const targetHost = parsedTarget.hostname.toLowerCase();
    if (
      parsedTarget.protocol !== 'https:' ||
      (targetHost !== 'googleapis.com' && !targetHost.endsWith('.googleapis.com'))
    ) {
      throw new GoogleExecutorError(
        `Blocked outbound request to disallowed host for ${serviceName}.`,
        {
          httpStatus: 400,
          retryable: false,
          serviceId: params.serviceId,
          errorSource: 'validation',
        }
      );
    }
    try {
      return await fetch(parsedTarget.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(params.headers ?? {}),
        },
        body: params.body,
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (networkErr) {
      const isTimeout =
        networkErr instanceof Error &&
        (networkErr.name === 'TimeoutError' ||
          networkErr.name === 'AbortError');
      throw new GoogleExecutorError(
        isTimeout
          ? `Request to ${serviceName} timed out after ${Math.round(timeoutMs / 1000)} seconds.`
          : `Network error communicating with ${serviceName}: ${
              networkErr instanceof Error
                ? networkErr.message
                : 'Connection failed'
            }`,
        {
          httpStatus: isTimeout ? 504 : 503,
          retryable: true,
          serviceId: params.serviceId,
          errorSource: 'network',
        }
      );
    }
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let res: Response;
    try {
      res = await performRequest(currentToken);
    } catch (netErr) {
      if (
        isIdempotent &&
        attempt < 2 &&
        netErr instanceof GoogleExecutorError &&
        netErr.retryable &&
        netErr.errorSource === 'network'
      ) {
        await new Promise((resolve) =>
          setTimeout(resolve, computeRetryBackoffWithJitterMs(attempt, 700, 5_000))
        );
        continue;
      }
      throw netErr;
    }

    if (res.status === 401 && !refreshedOn401 && auth.record.refreshToken) {
      refreshedOn401 = true;
      const refreshed = await refreshGoogleAccessToken(
        params.uid,
        params.serviceId
      );
      if (refreshed.accessToken) {
        currentToken = refreshed.accessToken;
        continue;
      }
    }

    if (res.ok) {
      return res;
    }

    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
    const errPayload = (await res.json().catch(() => ({}))) as {
      error?: {
        message?: string;
        errors?: Array<{ reason?: string; message?: string }>;
      };
    };
    const reason = errPayload.error?.errors?.[0]?.reason || '';
    const rawMsg =
      errPayload.error?.message ||
      `${GOOGLE_INTEGRATION_BY_ID[params.serviceId].name} API error (HTTP ${res.status})`;

    const isQuotaRateLimit =
      res.status === 429 ||
      (res.status === 403 &&
        (reason === 'rateLimitExceeded' ||
          reason === 'userRateLimitExceeded' ||
          /rate limit|quota exceeded|total query cost/i.test(rawMsg)) &&
        reason !== 'dailyLimitExceeded');

    if (isQuotaRateLimit) {
      if (
        isIdempotent &&
        attempt === 0 &&
        (!retryAfterMs || retryAfterMs <= 5_000)
      ) {
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            retryAfterMs ?? computeRetryBackoffWithJitterMs(attempt, 1_100, 4_000)
          )
        );
        continue;
      }
      const cooldownMs =
        params.serviceId === 'gmail'
          ? Math.max(60_000, retryAfterMs ?? 60_000)
          : Math.max(15_000, retryAfterMs ?? 20_000);
      if (params.serviceId === 'gmail') {
        getGlobalMap<number>(GMAIL_QUOTA_COOLDOWN_KEY).set(
          params.uid,
          Date.now() + cooldownMs
        );
      } else if (params.serviceId === 'drive') {
        getGlobalMap<number>(DRIVE_QUOTA_COOLDOWN_KEY).set(
          params.uid,
          Date.now() + cooldownMs
        );
      } else if (params.serviceId === 'sheets') {
        getGlobalMap<number>(SHEETS_QUOTA_COOLDOWN_KEY).set(
          params.uid,
          Date.now() + cooldownMs
        );
      }
      throw new GoogleExecutorError(rawMsg, {
        httpStatus: 429,
        retryable: true,
        retryAfterMs: cooldownMs,
        serviceId: params.serviceId,
        errorSource: defaultErrorSource,
      });
    }

    if (
      isIdempotent &&
      (res.status === 500 ||
        res.status === 502 ||
        res.status === 503 ||
        res.status === 504) &&
      attempt < 2
    ) {
      await new Promise((resolve) =>
        setTimeout(resolve, computeRetryBackoffWithJitterMs(attempt, 800, 5_000))
      );
      continue;
    }

    if (res.status === 401) {
      await upsertStoredIntegrationRecord(params.uid, {
        ...auth.record,
        status: 'revoked',
        accessToken: undefined,
        refreshToken: undefined,
        lastCheckStatus: 'failed',
        lastError: rawMsg,
        updatedAt: Date.now(),
      });
      throw new GoogleExecutorError(rawMsg, {
        httpStatus: 401,
        retryable: false,
        serviceId: params.serviceId,
        errorSource: 'oauth',
      });
    }

    if (
      res.status === 403 &&
      (reason === 'insufficientPermissions' ||
        /insufficient.*permission|insufficient authentication scopes/i.test(
          rawMsg
        ))
    ) {
      throw new GoogleExecutorError(
        `${GOOGLE_INTEGRATION_BY_ID[params.serviceId].name} lacks the OAuth permission required for this operation (${rawMsg}). Reconnect the service in the Connection Centre to grant updated permissions.`,
        {
          httpStatus: 403,
          retryable: false,
          serviceId: params.serviceId,
          errorSource: 'oauth',
        }
      );
    }

    if (reason === 'dailyLimitExceeded') {
      throw new GoogleExecutorError(
        `${GOOGLE_INTEGRATION_BY_ID[params.serviceId].name} daily API quota was reached: ${rawMsg}. Try again after quota resets.`,
        {
          httpStatus: 429,
          retryable: false,
          serviceId: params.serviceId,
          errorSource: defaultErrorSource,
        }
      );
    }

    const effectiveRetryable = isRetryableHttpStatus(res.status) || isQuotaRateLimit;
    throw new GoogleExecutorError(rawMsg, {
      httpStatus: isQuotaRateLimit ? 429 : res.status,
      retryable: effectiveRetryable,
      retryAfterMs,
      serviceId: params.serviceId,
      errorSource: defaultErrorSource,
    });
  }

  throw new GoogleExecutorError(
    `${GOOGLE_INTEGRATION_BY_ID[params.serviceId].name} API request exceeded retry budget.`,
    {
      httpStatus: 503,
      retryable: true,
      serviceId: params.serviceId,
      errorSource: defaultErrorSource,
    }
  );
}

function escapeDriveQueryString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function makeDriveApiFetcher(
  uid: string,
  defaultScopes: string[] = [
    'https://www.googleapis.com/auth/drive.metadata.readonly',
  ]
): DriveApiFetcher {
  return (req) =>
    googleApiFetch({
      uid,
      serviceId: 'drive',
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: req.body,
      requiredScopes: req.requiredScopes ?? defaultScopes,
    });
}

export function makeSheetsApiFetcher(
  uid: string,
  defaultScopes: string[] = [
    'https://www.googleapis.com/auth/spreadsheets.readonly',
  ]
): SheetsApiFetcher {
  return (req) =>
    googleApiFetch({
      uid,
      serviceId: 'sheets',
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: req.body,
      requiredScopes: req.requiredScopes ?? defaultScopes,
    });
}

export function makeCalendarApiFetcher(
  uid: string,
  defaultScopes: string[] = resolveMinimumScopesForService('calendar', [
    'calendar_read',
  ]).scopes
): CalendarApiFetcher {
  return (req) =>
    googleApiFetch({
      uid,
      serviceId: 'calendar',
      url: req.url,
      method: req.method,
      headers:
        req.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : undefined,
      body:
        req.body === undefined
          ? undefined
          : typeof req.body === 'string'
            ? req.body
            : JSON.stringify(req.body),
      requiredScopes: req.requiredScopes ?? defaultScopes,
    });
}

export async function saveOrUpdateGmailSchedulingDraft(params: {
  uid: string;
  toAddress: string;
  subject: string;
  bodyText: string;
  threadId?: string;
  messageIdHeader?: string;
  referencesHeader?: string;
  existingDraftId?: string;
  idempotencyMarker?: string;
}): Promise<{ draftId: string; status: 'created' | 'updated' }> {
  const requiredScopes = ['https://www.googleapis.com/auth/gmail.compose'];
  const cleanTo = sanitizeHeaderLine(extractEmailAddressOnly(params.toAddress) || params.toAddress);
  const cleanSubject = sanitizeHeaderLine(params.subject);
  const referencesLine = [params.referencesHeader, params.messageIdHeader]
    .filter(Boolean)
    .join(' ')
    .trim();

  const headerLines = [
    ...(cleanTo ? [`To: ${cleanTo}`] : []),
    `Subject: ${cleanSubject}`,
    ...(params.messageIdHeader
      ? [`In-Reply-To: ${sanitizeHeaderLine(params.messageIdHeader)}`]
      : []),
    ...(referencesLine ? [`References: ${sanitizeHeaderLine(referencesLine)}`] : []),
    'Content-Type: text/plain; charset="UTF-8"',
  ];

  const bodyLines = params.idempotencyMarker
    ? [...headerLines, '', params.bodyText, '', params.idempotencyMarker]
    : [...headerLines, '', params.bodyText];
  const rawMime = Buffer.from(bodyLines.join('\r\n'), 'utf8').toString('base64url');
  const payload = JSON.stringify({
    message: {
      raw: rawMime,
      ...(params.threadId ? { threadId: params.threadId } : {}),
    },
  });

  if (params.existingDraftId) {
    try {
      const updateRes = await googleApiFetch({
        uid: params.uid,
        serviceId: 'gmail',
        url: `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(
          params.existingDraftId
        )}`,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        requiredScopes,
      });
      const updated = (await updateRes.json().catch(() => ({}))) as { id?: string };
      return {
        draftId: updated.id || params.existingDraftId,
        status: 'updated',
      };
    } catch {
      // Fallback to creating a fresh draft if the old draft was deleted in Gmail
    }
  }

  const createRes = await googleApiFetch({
    uid: params.uid,
    serviceId: 'gmail',
    url: 'https://gmail.googleapis.com/gmail/v1/users/me/drafts',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
    requiredScopes,
  });
  const created = (await createRes.json().catch(() => ({}))) as { id?: string };
  return {
    draftId: created.id || `draft_${Date.now()}`,
    status: 'created',
  };
}

export async function sendApprovedGmailSchedulingReply(params: {
  uid: string;
  workflowId: string;
  executionId: string;
  targetMessageId?: string;
  threadId?: string;
  messageIdHeader?: string;
  referencesHeader?: string;
  toAddress: string;
  subject: string;
  bodyText: string;
  draftIdToDelete?: string;
}): Promise<{ sentMessageId: string; sentAtMs: number }> {
  const requiredScopes = ['https://www.googleapis.com/auth/gmail.send'];
  const cleanTo = sanitizeHeaderLine(extractEmailAddressOnly(params.toAddress) || params.toAddress);
  if (!cleanTo || !cleanTo.includes('@')) {
    throw new GoogleExecutorError(
      'Cannot send reply email because recipient email address is missing.',
      { httpStatus: 400, retryable: false, serviceId: 'gmail' }
    );
  }
  const cleanSubject = sanitizeHeaderLine(params.subject);
  const referencesLine = [params.referencesHeader, params.messageIdHeader]
    .filter(Boolean)
    .join(' ')
    .trim();

  const headerLines = [
    `To: ${cleanTo}`,
    `Subject: ${cleanSubject}`,
    ...(params.messageIdHeader
      ? [`In-Reply-To: ${sanitizeHeaderLine(params.messageIdHeader)}`]
      : []),
    ...(referencesLine ? [`References: ${sanitizeHeaderLine(referencesLine)}`] : []),
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  const rawMime = Buffer.from(
    [...headerLines, '', params.bodyText].join('\r\n'),
    'utf8'
  ).toString('base64url');

  const sendRes = await googleApiFetch({
    uid: params.uid,
    serviceId: 'gmail',
    url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      raw: rawMime,
      ...(params.threadId ? { threadId: params.threadId } : {}),
    }),
    requiredScopes,
  });
  const sentJson = (await sendRes.json().catch(() => ({}))) as { id?: string };
  const sentMessageId = sentJson.id || `sent_${Date.now()}`;

  if (params.targetMessageId) {
    const db = getAdminFirestore();
    await recordGmailMessageReplied({
      db,
      uid: params.uid,
      workflowId: params.workflowId,
      executionId: params.executionId,
      messageId: params.targetMessageId,
      toAddress: cleanTo,
      sentMessageId,
    }).catch(() => {});
  }

  if (params.draftIdToDelete) {
    await googleApiFetch({
      uid: params.uid,
      serviceId: 'gmail',
      url: `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(
        params.draftIdToDelete
      )}`,
      method: 'DELETE',
      requiredScopes: ['https://www.googleapis.com/auth/gmail.compose'],
    }).catch(() => {});
  }

  return {
    sentMessageId,
    sentAtMs: Date.now(),
  };
}

function getRequiredScopesForAction(step: StructuredOrderedAction): string[] {
  switch (step.actionType) {
    case 'gmail_search_messages':
    case 'gmail_classify_and_label':
    case 'gmail_extract_fields':
    case 'gmail_detect_followups':
      return ['https://www.googleapis.com/auth/gmail.readonly'];
    case 'gmail_create_draft':
      return ['https://www.googleapis.com/auth/gmail.compose'];
    case 'gmail_send_email':
      return ['https://www.googleapis.com/auth/gmail.send'];
    case 'drive_search_files':
    case 'drive_detect_duplicates':
    case 'drive_identify_old_files':
      return resolveMinimumScopesForService('drive', ['drive_browse']).scopes;
    case 'drive_read_and_analyze_files':
    case 'drive_classify_documents':
    case 'drive_suggest_filenames':
      return resolveMinimumScopesForService('drive', [
        'drive_browse',
        'drive_read_content',
      ]).scopes;
    case 'drive_save_attachment':
      return resolveMinimumScopesForService('drive', [
        'drive_browse',
        'drive_organize',
      ]).scopes;
    case 'drive_organize_or_rename_file':
      return resolveMinimumScopesForService('drive', [
        'drive_browse',
        'drive_read_content',
        'drive_manage_all',
      ]).scopes;
    case 'sheets_read_data':
    case 'sheets_compare_data':
      return resolveMinimumScopesForService('sheets', ['sheets_read']).scopes;
    case 'sheets_generate_summary_report': {
      const destRaw = String(step.config?.reportDestination ?? '').toLowerCase();
      if (step.config?.writeSummaryTab === true || destRaw.includes('sheets_tab')) {
        return resolveMinimumScopesForService('sheets', ['sheets_read', 'sheets_write']).scopes;
      }
      return resolveMinimumScopesForService('sheets', ['sheets_read']).scopes;
    }
    case 'sheets_append_row':
    case 'sheets_update_cells':
    case 'sheets_clean_or_deduplicate':
    case 'sheets_generate_calculations':
      return resolveMinimumScopesForService('sheets', ['sheets_write']).scopes;
    case 'calendar_read_events':
    case 'calendar_check_availability':
    case 'calendar_detect_conflicts':
    case 'calendar_suggest_slots':
    case 'calendar_send_reminder_summary':
      return resolveMinimumScopesForService('calendar', ['calendar_read']).scopes;
    case 'calendar_create_event_proposal':
    case 'calendar_update_event':
    case 'calendar_cancel_event':
    case 'calendar_set_reminders':
      return resolveMinimumScopesForService('calendar', ['calendar_write']).scopes;
  }
}

interface GmailMimePart {
  filename?: string;
  mimeType?: string;
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: unknown[];
}

function extractAttachmentsFromPart(
  part: GmailMimePart,
  out: FetchedGmailAttachment[]
): void {
  if (part.filename && part.filename.trim() && part.body?.attachmentId) {
    out.push({
      attachmentId: part.body.attachmentId,
      filename: part.filename.trim(),
      mimeType: part.mimeType || 'application/octet-stream',
      size: typeof part.body.size === 'number' ? part.body.size : 0,
      base64UrlData: part.body.data,
    });
  }
  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      if (child && typeof child === 'object') {
        extractAttachmentsFromPart(child as GmailMimePart, out);
      }
    }
  }
}

function stripHtmlToPlainText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function extractPlainBodyFromPart(part: GmailMimePart): string {
  const plainChunks: string[] = [];
  const htmlChunks: string[] = [];

  const walk = (node: GmailMimePart) => {
    const mime = (node.mimeType || '').toLowerCase();
    if (!node.filename && node.body?.data) {
      const decoded = Buffer.from(node.body.data, 'base64url').toString('utf8');
      if (mime === 'text/plain' || mime === '') {
        plainChunks.push(decoded);
      } else if (mime === 'text/html') {
        htmlChunks.push(stripHtmlToPlainText(decoded));
      }
    }
    if (Array.isArray(node.parts)) {
      for (const child of node.parts) {
        if (child && typeof child === 'object') {
          walk(child as GmailMimePart);
        }
      }
    }
  };

  walk(part);

  const combined =
    plainChunks.length > 0
      ? plainChunks.join('\n').trim()
      : htmlChunks.join('\n').trim();
  return combined.slice(0, 6000);
}

function extractEmailAddressOnly(headerVal: string): string {
  const match = headerVal.match(/<([^>]+)>/);
  return (match?.[1] || headerVal).trim().toLowerCase();
}

function sanitizeHeaderLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function isTruthyConfigFlag(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'string') {
    return /^(true|yes|1)$/i.test(value.trim());
  }
  return false;
}

function resolvePositiveIntConfig(
  value: unknown,
  fallback: number,
  min = 1,
  max = 50
): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
      ? Number.parseInt(value.trim(), 10)
      : Number.NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function buildEffectiveGmailFilterConfig(
  ctx: WorkflowExecutionContext,
  overrideConfig?: Record<string, unknown>
): Record<string, unknown> {
  const stepSearchCfg =
    ctx.spec.orderedActions.find(
      (a) => a.actionType === 'gmail_search_messages'
    )?.config ?? {};
  const stepAttachmentCfg =
    ctx.spec.orderedActions.find(
      (a) => a.actionType === 'drive_save_attachment'
    )?.config ?? {};
  const attachmentFilterFallback: Record<string, unknown> = {};
  for (const key of [
    'attachmentTypes',
    'fileTypes',
    'fileExtensions',
    'invoiceOnly',
  ] as const) {
    if (stepAttachmentCfg[key] !== undefined) {
      attachmentFilterFallback[key] = stepAttachmentCfg[key];
    }
  }
  const combinedPromptText = [
    ctx.spec.instructionSummary,
    ...ctx.spec.conditions,
    ...ctx.spec.orderedActions.map((a) => a.description),
  ].join(' ');
  const promptHints = extractGmailConstraintsFromText(combinedPromptText);

  const merged: Record<string, unknown> = {
    ...attachmentFilterFallback,
    ...stepSearchCfg,
    ...(ctx.spec.triggerConfig ?? {}),
    ...(overrideConfig ?? {}),
  };

  for (const key of [
    'senderFilter',
    'subjectFilter',
    'subjectKeywords',
    'keywords',
    'labelFilter',
    'categoryFilter',
  ] as const) {
    const cleaned = sanitizeGmailFilterValue(key, merged[key]);
    if (cleaned) {
      merged[key] = cleaned;
    } else {
      delete merged[key];
    }
  }

  const explicitlyAsksUnread = /\bunread\b/i.test(combinedPromptText);
  if (
    isTruthyConfigFlag(merged.includeUnreadOnly) &&
    !explicitlyAsksUnread &&
    (promptHints.allMatching || promptHints.autoSend)
  ) {
    delete merged.includeUnreadOnly;
  }

  if (
    !(typeof merged.senderFilter === 'string' && merged.senderFilter.trim()) &&
    promptHints.senderFilter
  ) {
    merged.senderFilter = promptHints.senderFilter;
  }

  if (
    !(
      typeof merged.categoryFilter === 'string' &&
      merged.categoryFilter.trim()
    ) &&
    promptHints.categoryFilter
  ) {
    merged.categoryFilter = promptHints.categoryFilter;
  }

  if (
    merged.allMatching === undefined &&
    (promptHints.allMatching || promptHints.autoSend)
  ) {
    merged.allMatching = true;
  }

  if (merged.maxMessages === undefined && isTruthyConfigFlag(merged.allMatching)) {
    merged.maxMessages = 25;
  }

  return merged;
}

const GMAIL_CATEGORY_LABEL_MAP: Record<string, string> = {
  promotions: 'CATEGORY_PROMOTIONS',
  promotion: 'CATEGORY_PROMOTIONS',
  promotional: 'CATEGORY_PROMOTIONS',
  social: 'CATEGORY_SOCIAL',
  updates: 'CATEGORY_UPDATES',
  forums: 'CATEGORY_FORUMS',
};

export function messageMatchesGmailCriteria(
  item: FetchedGmailItem,
  cfg: Record<string, unknown>
): boolean {
  if (typeof cfg.senderFilter === 'string' && cfg.senderFilter.trim()) {
    const senderTokens = parseFilterTokens(cfg.senderFilter);
    const fromLower = `${item.from} ${item.replyTo ?? ''}`.toLowerCase();
    if (
      senderTokens.length > 0 &&
      !senderTokens.some((tok) => fromLower.includes(tok))
    ) {
      return false;
    }
  }

  if (typeof cfg.categoryFilter === 'string' && cfg.categoryFilter.trim()) {
    const catKey = cfg.categoryFilter.trim().toLowerCase();
    const requiredCategoryLabel = GMAIL_CATEGORY_LABEL_MAP[catKey];
    if (
      requiredCategoryLabel &&
      item.labelIds.length > 0 &&
      !item.labelIds.includes(requiredCategoryLabel)
    ) {
      return false;
    }
  }

  const subjectFilterRaw =
    typeof cfg.subjectFilter === 'string' && cfg.subjectFilter.trim()
      ? cfg.subjectFilter
      : typeof cfg.subjectKeywords === 'string' && cfg.subjectKeywords.trim()
      ? cfg.subjectKeywords
      : '';
  if (subjectFilterRaw) {
    const subjectTokens = parseFilterTokens(subjectFilterRaw);
    const subjectLower = item.subject.toLowerCase();
    if (
      subjectTokens.length > 0 &&
      !subjectTokens.some((tok) => subjectLower.includes(tok))
    ) {
      return false;
    }
  }

  if (typeof cfg.keywords === 'string' && cfg.keywords.trim()) {
    const kwTokens = parseFilterTokens(cfg.keywords);
    const searchable = `${item.subject} ${item.snippet} ${item.bodyText} ${item.attachments
      .map((a) => a.filename)
      .join(' ')}`.toLowerCase();
    if (
      kwTokens.length > 0 &&
      !kwTokens.some((tok) => searchable.includes(tok))
    ) {
      return false;
    }
  }

  const hasAttachmentTypeFilter =
    Boolean(cfg.attachmentTypes) ||
    Boolean(cfg.fileExtensions) ||
    Boolean(cfg.fileTypes);
  if (hasAttachmentTypeFilter) {
    const matchedAttachment = item.attachments.some((att) =>
      attachmentMatchesGmailFilter(att, item, {
        attachmentTypesRaw: cfg.attachmentTypes,
        fileTypesRaw: cfg.fileTypes,
        fileExtensionsRaw: cfg.fileExtensions,
        invoiceOnly: isTruthyConfigFlag(cfg.invoiceOnly),
      })
    );
    if (!matchedAttachment) return false;
  }

  if (isTruthyConfigFlag(cfg.invoiceOnly) && !isInvoiceRelatedMessage(item)) {
    return false;
  }

  if (
    isTruthyConfigFlag(cfg.importantOnly) &&
    !item.isImportant &&
    !item.labelIds.includes('IMPORTANT') &&
    !item.labelIds.includes('STARRED')
  ) {
    return false;
  }

  return true;
}

export function isInboundEligibleMessage(
  item: FetchedGmailItem,
  myEmail?: string,
  explicitLabelFilter?: unknown
): boolean {
  const customLabel =
    typeof explicitLabelFilter === 'string' ? explicitLabelFilter.toLowerCase() : '';
  if (
    !customLabel.includes('sent') &&
    (item.labelIds.includes('SENT') ||
      item.labelIds.includes('DRAFT') ||
      item.labelIds.includes('TRASH') ||
      item.labelIds.includes('SPAM'))
  ) {
    return false;
  }

  const normalizedMe = myEmail?.trim().toLowerCase() || '';
  const fromAddr = extractEmailAddressOnly(item.from);
  const replyAddr = extractEmailAddressOnly(item.replyTo || item.from);

  if (normalizedMe && (fromAddr === normalizedMe || replyAddr === normalizedMe)) {
    return false;
  }

  if (
    /^(?:mailer-daemon|postmaster|bounce(?:s)?)(?:\+[^@]*)?@/i.test(fromAddr) ||
    /mailer-daemon|postmaster/i.test(fromAddr)
  ) {
    return false;
  }

  return true;
}

async function hydrateGmailMessageById(
  uid: string,
  msgId: string
): Promise<{ item: FetchedGmailItem; historyId?: string }> {
  const msgCache = getGlobalMap<{
    value: { item: FetchedGmailItem; historyId?: string };
    expiresAtMs: number;
  }>(GMAIL_MSG_CACHE_KEY);
  const cacheKey = `${uid}:${msgId}`;
  const cached = msgCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.value;
  }

  const detailRes = await googleApiFetch({
    uid,
    serviceId: 'gmail',
    url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
      msgId
    )}?format=full`,
    requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
  });
  const msg = (await detailRes.json().catch(() => ({}))) as {
    id?: string;
    threadId?: string;
    historyId?: string;
    internalDate?: string;
    labelIds?: string[];
    snippet?: string;
    payload?: GmailMimePart & {
      headers?: { name?: string; value?: string }[];
    };
  };

  const headers = msg.payload?.headers ?? [];
  const getHeader = (name: string) =>
    headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ||
    '';

  const attachments: FetchedGmailAttachment[] = [];
  if (msg.payload) {
    extractAttachmentsFromPart(msg.payload, attachments);
  }
  const bodyText = msg.payload ? extractPlainBodyFromPart(msg.payload) : '';
  const labelIds = Array.isArray(msg.labelIds) ? msg.labelIds : [];
  const subject = getHeader('Subject') || '(No subject)';
  const snippet = msg.snippet || '';
  const internalDateMs = msg.internalDate
    ? Number.parseInt(msg.internalDate, 10)
    : Date.now();

  const isImportant =
    labelIds.includes('IMPORTANT') ||
    labelIds.includes('STARRED') ||
    /\b(urgent|asap|action required|invoice|deadline|overdue)\b/i.test(
      `${subject} ${snippet}`
    );

  const replyToHeader = getHeader('Reply-To').trim();
  const toHeader = getHeader('To').trim();
  const messageIdHeader = getHeader('Message-ID').trim();
  const referencesHeader = getHeader('References').trim();

  const result = {
    historyId: msg.historyId,
    item: {
      id: msg.id || msgId,
      threadId: msg.threadId || msgId,
      subject,
      from: getHeader('From') || 'Unknown sender',
      ...(replyToHeader ? { replyTo: replyToHeader } : {}),
      ...(toHeader ? { to: toHeader } : {}),
      dateHeader: getHeader('Date') || new Date(internalDateMs).toISOString().slice(0, 10),
      ...(messageIdHeader ? { messageIdHeader } : {}),
      ...(referencesHeader ? { referencesHeader } : {}),
      labelIds,
      isImportant,
      isUnread: labelIds.includes('UNREAD'),
      internalDateMs: Number.isFinite(internalDateMs) ? internalDateMs : Date.now(),
      snippet,
      bodyText,
      attachments,
    },
  };

  if (msgCache.size >= 400) {
    const oldest = msgCache.keys().next().value;
    if (oldest) msgCache.delete(oldest);
  }
  msgCache.set(cacheKey, {
    value: result,
    expiresAtMs: Date.now() + 2 * 60 * 1000,
  });

  return result;
}

async function fetchRecentGmailMessages(
  uid: string,
  ctx: WorkflowExecutionContext,
  overrideConfig?: Record<string, unknown>
): Promise<FetchedGmailItem[]> {
  const mergedCfg = buildEffectiveGmailFilterConfig(ctx, overrideConfig);
  const filterSignature = JSON.stringify(mergedCfg);
  ctx.gmailScanAttempted = true;
  ctx.gmailScanConfigSignature = filterSignature;

  const isBackgroundScan =
    ctx.triggerSource === 'event_trigger_scan' ||
    ctx.triggerSource === 'scheduled_trigger';
  const wantAllMatching = isTruthyConfigFlag(mergedCfg.allMatching);
  const maxMessages = resolvePositiveIntConfig(
    mergedCfg.maxMessages,
    wantAllMatching ? (isBackgroundScan ? 15 : 25) : 10,
    1,
    isBackgroundScan ? 25 : 40
  );

  const queryParts: string[] = [];
  const activeFilterNotes: string[] = [];

  if (
    typeof mergedCfg.senderFilter === 'string' &&
    mergedCfg.senderFilter.trim()
  ) {
    const senders = parseFilterTokens(mergedCfg.senderFilter);
    const formatFromClause = (s: string) =>
      /\s/.test(s) ? `from:"${s}"` : `from:${s}`;
    if (senders.length === 1) {
      queryParts.push(formatFromClause(senders[0]));
      activeFilterNotes.push(`sender: ${senders[0]}`);
    } else if (senders.length > 1) {
      queryParts.push(`(${senders.map(formatFromClause).join(' OR ')})`);
      activeFilterNotes.push(`sender: ${senders.join(', ')}`);
    }
  }

  const subjRaw =
    typeof mergedCfg.subjectFilter === 'string' && mergedCfg.subjectFilter.trim()
      ? mergedCfg.subjectFilter.trim()
      : typeof mergedCfg.subjectKeywords === 'string' &&
        mergedCfg.subjectKeywords.trim()
      ? mergedCfg.subjectKeywords.trim()
      : '';
  if (subjRaw) {
    queryParts.push(`subject:(${subjRaw})`);
    activeFilterNotes.push(`subject: ${subjRaw}`);
  }

  if (typeof mergedCfg.keywords === 'string' && mergedCfg.keywords.trim()) {
    const kwTokens = parseFilterTokens(mergedCfg.keywords);
    if (kwTokens.length > 1) {
      queryParts.push(`(${kwTokens.join(' OR ')})`);
      activeFilterNotes.push(`keywords: ${kwTokens.join(', ')}`);
    } else if (kwTokens.length === 1) {
      queryParts.push(kwTokens[0]);
      activeFilterNotes.push(`keyword: ${kwTokens[0]}`);
    }
  }

  if (
    ctx.spec.triggerType === 'gmail_attachment_received' ||
    Boolean(mergedCfg.attachmentTypes) ||
    Boolean(mergedCfg.fileExtensions) ||
    Boolean(mergedCfg.fileTypes)
  ) {
    queryParts.push('has:attachment');
    activeFilterNotes.push('has attachment');
  }

  if (isTruthyConfigFlag(mergedCfg.invoiceOnly)) {
    queryParts.push('(invoice OR receipt OR billing OR statement)');
    activeFilterNotes.push('invoice-related');
  }

  if (isTruthyConfigFlag(mergedCfg.includeUnreadOnly)) {
    queryParts.push('is:unread');
    activeFilterNotes.push('unread only');
  }

  if (isTruthyConfigFlag(mergedCfg.importantOnly)) {
    queryParts.push('(is:important OR is:starred)');
    activeFilterNotes.push('important only');
  }

  const explicitLabelFilter =
    typeof mergedCfg.labelFilter === 'string' ? mergedCfg.labelFilter.trim() : '';

  if (explicitLabelFilter) {
    const lowerLabel = explicitLabelFilter.toLowerCase();
    if (lowerLabel === 'inbox') {
      queryParts.push('in:inbox -in:sent -in:draft -in:spam -in:trash');
      activeFilterNotes.push('Inbox');
    } else {
      queryParts.push(`label:${explicitLabelFilter.replace(/\s+/g, '-')}`);
      if (!lowerLabel.includes('sent')) {
        queryParts.push('-in:sent -in:draft -in:spam -in:trash');
      }
      activeFilterNotes.push(`label: ${explicitLabelFilter}`);
    }
  } else {
    queryParts.push('-in:sent -in:draft -in:spam -in:trash');
  }

  if (
    typeof mergedCfg.categoryFilter === 'string' &&
    mergedCfg.categoryFilter.trim()
  ) {
    const normalizedCat = mergedCfg.categoryFilter.trim().toLowerCase();
    const queryCat =
      normalizedCat === 'promotion' || normalizedCat === 'promotional'
        ? 'promotions'
        : normalizedCat;
    if (['promotions', 'social', 'updates', 'forums'].includes(queryCat)) {
      queryParts.push(`category:${queryCat}`);
      activeFilterNotes.push(`category: ${queryCat}`);
    }
  }

  const qParam =
    queryParts.length > 0 ? `&q=${encodeURIComponent(queryParts.join(' '))}` : '';

  const candidateIds: string[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  const maxPages = isBackgroundScan ? 1 : wantAllMatching ? 3 : 2;
  const fetchCap = isBackgroundScan
    ? Math.min(35, Math.max(maxMessages, 25))
    : Math.min(60, Math.max(maxMessages * 2, 30));

  while (candidateIds.length < fetchCap && pages < maxPages) {
    pages += 1;
    const pageLimit = Math.min(50, fetchCap - candidateIds.length);
    const pageParam = pageToken
      ? `&pageToken=${encodeURIComponent(pageToken)}`
      : '';

    const listRes = await googleApiFetch({
      uid,
      serviceId: 'gmail',
      url: `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${pageLimit}${qParam}${pageParam}`,
      requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    });
    const listData = (await listRes.json().catch(() => ({}))) as {
      messages?: { id: string; threadId?: string }[];
      nextPageToken?: string;
    };

    for (const ref of listData.messages ?? []) {
      if (ref.id && !candidateIds.includes(ref.id)) {
        candidateIds.push(ref.id);
      }
      if (candidateIds.length >= fetchCap) break;
    }

    if (!listData.nextPageToken) break;
    pageToken = listData.nextPageToken;
  }

  // For auto-reply workflows, skip incoming messages already answered by this workflow
  const hasAutoSendStep = ctx.spec.orderedActions.some((a) =>
    isGmailAutoSendEnabled(a, ctx.spec.instructionSummary)
  );
  const isExtractionWorkflow = ctx.spec.orderedActions.some(
    (a) =>
      a.actionType === 'gmail_extract_fields' ||
      a.actionType === 'drive_save_attachment' ||
      a.actionType === 'sheets_append_row'
  );
  let alreadyRepliedIds = new Set<string>();
  if (hasAutoSendStep && !isExtractionWorkflow && candidateIds.length > 0) {
    try {
      const db = getAdminFirestore();
      alreadyRepliedIds = await getAlreadyRepliedGmailMessageIds({
        db,
        uid,
        workflowId: ctx.workflowId,
        messageIds: candidateIds,
      });
    } catch {
      alreadyRepliedIds = new Set<string>();
    }
  }

  const bgSkipMap = getGlobalMap<{ ids: Set<string>; expiresAtMs: number }>(
    GMAIL_BG_SKIP_CACHE_KEY
  );
  const bgSkipKey = `${uid}:${ctx.workflowId}:${filterSignature}`;
  let bgSkipEntry = bgSkipMap.get(bgSkipKey);
  if (!bgSkipEntry || bgSkipEntry.expiresAtMs <= Date.now()) {
    bgSkipEntry = { ids: new Set<string>(), expiresAtMs: Date.now() + 30 * 60 * 1000 };
    bgSkipMap.set(bgSkipKey, bgSkipEntry);
  }

  const items: FetchedGmailItem[] = [];
  let highestHistoryId: string | undefined;
  let skippedAlreadyRepliedCount = 0;
  let skippedAlreadyProcessedCount = 0;
  let skippedSelfOrOutboundCount = 0;
  let skippedCriteriaCount = 0;
  let hydratedThisCall = 0;
  const maxHydrations = isBackgroundScan ? 15 : 40;

  for (const msgId of candidateIds) {
    if (items.length >= maxMessages || hydratedThisCall >= maxHydrations) break;
    if (alreadyRepliedIds.has(msgId)) {
      skippedAlreadyRepliedCount += 1;
      continue;
    }
    if (isBackgroundScan && bgSkipEntry.ids.has(msgId)) {
      skippedCriteriaCount += 1;
      continue;
    }

    hydratedThisCall += 1;
    const hydrated = await hydrateGmailMessageById(uid, msgId);
    if (hydrated.historyId) {
      if (
        !highestHistoryId ||
        Number(hydrated.historyId) > Number(highestHistoryId)
      ) {
        highestHistoryId = hydrated.historyId;
      }
    }

    if (
      !isInboundEligibleMessage(
        hydrated.item,
        ctx.accountEmails.gmail,
        explicitLabelFilter
      )
    ) {
      skippedSelfOrOutboundCount += 1;
      if (isBackgroundScan) bgSkipEntry.ids.add(msgId);
      continue;
    }

    if (
      ctx.spec.triggerType === 'gmail_attachment_received' &&
      hydrated.item.attachments.length === 0
    ) {
      skippedCriteriaCount += 1;
      if (isBackgroundScan) bgSkipEntry.ids.add(msgId);
      continue;
    }

    if (messageMatchesGmailCriteria(hydrated.item, mergedCfg)) {
      items.push(hydrated.item);
    } else {
      skippedCriteriaCount += 1;
      if (isBackgroundScan) bgSkipEntry.ids.add(msgId);
    }
  }

  // Persistent attachment deduplication filter for Gmail-to-Drive workflows:
  // survives deleted visible `/activity` or `/executions` logs so already-uploaded
  // attachments are silently skipped unless explicit forceReprocess is requested.
  const saveAttachmentStep = ctx.spec.orderedActions.find(
    (a) => a.actionType === 'drive_save_attachment'
  );
  let filteredItems = items;
  if (
    saveAttachmentStep &&
    ctx.forceReprocess !== true &&
    saveAttachmentStep.config?.reprocessHandled !== true &&
    items.length > 0
  ) {
    try {
      const db = getAdminFirestore();
      const filterRes = await filterAlreadyProcessedAttachmentMessages({
        uid,
        workflowId: ctx.workflowId,
        messages: items,
        stepConfig: saveAttachmentStep.config ?? {},
        triggerConfig: ctx.spec.triggerConfig ?? {},
        forceReprocess: false,
        checkLedger: (pairs) =>
          checkProcessedAttachmentsByMessage(db, {
            uid,
            workflowId: ctx.workflowId,
            pairs,
          }),
      });
      filteredItems = filterRes.unprocessedMessages;
      skippedAlreadyProcessedCount = filterRes.skippedMessageCount;
    } catch {
      filteredItems = items;
    }
  }

  ctx.gmailScanStats = {
    queryReturnedCount: candidateIds.length,
    skippedAlreadyRepliedCount,
    skippedAlreadyProcessedCount,
    skippedSelfOrOutboundCount,
    skippedCriteriaCount,
    matchedCount: filteredItems.length,
    activeFilterNotes,
  };

  await recordWatchSyncCursor(uid, highestHistoryId).catch(() => {});
  return filteredItems;
}

async function detectFollowupThreads(
  uid: string,
  ctx: WorkflowExecutionContext,
  overrideWaitHours?: number,
  maxThreads = 10
): Promise<{
  candidates: FollowupCandidateRecord[];
  hydratedMessages: FetchedGmailItem[];
}> {
  const triggerCfg = ctx.spec.triggerConfig ?? {};
  const rawWait =
    overrideWaitHours ??
    (typeof triggerCfg.waitHours === 'number'
      ? triggerCfg.waitHours
      : typeof triggerCfg.waitHours === 'string'
      ? Number.parseFloat(triggerCfg.waitHours)
      : 48);
  const waitHours = Number.isFinite(rawWait) && rawWait > 0 ? rawWait : 48;
  const cutoffMs = Date.now() - waitHours * 3600 * 1000;

  const effectiveCfg = buildEffectiveGmailFilterConfig(ctx);
  const qParts: string[] = ['in:inbox'];
  if (
    typeof effectiveCfg.senderFilter === 'string' &&
    effectiveCfg.senderFilter.trim()
  ) {
    const senderVal = effectiveCfg.senderFilter.trim();
    qParts.push(/\s/.test(senderVal) ? `from:"${senderVal}"` : `from:${senderVal}`);
  }
  if (
    typeof effectiveCfg.keywords === 'string' &&
    effectiveCfg.keywords.trim()
  ) {
    qParts.push(effectiveCfg.keywords.trim());
  }

  const listRes = await googleApiFetch({
    uid,
    serviceId: 'gmail',
    url: `https://gmail.googleapis.com/gmail/v1/users/me/threads?maxResults=${Math.min(
      20,
      maxThreads * 2
    )}&q=${encodeURIComponent(qParts.join(' '))}`,
    requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
  });
  const listData = (await listRes.json().catch(() => ({}))) as {
    threads?: Array<{ id: string }>;
  };

  const myEmail = ctx.accountEmails.gmail?.trim().toLowerCase() || '';
  const candidates: FollowupCandidateRecord[] = [];
  const hydratedMessages: FetchedGmailItem[] = [];

  for (const threadRef of (listData.threads ?? []).slice(0, maxThreads * 2)) {
    if (candidates.length >= maxThreads) break;
    const tRes = await googleApiFetch({
      uid,
      serviceId: 'gmail',
      url: `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(
        threadRef.id
      )}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`,
      requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    });
    const threadData = (await tRes.json().catch(() => ({}))) as {
      id?: string;
      messages?: Array<{
        id?: string;
        internalDate?: string;
        snippet?: string;
        labelIds?: string[];
        payload?: { headers?: Array<{ name?: string; value?: string }> };
      }>;
    };

    const msgs = threadData.messages ?? [];
    if (msgs.length === 0) continue;
    const latest = msgs[msgs.length - 1];
    const latestMs = latest.internalDate
      ? Number.parseInt(latest.internalDate, 10)
      : Date.now();
    if (!Number.isFinite(latestMs) || latestMs > cutoffMs) {
      continue;
    }

    const headers = latest.payload?.headers ?? [];
    const fromVal =
      headers.find((h) => h.name?.toLowerCase() === 'from')?.value || '';
    const subjectVal =
      headers.find((h) => h.name?.toLowerCase() === 'subject')?.value ||
      '(No subject)';
    const senderOnly = extractEmailAddressOnly(fromVal);

    // Skip threads where we already sent the latest message or automated no-reply mail
    if (
      (myEmail && senderOnly === myEmail) ||
      /no-?reply|mailer-daemon|notifications@/i.test(senderOnly)
    ) {
      continue;
    }

    const ageHours = Math.max(
      1,
      Math.round((Date.now() - latestMs) / 3600_000)
    );
    const messageId = latest.id || threadRef.id;
    candidates.push({
      threadId: threadData.id || threadRef.id,
      messageId,
      subject: subjectVal,
      from: fromVal || 'Unknown sender',
      ageHours,
      snippet: latest.snippet || '',
    });

    if (hydratedMessages.length < 5) {
      const hydrated = await hydrateGmailMessageById(uid, messageId).catch(
        () => null
      );
      if (hydrated) {
        hydratedMessages.push(hydrated.item);
      }
    }
  }

  return { candidates, hydratedMessages };
}

function normalizeDriveConfigStringList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[,|\n;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

async function fetchRecentDriveFiles(
  uid: string,
  options?: {
    folderName?: string;
    sourceFolder?: string;
    fileTypes?: string[];
    fileExtensions?: string[];
    keywords?: string[];
    includeSharedDrives?: boolean;
    includeSubfolders?: boolean;
    onlyOwnedByMe?: boolean;
    modifiedBeforeDays?: number;
    maxFiles?: number;
    requiredScopes?: string[];
  }
): Promise<{
  files: FetchedDriveItem[];
  sharedDrivesCount: number;
  sharedDriveNamesById: Record<string, string>;
  resolvedFolderIds: Record<string, string>;
}> {
  const scopes = options?.requiredScopes ?? [
    'https://www.googleapis.com/auth/drive.metadata.readonly',
  ];
  const res = await searchDriveFilesPaginated(
    makeDriveApiFetcher(uid, scopes),
    {
      folderName:
        options?.folderName && !isPlaceholderTargetValue(options.folderName)
          ? options.folderName
          : undefined,
      sourceFolder:
        options?.sourceFolder && !isPlaceholderTargetValue(options.sourceFolder)
          ? options.sourceFolder
          : undefined,
      fileTypes: options?.fileTypes,
      fileExtensions: options?.fileExtensions,
      keywords: options?.keywords,
      includeSharedDrives: options?.includeSharedDrives ?? true,
      includeSubfolders: options?.includeSubfolders ?? false,
      onlyOwnedByMe: options?.onlyOwnedByMe ?? false,
      modifiedBeforeDays: options?.modifiedBeforeDays,
      maxFiles: options?.maxFiles ?? 100,
    },
    scopes
  );
  const sharedDriveNamesById: Record<string, string> = Object.fromEntries(
    res.sharedDrives.map((d) => [d.id, d.name])
  );
  return {
    files: res.files,
    sharedDrivesCount: res.sharedDrives.length,
    sharedDriveNamesById,
    resolvedFolderIds: res.resolvedFolderIds,
  };
}

async function prepareCalendarContextWithApi(params: {
  ctx: WorkflowExecutionContext;
  stepConfig?: Record<string, unknown>;
  requiredScopes?: string[];
  includeFreeBusy?: boolean;
}) {
  const scopes =
    params.requiredScopes && params.requiredScopes.length > 0
      ? params.requiredScopes
      : resolveMinimumScopesForService('calendar', ['calendar_read']).scopes;
  const apiFetch = makeCalendarApiFetcher(params.ctx.uid, scopes);
  const basePrefs = resolveCalendarSchedulePreferences({
    stepConfig: params.stepConfig,
    triggerConfig: params.ctx.spec.triggerConfig,
    accountEmail: params.ctx.accountEmails.calendar,
  });

  const { selectedCalendar } = await resolveCalendarAccountAndList(
    apiFetch,
    {
      calendarId: basePrefs.calendarId,
      calendarName: basePrefs.calendarName,
    },
    params.ctx.accountEmails.calendar
  );

  const prefs = resolveCalendarSchedulePreferences({
    stepConfig: params.stepConfig,
    triggerConfig: params.ctx.spec.triggerConfig,
    resolvedCalendar: selectedCalendar,
    accountEmail: params.ctx.accountEmails.calendar,
  });

  const nowMs = Date.now();
  let maxMs = nowMs + prefs.lookaheadHours * 3600 * 1000;

  // Dynamically extend FreeBusy/event lookup window when a scheduling email or clarification
  // targets a future date range beyond default lookaheadHours (up to 60 days).
  const candidateEndIsos: string[] = [];
  if (ctx_overrideEndIso(params.ctx.calendarPreview)) {
    candidateEndIsos.push(ctx_overrideEndIso(params.ctx.calendarPreview)!);
  }
  if (params.ctx.calendarPreview?.emailSchedulingRequest?.rangeEndIso) {
    candidateEndIsos.push(
      params.ctx.calendarPreview.emailSchedulingRequest.rangeEndIso
    );
  } else if (params.ctx.gmailMessages.length > 0) {
    const bestMsg = pickBestMeetingRequestEmail(params.ctx.gmailMessages);
    if (bestMsg) {
      const quickParsed = parseEmailSchedulingHeuristic({
        email: bestMsg,
        prefs,
        nowMs,
      });
      if (quickParsed.rangeEndIso) {
        candidateEndIsos.push(quickParsed.rangeEndIso);
      } else if (quickParsed.proposedStartIso) {
        candidateEndIsos.push(quickParsed.proposedStartIso);
      }
    }
  }
  const maxAllowedMs = nowMs + 60 * 86_400_000;
  for (const iso of candidateEndIsos) {
    const parsedEnd = Date.parse(iso);
    if (Number.isFinite(parsedEnd) && parsedEnd + 48 * 3600_000 > maxMs) {
      maxMs = Math.min(maxAllowedMs, parsedEnd + 48 * 3600_000);
    }
  }

  const timeMinIso = formatIsoOffsetInTimeZone(nowMs, prefs.timeZone);
  const timeMaxIso = formatIsoOffsetInTimeZone(maxMs, prefs.timeZone);
  const maxEvents =
    typeof params.stepConfig?.maxEvents === 'number' &&
    params.stepConfig.maxEvents > 0
      ? params.stepConfig.maxEvents
      : 100;
  const expandRecurring = params.stepConfig?.expandRecurring !== false;
  const searchQuery =
    typeof params.stepConfig?.query === 'string'
      ? params.stepConfig.query
      : typeof params.stepConfig?.targetEventQuery === 'string'
        ? params.stepConfig.targetEventQuery
        : undefined;

  const events = await readCalendarEvents(apiFetch, {
    calendarId: prefs.calendarId,
    timeMinIso,
    timeMaxIso,
    timeZone: prefs.timeZone,
    singleEvents: expandRecurring,
    maxEvents,
    q: searchQuery,
  });

  const busyBlocks =
    params.includeFreeBusy !== false
      ? await queryCalendarFreeBusy(apiFetch, {
          calendarIds: [prefs.calendarId],
          timeMinIso,
          timeMaxIso,
          timeZone: prefs.timeZone,
        }).catch(() => [])
      : [];

  return {
    apiFetch,
    prefs,
    events,
    busyBlocks,
    nowMs,
    maxMs,
  };
}

function ctx_overrideEndIso(preview?: CalendarPreviewPlan): string | undefined {
  return preview?.clarificationWindowOverride?.endIso;
}

async function ensureSpreadsheetTabExists(
  uid: string,
  spreadsheetId: string,
  desiredTab: string | undefined,
  createIfMissing: boolean
): Promise<string> {
  const cleanDesired =
    typeof desiredTab === 'string' &&
    desiredTab.trim() &&
    !isPlaceholderTargetValue(desiredTab)
      ? desiredTab.trim().slice(0, 60)
      : 'Sheet1';

  const metaRes = await googleApiFetch({
    uid,
    serviceId: 'sheets',
    url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId
    )}?fields=sheets.properties.title`,
    requiredScopes: [
      createIfMissing
        ? 'https://www.googleapis.com/auth/spreadsheets'
        : 'https://www.googleapis.com/auth/spreadsheets.readonly',
    ],
  }).catch(() => null);

  if (!metaRes) {
    return cleanDesired;
  }

  const metaJson = (await metaRes.json().catch(() => ({}))) as {
    sheets?: Array<{ properties?: { title?: string } }>;
  };
  const titles = (metaJson.sheets ?? [])
    .map((s) => s.properties?.title?.trim())
    .filter((t): t is string => Boolean(t));

  const exactMatch = titles.find(
    (t) => t.toLowerCase() === cleanDesired.toLowerCase()
  );
  if (exactMatch) return exactMatch;

  if (!desiredTab?.trim() && titles.length > 0) {
    return titles[0];
  }

  if (createIfMissing) {
    const addRes = await googleApiFetch({
      uid,
      serviceId: 'sheets',
      url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}:batchUpdate`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{ addSheet: { properties: { title: cleanDesired } } }],
      }),
      requiredScopes: ['https://www.googleapis.com/auth/spreadsheets'],
    }).catch(() => null);
    if (addRes) return cleanDesired;
  }

  return titles[0] || cleanDesired;
}

async function resolveOrCreateSpreadsheet(
  uid: string,
  spreadsheetName: string,
  createIfMissing: boolean,
  customSheetTab?: string,
  hintText?: string
): Promise<{ spreadsheetId: string; title: string; sheetTab: string; webViewLink?: string }> {
  const cleanTitle =
    spreadsheetName && !isPlaceholderTargetValue(spreadsheetName)
      ? spreadsheetName.trim()
      : 'FlowPilot Automation Tracker';
  const targetTab =
    typeof customSheetTab === 'string' &&
    customSheetTab.trim() &&
    !isPlaceholderTargetValue(customSheetTab)
      ? customSheetTab.trim().slice(0, 60)
      : 'Sheet1';

  const sheetsRecord = await getStoredIntegrationRecord(uid, 'sheets').catch(() => null);
  const driveRecord = await getStoredIntegrationRecord(uid, 'drive').catch(() => null);
  const canSearchViaSheets = Boolean(
    sheetsRecord?.grantedScopes?.some((s) =>
      s === 'https://www.googleapis.com/auth/drive.metadata.readonly' ||
      s === 'https://www.googleapis.com/auth/drive.readonly' ||
      s === 'https://www.googleapis.com/auth/drive' ||
      s === 'https://www.googleapis.com/auth/drive.file'
    )
  );
  const canSearchViaDrive = Boolean(
    driveRecord?.grantedScopes?.some((s) =>
      s === 'https://www.googleapis.com/auth/drive.metadata.readonly' ||
      s === 'https://www.googleapis.com/auth/drive.readonly' ||
      s === 'https://www.googleapis.com/auth/drive' ||
      s === 'https://www.googleapis.com/auth/drive.file'
    )
  );
  const searchService: GoogleServiceId | null = canSearchViaSheets
    ? 'sheets'
    : canSearchViaDrive
      ? 'drive'
      : null;

  let listedTitles: string[] = [];

  if (searchService) {
    // 1. Fast exact title lookup
    const exactRes = await googleApiFetch({
      uid,
      serviceId: searchService,
      url: `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
        `mimeType='application/vnd.google-apps.spreadsheet' and name='${escapeDriveQueryString(
          cleanTitle
        )}' and trashed=false`
      )}&pageSize=1&fields=files(id,name,webViewLink)`,
    }).catch(() => null);
    const exactData = exactRes
      ? ((await exactRes.json().catch(() => ({}))) as {
          files?: { id: string; name: string; webViewLink?: string }[];
        })
      : {};
    const exactFound = exactData.files?.[0];
    if (exactFound?.id) {
      const resolvedTab = await ensureSpreadsheetTabExists(
        uid,
        exactFound.id,
        customSheetTab,
        createIfMissing
      );
      return {
        spreadsheetId: exactFound.id,
        title: exactFound.name || cleanTitle,
        sheetTab: resolvedTab,
        webViewLink:
          exactFound.webViewLink ||
          `https://docs.google.com/spreadsheets/d/${encodeURIComponent(exactFound.id)}/edit`,
      };
    }

    // 2. Typo-tolerant fuzzy search across user's non-trashed Google Sheets
    const listRes = await googleApiFetch({
      uid,
      serviceId: searchService,
      url: `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
        `mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`
      )}&orderBy=modifiedTime%20desc&pageSize=50&fields=files(id,name,modifiedTime,webViewLink)`,
    }).catch(() => null);
    if (listRes && listRes.ok) {
      const listData = (await listRes.json().catch(() => ({}))) as {
        files?: { id: string; name: string; modifiedTime?: string; webViewLink?: string }[];
      };
      const files = Array.isArray(listData.files)
        ? listData.files.filter((f) => Boolean(f?.id && f?.name))
        : [];
      listedTitles = files.slice(0, 5).map((f) => f.name);

      if (files.length > 0) {
        const ranked = files
          .map((f) => {
            const titleScore = scoreSpreadsheetTitleMatch(f.name, cleanTitle);
            const hintScore = hintText ? scoreSpreadsheetTitleMatch(f.name, hintText) : 0;
            const combinedScore = Math.max(titleScore, hintScore);
            return { file: f, score: combinedScore };
          })
          .sort((a, b) => {
            if (a.score !== b.score) return b.score - a.score;
            return (b.file.modifiedTime || '').localeCompare(a.file.modifiedTime || '');
          });

        const best = ranked[0];
        if (best && best.score >= 45) {
          const resolvedTab = await ensureSpreadsheetTabExists(
            uid,
            best.file.id,
            customSheetTab,
            createIfMissing
          );
          return {
            spreadsheetId: best.file.id,
            title: best.file.name,
            sheetTab: resolvedTab,
            webViewLink:
              best.file.webViewLink ||
              `https://docs.google.com/spreadsheets/d/${encodeURIComponent(best.file.id)}/edit`,
          };
        }
      }
    }
  }

  if (!createIfMissing) {
    const availNote =
      listedTitles.length > 0
        ? ` Available spreadsheets in your Drive: ${listedTitles.map((t) => `"${t}"`).join(', ')}.`
        : searchService
          ? ''
          : ' Reconnect Google Sheets / Drive with metadata read permission in Connections.';
    throw new GoogleExecutorError(
      `Spreadsheet "${cleanTitle}" could not be found in Google Drive.${availNote}`,
      { httpStatus: 404, retryable: false, serviceId: 'sheets' }
    );
  }

  const createRes = await googleApiFetch({
    uid,
    serviceId: 'sheets',
    url: 'https://sheets.googleapis.com/v4/spreadsheets',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      properties: { title: cleanTitle },
      sheets: [{ properties: { title: targetTab } }],
    }),
    requiredScopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const created = (await createRes.json().catch(() => ({}))) as {
    spreadsheetId?: string;
    properties?: { title?: string };
  };
  if (!created.spreadsheetId) {
    throw new GoogleExecutorError(
      `Google Sheets failed to create spreadsheet "${cleanTitle}".`,
      { httpStatus: 502, retryable: true, serviceId: 'sheets' }
    );
  }

  return {
    spreadsheetId: created.spreadsheetId,
    title: created.properties?.title || cleanTitle,
    sheetTab: targetTab,
  };
}

function parseConfigColumnList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(/[,;\n]/)
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

async function resolveSpreadsheetForWorkflowStep(
  ctx: WorkflowExecutionContext,
  step: StructuredOrderedAction,
  createIfMissing: boolean,
  requiredScopes: string[]
): Promise<{ spreadsheetId: string; title: string; sheetTab: string; webViewLink?: string } | null> {
  const customTab =
    typeof step.config.sheetTab === 'string' &&
    step.config.sheetTab.trim() &&
    !isPlaceholderTargetValue(step.config.sheetTab)
      ? step.config.sheetTab.trim()
      : undefined;

  if (
    typeof step.config.spreadsheetId === 'string' &&
    step.config.spreadsheetId.trim()
  ) {
    const cleanId = extractSpreadsheetIdFromInput(step.config.spreadsheetId);
    const meta = await getSpreadsheetMetadata(
      makeSheetsApiFetcher(ctx.uid, requiredScopes),
      cleanId,
      requiredScopes
    ).catch(() => null);
    if (!meta) return null;
    const matchedTab = customTab
      ? meta.sheets.find(
          (s) => s.title.toLowerCase() === customTab.toLowerCase()
        )?.title ?? meta.sheets[0]?.title
      : meta.sheets[0]?.title;
    return {
      spreadsheetId: meta.spreadsheetId,
      title: meta.title,
      sheetTab: matchedTab || customTab || 'Sheet1',
      webViewLink: `https://docs.google.com/spreadsheets/d/${encodeURIComponent(
        meta.spreadsheetId
      )}/edit`,
    };
  }

  const destName = ctx.spec.destinationResources.find(
    (d) => d.serviceId === 'sheets'
  )?.targetName;
  const searchHint = extractSpreadsheetSearchHint({
    config: step.config,
    targetName: destName,
    stepLabel: step.label,
    stepDescription: step.description,
    instructionSummary: ctx.spec.instructionSummary,
  });

  const sheetName =
    typeof step.config.spreadsheetName === 'string' &&
    !isPlaceholderTargetValue(step.config.spreadsheetName)
      ? step.config.spreadsheetName
      : destName && !isPlaceholderTargetValue(destName)
        ? destName
        : searchHint || 'FlowPilot Automation Tracker';

  return resolveOrCreateSpreadsheet(
    ctx.uid,
    sheetName,
    createIfMissing,
    customTab,
    searchHint
  ).catch(() => null);
}

function buildWorkflowSheetsPreviewPlan(params: {
  step: StructuredOrderedAction;
  metadata: SpreadsheetMetadataInfo;
  matrix: SheetCellMatrix;
}): SheetsPreviewPlan {
  const { step, metadata, matrix } = params;
  const cfg = step.config ?? {};

  if (step.actionType === 'sheets_update_cells') {
    const edits: Array<{ a1Notation: string; newValue: string }> = [];
    if (typeof cfg.editsJson === 'string' && cfg.editsJson.trim()) {
      try {
        const parsed = JSON.parse(cfg.editsJson) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (
              item &&
              typeof item === 'object' &&
              typeof (item as { a1Notation?: unknown }).a1Notation === 'string'
            ) {
              edits.push({
                a1Notation: (item as { a1Notation: string }).a1Notation,
                newValue: String(
                  (item as { newValue?: unknown }).newValue ?? ''
                ),
              });
            }
          }
        }
      } catch {
        for (const pair of cfg.editsJson.split(/[;\n]/)) {
          const eq = pair.indexOf('=');
          if (eq > 0) {
            edits.push({
              a1Notation: pair.slice(0, eq).trim(),
              newValue: pair.slice(eq + 1).trim(),
            });
          }
        }
      }
    }
    return planSelectedCellUpdates({
      matrix,
      edits,
      protectedRanges: metadata.protectedRanges,
    });
  }

  if (step.actionType === 'sheets_generate_calculations') {
    const calcMode =
      cfg.calcMode === 'row_formula' ? 'row_formula' : 'summary_footer';
    const rawOps = parseConfigColumnList(cfg.calcOperations).filter(
      (op): op is 'SUM' | 'AVERAGE' | 'MIN' | 'MAX' | 'COUNTA' =>
        ['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNTA'].includes(op.toUpperCase())
    );
    return planSheetCalculations({
      matrix,
      mode: calcMode,
      targetColumns: parseConfigColumnList(cfg.targetColumns),
      operations:
        rawOps.length > 0
          ? (rawOps.map((o) => o.toUpperCase()) as Array<
              'SUM' | 'AVERAGE' | 'MIN' | 'MAX' | 'COUNTA'
            >)
          : undefined,
      rowFormulaColumnName:
        typeof cfg.calcColumn === 'string' ? cfg.calcColumn : undefined,
      rowFormulaTemplate:
        typeof cfg.calcFormula === 'string' ? cfg.calcFormula : undefined,
      protectedRanges: metadata.protectedRanges,
    });
  }

  // Default: sheets_clean_or_deduplicate (combines duplicate scan, missing scan, data cleaning & date/number standardization)
  const keyColumns = parseConfigColumnList(cfg.keyColumns);
  const requiredColumns = parseConfigColumnList(cfg.requiredColumns);
  const targetColumns = parseConfigColumnList(cfg.targetColumns);
  const dateColumns = parseConfigColumnList(cfg.dateColumns);
  const numberColumns = parseConfigColumnList(cfg.numberColumns);
  const dupRes = detectSheetDuplicates({
    matrix,
    keyColumns: keyColumns.length > 0 ? keyColumns : undefined,
    flagInColumnName:
      cfg.flagDuplicates === true
        ? typeof cfg.flagInColumnName === 'string' && cfg.flagInColumnName.trim()
          ? cfg.flagInColumnName.trim()
          : 'Duplicate Status'
        : undefined,
    protectedRanges: metadata.protectedRanges,
  });
  const missingRes = identifyMissingValues({
    matrix,
    requiredColumns: requiredColumns.length > 0 ? requiredColumns : undefined,
  });
  const cleanPlan = planCleanInconsistentData({
    matrix,
    targetColumns: targetColumns.length > 0 ? targetColumns : undefined,
    normalizeEmails: cfg.normalizeEmails !== false,
    normalizeBooleans: cfg.normalizeBooleans !== false,
    protectedRanges: metadata.protectedRanges,
  });

  const validDateFormat: SheetsDateTargetFormat =
    cfg.dateFormat === 'MM/DD/YYYY' || cfg.dateFormat === 'DD/MM/YYYY'
      ? cfg.dateFormat
      : 'YYYY-MM-DD';
  const validNumFormat: SheetsNumberTargetFormat =
    cfg.numberFormat === 'fixed_2' ||
    cfg.numberFormat === 'currency_usd' ||
    cfg.numberFormat === 'currency_inr' ||
    cfg.numberFormat === 'integer'
      ? cfg.numberFormat
      : 'plain_decimal';

  const stdPlan = planStandardizeDatesAndNumbers({
    matrix,
    dateColumns: dateColumns.length > 0 ? dateColumns : undefined,
    numberColumns: numberColumns.length > 0 ? numberColumns : undefined,
    dateFormat: validDateFormat,
    numberFormat: validNumFormat,
    dayFirst: cfg.dayFirst === true,
    protectedRanges: metadata.protectedRanges,
  });

  // Merge non-overlapping cellChanges cleanly (preferring standardized value if same cell)
  const byCoord = new Map<string, SheetsPreviewPlan['cellChanges'][number]>();
  for (const ch of dupRes.preview.cellChanges) byCoord.set(ch.a1Notation, ch);
  for (const ch of cleanPlan.cellChanges) byCoord.set(ch.a1Notation, ch);
  for (const ch of stdPlan.cellChanges) byCoord.set(ch.a1Notation, ch);
  const mergedChanges = Array.from(byCoord.values());
  const readyChangeCount = mergedChanges.filter(
    (c) => !c.isFormula && !c.isProtected && c.actionKind !== 'noop'
  ).length;
  const skippedFormulaCount = mergedChanges.filter((c) => c.isFormula).length;
  const skippedProtectedCount = mergedChanges.filter((c) => c.isProtected).length;

  const partial = {
    operationType: 'clean_data' as const,
    spreadsheetId: matrix.spreadsheetId,
    spreadsheetTitle: matrix.spreadsheetTitle,
    sheetTab: matrix.sheetTab,
    cellChanges: mergedChanges,
    appendedRows: [],
    duplicateReport: dupRes.report,
    missingReport: missingRes.report,
    skippedFormulaCount,
    skippedProtectedCount,
    skippedDuplicateCount: 0,
    readyChangeCount,
    warnings:
      skippedFormulaCount > 0 || skippedProtectedCount > 0
        ? [
            `Preserved ${skippedFormulaCount} formula cell(s) and ${skippedProtectedCount} protected cell(s).`,
          ]
        : [],
    summary: `Scanned "${matrix.sheetTab}" (${matrix.rows.length} rows): ${dupRes.report.duplicateRowCount} duplicate(s), ${missingRes.report.totalMissingCount} missing cell(s), and ${readyChangeCount} safe clean/standardize update(s).`,
  };
  const planHash = computeSheetsPlanHash(partial);
  return {
    ...partial,
    planId: `shp_${planHash.slice(0, 12)}`,
    planHash,
    createdAtMs: Date.now(),
  };
}

/**
 * Evaluates the workflow trigger source against real connected Google Workspace APIs.
 */
export async function scanWorkflowTriggerSource(
  ctx: WorkflowExecutionContext
): Promise<{ matchedCount: number; summary: string }> {
  const trigger = ctx.spec.triggerType;

  if (trigger === 'gmail_thread_unanswered') {
    const { candidates, hydratedMessages } = await detectFollowupThreads(
      ctx.uid,
      ctx
    );
    ctx.followupCandidates = candidates;
    ctx.gmailMessages = hydratedMessages;
    ctx.triggerMatchedCount = candidates.length;
    if (candidates.length > 0) {
      ctx.summaryNotes.push(
        `Follow-up scan found ${candidates.length} unanswered thread(s): ${candidates
          .slice(0, 3)
          .map((c) => `"${c.subject}" (${c.ageHours}h)`)
          .join(', ')}`
      );
    }
    return {
      matchedCount: candidates.length,
      summary: `Scanned Gmail threads and identified ${candidates.length} unanswered message(s) needing follow-up.`,
    };
  }

  if (trigger.startsWith('gmail_')) {
    const messages = await fetchRecentGmailMessages(ctx.uid, ctx);
    ctx.gmailMessages = messages;
    ctx.triggerMatchedCount = messages.length;
    return {
      matchedCount: messages.length,
      summary: `Scanned Gmail trigger (${trigger}) and matched ${messages.length} message(s).`,
    };
  }

  if (trigger === 'drive_file_added') {
    const tcfg = ctx.spec.triggerConfig ?? {};
    const classifyStepCfg =
      ctx.spec.orderedActions.find(
        (a) => a.actionType === 'drive_classify_documents'
      )?.config ?? {};
    const organizeStepCfg =
      ctx.spec.orderedActions.find(
        (a) => a.actionType === 'drive_organize_or_rename_file'
      )?.config ?? {};
    const readStepCfg =
      ctx.spec.orderedActions.find(
        (a) => a.actionType === 'drive_read_and_analyze_files'
      )?.config ?? {};

    const effectiveSourceFolder =
      typeof tcfg.sourceFolder === 'string' && tcfg.sourceFolder.trim()
        ? tcfg.sourceFolder
        : typeof tcfg.folderName === 'string' && tcfg.folderName.trim()
          ? tcfg.folderName
          : typeof organizeStepCfg.sourceFolder === 'string' &&
              organizeStepCfg.sourceFolder.trim()
            ? organizeStepCfg.sourceFolder
            : typeof classifyStepCfg.sourceFolder === 'string' &&
                classifyStepCfg.sourceFolder.trim()
              ? classifyStepCfg.sourceFolder
              : undefined;

    const effectiveFileTypes = normalizeDriveConfigStringList(
      tcfg.fileTypes ??
        classifyStepCfg.fileTypes ??
        readStepCfg.fileTypes ??
        organizeStepCfg.fileTypes
    );

    const searchRes = await fetchRecentDriveFiles(ctx.uid, {
      folderName:
        typeof tcfg.folderName === 'string' ? tcfg.folderName : undefined,
      sourceFolder: effectiveSourceFolder,
      fileTypes: effectiveFileTypes,
      fileExtensions: normalizeDriveConfigStringList(tcfg.fileExtensions),
      keywords: normalizeDriveConfigStringList(tcfg.keywords),
      includeSharedDrives: tcfg.includeSharedDrives !== false,
      includeSubfolders: tcfg.includeSubfolders === true,
      onlyOwnedByMe: tcfg.onlyOwnedByMe === true,
      modifiedBeforeDays:
        typeof tcfg.modifiedBeforeDays === 'number'
          ? tcfg.modifiedBeforeDays
          : undefined,
      maxFiles: resolvePositiveIntConfig(tcfg.maxFiles, 100, 1, 500),
      requiredScopes: [
        'https://www.googleapis.com/auth/drive.metadata.readonly',
      ],
    });

    let matchedFiles = searchRes.files;
    // When watching all of Drive for new files to classify into category folders,
    // skip files already placed inside those destination folders so runs don't loop over organised files.
    const hasClassificationMapping =
      Boolean(classifyStepCfg.classificationFolders) ||
      Boolean(organizeStepCfg.classificationFolders) ||
      Boolean(classifyStepCfg.categories);
    if (
      !effectiveSourceFolder &&
      hasClassificationMapping &&
      tcfg.skipAlreadyOrganized !== false &&
      matchedFiles.length > 0
    ) {
      const { folderMapping } = parseClassificationFolderMapping(
        classifyStepCfg.categories ?? organizeStepCfg.categories,
        classifyStepCfg.classificationFolders ??
          organizeStepCfg.classificationFolders
      );
      const destNames = Array.from(new Set(Object.values(folderMapping))).slice(
        0,
        8
      );
      if (destNames.length > 0) {
        const apiFetch = makeDriveApiFetcher(ctx.uid, [
          'https://www.googleapis.com/auth/drive.metadata.readonly',
        ]);
        const folderCache = new Map();
        const destFolderIds = new Set<string>();
        for (const folderName of destNames) {
          const found = await resolveOrCreateDriveFolderPath(
            apiFetch,
            folderName,
            {
              createIfMissing: false,
              includeSharedDrives: tcfg.includeSharedDrives !== false,
              requiredReadScopes: [
                'https://www.googleapis.com/auth/drive.metadata.readonly',
              ],
              folderCache,
            }
          ).catch(() => null);
          if (found?.id) destFolderIds.add(found.id);
        }
        if (destFolderIds.size > 0) {
          matchedFiles = matchedFiles.filter(
            (f) => !(f.parents ?? []).some((pid) => destFolderIds.has(pid))
          );
        }
      }
    }

    if (matchedFiles.length > 0 && ctx.workflowId && tcfg.reprocessHandled !== true) {
      try {
        const handledMap = await getHandledDriveFileRecords({
          db: getAdminFirestore(),
          uid: ctx.uid,
          workflowId: ctx.workflowId,
          fileIds: matchedFiles.map((f) => f.id),
        });
        if (handledMap.size > 0) {
          matchedFiles = matchedFiles.filter((f) => {
            const prev = handledMap.get(f.id);
            if (!prev) return true;
            // Re-process only if the file was modified in Drive after it was handled/skipped
            if (f.modifiedTime && prev.modifiedTime && f.modifiedTime !== prev.modifiedTime) {
              return true;
            }
            return false;
          });
        }
      } catch {
        // Degrade gracefully when Firestore idempotency lookup is unavailable (e.g., isolated unit tests)
      }
    }

    ctx.driveTriggerScanned = true;
    ctx.driveFiles = matchedFiles;
    ctx.driveSharedDrivesCount = searchRes.sharedDrivesCount;
    ctx.driveReport.searchedCount = matchedFiles.length;
    ctx.driveReport.sharedDrivesChecked = searchRes.sharedDrivesCount;
    ctx.driveReport.fileTypesIdentified = summarizeDriveFileTypes(matchedFiles);
    ctx.triggerMatchedCount = matchedFiles.length;
    return {
      matchedCount: matchedFiles.length,
      summary: `Scanned Google Drive trigger (${searchRes.sharedDrivesCount} Shared Drive(s)) and matched ${matchedFiles.length} file(s).`,
    };
  }

  if (trigger === 'sheets_row_added_or_updated') {
    const nameHint =
      typeof ctx.spec.triggerConfig.spreadsheetName === 'string'
        ? ctx.spec.triggerConfig.spreadsheetName
        : ctx.spec.destinationResources.find((d) => d.serviceId === 'sheets')
            ?.targetName || 'FlowPilot Automation Tracker';
    const tabHint =
      typeof ctx.spec.triggerConfig.sheetTab === 'string'
        ? ctx.spec.triggerConfig.sheetTab
        : undefined;
    const sheetInfo = await resolveOrCreateSpreadsheet(
      ctx.uid,
      nameHint,
      false,
      tabHint
    ).catch(() => null);
    if (!sheetInfo) {
      ctx.triggerMatchedCount = 0;
      return {
        matchedCount: 0,
        summary: `Spreadsheet "${nameHint}" was not found for trigger inspection.`,
      };
    }
    const rangeRes = await googleApiFetch({
      uid: ctx.uid,
      serviceId: 'sheets',
      url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        sheetInfo.spreadsheetId
      )}/values/${encodeURIComponent(`${sheetInfo.sheetTab}!A1:Z50`)}`,
    });
    const rangeData = (await rangeRes.json().catch(() => ({}))) as {
      values?: string[][];
    };
    const rows = Array.isArray(rangeData.values) ? rangeData.values : [];
    ctx.sheetsData = {
      spreadsheetId: sheetInfo.spreadsheetId,
      spreadsheetName: sheetInfo.title,
      sheetTab: sheetInfo.sheetTab,
      rows,
    };
    ctx.triggerMatchedCount = Math.max(0, rows.length - 1);
    return {
      matchedCount: ctx.triggerMatchedCount,
      summary: `Inspected ${rows.length} row(s) in "${sheetInfo.title}".`,
    };
  }

  if (trigger.startsWith('calendar_')) {
    const firstCalStep = ctx.spec.orderedActions.find((a) =>
      a.actionType.startsWith('calendar_')
    );
    const calState = await prepareCalendarContextWithApi({
      ctx,
      stepConfig: firstCalStep?.config,
      includeFreeBusy: true,
    });
    ctx.calendarEvents = calState.events;
    ctx.triggerMatchedCount = calState.events.length;
    return {
      matchedCount: calState.events.length,
      summary: `Scanned "${calState.prefs.calendarName}" (${calState.prefs.timeZone}) and loaded ${calState.events.length} upcoming item(s).`,
    };
  }

  // scheduled_interval: preload primary services mentioned in actions if needed
  if (ctx.spec.orderedActions.some((a) => a.actionType.startsWith('gmail_'))) {
    ctx.gmailMessages = await fetchRecentGmailMessages(ctx.uid, ctx);
  }
  if (ctx.spec.orderedActions.some((a) => a.actionType.startsWith('calendar_'))) {
    const firstCalStep = ctx.spec.orderedActions.find((a) =>
      a.actionType.startsWith('calendar_')
    );
    const calState = await prepareCalendarContextWithApi({
      ctx,
      stepConfig: firstCalStep?.config,
      includeFreeBusy: true,
    });
    ctx.calendarEvents = calState.events;
  }
  ctx.triggerMatchedCount = 1;
  return {
    matchedCount: 1,
    summary: `Scheduled trigger (${ctx.spec.executionSchedule.intervalLabel}) initialized execution context.`,
  };
}

export async function createPendingApprovalTaskIfMissing(params: {
  ctx: WorkflowExecutionContext;
  step: StructuredOrderedAction;
  category: SensitiveApprovalCategory;
  targetResource: string;
  summary: string;
}): Promise<{ taskId: string; createdNew: boolean }> {
  const db = getAdminFirestore();
  const tasksRef = db
    .collection('users')
    .doc(params.ctx.uid)
    .collection('approvalTasks');

  const existingSnap = await tasksRef
    .where('workflowId', '==', params.ctx.workflowId)
    .where('actionType', '==', params.step.actionType)
    .where('status', '==', 'pending')
    .limit(10)
    .get();

  const matchingExisting = existingSnap.docs.find((d) => {
    const data = d.data() as { targetResource?: string; executionId?: string };
    const sameExecution =
      !data.executionId || data.executionId === params.ctx.executionId;
    return sameExecution && data.targetResource === params.targetResource;
  });

  if (matchingExisting) {
    return { taskId: matchingExisting.id, createdNew: false };
  }

  const newRef = tasksRef.doc();
  await newRef.set({
    uid: params.ctx.uid,
    id: newRef.id,
    workflowId: params.ctx.workflowId,
    executionId: params.ctx.executionId,
    workflowName: params.ctx.workflowName.slice(0, 120),
    actionType: params.step.actionType,
    actionLabel: params.step.label.slice(0, 140),
    serviceId: params.step.serviceId,
    category: params.category,
    summary: params.summary.slice(0, 400),
    targetResource: params.targetResource.slice(0, 160),
    status: 'pending',
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  params.ctx.pendingApprovalTasksCreated.push({
    id: newRef.id,
    actionType: params.step.actionType,
    actionLabel: params.step.label,
    serviceId: params.step.serviceId,
    category: params.category,
    summary: params.summary.slice(0, 400),
    targetResource: params.targetResource.slice(0, 160),
  });

  return { taskId: newRef.id, createdNew: true };
}

function resolveSendEmailParameters(
  step: StructuredOrderedAction,
  ctx: WorkflowExecutionContext
): {
  toAddress: string;
  subject: string;
  replyTarget?: FetchedGmailItem;
} {
  const cfg = step.config ?? {};
  const targetMsg = ctx.gmailMessages[0];
  const rawRecipient =
    typeof cfg.recipient === 'string' && !isPlaceholderTargetValue(cfg.recipient)
      ? cfg.recipient.trim()
      : '';
  const toAddress =
    rawRecipient ||
    (targetMsg
      ? extractEmailAddressOnly(targetMsg.replyTo || targetMsg.from)
      : '') ||
    ctx.accountEmails.gmail ||
    'me';

  const rawSubject =
    typeof cfg.replySubject === 'string' && !isPlaceholderTargetValue(cfg.replySubject)
      ? cfg.replySubject.trim()
      : '';
  const subject =
    rawSubject ||
    (targetMsg
      ? targetMsg.subject.startsWith('Re:')
        ? targetMsg.subject
        : `Re: ${targetMsg.subject}`
      : `${ctx.workflowName} — Notification`);

  return { toAddress, subject, replyTarget: targetMsg };
}

function resolveTargetResourceLabel(
  step: StructuredOrderedAction,
  ctx: WorkflowExecutionContext
): string {
  if (step.actionType === 'gmail_send_email') {
    const resolved = resolveSendEmailParameters(step, ctx);
    return `To: ${resolved.toAddress} — ${resolved.subject}`.slice(0, 150);
  }

  const cfg = step.config ?? {};
  const candidates = [
    cfg.destinationFolder,
    cfg.targetFolder,
    cfg.spreadsheetName,
    cfg.calendarName,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && !isPlaceholderTargetValue(val)) {
      return val.trim();
    }
  }
  const dest = ctx.spec.destinationResources.find(
    (d) => d.serviceId === step.serviceId && !isPlaceholderTargetValue(d.targetName)
  );
  if (dest) return dest.targetName;
  return `${GOOGLE_INTEGRATION_BY_ID[step.serviceId].name} workspace`;
}

export function resolveSenderFolderNameFromHeader(
  fromHeader: string
): string | null {
  const raw = sanitizeHeaderLine(fromHeader || '');
  if (!raw) return null;

  const angleIdx = raw.indexOf('<');
  const displayRaw =
    angleIdx > 0
      ? raw.slice(0, angleIdx).replace(/^["'\s]+|["'\s]+$/g, '').trim()
      : '';
  const emailAddr = extractEmailAddressOnly(raw);

  const sanitizeDriveSegment = (val: string) =>
    val
      .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^\.+|\.+$/g, '')
      .trim()
      .slice(0, 80);

  if (displayRaw && !displayRaw.includes('@')) {
    const cleanDisplay = sanitizeDriveSegment(displayRaw);
    if (cleanDisplay) return cleanDisplay;
  }

  if (emailAddr && emailAddr.includes('@')) {
    const [localPart, domainPart] = emailAddr.split('@');
    const cleanLocal = sanitizeDriveSegment(localPart || '');
    const cleanDomain = sanitizeDriveSegment(domainPart || '');
    if (cleanLocal && !/^(noreply|no-reply|info|billing|support|admin)$/i.test(cleanLocal)) {
      return sanitizeDriveSegment(
        cleanLocal
          .split(/[._-]+/)
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ')
      );
    }
    if (cleanDomain) return cleanDomain;
  }

  const fallback = sanitizeDriveSegment(raw);
  return fallback || null;
}

export function resolveAttachmentTargetFolderName(params: {
  fromHeader: string;
  matchedRuleTargetFolder?: string;
  defaultFolderName: string;
  instructionSummary?: string;
  stepDescription?: string;
  workflowName?: string;
}): string {
  const senderName = resolveSenderFolderNameFromHeader(params.fromHeader);
  const substitutePlaceholders = (template: string): string => {
    const hasPlaceholder = /\{(sender|sendername|client|clientname|from)\}/i.test(
      template
    );
    if (!hasPlaceholder) return template;
    return template
      .replace(
        /\{(sender|sendername|client|clientname|from)\}/gi,
        senderName || 'Unknown Sender'
      )
      .replace(/\s*\/\s*/g, '/')
      .trim();
  };

  if (params.matchedRuleTargetFolder?.trim()) {
    return substitutePlaceholders(params.matchedRuleTargetFolder.trim());
  }

  if (/\{(sender|sendername|client|clientname|from)\}/i.test(params.defaultFolderName)) {
    return substitutePlaceholders(params.defaultFolderName);
  }

  const promptSignal = `${params.instructionSummary ?? ''} ${
    params.stepDescription ?? ''
  } ${params.workflowName ?? ''}`;
  const wantsSenderNamedFolder =
    /\b(named after (?:the )?sender|matching\s+(?:google\s+)?drive\s+folder\s+named after|sender(?:'s)?\s+name\s+folder|folder\s+named\s+(?:after|for)\s+(?:the\s+)?sender|by sender name)\b/i.test(
      promptSignal
    );

  if (wantsSenderNamedFolder && senderName) {
    return senderName;
  }

  return params.defaultFolderName;
}

export interface AttachmentLedgerAdapter {
  checkByMessages: (
    pairs: Array<{ messageId: string; attachmentId: string }>
  ) => Promise<Map<string, ProcessedEmailAttachmentDoc>>;
  checkBySha256: (sha256: string) => Promise<ProcessedEmailAttachmentDoc | null>;
  record: (params: {
    executionId: string;
    messageId: string;
    attachmentId: string;
    filename: string;
    fileType: string;
    mimeType: string;
    sha256?: string;
    sender?: string;
    senderEmail?: string;
    driveFileId?: string;
    driveFolderId?: string;
    folderName?: string;
    folderPath?: string;
    folderResolution?: 'reused' | 'created';
    webViewLink?: string;
    status: 'uploaded' | 'failed';
    errorDetail?: string;
  }) => Promise<void>;
}

export async function filterAlreadyProcessedAttachmentMessages(params: {
  uid: string;
  workflowId: string;
  messages: FetchedGmailItem[];
  stepConfig: Record<string, unknown>;
  triggerConfig: Record<string, unknown>;
  forceReprocess?: boolean;
  checkLedger: (
    pairs: Array<{ messageId: string; attachmentId: string }>
  ) => Promise<Map<string, ProcessedEmailAttachmentDoc>>;
}): Promise<{
  unprocessedMessages: FetchedGmailItem[];
  skippedMessageCount: number;
  skippedAttachmentCount: number;
}> {
  if (params.forceReprocess || params.messages.length === 0) {
    return {
      unprocessedMessages: params.messages,
      skippedMessageCount: 0,
      skippedAttachmentCount: 0,
    };
  }

  const invoiceOnly =
    params.stepConfig.invoiceOnly === true ||
    params.triggerConfig.invoiceOnly === true;
  const filterCriteria = {
    attachmentTypesRaw:
      params.stepConfig.attachmentTypes ?? params.triggerConfig.attachmentTypes,
    fileTypesRaw: params.stepConfig.fileTypes ?? params.triggerConfig.fileTypes,
    fileExtensionsRaw:
      params.stepConfig.fileExtensions ?? params.triggerConfig.fileExtensions,
    invoiceOnly,
  };

  const pairs: Array<{ messageId: string; attachmentId: string }> = [];
  for (const msg of params.messages) {
    for (const att of msg.attachments) {
      if (attachmentMatchesGmailFilter(att, msg, filterCriteria)) {
        pairs.push({ messageId: msg.id, attachmentId: att.attachmentId });
      }
    }
  }

  if (pairs.length === 0) {
    return {
      unprocessedMessages: params.messages,
      skippedMessageCount: 0,
      skippedAttachmentCount: 0,
    };
  }

  const existingMap = await params.checkLedger(pairs);
  const unprocessedMessages: FetchedGmailItem[] = [];
  let skippedMessageCount = 0;
  let skippedAttachmentCount = 0;

  for (const msg of params.messages) {
    const eligibleAttachments = msg.attachments.filter((att) =>
      attachmentMatchesGmailFilter(att, msg, filterCriteria)
    );
    if (eligibleAttachments.length === 0) continue;

    const remainingAttachments = eligibleAttachments.filter((att) => {
      const rec = existingMap.get(`${msg.id}::${att.attachmentId}`);
      if (rec?.status === 'uploaded') {
        skippedAttachmentCount += 1;
        return false;
      }
      return true;
    });

    if (remainingAttachments.length === 0) {
      skippedMessageCount += 1;
      continue;
    }

    unprocessedMessages.push({
      ...msg,
      attachments: remainingAttachments,
    });
  }

  return {
    unprocessedMessages,
    skippedMessageCount,
    skippedAttachmentCount,
  };
}

function decodeBasicXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function readZipXmlEntries(buffer: Buffer): Map<string, string> {
  const entries = new Map<string, string>();
  if (buffer.byteLength < 22) return entries;

  // Locate End of Central Directory (PK\x05\x06) scanning backward from tail
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.byteLength - 65_557);
  for (let i = buffer.byteLength - 22; i >= minOffset; i -= 1) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return entries;

  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);
  const centralDirEnd = Math.min(
    buffer.byteLength,
    centralDirOffset + centralDirSize
  );

  let ptr = centralDirOffset;
  while (ptr + 46 <= centralDirEnd) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) break;
    const compressionMethod = buffer.readUInt16LE(ptr + 10);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);
    const name = buffer.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;

    if (!name.endsWith('.xml')) continue;
    if (localHeaderOffset + 30 > buffer.byteLength) continue;
    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.byteLength || compressedSize > 2_000_000) continue;

    const slice = buffer.subarray(dataStart, dataEnd);
    try {
      const contentBuf =
        compressionMethod === 0
          ? slice
          : compressionMethod === 8
            ? zlib.inflateRawSync(slice)
            : null;
      if (contentBuf) {
        entries.set(name, contentBuf.toString('utf8'));
      }
    } catch {
      // Skip malformed entry gracefully
    }
  }

  return entries;
}

export function extractSpreadsheetOrCsvAttachmentText(
  filename: string,
  buffer: Buffer
): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.xlsx')) {
    const xmlFiles = readZipXmlEntries(buffer);
    const sharedStringsXml = xmlFiles.get('xl/sharedStrings.xml') || '';
    const sharedStrings: string[] = [];
    const siMatches = sharedStringsXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi);
    for (const m of siMatches) {
      const texts: string[] = [];
      for (const tMatch of m[1].matchAll(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/gi)) {
        texts.push(decodeBasicXmlEntities(tMatch[1]));
      }
      sharedStrings.push(texts.join(''));
    }

    const sheetNames = Array.from(xmlFiles.keys())
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort();
    const lines: string[] = [];
    for (const sheetName of sheetNames.slice(0, 2)) {
      const xml = xmlFiles.get(sheetName) || '';
      for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
        const cells: string[] = [];
        for (const cMatch of rowMatch[1].matchAll(
          /<c\b([^>]*)>([\s\S]*?)<\/c>/gi
        )) {
          const attrs = cMatch[1] || '';
          const inner = cMatch[2] || '';
          const typeMatch = attrs.match(/\bt="([^"]+)"/i);
          const cellType = typeMatch?.[1] || '';
          if (cellType === 's') {
            const vMatch = inner.match(/<v[^>]*>(\d+)<\/v>/i);
            const idx = vMatch ? Number.parseInt(vMatch[1], 10) : -1;
            cells.push(idx >= 0 && sharedStrings[idx] ? sharedStrings[idx] : '');
          } else if (cellType === 'inlineStr') {
            const tMatch = inner.match(/<t(?:\s+[^>]*)?>([\s\S]*?)<\/t>/i);
            cells.push(tMatch ? decodeBasicXmlEntities(tMatch[1]) : '');
          } else {
            const vMatch = inner.match(/<v[^>]*>([\s\S]*?)<\/v>/i);
            cells.push(vMatch ? decodeBasicXmlEntities(vMatch[1]) : '');
          }
        }
        const cleaned = cells.map((c) => c.trim());
        if (cleaned.some(Boolean)) {
          lines.push(cleaned.join(' | '));
        }
        if (lines.length >= 120) break;
      }
      if (lines.length >= 120) break;
    }
    return lines.join('\n').slice(0, 6000);
  }

  return buffer
    .toString('utf8')
    .replace(/\u0000/g, '')
    .slice(0, 6000);
}

export async function processGmailAttachmentsToDrive(params: {
  ctx: WorkflowExecutionContext;
  step: StructuredOrderedAction;
  requiredScopes: string[];
  apiFetch: DriveApiFetcher;
  fetchAttachmentBytes: (
    messageId: string,
    attachmentId: string
  ) => Promise<Buffer>;
  ledger?: AttachmentLedgerAdapter;
  aiPlannerOverride?: (
    items: EmailAttachmentRoutingInput[]
  ) => Promise<EmailAttachmentRoutingDecision[]>;
}): Promise<StepExecutionOutput> {
  const { ctx, step, requiredScopes, apiFetch } = params;
  const stepCfg = step.config ?? {};
  const triggerCfg = ctx.spec.triggerConfig ?? {};
  const defaultFolderName = resolveTargetResourceLabel(step, ctx);
  const explicitFolderId =
    typeof stepCfg.destinationFolderId === 'string' &&
    stepCfg.destinationFolderId.trim()
      ? stepCfg.destinationFolderId.trim()
      : undefined;
  const customRules = parseDriveOrganizationRules(stepCfg.organizationRules);
  const includeSharedDrives = stepCfg.includeSharedDrives !== false;
  const invoiceOnly =
    stepCfg.invoiceOnly === true || triggerCfg.invoiceOnly === true;
  const dupPolicy = ctx.spec.duplicateHandling;
  const errPolicy = ctx.spec.errorHandling;
  const skipDuplicates = dupPolicy
    ? dupPolicy.enabled
    : stepCfg.skipDuplicates !== false;
  const duplicateMatchStrategy = dupPolicy?.matchBy ?? 'message_and_checksum';
  const forceReprocess =
    ctx.forceReprocess === true || stepCfg.reprocessHandled === true;

  const fallbackFolderName =
    (typeof stepCfg.fallbackFolderName === 'string' &&
    stepCfg.fallbackFolderName.trim()
      ? stepCfg.fallbackFolderName.trim()
      : undefined) ||
    (typeof errPolicy?.fallbackFolderName === 'string' &&
    errPolicy.fallbackFolderName.trim()
      ? errPolicy.fallbackFolderName.trim()
      : undefined) ||
    'Other Attachments';
  const fallbackRule =
    typeof stepCfg.fallbackRule === 'string' && stepCfg.fallbackRule.trim()
      ? stepCfg.fallbackRule.trim()
      : undefined;
  const organizationInstructions =
    [
      typeof stepCfg.organizationInstructions === 'string' &&
      stepCfg.organizationInstructions.trim()
        ? stepCfg.organizationInstructions.trim()
        : '',
      typeof ctx.spec.additionalInstructions === 'string' &&
      ctx.spec.additionalInstructions.trim()
        ? ctx.spec.additionalInstructions.trim()
        : '',
    ]
      .filter(Boolean)
      .join('\n') || undefined;

  const wantsContextualAi =
    stepCfg.aiContextRouting !== false &&
    (!invoiceOnly ||
      Boolean(organizationInstructions) ||
      /\b(personal|educational|project|client|context|unrelated|low-?priority)\b/i.test(
        ctx.spec.instructionSummary
      ));

  const filterCriteria = {
    attachmentTypesRaw:
      stepCfg.attachmentTypes ?? triggerCfg.attachmentTypes,
    fileTypesRaw: stepCfg.fileTypes ?? triggerCfg.fileTypes,
    fileExtensionsRaw:
      stepCfg.fileExtensions ?? triggerCfg.fileExtensions,
    invoiceOnly,
  };

  let skippedDuplicateInvoiceCount = 0;
  let skippedLedgerCount = 0;
  let skippedExistingCount = 0;
  let filteredOutCount = 0;
  let uploadedCount = 0;
  let failedCount = 0;
  const resultsList: GmailDriveAttachmentResult[] = [
    ...(ctx.attachmentFilingResults ?? []),
  ];

  interface CandidateAttachmentWork {
    msg: FetchedGmailItem;
    att: FetchedGmailAttachment;
    extractedRec?: Record<string, string>;
    matchedRule?: ReturnType<typeof evaluateDriveOrganizationRules>;
    targetFileName: string;
    routingInput: EmailAttachmentRoutingInput;
  }

  const candidateWorks: CandidateAttachmentWork[] = [];
  const ledgerPairs: Array<{ messageId: string; attachmentId: string }> = [];

  for (const msg of ctx.gmailMessages) {
    const extractedRec = ctx.extractedRecords.find(
      (r) => r.messageId === msg.id
    );
    if (invoiceOnly && extractedRec && extractedRec.isInvoice === 'no') {
      filteredOutCount += msg.attachments.length;
      continue;
    }
    if (
      skipDuplicates &&
      extractedRec?.duplicateStatus === 'duplicate_skipped'
    ) {
      skippedDuplicateInvoiceCount += Math.max(1, msg.attachments.length);
      continue;
    }

    for (const att of msg.attachments) {
      if (!attachmentMatchesGmailFilter(att, msg, filterCriteria)) {
        filteredOutCount += 1;
        continue;
      }

      const syntheticItem: FetchedDriveItem = {
        id: att.attachmentId,
        name: att.filename,
        mimeType: att.mimeType,
        modifiedTime: new Date(msg.internalDateMs || Date.now()).toISOString(),
        contentPreview: `${msg.subject} ${msg.from}`,
      };
      const matchedRule = evaluateDriveOrganizationRules(
        syntheticItem,
        customRules
      );
      const targetFileName = formatInvoiceDriveFilename(
        matchedRule?.namingPattern || stepCfg.filenameTemplate,
        extractedRec,
        att.filename
      );

      const checkpointSaved = ctx.savedDriveFiles.find(
        (f) => f.messageId === msg.id && f.fileName === targetFileName
      );
      if (checkpointSaved) {
        if (extractedRec) {
          extractedRec.driveFileId = checkpointSaved.fileId;
          extractedRec.driveFileName = checkpointSaved.fileName;
          if (checkpointSaved.webViewLink) {
            extractedRec.driveWebViewLink = checkpointSaved.webViewLink;
          }
        }
        skippedExistingCount += 1;
        continue;
      }

      candidateWorks.push({
        msg,
        att,
        extractedRec,
        matchedRule,
        targetFileName,
        routingInput: buildRoutingInputFromGmailItem(
          msg,
          att,
          matchedRule?.targetFolder
        ),
      });
      ledgerPairs.push({ messageId: msg.id, attachmentId: att.attachmentId });
    }
  }

  // Silently filter out attachments already successfully processed in persistent Firestore ledger
  const shouldCheckMessageLedger =
    !forceReprocess &&
    skipDuplicates &&
    duplicateMatchStrategy !== 'checksum' &&
    Boolean(params.ledger) &&
    ledgerPairs.length > 0;
  if (candidateWorks.length > 0 && shouldCheckMessageLedger) {
    await ctx.onProgress?.({
      stageKey: 'checking_duplicates',
      label: 'Checking previously processed attachments',
      detail: `Checking duplicate ledger for ${candidateWorks.length} attachment(s).`,
      status: 'in_progress',
    });
  }
  const existingLedgerMap = shouldCheckMessageLedger
    ? await params.ledger!.checkByMessages(ledgerPairs).catch(() => new Map())
    : new Map<string, ProcessedEmailAttachmentDoc>();

  const pendingWorks = candidateWorks.filter((w) => {
    const existing = existingLedgerMap.get(
      `${w.msg.id}::${w.att.attachmentId}`
    );
    if (existing?.status === 'uploaded') {
      skippedLedgerCount += 1;
      ctx.skippedDuplicates.push({
        dedupeKey: `ledger:${w.msg.id}:${w.att.attachmentId}`,
        messageId: w.msg.id,
        vendor: w.att.filename,
        invoiceNumber: '',
        reason: `Already saved earlier in ${existing.folderPath || 'Google Drive'}`,
      });
      return false;
    }
    return true;
  });

  if (candidateWorks.length > 0 && shouldCheckMessageLedger) {
    await ctx.onProgress?.({
      stageKey: 'checking_duplicates',
      label: 'Checking previously processed attachments',
      detail:
        skippedLedgerCount > 0
          ? `${skippedLedgerCount} already saved, ${pendingWorks.length} new to process.`
          : `All ${pendingWorks.length} attachment(s) are new.`,
      status: 'completed',
    });
  }

  if (pendingWorks.length === 0) {
    ctx.attachmentFilingResults = resultsList;
    return {
      outcomeStatus: 'succeeded',
      detail:
        skippedLedgerCount > 0 || skippedExistingCount > 0
          ? `All ${skippedLedgerCount + skippedExistingCount} matching attachment(s) were already filed earlier (skipped silently to prevent duplicates).`
          : `No new matching attachments needed filing to Google Drive${
              filteredOutCount > 0
                ? ` (${filteredOutCount} non-matching file(s) excluded)`
                : ''
            }.`,
      itemsProcessed: 0,
    };
  }

  const uniqueMsgCount = new Set(pendingWorks.map((w) => w.msg.id)).size;
  await ctx.onProgress?.({
    stageKey: 'email_detected',
    label: 'Email detected',
    detail: `Matched ${uniqueMsgCount} email(s) with ${pendingWorks.length} new attachment(s).`,
    status: 'completed',
  });
  const identifiedPreview = pendingWorks
    .slice(0, 3)
    .map(
      (w) =>
        `${w.att.filename} (${describeEmailAttachmentFileType(w.att.filename, w.att.mimeType)})`
    )
    .join(', ');
  await ctx.onProgress?.({
    stageKey: 'file_identified',
    label: 'File identified',
    detail: `${identifiedPreview}${pendingWorks.length > 3 ? `, +${pendingWorks.length - 3} more` : ''}`,
    status: 'completed',
  });

  const existingFolders = await listExistingDriveFoldersWithPaths(apiFetch, {
    includeSharedDrives,
    maxFolders: 100,
    requiredScopes,
  }).catch(() => []);

  const folderCache = new Map();
  const routingDecisions = await planEmailAttachmentsWithAI({
    instructionSummary: ctx.spec.instructionSummary,
    organizationInstructions,
    destinationFolder: defaultFolderName,
    fallbackFolderName,
    fallbackRule,
    aiContextRouting: wantsContextualAi,
    existingFolders,
    items: pendingWorks.map((w) => w.routingInput),
    plannerOverride: params.aiPlannerOverride,
  });

  const decisionMap = new Map(
    routingDecisions.map((d) => [d.attachmentKey, d])
  );

  let firstFailureError: string | null = null;

  for (const work of pendingWorks) {
    const { msg, att, extractedRec, targetFileName, routingInput } = work;
    const senderParts = extractSenderPartsFromHeader(msg.from);
    const fileTypeLabel = describeEmailAttachmentFileType(
      att.filename,
      att.mimeType
    );
    const decision = decisionMap.get(routingInput.attachmentKey);
    const desiredFolderPath =
      decision?.destinationFolderPath ||
      resolveAttachmentTargetFolderName({
        fromHeader: msg.from,
        matchedRuleTargetFolder: work.matchedRule?.targetFolder,
        defaultFolderName,
        instructionSummary: ctx.spec.instructionSummary,
        stepDescription: step.description,
        workflowName: ctx.workflowName,
      });

    try {
      const fileBuffer = await params.fetchAttachmentBytes(
        msg.id,
        att.attachmentId
      );
      const sha256 =
        att.sha256 ||
        crypto.createHash('sha256').update(fileBuffer).digest('hex');
      const md5 = crypto.createHash('md5').update(fileBuffer).digest('hex');
      att.sha256 = sha256;

      // Content-hash check across previously filed attachments (handles forwarded copies)
      const checkContentSha =
        duplicateMatchStrategy === 'message_and_checksum' ||
        duplicateMatchStrategy === 'checksum';
      if (!forceReprocess && skipDuplicates && checkContentSha && params.ledger) {
        const dupBySha = await params.ledger
          .checkBySha256(sha256)
          .catch(() => null);
        if (dupBySha) {
          skippedExistingCount += 1;
          resultsList.push({
            messageId: msg.id,
            attachmentId: att.attachmentId,
            sender: senderParts.displayName,
            senderEmail: senderParts.email,
            emailSubject: msg.subject,
            attachmentFilename: targetFileName,
            fileType: fileTypeLabel,
            mimeType: att.mimeType,
            folderName: dupBySha.folderName || desiredFolderPath,
            folderPath:
              dupBySha.folderPath || `My Drive / ${desiredFolderPath}`,
            folderId: dupBySha.driveFolderId,
            driveFileId: dupBySha.driveFileId,
            webViewLink: dupBySha.webViewLink,
            folderResolution: dupBySha.folderResolution || 'reused',
            status: 'skipped_duplicate',
            reason:
              'Identical file bytes (SHA-256) were already filed in a prior run.',
            sha256,
          });
          await params.ledger
            .record({
              executionId: ctx.executionId,
              messageId: msg.id,
              attachmentId: att.attachmentId,
              filename: targetFileName,
              fileType: fileTypeLabel,
              mimeType: att.mimeType,
              sha256,
              sender: senderParts.displayName,
              senderEmail: senderParts.email,
              driveFileId: dupBySha.driveFileId,
              driveFolderId: dupBySha.driveFolderId,
              folderName: dupBySha.folderName || desiredFolderPath,
              folderPath:
                dupBySha.folderPath || `My Drive / ${desiredFolderPath}`,
              folderResolution: dupBySha.folderResolution || 'reused',
              webViewLink: dupBySha.webViewLink,
              status: 'uploaded',
            })
            .catch(() => {});
          continue;
        }
      }

      const resolvedFolder = await resolveOrCreateDriveFolderPathDetailed(
        apiFetch,
        desiredFolderPath,
        {
          createIfMissing: true,
          includeSharedDrives,
          requiredReadScopes: requiredScopes,
          requiredWriteScopes: requiredScopes,
          folderCache,
          existingFolders,
          matchedExistingFolderId:
            explicitFolderId || decision?.matchedExistingFolderId,
        }
      );

      if (!resolvedFolder) {
        throw new GoogleExecutorError(
          `Could not resolve or create Drive folder "${desiredFolderPath}".`,
          { httpStatus: 404, retryable: false, serviceId: 'drive' }
        );
      }
      if (resolvedFolder.folder.canAddChildren === false) {
        throw new GoogleExecutorError(
          `Drive folder "${resolvedFolder.folderPath}" does not allow adding files (permission restricted).`,
          { httpStatus: 403, retryable: false, serviceId: 'drive' }
        );
      }

      await ctx.onProgress?.({
        stageKey: 'folder_located',
        label: 'Folder located',
        detail: `${resolvedFolder.folderResolution === 'created' ? 'Created' : 'Reused'} ${resolvedFolder.folderPath}`,
        status: 'completed',
      });

      const folderId = resolvedFolder.folder.id;

      if (
        folderId &&
        !forceReprocess &&
        (skipDuplicates || (ctx.attemptNumber ?? 1) > 1)
      ) {
        const existingByChecksum = await findDriveFileByChecksumInFolder(
          apiFetch,
          folderId,
          sha256 || md5,
          targetFileName
        );
        if (existingByChecksum) {
          ctx.savedDriveFiles.push({
            messageId: msg.id,
            fileId: existingByChecksum.id,
            fileName: existingByChecksum.name,
            folderName: resolvedFolder.folderName,
            webViewLink: existingByChecksum.webViewLink,
            sha256,
          });
          if (extractedRec) {
            extractedRec.driveFileId = existingByChecksum.id;
            extractedRec.driveFileName = existingByChecksum.name;
            if (existingByChecksum.webViewLink) {
              extractedRec.driveWebViewLink = existingByChecksum.webViewLink;
            }
          }
          resultsList.push({
            messageId: msg.id,
            attachmentId: att.attachmentId,
            sender: senderParts.displayName,
            senderEmail: senderParts.email,
            emailSubject: msg.subject,
            attachmentFilename: existingByChecksum.name || targetFileName,
            fileType: fileTypeLabel,
            mimeType: att.mimeType,
            folderName: resolvedFolder.folderName,
            folderPath: resolvedFolder.folderPath,
            folderId,
            driveFileId: existingByChecksum.id,
            webViewLink: existingByChecksum.webViewLink,
            folderResolution: resolvedFolder.folderResolution,
            status: 'skipped_duplicate',
            routedAsFallback: decision?.routedAsFallback,
            reason:
              'Matching checksum or filename already exists in destination Drive folder.',
            sha256,
          });
          if (params.ledger) {
            await params.ledger
              .record({
                executionId: ctx.executionId,
                messageId: msg.id,
                attachmentId: att.attachmentId,
                filename: existingByChecksum.name || targetFileName,
                fileType: fileTypeLabel,
                mimeType: att.mimeType,
                sha256,
                sender: senderParts.displayName,
                senderEmail: senderParts.email,
                driveFileId: existingByChecksum.id,
                driveFolderId: folderId,
                folderName: resolvedFolder.folderName,
                folderPath: resolvedFolder.folderPath,
                folderResolution: resolvedFolder.folderResolution,
                webViewLink: existingByChecksum.webViewLink,
                status: 'uploaded',
              })
              .catch(() => {});
          }
          skippedExistingCount += 1;
          continue;
        }
      }

      const boundary = `fp_${crypto.randomBytes(12).toString('hex')}`;
      const metadataPart = JSON.stringify({
        name: targetFileName,
        ...(folderId ? { parents: [folderId] } : {}),
        appProperties: {
          flowpilotExecutionId: ctx.executionId,
          gmailMessageId: msg.id,
          invoiceDedupeKey: extractedRec?.dedupeKey || '',
        },
      });

      const rawMime = (att.mimeType || '').replace(/[\r\n]+/g, '').trim();
      const safeMime = /^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/.test(rawMime)
        ? rawMime
        : 'application/octet-stream';

      const multipartBody = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataPart}\r\n--${boundary}\r\nContent-Type: ${safeMime}\r\n\r\n`,
          'utf8'
        ),
        fileBuffer,
        Buffer.from(`\r\n--${boundary}--`, 'utf8'),
      ]);

      const uploadRes = await apiFetch({
        url: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink',
        method: 'POST',
        headers: {
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: multipartBody,
        requiredScopes,
      });
      if (!uploadRes.ok) {
        const errText = await uploadRes.text().catch(() => '');
        throw new Error(
          `Google Drive upload failed (${uploadRes.status}): ${errText.slice(0, 160)}`
        );
      }
      const uploadedFile = (await uploadRes.json().catch(() => ({}))) as {
        id?: string;
        name?: string;
        webViewLink?: string;
      };

      const savedRecord = {
        messageId: msg.id,
        fileId: uploadedFile.id || 'uploaded',
        fileName: uploadedFile.name || targetFileName,
        folderName: resolvedFolder.folderName,
        webViewLink: uploadedFile.webViewLink,
        sha256,
      };
      ctx.savedDriveFiles.push(savedRecord);
      if (extractedRec) {
        extractedRec.driveFileId = savedRecord.fileId;
        extractedRec.driveFileName = savedRecord.fileName;
        if (savedRecord.webViewLink) {
          extractedRec.driveWebViewLink = savedRecord.webViewLink;
        }
      }

      resultsList.push({
        messageId: msg.id,
        attachmentId: att.attachmentId,
        sender: senderParts.displayName,
        senderEmail: senderParts.email,
        emailSubject: msg.subject,
        attachmentFilename: savedRecord.fileName,
        fileType: fileTypeLabel,
        mimeType: att.mimeType,
        folderName: resolvedFolder.folderName,
        folderPath: resolvedFolder.folderPath,
        folderId,
        driveFileId: savedRecord.fileId,
        webViewLink: savedRecord.webViewLink,
        folderResolution: resolvedFolder.folderResolution,
        status: 'uploaded',
        routedAsFallback: decision?.routedAsFallback,
        reason: decision?.reason,
        sha256,
      });

      if (params.ledger) {
        await params.ledger
          .record({
            executionId: ctx.executionId,
            messageId: msg.id,
            attachmentId: att.attachmentId,
            filename: savedRecord.fileName,
            fileType: fileTypeLabel,
            mimeType: att.mimeType,
            sha256,
            sender: senderParts.displayName,
            senderEmail: senderParts.email,
            driveFileId: savedRecord.fileId,
            driveFolderId: folderId,
            folderName: resolvedFolder.folderName,
            folderPath: resolvedFolder.folderPath,
            folderResolution: resolvedFolder.folderResolution,
            webViewLink: savedRecord.webViewLink,
            status: 'uploaded',
          })
          .catch(() => {});
      }

      uploadedCount += 1;
      await ctx.onProgress?.({
        stageKey: 'file_saved',
        label: 'Saving new attachments',
        detail: `Saved ${savedRecord.fileName} → ${resolvedFolder.folderPath}`,
        status: 'completed',
      });
      if (savedRecord.fileId) {
        await ctx.onProgress?.({
          stageKey: 'upload_verified',
          label: 'Verifying successful uploads',
          detail: `Confirmed ${savedRecord.fileName} in ${resolvedFolder.folderPath}`,
          status: 'completed',
        });
      }
    } catch (err) {
      failedCount += 1;
      const errMsg =
        err instanceof Error ? err.message : 'Failed to file email attachment.';
      if (!firstFailureError) firstFailureError = errMsg;

      resultsList.push({
        messageId: msg.id,
        attachmentId: att.attachmentId,
        sender: senderParts.displayName,
        senderEmail: senderParts.email,
        emailSubject: msg.subject,
        attachmentFilename: targetFileName,
        fileType: fileTypeLabel,
        mimeType: att.mimeType,
        folderName: desiredFolderPath.split('/').pop() || desiredFolderPath,
        folderPath: `My Drive / ${desiredFolderPath}`,
        folderResolution: 'reused',
        status: 'failed',
        routedAsFallback: decision?.routedAsFallback,
        reason: decision?.reason,
        errorDetail: errMsg.slice(0, 240),
      });

      if (params.ledger) {
        await params.ledger
          .record({
            executionId: ctx.executionId,
            messageId: msg.id,
            attachmentId: att.attachmentId,
            filename: targetFileName,
            fileType: fileTypeLabel,
            mimeType: att.mimeType,
            sender: senderParts.displayName,
            senderEmail: senderParts.email,
            folderName: desiredFolderPath.split('/').pop() || desiredFolderPath,
            folderPath: `My Drive / ${desiredFolderPath}`,
            status: 'failed',
            errorDetail: errMsg.slice(0, 240),
          })
          .catch(() => {});
      }
    }
  }

  ctx.attachmentFilingResults = resultsList;

  if (failedCount > 0 && uploadedCount === 0 && errPolicy?.fallbackBehavior !== 'skip_failed_item_continue') {
    throw new GoogleExecutorError(
      firstFailureError || `Failed to file ${failedCount} attachment(s) to Drive.`,
      { httpStatus: 502, retryable: true, serviceId: 'drive' }
    );
  }

  if (failedCount > 0 && errPolicy?.fallbackBehavior !== 'skip_failed_item_continue') {
    throw new GoogleExecutorError(
      `Saved ${uploadedCount} attachment(s) safely, while ${failedCount} failed (${firstFailureError}). Retry will resume without duplicating uploaded files.`,
      { httpStatus: 502, retryable: true, serviceId: 'drive' }
    );
  }

  const touchedFolders = Array.from(
    new Set(
      resultsList
        .filter((r) => r.status === 'uploaded')
        .map((r) => r.folderName)
        .filter(Boolean)
    )
  );
  const folderSummaryLabel =
    touchedFolders.length > 1
      ? `${touchedFolders.length} Drive folder(s) (${touchedFolders.slice(0, 3).join(', ')})`
      : `Drive folder "${touchedFolders[0] || defaultFolderName}"`;

  return {
    outcomeStatus: 'succeeded',
    detail: `Saved ${uploadedCount} attachment(s) to ${folderSummaryLabel}${
      skippedDuplicateInvoiceCount > 0
        ? `, skipped ${skippedDuplicateInvoiceCount} duplicate invoice PDF(s)`
        : ''
    }${
      skippedExistingCount > 0
        ? `, ${skippedExistingCount} duplicate skipped (checksum/name match)`
        : ''
    }${
      skippedLedgerCount > 0
        ? `, ${skippedLedgerCount} already processed silently skipped`
        : ''
    }${
      filteredOutCount > 0
        ? `, excluded ${filteredOutCount} non-matching file(s)`
        : ''
    }.`,
    itemsProcessed: uploadedCount,
  };
}

function shouldSkipPdfAiForUnmovableForeignFile(
  file: FetchedDriveItem,
  respectOwnership: boolean
): boolean {
  return (
    respectOwnership &&
    file.ownedByMe === false &&
    file.capabilities?.canMoveItemWithinDrive === false &&
    file.capabilities?.canEdit === false
  );
}

async function mapInBatches<T, R>(
  items: T[],
  batchSize: number,
  fn: (item: T, idx: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    const chunkRes = await Promise.all(
      chunk.map((item, offset) => fn(item, i + offset))
    );
    for (let offset = 0; offset < chunkRes.length; offset += 1) {
      results[i + offset] = chunkRes[offset];
    }
  }
  return results;
}

export interface StepExecutionOutput {
  outcomeStatus: 'succeeded' | 'awaiting_approval' | 'failed';
  detail: string;
  itemsProcessed: number;
}

function getMergedDriveClassificationConfig(
  step: StructuredOrderedAction,
  ctx: WorkflowExecutionContext
) {
  const classifyCfg =
    ctx.spec.orderedActions.find(
      (a) => a.actionType === 'drive_classify_documents'
    )?.config ?? {};
  const organizeCfg =
    ctx.spec.orderedActions.find(
      (a) => a.actionType === 'drive_organize_or_rename_file'
    )?.config ?? {};
  const stepCfg = step.config ?? {};
  const categories =
    stepCfg.categories ?? classifyCfg.categories ?? organizeCfg.categories;
  const classificationFolders =
    stepCfg.classificationFolders ??
    classifyCfg.classificationFolders ??
    organizeCfg.classificationFolders;
  const hasClassification =
    Boolean(categories) ||
    Boolean(classificationFolders) ||
    ctx.spec.orderedActions.some(
      (a) => a.actionType === 'drive_classify_documents'
    );
  const askWhenUncertain =
    stepCfg.askWhenUncertain !== false &&
    classifyCfg.askWhenUncertain !== false;
  const rawThreshold =
    typeof stepCfg.confidenceThreshold === 'number'
      ? stepCfg.confidenceThreshold
      : typeof classifyCfg.confidenceThreshold === 'number'
        ? classifyCfg.confidenceThreshold
        : 0.72;
  const skipDuplicates =
    stepCfg.skipDuplicates !== false && classifyCfg.skipDuplicates !== false;
  const fileTypes = normalizeDriveConfigStringList(
    stepCfg.fileTypes ??
      classifyCfg.fileTypes ??
      ctx.spec.triggerConfig?.fileTypes
  );
  return {
    hasClassification,
    categories,
    classificationFolders,
    askWhenUncertain,
    confidenceThreshold: rawThreshold,
    skipDuplicates,
    fileTypes,
  };
}

async function prepareDrivePlanAndContext(
  step: StructuredOrderedAction,
  ctx: WorkflowExecutionContext,
  requiredScopes: string[]
) {
  const stepCfg = step.config ?? {};
  const rules = parseDriveOrganizationRules(stepCfg.organizationRules);
  const clsMeta = getMergedDriveClassificationConfig(step, ctx);
  const sourceFolder =
    typeof stepCfg.sourceFolder === 'string'
      ? stepCfg.sourceFolder
      : typeof stepCfg.folderName === 'string'
        ? stepCfg.folderName
        : typeof ctx.spec.triggerConfig?.sourceFolder === 'string'
          ? ctx.spec.triggerConfig.sourceFolder
          : typeof ctx.spec.triggerConfig?.folderName === 'string'
            ? ctx.spec.triggerConfig.folderName
            : undefined;

  let folderNamesById: Record<string, string> = {};
  let sharedDriveNamesById: Record<string, string> = {};
  if (ctx.driveFiles.length === 0 && !ctx.driveTriggerScanned) {
    const searchRes = await fetchRecentDriveFiles(ctx.uid, {
      folderName: sourceFolder,
      fileTypes: clsMeta.fileTypes,
      includeSharedDrives: stepCfg.includeSharedDrives !== false,
      maxFiles: resolvePositiveIntConfig(stepCfg.maxFiles, 100, 1, 500),
      requiredScopes,
    });
    ctx.driveFiles = searchRes.files;
    ctx.driveSharedDrivesCount = searchRes.sharedDrivesCount;
    folderNamesById = searchRes.resolvedFolderIds;
    sharedDriveNamesById = searchRes.sharedDriveNamesById;
  }

  ctx.driveReport.searchedCount = Math.max(
    ctx.driveReport.searchedCount,
    ctx.driveFiles.length
  );
  ctx.driveReport.sharedDrivesChecked = Math.max(
    ctx.driveReport.sharedDrivesChecked,
    ctx.driveSharedDrivesCount
  );
  ctx.driveReport.fileTypesIdentified = summarizeDriveFileTypes(ctx.driveFiles);

  const apiFetch = makeDriveApiFetcher(ctx.uid, requiredScopes);
  const respectOwnership = stepCfg.respectOwnership !== false;
  const needsContentRead =
    clsMeta.hasClassification ||
    rules.some((r) => r.contentKeywords && r.contentKeywords.length > 0) ||
    stepCfg.suggestMeaningfulNames === true;

  if (needsContentRead) {
    let readCount = 0;
    let updatedFiles: FetchedDriveItem[];
    try {
      updatedFiles = await mapInBatches(ctx.driveFiles, 4, async (f, idx) => {
        if (f.contentPreview === undefined && !f.contentReadNote && idx < 20) {
          const skipPdfAi = shouldSkipPdfAiForUnmovableForeignFile(
            f,
            respectOwnership
          );
          const enriched = await readDriveFileMetadataAndContent(apiFetch, f, {
            enablePdfAiExtraction: idx < 15 && !skipPdfAi,
            propagateAiErrors: clsMeta.hasClassification,
          });
          if (enriched.contentReadable) readCount += 1;
          return enriched;
        }
        if (f.contentReadable) readCount += 1;
        return f;
      });
    } catch (err) {
      throw toGeminiExecutorError(err);
    }
    ctx.driveFiles = updatedFiles;
    ctx.driveReport.contentReadCount = Math.max(
      ctx.driveReport.contentReadCount,
      readCount
    );
  }

  if (clsMeta.hasClassification && ctx.driveClassifications.length === 0) {
    try {
      ctx.driveClassifications = await classifyDriveDocumentsWithGemini(
        ctx.driveFiles,
        {
          categories: clsMeta.categories,
          classificationFolders: clsMeta.classificationFolders,
          askWhenUncertain: clsMeta.askWhenUncertain,
          confidenceThreshold: clsMeta.confidenceThreshold,
          maxFiles: resolvePositiveIntConfig(stepCfg.maxFiles, 25, 1, 50),
        }
      );
    } catch (err) {
      throw toGeminiExecutorError(err);
    }
  }

  if (clsMeta.skipDuplicates && ctx.driveDuplicateGroups.length === 0) {
    const groups = detectDriveDuplicates(ctx.driveFiles, 'all');
    ctx.driveDuplicateGroups = groups;
    ctx.driveReport.duplicateGroups = groups;
  }

  if (
    stepCfg.suggestMeaningfulNames === true &&
    ctx.driveSuggestions.length === 0
  ) {
    ctx.driveSuggestions = await suggestMeaningfulDriveFilenames(
      ctx.driveFiles,
      {
        namingPattern:
          typeof stepCfg.namingPattern === 'string'
            ? stepCfg.namingPattern
            : undefined,
        maxSuggestions: 20,
      }
    );
    ctx.driveReport.suggestedNamesCount = ctx.driveSuggestions.length;
  }

  const defaultTargetFolder =
    typeof stepCfg.targetFolder === 'string' &&
    !isPlaceholderTargetValue(stepCfg.targetFolder)
      ? stepCfg.targetFolder.trim()
      : undefined;
  const namingPattern =
    typeof stepCfg.namingPattern === 'string' && stepCfg.namingPattern.trim()
      ? stepCfg.namingPattern.trim()
      : undefined;

  const { folderMapping } = parseClassificationFolderMapping(
    clsMeta.categories,
    clsMeta.classificationFolders
  );

  const initialPlanned = planDriveOperations({
    files: ctx.driveFiles,
    rules,
    defaultTargetFolder,
    namingPattern,
    suggestions: ctx.driveSuggestions,
    classifications: ctx.driveClassifications,
    duplicateGroups: ctx.driveDuplicateGroups,
    userDecisions: ctx.driveUserDecisions,
    folderMapping: clsMeta.hasClassification ? folderMapping : undefined,
    askWhenUncertain: clsMeta.askWhenUncertain,
    skipDuplicates: clsMeta.skipDuplicates,
    folderNamesById,
    sharedDriveNamesById,
    respectOwnership: stepCfg.respectOwnership !== false,
  });

  const preflight = await preflightDestinationFoldersAndDuplicates(apiFetch, {
    files: ctx.driveFiles,
    plannedOperations: initialPlanned,
    classifications: ctx.driveClassifications,
    includeSharedDrives: stepCfg.includeSharedDrives !== false,
    requiredReadScopes: requiredScopes,
  });

  ctx.drivePlannedOperations = preflight.plannedOperations;
  ctx.driveClassifications = preflight.classifications;
  ctx.driveReport.plannedOperations = preflight.plannedOperations;
  ctx.driveReport.classifications = preflight.classifications;
  ctx.driveReport.classifiedCount = preflight.classifications.length;
  ctx.driveReport.uncertainCount = preflight.plannedOperations.filter(
    (o) => o.actionKind === 'needs_clarification'
  ).length;
  ctx.driveReport.duplicateSkippedCount = preflight.plannedOperations.filter(
    (o) => o.actionKind === 'skip_duplicate'
  ).length;
  ctx.driveReport.skippedPermissionCount = preflight.plannedOperations.filter(
    (o) => o.actionKind === 'skip_permission'
  ).length;
  ctx.driveReport.permissionErrors = preflight.plannedOperations
    .filter((o) => o.actionKind === 'skip_permission')
    .map((p) => `${p.currentName}: ${p.skipReason || 'Permission restricted'}`)
    .slice(0, 12);

  return preflight.plannedOperations;
}

export type GmailRemoteCheckFetcher = (req: {
  url: string;
  requiredScopes?: string[];
}) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Verifies against Gmail's live API (thread metadata + Sent search) whether a reply or
 * outbound email with the given FlowPilot idempotency key was already transmitted before
 * retrying an interrupted or timed-out step.
 */
export async function verifyGmailReplyOrSendAlreadySentRemote(params: {
  apiFetch: GmailRemoteCheckFetcher;
  grantedScopes?: string[];
  idempotencyHeaderValue: string;
  bodyMarker?: string;
  threadId?: string;
  toAddress?: string;
  targetMessageIdHeader?: string;
}): Promise<{ id: string; source: 'thread_metadata' | 'sent_search' } | null> {
  const hasReadonly =
    !params.grantedScopes ||
    params.grantedScopes.includes('https://www.googleapis.com/auth/gmail.readonly');
  if (!hasReadonly) {
    return null;
  }

  const requiredScopes = ['https://www.googleapis.com/auth/gmail.readonly'];
  const expectedKey = params.idempotencyHeaderValue.trim().toLowerCase();
  const expectedInReplyTo = params.targetMessageIdHeader?.trim().toLowerCase();

  try {
    // 1. Direct thread inspection is faster and works even without [FP-Key] in body
    if (params.threadId) {
      const threadUrl = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(
        params.threadId
      )}?format=metadata&metadataHeaders=X-FlowPilot-Idempotency&metadataHeaders=In-Reply-To`;
      const threadRes = await params.apiFetch({
        url: threadUrl,
        requiredScopes,
      });
      if (threadRes.ok) {
        const threadJson = (await threadRes.json().catch(() => ({}))) as {
          messages?: Array<{
            id?: string;
            labelIds?: string[];
            snippet?: string;
            payload?: { headers?: Array<{ name?: string; value?: string }> };
          }>;
        };
        for (const msg of threadJson.messages ?? []) {
          const isSent = Array.isArray(msg.labelIds) && msg.labelIds.includes('SENT');
          if (!isSent) continue;
          const headers = msg.payload?.headers ?? [];
          const idemHeader = headers
            .find((h) => h.name?.toLowerCase() === 'x-flowpilot-idempotency')
            ?.value?.trim()
            .toLowerCase();
          const inReplyTo = headers
            .find((h) => h.name?.toLowerCase() === 'in-reply-to')
            ?.value?.trim()
            .toLowerCase();

          if (expectedKey && idemHeader === expectedKey && msg.id) {
            return { id: msg.id, source: 'thread_metadata' };
          }
          if (
            params.bodyMarker &&
            msg.snippet &&
            msg.snippet.includes(params.bodyMarker) &&
            msg.id
          ) {
            return { id: msg.id, source: 'thread_metadata' };
          }
          if (expectedInReplyTo && inReplyTo && inReplyTo === expectedInReplyTo && msg.id) {
            return { id: msg.id, source: 'thread_metadata' };
          }
        }
      }
    }

    // 2. Fallback: query Sent messages matching either body marker or recipient + check X-FlowPilot-Idempotency
    const qParts: string[] = [];
    if (params.bodyMarker) {
      qParts.push(`"${params.bodyMarker}"`);
    } else if (params.toAddress && params.toAddress.includes('@')) {
      qParts.push(`in:sent to:${params.toAddress}`);
    } else {
      return null;
    }

    const listRes = await params.apiFetch({
      url: `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=10&q=${encodeURIComponent(
        qParts.join(' ')
      )}`,
      requiredScopes,
    });
    if (!listRes.ok) return null;
    const listJson = (await listRes.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
    };
    const candidates = (listJson.messages ?? []).slice(0, 10);
    if (candidates.length === 0) return null;

    if (params.bodyMarker && candidates[0]?.id) {
      return { id: candidates[0].id, source: 'sent_search' };
    }

    for (const candidate of candidates) {
      if (!candidate.id) continue;
      const msgRes = await params.apiFetch({
        url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
          candidate.id
        )}?format=metadata&metadataHeaders=X-FlowPilot-Idempotency`,
        requiredScopes,
      });
      if (!msgRes.ok) continue;
      const msgJson = (await msgRes.json().catch(() => ({}))) as {
        id?: string;
        payload?: { headers?: Array<{ name?: string; value?: string }> };
      };
      const idemHeader = (msgJson.payload?.headers ?? [])
        .find((h) => h.name?.toLowerCase() === 'x-flowpilot-idempotency')
        ?.value?.trim()
        .toLowerCase();
      if (expectedKey && idemHeader === expectedKey) {
        return { id: msgJson.id || candidate.id, source: 'sent_search' };
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Executes a single authoritative action step from the workflow spec against
 * real Google Workspace REST APIs, respecting human-approval gates and
 * duplicate prevention checks.
 */
export async function executeAuthoritativeActionStep(
  step: StructuredOrderedAction,
  ctx: WorkflowExecutionContext,
  idempotencyKey: string
): Promise<StepExecutionOutput> {
  const requiredScopes = getRequiredScopesForAction(step);

  // Special pre-approval preview & empty-plan short-circuit for Drive move/rename operations
  if (step.actionType === 'drive_organize_or_rename_file') {
    const planned = await prepareDrivePlanAndContext(step, ctx, requiredScopes);
    const actionable = planned.filter(
      (op) =>
        op.actionKind === 'move' ||
        op.actionKind === 'rename' ||
        op.actionKind === 'move_and_rename'
    );
    const needsClarification = planned.filter(
      (op) => op.actionKind === 'needs_clarification'
    );
    const duplicateSkipped = planned.filter(
      (op) => op.actionKind === 'skip_duplicate'
    );
    const permissionSkipped = planned.filter(
      (op) => op.actionKind === 'skip_permission'
    );

    ctx.driveReport.duplicateSkippedCount = duplicateSkipped.length;
    ctx.driveReport.skippedPermissionCount = permissionSkipped.length;
    ctx.driveReport.uncertainCount = needsClarification.length;

    if (actionable.length === 0 && needsClarification.length === 0) {
      const userSkippedOps = planned.filter(
        (o) => o.actionKind === 'noop' && o.userDecision === 'skip'
      );
      if (userSkippedOps.length > 0 && ctx.workflowId) {
        const filesById = new Map(ctx.driveFiles.map((f) => [f.id, f]));
        await recordDriveFilesHandled({
          db: getAdminFirestore(),
          uid: ctx.uid,
          workflowId: ctx.workflowId,
          executionId: ctx.executionId,
          files: userSkippedOps.map((op) => ({
            fileId: op.fileId,
            fileName: op.currentName,
            modifiedTime: filesById.get(op.fileId)?.modifiedTime,
            outcome: 'user_skipped',
          })),
        }).catch(() => undefined);
      }
      ctx.driveReport.permissionErrors = permissionSkipped
        .map((p) => `${p.currentName}: ${p.skipReason || 'Permission restricted'}`)
        .slice(0, 10);
      const narrative = buildDriveCompletionNarrative({
        report: ctx.driveReport,
        appliedOperations: [],
        status: 'succeeded',
      });
      ctx.driveReport.completionSummary = narrative;
      return {
        outcomeStatus: 'succeeded',
        detail: narrative,
        itemsProcessed: 0,
      };
    }

    const previewBeforeApply = step.config?.previewBeforeApply !== false;
    const isTaskApproved =
      ctx.approvedTaskActionKeys.has(`${step.actionType}:${step.stepNumber}`) ||
      ctx.approvedTaskActionKeys.has(step.actionType);

    if (
      (previewBeforeApply && !isTaskApproved) ||
      (actionable.length === 0 && needsClarification.length > 0)
    ) {
      const targetFolders = Array.from(
        new Set(
          actionable
            .map((a) => a.targetFolderName)
            .filter((n): n is string => Boolean(n))
        )
      );
      const targetResource =
        targetFolders.length > 0
          ? targetFolders.slice(0, 3).join(', ')
          : needsClarification.length > 0
            ? 'Uncertain PDF classification'
            : `${actionable.length} Drive file(s)`;
      const samplePreview = actionable
        .slice(0, 2)
        .map((op) =>
          op.proposedName !== op.currentName
            ? `"${op.currentName}" → "${op.proposedName}"`
            : `"${op.currentName}" → ${op.targetFolderName}`
        )
        .join('; ');

      const summaryParts: string[] = [];
      if (actionable.length > 0) {
        summaryParts.push(
          `${actionable.length} proposed move/rename operation(s): ${samplePreview}${
            actionable.length > 2 ? '…' : ''
          }`
        );
      }
      if (needsClarification.length > 0) {
        summaryParts.push(
          `${needsClarification.length} uncertain file(s) needing your folder selection`
        );
      }
      if (duplicateSkipped.length > 0) {
        summaryParts.push(`${duplicateSkipped.length} duplicate(s) skipped`);
      }
      if (permissionSkipped.length > 0) {
        summaryParts.push(`${permissionSkipped.length} skipped for permissions`);
      }

      const approvalSummary = `Preview ready: ${summaryParts.join('; ')}. Review and approve to apply.`;
      ctx.driveReport.completionSummary = buildDriveCompletionNarrative({
        report: ctx.driveReport,
        status: 'awaiting_approval',
      });

      const task = await createPendingApprovalTaskIfMissing({
        ctx,
        step,
        category: 'overwrite_files',
        targetResource,
        summary: approvalSummary,
      });
      return {
        outcomeStatus: 'awaiting_approval',
        detail: task.createdNew
          ? `Prepared itemized preview (${actionable.length} ready, ${needsClarification.length} uncertain) and created Approval Task (${task.taskId}).`
          : `Waiting for user confirmation on Drive preview Approval Task (${task.taskId}).`,
        itemsProcessed: 0,
      };
    }
  } else if (
    (step.actionType === 'sheets_update_cells' ||
      step.actionType === 'sheets_clean_or_deduplicate' ||
      step.actionType === 'sheets_generate_calculations') &&
    step.config.previewBeforeApply !== false &&
    step.config.dryRun !== true
  ) {
    const isTaskApproved =
      ctx.approvedTaskActionKeys.has(`${step.actionType}:${step.stepNumber}`) ||
      ctx.approvedTaskActionKeys.has(step.actionType);

    if (!isTaskApproved) {
      const apiFetch = makeSheetsApiFetcher(ctx.uid, [
        'https://www.googleapis.com/auth/spreadsheets.readonly',
      ]);
      const resolvedId =
        typeof step.config.spreadsheetId === 'string' &&
        step.config.spreadsheetId.trim()
          ? extractSpreadsheetIdFromInput(step.config.spreadsheetId)
          : (
              await resolveOrCreateSpreadsheet(
                ctx.uid,
                typeof step.config.spreadsheetName === 'string' &&
                  !isPlaceholderTargetValue(step.config.spreadsheetName)
                  ? step.config.spreadsheetName
                  : ctx.spec.destinationResources.find(
                      (d) => d.serviceId === 'sheets'
                    )?.targetName || 'FlowPilot Automation Tracker',
                false,
                typeof step.config.sheetTab === 'string'
                  ? step.config.sheetTab
                  : undefined
              )
            ).spreadsheetId;

      const sheetTab =
        typeof step.config.sheetTab === 'string' && step.config.sheetTab.trim()
          ? step.config.sheetTab.trim()
          : undefined;
      const maxRows =
        typeof step.config.maxRows === 'number' && step.config.maxRows > 0
          ? Math.min(2500, step.config.maxRows)
          : 1000;

      const { metadata, matrix } = await readWorksheetDataPaginated(apiFetch, {
        spreadsheetId: resolvedId,
        sheetTab,
        maxRows,
      });

      ctx.sheetsData = {
        spreadsheetId: metadata.spreadsheetId,
        spreadsheetName: metadata.title,
        sheetTab: matrix.sheetTab,
        rows: [matrix.headers, ...matrix.rows],
      };

      const plannedPreview = buildWorkflowSheetsPreviewPlan({
        step,
        metadata,
        matrix,
      });

      if (plannedPreview.cellChanges.length > 0 || plannedPreview.readyChangeCount > 0) {
        ctx.sheetsPreview = plannedPreview;
        if (plannedPreview.readyChangeCount > 0) {
          const task = await createPendingApprovalTaskIfMissing({
            ctx,
            step,
            category: 'modify_sensitive_records',
            targetResource: `${metadata.title} (${matrix.sheetTab})`,
            summary: `${plannedPreview.summary} (${plannedPreview.skippedFormulaCount} formulas & ${plannedPreview.skippedProtectedCount} protected cells preserved).`,
          });
          return {
            outcomeStatus: 'awaiting_approval',
            detail: task.createdNew
              ? `Prepared Sheets diff preview (${plannedPreview.readyChangeCount} safe change(s), ${plannedPreview.skippedFormulaCount} formula(s) preserved) and created Approval Task (${task.taskId}).`
              : `Waiting for user confirmation on Sheets preview Approval Task (${task.taskId}).`,
            itemsProcessed: 0,
          };
        }
      }
    }
  } else if (
    step.actionType === 'calendar_create_event_proposal' ||
    step.actionType === 'calendar_update_event' ||
    step.actionType === 'calendar_cancel_event' ||
    step.actionType === 'calendar_set_reminders'
  ) {
    // Strictly require execution-time confirmation before creating, modifying, cancelling events, or updating reminders.
    const isTaskApproved =
      ctx.approvedTaskActionKeys.has(`${step.actionType}:${step.stepNumber}`) ||
      ctx.approvedTaskActionKeys.has(step.actionType);

    const opKindMap: Record<string, CalendarActionOperationKind> = {
      calendar_create_event_proposal: 'create_event',
      calendar_update_event: 'update_event',
      calendar_cancel_event: 'cancel_event',
      calendar_set_reminders: 'set_reminders',
    };
    const operationKind = opKindMap[step.actionType] ?? 'create_event';

    const existingCreateOp = ctx.calendarPreview?.operations.find(
      (o) => o.kind === 'create'
    );
    const existingDecision = existingCreateOp
      ? ctx.calendarUserDecisions?.[existingCreateOp.opId]
      : undefined;
    const stillNeedsSchedulingClarificationOrConfirmation = Boolean(
      step.actionType === 'calendar_create_event_proposal' &&
        ctx.calendarPreview &&
        (ctx.calendarPreview.clarificationNeeded ||
          (existingCreateOp?.requiresTimeConfirmation &&
            !ctx.calendarPreview.eventConfirmed &&
            !existingDecision?.chosenSlotId &&
            !existingDecision?.confirmed))
    );

    if (!isTaskApproved || stillNeedsSchedulingClarificationOrConfirmation) {
      const calState = await prepareCalendarContextWithApi({
        ctx,
        stepConfig: step.config,
        requiredScopes: resolveMinimumScopesForService('calendar', [
          'calendar_read',
        ]).scopes,
        includeFreeBusy: true,
      });
      ctx.calendarEvents = calState.events;

      const preview = await buildCalendarPreviewPlan({
        ctx,
        stepConfig: step.config ?? {},
        operationKind,
        prefs: calState.prefs,
        events: calState.events,
        busyBlocks: calState.busyBlocks,
        nowMs: calState.nowMs,
        priorPreview: ctx.calendarPreview,
      });
      ctx.calendarPreview = preview;
      ctx.detectedConflicts = preview.conflicts.map((c) => ({
        eventA: c.eventA.summary,
        eventB: c.eventB?.summary || '',
        overlapWindow: c.summary,
      }));

      if (preview.operations.length > 0) {
        const targetResource = `${calState.prefs.calendarName} (${calState.prefs.timeZone})`;
        const task = await createPendingApprovalTaskIfMissing({
          ctx,
          step,
          category: 'modify_sensitive_records',
          targetResource,
          summary: preview.summary,
        });
        if (task.createdNew) {
          await createFlowPilotNotification({
            uid: ctx.uid,
            workflowId: ctx.workflowId,
            workflowName: ctx.workflowName,
            executionId: ctx.executionId,
            kind: 'calendar_approval_needed',
            title: preview.clarificationNeeded
              ? `Date clarification needed: ${ctx.workflowName}`
              : `Calendar confirmation needed: ${ctx.workflowName}`,
            message: preview.summary,
            destinationSummary: targetResource,
          }).catch(() => undefined);
        }
        return {
          outcomeStatus: 'awaiting_approval',
          detail: preview.clarificationNeeded
            ? `Paused for date clarification in "${calState.prefs.timeZone}" before proposing slots or creating an event (Approval Task ${task.taskId}).`
            : task.createdNew
              ? `Checked availability in ${calState.prefs.timeZone} and prepared ${preview.operations.length} Calendar change(s) for confirmation (Approval Task ${task.taskId}).`
              : `Waiting for user confirmation on Calendar Approval Task (${task.taskId}).`,
          itemsProcessed: 0,
        };
      }
    }
  } else if (actionCreatesApprovalTask(step, ctx.spec.instructionSummary)) {
    const categories = getSensitiveCategoriesForAction(
      step,
      ctx.spec.instructionSummary
    );
    const primaryCategory = categories[0] ?? 'modify_sensitive_records';
    const isTaskApproved =
      ctx.approvedTaskActionKeys.has(`${step.actionType}:${step.stepNumber}`) ||
      ctx.approvedTaskActionKeys.has(step.actionType) ||
      (primaryCategory !== 'delete_files' &&
        primaryCategory !== 'send_emails' &&
        ctx.approvedSensitiveCategories.has(primaryCategory) &&
        step.actionType !== 'sheets_clean_or_deduplicate');

    if (!isTaskApproved) {
      const targetResource = resolveTargetResourceLabel(step, ctx);
      const approvalSummary =
        step.actionType === 'gmail_send_email'
          ? `Approval required to SEND email (${targetResource}) before any message leaves your Gmail account (Execution ${ctx.executionId.slice(0, 8)}).`
          : `Approval required before running "${step.label}" on ${targetResource} (Execution ${ctx.executionId.slice(0, 8)}).`;

      const task = await createPendingApprovalTaskIfMissing({
        ctx,
        step,
        category: primaryCategory,
        targetResource,
        summary: approvalSummary,
      });
      return {
        outcomeStatus: 'awaiting_approval',
        detail: task.createdNew
          ? `Created explicit approval task (${task.taskId}) for "${step.label}" targeting ${targetResource} instead of executing silently.`
          : `Waiting for user approval on existing task (${task.taskId}) for "${step.label}".`,
        itemsProcessed: 0,
      };
    }
  }

  switch (step.actionType) {
    case 'gmail_search_messages': {
      const stepSignature = JSON.stringify(
        buildEffectiveGmailFilterConfig(ctx, step.config ?? {})
      );
      let matched =
        ctx.gmailScanAttempted && ctx.gmailScanConfigSignature === stepSignature
          ? ctx.gmailMessages
          : await fetchRecentGmailMessages(ctx.uid, ctx, step.config ?? {});
      const isCalendarSchedulingFlow = ctx.spec.orderedActions.some(
        (a) =>
          a.actionType === 'calendar_suggest_slots' ||
          a.actionType === 'calendar_create_event_proposal' ||
          a.actionType === 'calendar_check_availability'
      );
      if (isCalendarSchedulingFlow && matched.length > 1) {
        const bestEmail = pickBestMeetingRequestEmail(matched);
        if (bestEmail) {
          matched = [
            bestEmail,
            ...matched.filter((m) => m.id !== bestEmail.id),
          ];
        }
      }
      ctx.gmailMessages = matched;
      ctx.summaryNotes.push(
        `Gmail search matched ${matched.length} email(s)${
          matched.length > 0
            ? `: ${matched
                .slice(0, 3)
                .map((m) => `"${m.subject}"`)
                .join(', ')}`
            : ''
        }.`
      );
      return {
        outcomeStatus: 'succeeded',
        detail: `Searched Gmail with configured criteria and matched ${matched.length} email(s).`,
        itemsProcessed: matched.length,
      };
    }

    case 'gmail_classify_and_label': {
      const messages =
        ctx.gmailMessages.length > 0
          ? ctx.gmailMessages
          : await fetchRecentGmailMessages(ctx.uid, ctx, step.config ?? {});
      ctx.gmailMessages = messages;

      const customCategories =
        typeof step.config.categories === 'string' && step.config.categories.trim()
          ? step.config.categories
              .split(/[,|]+/)
              .map((c) => c.trim())
              .filter(Boolean)
          : undefined;
      const priorityCriteria =
        typeof step.config.priorityRules === 'string' &&
        step.config.priorityRules.trim()
          ? step.config.priorityRules.trim()
          : undefined;

      let analyzed;
      try {
        analyzed = await analyzeGmailImportanceAndCategory({
          messages,
          priorityCriteria,
          customCategories,
        });
      } catch (err) {
        throw toGeminiExecutorError(err);
      }

      const importantOnly =
        isTruthyConfigFlag(step.config.importantOnly) ||
        isTruthyConfigFlag(ctx.spec.triggerConfig?.importantOnly);

      const filtered = importantOnly
        ? analyzed.filter((a) => a.isImportant)
        : analyzed;

      ctx.classifications = filtered.map((item) => {
        const msg = messages.find((m) => m.id === item.messageId);
        return {
          messageId: item.messageId,
          subject: msg?.subject || '(No subject)',
          category: item.category,
          priority: item.priority,
          isImportant: item.isImportant,
          reason: item.reason,
        };
      });

      for (const rec of ctx.extractedRecords) {
        const cls = ctx.classifications.find((c) => c.messageId === rec.messageId);
        if (cls?.category && !rec.category) {
          rec.category = cls.category;
        }
      }

      const categoryCounts = new Map<string, number>();
      for (const item of ctx.classifications) {
        const cat = item.category || 'Uncategorized';
        categoryCounts.set(cat, (categoryCounts.get(cat) ?? 0) + 1);
      }
      const categoryBreakdown = Array.from(categoryCounts.entries())
        .map(([cat, count]) => `${count} ${cat}`)
        .join(', ');

      const importantCount = ctx.classifications.filter(
        (c) => c.isImportant
      ).length;
      if (ctx.classifications.length > 0) {
        ctx.summaryNotes.push(
          `Categorised ${ctx.classifications.length} email(s) (${categoryBreakdown || `${importantCount} important`}): ${ctx.classifications
            .slice(0, 4)
            .map((c) => `${c.subject} -> ${c.category}`)
            .join('; ')}`
        );
      }

      return {
        outcomeStatus: 'succeeded',
        detail: `Classified ${ctx.classifications.length} Gmail message(s)${
          categoryBreakdown ? ` (${categoryBreakdown})` : ''
        } without destructive mailbox edits.`,
        itemsProcessed: ctx.classifications.length,
      };
    }

    case 'gmail_extract_fields': {
      const messages =
        ctx.gmailMessages.length > 0
          ? ctx.gmailMessages
          : await fetchRecentGmailMessages(ctx.uid, ctx, step.config ?? {});
      ctx.gmailMessages = messages;

      const fieldsToExtract =
        typeof step.config.fieldsToExtract === 'string' &&
        step.config.fieldsToExtract.trim()
          ? step.config.fieldsToExtract
              .split(/[,|]+/)
              .map((f) => f.trim())
              .filter(Boolean)
          : undefined;

      const invoiceOnly =
        isTruthyConfigFlag(step.config.invoiceOnly) ||
        isTruthyConfigFlag(ctx.spec.triggerConfig?.invoiceOnly) ||
        /\b(invoice|invoices|receipt|billing)\b/i.test(
          `${ctx.workflowName} ${ctx.spec.instructionSummary}`
        );

      const detectPdfs = step.config.detectPdfAttachments !== false;
      const skipDuplicates = step.config.skipDuplicates !== false;
      const requireApprovalWhenUnclear =
        step.config.requireApprovalWhenUnclear !== false;

      // Download PDF & spreadsheet/CSV attachments so Gemini reads actual document contents (and compute SHA-256)
      const pdfPayloadsByMessageId = new Map<string, PdfAttachmentPayload[]>();
      const textPayloadsByMessageId = new Map<string, TextAttachmentPayload[]>();
      let totalPdfsDownloaded = 0;
      let totalTextAttsDownloaded = 0;
      if (detectPdfs) {
        for (const msg of messages.slice(0, 12)) {
          const docAtts = msg.attachments.filter((att) => {
            const lowerName = att.filename.toLowerCase();
            const lowerMime = att.mimeType.toLowerCase();
            return (
              lowerName.endsWith('.pdf') ||
              lowerMime.includes('pdf') ||
              lowerName.endsWith('.csv') ||
              lowerName.endsWith('.tsv') ||
              lowerName.endsWith('.xlsx') ||
              lowerName.endsWith('.txt') ||
              lowerMime.includes('csv') ||
              lowerMime.includes('spreadsheet') ||
              lowerMime.includes('excel')
            );
          });
          for (const att of docAtts.slice(0, 3)) {
            if (att.size > 4_500_000) continue;
            const lowerName = att.filename.toLowerCase();
            const lowerMime = att.mimeType.toLowerCase();
            const isPdf = lowerName.endsWith('.pdf') || lowerMime.includes('pdf');
            if (isPdf && totalPdfsDownloaded >= 8) continue;
            if (!isPdf && totalTextAttsDownloaded >= 8) continue;

            try {
              const attRes = await googleApiFetch({
                uid: ctx.uid,
                serviceId: 'gmail',
                url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
                  msg.id
                )}/attachments/${encodeURIComponent(att.attachmentId)}`,
                requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
              });
              const attJson = (await attRes.json().catch(() => ({}))) as {
                data?: string;
              };
              if (!attJson.data) continue;
              const fileBuffer = Buffer.from(attJson.data, 'base64url');
              if (fileBuffer.byteLength === 0 || fileBuffer.byteLength > 4_500_000) {
                continue;
              }
              const sha256 = crypto
                .createHash('sha256')
                .update(fileBuffer)
                .digest('hex');
              att.sha256 = sha256;

              if (isPdf) {
                const existingList = pdfPayloadsByMessageId.get(msg.id) ?? [];
                existingList.push({
                  attachmentId: att.attachmentId,
                  filename: att.filename,
                  mimeType: att.mimeType || 'application/pdf',
                  base64Data: fileBuffer.toString('base64'),
                  sha256,
                });
                pdfPayloadsByMessageId.set(msg.id, existingList);
                totalPdfsDownloaded += 1;
              } else {
                const extractedText = extractSpreadsheetOrCsvAttachmentText(
                  att.filename,
                  fileBuffer
                );
                if (extractedText.trim()) {
                  const existingTextList = textPayloadsByMessageId.get(msg.id) ?? [];
                  existingTextList.push({
                    attachmentId: att.attachmentId,
                    filename: att.filename,
                    mimeType: att.mimeType || 'text/csv',
                    textContent: extractedText,
                    sha256,
                  });
                  textPayloadsByMessageId.set(msg.id, existingTextList);
                  totalTextAttsDownloaded += 1;
                }
              }
            } catch (attErr) {
              safeLogWarn(
                'google_executor',
                `Could not download Gmail attachment for message ${msg.id}`,
                attErr
              );
            }
          }
        }
      }

      const hasExtractionFailureGuard = Boolean(
        ctx.spec.conditionLogic?.rules?.some(
          (r) => r.enabled && r.clauses.some((c) => c.field === 'extraction_failed')
        )
      );

      let rawRecords: Record<string, string>[] = [];
      let extractionThrownReason: string | undefined;
      try {
        rawRecords = await extractStructuredGmailInfo({
          messages,
          fieldsToExtract,
          invoiceOnly,
          pdfPayloadsByMessageId,
          textPayloadsByMessageId,
        });
      } catch (err) {
        const mapped = toGeminiExecutorError(err);
        if (hasExtractionFailureGuard && !mapped.retryable && mapped.httpStatus !== 401 && mapped.httpStatus !== 403) {
          extractionThrownReason = mapped.message;
        } else {
          throw mapped;
        }
      }

      if (
        hasExtractionFailureGuard &&
        (extractionThrownReason ||
          (messages.length > 0 &&
            (totalPdfsDownloaded > 0 || totalTextAttsDownloaded > 0 || invoiceOnly) &&
            rawRecords.length === 0))
      ) {
        ctx.extractedRecords = [];
        ctx.extractionFailed = true;
        ctx.extractionFailureReason =
          extractionThrownReason ||
          'Structured extraction could not recover fields from the matched email or attachment.';
        return {
          outcomeStatus: 'succeeded',
          detail: `Extraction failed (${ctx.extractionFailureReason}) — triggering conditional guard.`,
          itemsProcessed: 0,
        };
      }

      // Optionally load target spreadsheet index once for duplicate checking during extraction
      const sheetsStep = ctx.spec.orderedActions.find(
        (a) => a.actionType === 'sheets_append_row'
      );
      let sheetDupIndex: ReturnType<typeof buildSheetDuplicateIndex> | null = null;
      const sheetNameHint =
        (typeof sheetsStep?.config?.spreadsheetName === 'string' &&
        !isPlaceholderTargetValue(sheetsStep.config.spreadsheetName)
          ? sheetsStep.config.spreadsheetName
          : ctx.spec.destinationResources.find((d) => d.serviceId === 'sheets')
              ?.targetName) || undefined;
      const dupCheckMode = sheetsStep?.config?.duplicateCheckBy;

      if (skipDuplicates && sheetsStep && (sheetNameHint || sheetsStep.config?.spreadsheetId) && invoiceOnly) {
        const existingSheet = await resolveSpreadsheetForWorkflowStep(
          ctx,
          sheetsStep,
          false,
          ['https://www.googleapis.com/auth/spreadsheets.readonly']
        ).catch(() => null);
        if (existingSheet) {
          const rangeRes = await googleApiFetch({
            uid: ctx.uid,
            serviceId: 'sheets',
            url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
              existingSheet.spreadsheetId
            )}/values/${encodeURIComponent(`${existingSheet.sheetTab}!A1:Z300`)}`,
          }).catch(() => null);
          if (rangeRes) {
            const rangeJson = (await rangeRes.json().catch(() => ({}))) as {
              values?: string[][];
            };
            const rows = Array.isArray(rangeJson.values) ? rangeJson.values : [];
            ctx.sheetsData = {
              spreadsheetId: existingSheet.spreadsheetId,
              spreadsheetName: existingSheet.title,
              sheetTab: existingSheet.sheetTab,
              rows,
            };
            sheetDupIndex = buildSheetDuplicateIndex(rows);
          }
        }
      }

      const validatedRecords: Record<string, string>[] = [];
      const unclearRecords: Record<string, string>[] = [];

      for (const rec of rawRecords) {
        const validation = validateExtractedInvoice(rec, {
          requiredFields: step.config.requiredFields ?? step.config.fieldsToExtract,
          invoiceOnly,
        });

        if (invoiceOnly && validation.validationStatus === 'non_invoice') {
          continue;
        }

        const norm = validation.normalizedRecord;
        const msgClassification = ctx.classifications.find(
          (c) => c.messageId === norm.messageId
        );
        if (msgClassification?.category && !norm.category) {
          norm.category = msgClassification.category;
        }
        const fps = computeInvoiceFingerprints(norm, norm.attachmentSha256);
        norm.dedupeKey = fps.dedupeKey;
        norm.candidateIds = fps.candidateIds.join(',');

        if (skipDuplicates && invoiceOnly) {
          const ledgerMatch = await checkProcessedInvoicesLedger(
            ctx.uid,
            fps.candidateIds
          );
          const rowKey = `${ctx.workflowId}:${norm.messageId || ctx.executionId}`;
          const sheetMatch = sheetDupIndex
            ? isInvoiceRowInSheet(norm, fps.dedupeKey, rowKey, sheetDupIndex, dupCheckMode)
            : { isDuplicate: false };

          if (ledgerMatch.matched || sheetMatch.isDuplicate) {
            const reason =
              sheetMatch.reason ||
              `Invoice ${norm.invoiceNumber || norm.dedupeKey} from ${norm.vendor || 'vendor'} already processed previously.`;
            norm.duplicateStatus = 'duplicate_skipped';
            norm.duplicateReason = reason;
            norm.status = 'Duplicate Skipped';
            if (
              !ctx.skippedDuplicates.some((d) => d.dedupeKey === fps.dedupeKey)
            ) {
              ctx.skippedDuplicates.push({
                messageId: norm.messageId,
                vendor: norm.vendor || 'Vendor',
                invoiceNumber: norm.invoiceNumber || '',
                dedupeKey: fps.dedupeKey,
                reason,
              });
            }
          } else {
            norm.duplicateStatus = 'unique';
            norm.status =
              validation.validationStatus === 'valid'
                ? 'Verified'
                : 'Needs Review';
          }
        } else {
          norm.duplicateStatus = 'unique';
          norm.status =
            validation.validationStatus === 'valid' ? 'Verified' : 'Needs Review';
        }

        if (
          validation.validationStatus === 'unclear' &&
          norm.duplicateStatus !== 'duplicate_skipped'
        ) {
          unclearRecords.push(norm);
        }

        validatedRecords.push(norm);
      }

      ctx.extractedRecords = validatedRecords;

      if (validatedRecords.length > 0) {
        ctx.summaryNotes.push(
          `Extracted & validated ${validatedRecords.length} invoice record(s)${
            validatedRecords[0]?.vendor
              ? ` (vendor: ${validatedRecords[0].vendor})`
              : ''
          }${
            ctx.skippedDuplicates.length > 0
              ? `; ${ctx.skippedDuplicates.length} duplicate skipped`
              : ''
          }.`
        );
      }

      // Ask for user approval instead of inventing unclear values
      const isUnclearApproved =
        ctx.approvedTaskActionKeys.has(`${step.actionType}:${step.stepNumber}`) ||
        ctx.approvedTaskActionKeys.has(step.actionType);

      if (
        unclearRecords.length > 0 &&
        requireApprovalWhenUnclear &&
        !isUnclearApproved
      ) {
        const firstUnclear = unclearRecords[0];
        const unclearLabelList = firstUnclear.unclearFields
          ? firstUnclear.unclearFields
              .split(',')
              .map((f) => formatInvoiceFieldLabel(f.trim()))
              .filter(Boolean)
              .join(', ')
          : 'required invoice fields';

        const knownFacts = [
          firstUnclear.vendor ? `Vendor: ${firstUnclear.vendor}` : '',
          firstUnclear.invoiceNumber ? `Invoice #: ${firstUnclear.invoiceNumber}` : '',
          firstUnclear.formattedAmount ? `Amount: ${firstUnclear.formattedAmount}` : '',
          firstUnclear.date ? `Date: ${firstUnclear.date}` : '',
        ]
          .filter(Boolean)
          .join(', ');

        const targetResource = `Invoice review: ${
          firstUnclear.vendor || firstUnclear.subject || 'Incoming PDF'
        }`.slice(0, 150);

        const summary = `Unclear invoice details detected (${unclearLabelList}) for "${
          firstUnclear.subject || 'invoice email'
        }". Found so far: ${knownFacts || 'partial metadata'}. FlowPilot did NOT invent missing values — approve to continue with partial fields (Execution ${ctx.executionId.slice(
          0,
          8
        )}).`;

        const task = await createPendingApprovalTaskIfMissing({
          ctx,
          step,
          category: 'modify_sensitive_records',
          targetResource,
          summary,
        });

        return {
          outcomeStatus: 'awaiting_approval',
          detail: task.createdNew
            ? `Paused before saving: unclear field(s) (${unclearLabelList}) — created Approval Task (${task.taskId}) rather than guessing values.`
            : `Waiting for user approval (${task.taskId}) on unclear invoice field(s): ${unclearLabelList}.`,
          itemsProcessed: validatedRecords.length,
        };
      }

      if (unclearRecords.length > 0 && isUnclearApproved) {
        for (const r of unclearRecords) {
          r.approvalConfirmed = 'yes';
          r.status = 'Approved (Partial)';
        }
      }

      return {
        outcomeStatus: 'succeeded',
        detail: `Extracted and validated ${validatedRecords.length} record(s) from Gmail & PDFs${
          ctx.skippedDuplicates.length > 0
            ? ` (${ctx.skippedDuplicates.length} duplicate flagged)`
            : ''
        }.`,
        itemsProcessed: validatedRecords.length,
      };
    }

    case 'gmail_detect_followups': {
      const waitHours =
        typeof step.config.waitHours === 'number'
          ? step.config.waitHours
          : undefined;
      const { candidates, hydratedMessages } = await detectFollowupThreads(
        ctx.uid,
        ctx,
        waitHours
      );
      ctx.followupCandidates = candidates;
      if (ctx.gmailMessages.length === 0 && hydratedMessages.length > 0) {
        ctx.gmailMessages = hydratedMessages;
      }

      if (candidates.length > 0) {
        ctx.summaryNotes.push(
          `Follow-up needed on ${candidates.length} thread(s): ${candidates
            .slice(0, 3)
            .map((c) => `"${c.subject}" from ${c.from} (${c.ageHours}h old)`)
            .join('; ')}`
        );
      }

      return {
        outcomeStatus: 'succeeded',
        detail: `Inspected inbox threads and identified ${candidates.length} email(s) requiring follow-up.`,
        itemsProcessed: candidates.length,
      };
    }

    case 'gmail_create_draft': {
      const promptHints = extractGmailConstraintsFromText(
        [
          ctx.spec.instructionSummary,
          step.description,
          typeof step.config.instructionGuidance === 'string'
            ? step.config.instructionGuidance
            : '',
          ...ctx.spec.conditions,
        ].join(' ')
      );

      // Dedicated Calendar-aware reply draft generation when triggered by a Gmail meeting request
      if (
        ctx.calendarPreview &&
        (ctx.calendarPreview.emailSchedulingRequest ||
          ctx.spec.orderedActions.some(
            (a) =>
              a.actionType === 'calendar_suggest_slots' ||
              a.actionType === 'calendar_create_event_proposal'
          )) &&
        !promptHints.draftsPerMessage &&
        !step.config.draftsPerMessage
      ) {
        const calEmail =
          ctx.gmailMessages.find(
            (m) => m.id === ctx.calendarPreview?.emailSchedulingRequest?.messageId
          ) ?? ctx.gmailMessages[0];
        if (!calEmail && !ctx.calendarPreview.emailSchedulingRequest?.senderEmail) {
          return {
            outcomeStatus: 'succeeded',
            detail:
              'Skipped creating scheduling reply draft: no matching incoming Gmail message was found.',
            itemsProcessed: 0,
          };
        }

        const generated = await generateSchedulingReplyDraftWithAI({
          workflowName: ctx.workflowName,
          email: calEmail,
          emailRequest: ctx.calendarPreview.emailSchedulingRequest,
          suggestedSlots: ctx.calendarPreview.suggestedSlots,
          prefs: ctx.calendarPreview.preferences,
          clarificationNeeded: ctx.calendarPreview.clarificationNeeded,
          clarificationQuestion: ctx.calendarPreview.clarificationPrompt,
        });

        const saved = await saveOrUpdateGmailSchedulingDraft({
          uid: ctx.uid,
          toAddress: generated.to,
          subject: generated.subject,
          bodyText: generated.bodyText,
          threadId:
            calEmail?.threadId || ctx.calendarPreview.emailSchedulingRequest?.threadId,
          messageIdHeader: calEmail?.messageIdHeader,
          referencesHeader: calEmail?.referencesHeader,
          existingDraftId: ctx.calendarPreview.replyDraft?.draftId,
          idempotencyMarker: `[FP-Key:${idempotencyKey.slice(0, 16)}]`,
        });

        const draftState: CalendarSchedulingReplyDraft = {
          draftId: saved.draftId,
          to: generated.to,
          subject: generated.subject,
          bodyText: generated.bodyText,
          status: 'draft_saved_in_gmail',
          createdAtMs: Date.now(),
          includesSlotsCount: ctx.calendarPreview.clarificationNeeded
            ? 0
            : ctx.calendarPreview.suggestedSlots.length,
        };
        ctx.calendarPreview = {
          ...ctx.calendarPreview,
          replyDraft: draftState,
        };
        if (ctx.calendarReport) {
          ctx.calendarReport = {
            ...ctx.calendarReport,
            replyDraft: draftState,
          };
        }

        return {
          outcomeStatus: 'succeeded',
          detail: ctx.calendarPreview.clarificationNeeded
            ? `Saved clarification reply draft (${saved.draftId}) to Gmail Drafts without sending.`
            : `Saved reply draft (${saved.draftId}) with ${ctx.calendarPreview.suggestedSlots.length} available meeting option(s) to Gmail Drafts only — awaiting your approval before sending.`,
          itemsProcessed: 1,
        };
      }

      const draftsPerMessage = resolvePositiveIntConfig(
        step.config.draftsPerMessage ?? promptHints.draftsPerMessage,
        1,
        1,
        5
      );
      const applyToAllMatched =
        isTruthyConfigFlag(step.config.applyToAllMatched) ||
        isTruthyConfigFlag(ctx.spec.triggerConfig?.allMatching) ||
        Boolean(promptHints.allMatching);

      const effectiveFilterCfg = buildEffectiveGmailFilterConfig(ctx);
      const hasStrictGmailCriteria = Boolean(
        (typeof effectiveFilterCfg.senderFilter === 'string' &&
          effectiveFilterCfg.senderFilter.trim()) ||
          (typeof effectiveFilterCfg.subjectFilter === 'string' &&
            effectiveFilterCfg.subjectFilter.trim()) ||
          (typeof effectiveFilterCfg.keywords === 'string' &&
            effectiveFilterCfg.keywords.trim()) ||
          isTruthyConfigFlag(effectiveFilterCfg.invoiceOnly) ||
          isTruthyConfigFlag(effectiveFilterCfg.importantOnly) ||
          isTruthyConfigFlag(effectiveFilterCfg.includeUnreadOnly) ||
          ctx.spec.triggerType.startsWith('gmail_') ||
          ctx.spec.orderedActions.some((a) => a.actionType === 'gmail_search_messages')
      );

      const workflowInstruction = [
        (typeof step.config.instructionGuidance === 'string' &&
          step.config.instructionGuidance.trim()) ||
          ctx.spec.instructionSummary ||
          step.description,
        typeof ctx.spec.additionalInstructions === 'string' &&
        ctx.spec.additionalInstructions.trim()
          ? ctx.spec.additionalInstructions.trim()
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      const attachmentOnlyMode =
        isTruthyConfigFlag(step.config.attachmentOnly) ||
        detectAttachmentOnlyReplyConstraint(workflowInstruction) ||
        ctx.spec.triggerType === 'gmail_attachment_received';
      const hasAttachmentFilterCfg =
        Boolean(effectiveFilterCfg.attachmentTypes) ||
        Boolean(effectiveFilterCfg.fileTypes) ||
        Boolean(effectiveFilterCfg.fileExtensions);

      const filteredDraftPool = attachmentOnlyMode
        ? ctx.gmailMessages.filter(
            (m) =>
              m.attachments.length > 0 &&
              (!hasAttachmentFilterCfg ||
                m.attachments.some((att) =>
                  attachmentMatchesGmailFilter(att, m, {
                    attachmentTypesRaw: effectiveFilterCfg.attachmentTypes,
                    fileTypesRaw: effectiveFilterCfg.fileTypes,
                    fileExtensionsRaw: effectiveFilterCfg.fileExtensions,
                    invoiceOnly: isTruthyConfigFlag(effectiveFilterCfg.invoiceOnly),
                  })
                ))
          )
        : ctx.gmailMessages;

      if (filteredDraftPool.length === 0 && (hasStrictGmailCriteria || attachmentOnlyMode)) {
        return {
          outcomeStatus: 'succeeded',
          detail: attachmentOnlyMode
            ? 'Skipped creating drafts: 0 matching emails contained a qualifying attachment.'
            : 'Skipped creating drafts: 0 emails in Gmail matched your configured sender or filter criteria.',
          itemsProcessed: 0,
        };
      }

      const targetMessages =
        filteredDraftPool.length > 0
          ? applyToAllMatched
            ? filteredDraftPool.slice(0, 25)
            : [filteredDraftPool[0]]
          : [undefined];

      // Load recent FlowPilot-tagged drafts once to enforce idempotent deduplication without scanning unrelated drafts
      const draftsRes = await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'gmail',
        url: `https://gmail.googleapis.com/gmail/v1/users/me/drafts?maxResults=30&q=${encodeURIComponent(
          '"FP-Key"'
        )}`,
        requiredScopes,
      });
      const draftsData = (await draftsRes.json().catch(() => ({}))) as {
        drafts?: { id: string; message?: { id?: string } }[];
      };

      const draftCache = getGlobalMap<{ snippet: string; expiresAtMs: number }>(
        GMAIL_DRAFT_SNIPPET_CACHE_KEY
      );
      const existingSnippets: string[] = [];
      for (const draftRef of (draftsData.drafts ?? []).slice(0, 20)) {
        const dKey = `${ctx.uid}:${draftRef.id}`;
        const cachedDraft = draftCache.get(dKey);
        if (cachedDraft && cachedDraft.expiresAtMs > Date.now()) {
          existingSnippets.push(cachedDraft.snippet);
          continue;
        }
        const dRes = await googleApiFetch({
          uid: ctx.uid,
          serviceId: 'gmail',
          url: `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(
            draftRef.id
          )}`,
          requiredScopes,
        });
        const dJson = (await dRes.json().catch(() => ({}))) as {
          message?: { snippet?: string };
        };
        if (dJson.message?.snippet) {
          existingSnippets.push(dJson.message.snippet);
          draftCache.set(dKey, {
            snippet: dJson.message.snippet,
            expiresAtMs: Date.now() + 10 * 60 * 1000,
          });
        }
      }

      let createdCount = 0;
      let skippedCount = 0;
      const createdDescriptions: string[] = [];

      const pendingTargets: Array<{
        targetMsg: FetchedGmailItem | undefined;
        toAddress: string;
        msgKeySuffix: string;
        missingVariantIndexes: number[];
      }> = [];

      for (const targetMsg of targetMessages) {
        const toAddress =
          (targetMsg
            ? extractEmailAddressOnly(targetMsg.replyTo || targetMsg.from)
            : '') ||
          ctx.accountEmails.gmail ||
          'me';
        const msgKeySuffix = targetMsg?.id ? targetMsg.id.slice(-6) : 'single';
        const legacyMarker = `[FP-Key:${idempotencyKey.slice(0, 16)}]`;
        const missingVariantIndexes: number[] = [];

        for (let optIdx = 0; optIdx < draftsPerMessage; optIdx += 1) {
          const variantMarker = `[FP-Key:${idempotencyKey.slice(0, 10)}-${msgKeySuffix}-v${optIdx + 1}]`;
          const alreadyExists = existingSnippets.some(
            (snip) =>
              snip.includes(variantMarker) ||
              (draftsPerMessage === 1 &&
                targetMessages.length === 1 &&
                snip.includes(legacyMarker))
          );
          if (alreadyExists) {
            skippedCount += 1;
          } else {
            missingVariantIndexes.push(optIdx);
          }
        }

        if (missingVariantIndexes.length > 0) {
          pendingTargets.push({
            targetMsg,
            toAddress,
            msgKeySuffix,
            missingVariantIndexes,
          });
        }
      }

      const concreteMessages = pendingTargets
        .map((p) => p.targetMsg)
        .filter((m): m is FetchedGmailItem => Boolean(m));

      let batchedOptionsByMsgId = new Map<string, DraftedGmailOption[]>();
      if (concreteMessages.length > 0) {
        try {
          batchedOptionsByMsgId = await draftBatchContextualGmailReplies({
            workflowName: ctx.workflowName,
            messages: concreteMessages,
            tone: typeof step.config.tone === 'string' ? step.config.tone : undefined,
            replyGoal:
              typeof step.config.replyGoal === 'string'
                ? step.config.replyGoal
                : step.description,
            workflowInstruction,
            summaryNotes: ctx.summaryNotes,
            draftCount: draftsPerMessage,
          });
        } catch (err) {
          throw toGeminiExecutorError(err);
        }
      }

      for (const pending of pendingTargets) {
        const { targetMsg, toAddress, msgKeySuffix, missingVariantIndexes } = pending;
        let draftOptions: DraftedGmailOption[];
        if (targetMsg && batchedOptionsByMsgId.has(targetMsg.id)) {
          draftOptions = batchedOptionsByMsgId.get(targetMsg.id)!;
        } else {
          try {
            draftOptions = await draftMultipleContextualGmailReplies({
              workflowName: ctx.workflowName,
              message: targetMsg,
              tone: typeof step.config.tone === 'string' ? step.config.tone : undefined,
              replyGoal:
                typeof step.config.replyGoal === 'string'
                  ? step.config.replyGoal
                  : step.description,
              workflowInstruction,
              summaryNotes: ctx.summaryNotes,
              draftCount: draftsPerMessage,
            });
          } catch (err) {
            throw toGeminiExecutorError(err);
          }
        }

        for (const optIdx of missingVariantIndexes) {
          const option = draftOptions[optIdx] ?? draftOptions[0];
          if (!option) continue;
          const variantMarker = `[FP-Key:${idempotencyKey.slice(0, 10)}-${msgKeySuffix}-v${optIdx + 1}]`;

          const referencesLine = [
            targetMsg?.referencesHeader,
            targetMsg?.messageIdHeader,
          ]
            .filter(Boolean)
            .join(' ')
            .trim();

          const headerLines = [
            `To: ${sanitizeHeaderLine(toAddress)}`,
            `Subject: ${sanitizeHeaderLine(option.subject)}`,
            ...(targetMsg?.messageIdHeader
              ? [`In-Reply-To: ${sanitizeHeaderLine(targetMsg.messageIdHeader)}`]
              : []),
            ...(referencesLine
              ? [`References: ${sanitizeHeaderLine(referencesLine)}`]
              : []),
            'Content-Type: text/plain; charset="UTF-8"',
          ];

          const footerNote =
            draftOptions.length > 1
              ? `[Option ${optIdx + 1}/${draftOptions.length}: ${option.approachLabel}] ${variantMarker}`
              : variantMarker;

          const bodyLines = [...headerLines, '', option.bodyText, '', footerNote];
          const rawMime = Buffer.from(bodyLines.join('\r\n'), 'utf8').toString(
            'base64url'
          );

          const createRes = await googleApiFetch({
            uid: ctx.uid,
            serviceId: 'gmail',
            url: 'https://gmail.googleapis.com/gmail/v1/users/me/drafts',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: {
                raw: rawMime,
                ...(targetMsg?.threadId ? { threadId: targetMsg.threadId } : {}),
              },
            }),
            requiredScopes,
          });
          const created = (await createRes.json().catch(() => ({}))) as {
            id?: string;
          };

          createdCount += 1;
          existingSnippets.push(variantMarker);
          if (createdDescriptions.length < 6) {
            createdDescriptions.push(
              `"${option.subject}"${
                draftOptions.length > 1 ? ` (Option ${optIdx + 1}/${draftOptions.length})` : ''
              } [${created.id || 'saved'}]`
            );
          }
        }
      }

      if (createdCount === 0 && skippedCount > 0) {
        return {
          outcomeStatus: 'succeeded',
          detail: `Skipped creating ${skippedCount} duplicate Gmail draft(s) — matching drafts already exist for this execution key.`,
          itemsProcessed: 0,
        };
      }

      const autoSendHint =
        promptHints.autoSend && !/\bdrafts?\b/i.test(ctx.spec.instructionSummary)
          ? ' Tip: Switch this step to "Send Gmail message" in Review and grant Gmail Send permission to send replies automatically.'
          : '';

      return {
        outcomeStatus: 'succeeded',
        detail: `Created ${createdCount} Gmail draft(s) across ${targetMessages.length} matching email(s) (${draftsPerMessage} option(s) per email): ${createdDescriptions.join(', ')}. Saved in Drafts only.${autoSendHint}`,
        itemsProcessed: createdCount,
      };
    }

    case 'gmail_send_email': {
      const explicitlyApproved =
        ctx.approvedTaskActionKeys.has(`${step.actionType}:${step.stepNumber}`) ||
        ctx.approvedTaskActionKeys.has(step.actionType);
      const autoSendAuthorized =
        isGmailAutoSendEnabled(step, ctx.spec.instructionSummary) &&
        ctx.approvedSensitiveCategories.has('send_emails');

      if (!explicitlyApproved && !autoSendAuthorized) {
        throw new GoogleExecutorError(
          'Sending email blocked: explicit per-task user approval or auto-send activation is required before sending.',
          { httpStatus: 403, retryable: false, serviceId: 'gmail' }
        );
      }

      const fixedRecipient =
        typeof step.config.recipient === 'string' &&
        !isPlaceholderTargetValue(step.config.recipient)
          ? step.config.recipient.trim()
          : '';

      const promptHints = extractGmailConstraintsFromText(
        [
          ctx.spec.instructionSummary,
          step.description,
          typeof step.config.instructionGuidance === 'string'
            ? step.config.instructionGuidance
            : '',
          ...ctx.spec.conditions,
        ].join(' ')
      );

      const isIncomingReplyWorkflow =
        !fixedRecipient &&
        (ctx.spec.triggerType.startsWith('gmail_') ||
          ctx.spec.orderedActions.some(
            (a) => a.actionType === 'gmail_search_messages'
          ));

      if (isIncomingReplyWorkflow && ctx.gmailMessages.length === 0) {
        return {
          outcomeStatus: 'succeeded',
          detail:
            'No new Gmail messages matched your filter criteria (0 new un-replied matches).',
          itemsProcessed: 0,
        };
      }

      const workflowInstruction = [
        (typeof step.config.instructionGuidance === 'string' &&
          step.config.instructionGuidance.trim()) ||
          ctx.spec.instructionSummary ||
          step.description,
        typeof ctx.spec.additionalInstructions === 'string' &&
        ctx.spec.additionalInstructions.trim()
          ? ctx.spec.additionalInstructions.trim()
          : '',
      ]
        .filter(Boolean)
        .join('\n');

      const literalReplyBody = extractPureLiteralReplyBody(workflowInstruction);
      const customBody =
        typeof step.config.sendBody === 'string' && step.config.sendBody.trim()
          ? step.config.sendBody.trim()
          : literalReplyBody || null;
      const myEmail = ctx.accountEmails.gmail?.trim().toLowerCase() || '';

      if (isIncomingReplyWorkflow && ctx.gmailMessages.length > 0) {
        const applyToAllMatched =
          isTruthyConfigFlag(step.config.applyToAllMatched) ||
          isTruthyConfigFlag(ctx.spec.triggerConfig?.allMatching) ||
          isGmailAutoSendEnabled(step, ctx.spec.instructionSummary) ||
          Boolean(promptHints.allMatching);

        const effectiveFilterCfg = buildEffectiveGmailFilterConfig(
          ctx,
          step.config
        );
        const attachmentOnlyMode =
          isTruthyConfigFlag(step.config.attachmentOnly) ||
          detectAttachmentOnlyReplyConstraint(workflowInstruction) ||
          ctx.spec.triggerType === 'gmail_attachment_received';
        const hasAttachmentFilterCfg =
          Boolean(effectiveFilterCfg.attachmentTypes) ||
          Boolean(effectiveFilterCfg.fileTypes) ||
          Boolean(effectiveFilterCfg.fileExtensions);

        const candidateTargets = (
          applyToAllMatched ? ctx.gmailMessages.slice(0, 25) : [ctx.gmailMessages[0]]
        ).filter(
          (m) =>
            isInboundEligibleMessage(
              m,
              myEmail,
              ctx.spec.triggerConfig?.labelFilter
            ) &&
            messageMatchesGmailCriteria(m, effectiveFilterCfg) &&
            (!attachmentOnlyMode ||
              (m.attachments.length > 0 &&
                (!hasAttachmentFilterCfg ||
                  m.attachments.some((att) =>
                    attachmentMatchesGmailFilter(att, m, {
                      attachmentTypesRaw: effectiveFilterCfg.attachmentTypes,
                      fileTypesRaw: effectiveFilterCfg.fileTypes,
                      fileExtensionsRaw: effectiveFilterCfg.fileExtensions,
                      invoiceOnly: isTruthyConfigFlag(
                        effectiveFilterCfg.invoiceOnly
                      ),
                    })
                  ))))
        );

        const db = getAdminFirestore();
        const alreadyReplied = await getAlreadyRepliedGmailMessageIds({
          db,
          uid: ctx.uid,
          workflowId: ctx.workflowId,
          messageIds: candidateTargets.map((m) => m.id),
        });

        let sentCount = 0;
        let skippedAlreadyReplied = 0;
        const sentSummaries: string[] = [];

        const eligibleTargets: Array<{
          replyTarget: FetchedGmailItem;
          toAddress: string;
        }> = [];

        for (const replyTarget of candidateTargets) {
          if (alreadyReplied.has(replyTarget.id)) {
            skippedAlreadyReplied += 1;
            continue;
          }

          const toAddress = extractEmailAddressOnly(
            replyTarget.replyTo || replyTarget.from
          );
          if (
            !toAddress ||
            toAddress === 'me' ||
            !toAddress.includes('@') ||
            (myEmail && toAddress === myEmail)
          ) {
            continue;
          }

          eligibleTargets.push({ replyTarget, toAddress });
        }

        const gmailReadRecord =
          (ctx.attemptNumber ?? 1) > 1 || applyToAllMatched
            ? await getStoredIntegrationRecord(ctx.uid, 'gmail').catch(() => null)
            : null;
        const gmailRemoteFetcher: GmailRemoteCheckFetcher = (req) =>
          googleApiFetch({
            uid: ctx.uid,
            serviceId: 'gmail',
            url: req.url,
            requiredScopes: req.requiredScopes ?? [
              'https://www.googleapis.com/auth/gmail.readonly',
            ],
          });

        const SEND_BATCH_SIZE = 5;
        for (let i = 0; i < eligibleTargets.length; i += SEND_BATCH_SIZE) {
          const chunk = eligibleTargets.slice(i, i + SEND_BATCH_SIZE);
          let draftedByMsgId = new Map<string, DraftedGmailOption[]>();

          if (!customBody) {
            try {
              const senderNameForBatch = resolveRealSenderDisplayName({
                senderDisplayName: ctx.senderDisplayName,
              });
              draftedByMsgId = await draftBatchContextualGmailReplies({
                workflowName: ctx.workflowName,
                messages: chunk.map((c) => c.replyTarget),
                tone:
                  typeof step.config.tone === 'string' ? step.config.tone : undefined,
                replyGoal:
                  typeof step.config.replyGoal === 'string'
                    ? step.config.replyGoal
                    : step.description,
                workflowInstruction,
                senderDisplayName: senderNameForBatch || undefined,
                summaryNotes: ctx.summaryNotes,
                draftCount: 1,
              });
            } catch (err) {
              throw toGeminiExecutorError(err);
            }
          }

          for (const { replyTarget, toAddress } of chunk) {
            const perRecipientIdemKey = computeStepIdempotencyHeader(
              `${idempotencyKey}:${replyTarget.id}`
            );
            if ((ctx.attemptNumber ?? 1) > 1 || gmailReadRecord?.grantedScopes?.includes('https://www.googleapis.com/auth/gmail.readonly')) {
              const remoteSent = await verifyGmailReplyOrSendAlreadySentRemote({
                apiFetch: gmailRemoteFetcher,
                grantedScopes: gmailReadRecord?.grantedScopes,
                idempotencyHeaderValue: perRecipientIdemKey,
                threadId: replyTarget.threadId,
                toAddress,
                targetMessageIdHeader: replyTarget.messageIdHeader,
              });
              if (remoteSent) {
                skippedAlreadyReplied += 1;
                await recordGmailMessageReplied({
                  db,
                  uid: ctx.uid,
                  workflowId: ctx.workflowId,
                  executionId: ctx.executionId,
                  messageId: replyTarget.id,
                  toAddress,
                  sentMessageId: remoteSent.id,
                }).catch(() => {});
                continue;
              }
            }

            const draftedOption = draftedByMsgId.get(replyTarget.id)?.[0];
            const rawBodyText = customBody || draftedOption?.bodyText;
            if (!rawBodyText) {
              throw new GoogleExecutorError(
                'Gemini did not return a valid email reply body for an incoming message.',
                { httpStatus: 502, retryable: true, serviceId: 'gmail' }
              );
            }
            const bodyText = normalizeEmailBodySignOff(
              rawBodyText,
              ctx.senderDisplayName
            );

            const finalSubject =
              typeof step.config.replySubject === 'string' &&
              !isPlaceholderTargetValue(step.config.replySubject)
                ? step.config.replySubject.trim()
                : !customBody && draftedOption?.subject
                  ? draftedOption.subject
                  : /^re:/i.test(replyTarget.subject)
                    ? replyTarget.subject
                    : `Re: ${replyTarget.subject}`;

            const referencesLine = [
              replyTarget.referencesHeader,
              replyTarget.messageIdHeader,
            ]
              .filter(Boolean)
              .join(' ')
              .trim();

            const rawMime = Buffer.from(
              buildRawMimeEmail({
                to: toAddress,
                subject: finalSubject,
                bodyText,
                idempotencyHeader: perRecipientIdemKey,
                inReplyTo: replyTarget.messageIdHeader || undefined,
                references: referencesLine || undefined,
              }),
              'utf8'
            ).toString('base64url');

            const sendRes = await googleApiFetch({
              uid: ctx.uid,
              serviceId: 'gmail',
              url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                raw: rawMime,
                ...(replyTarget.threadId ? { threadId: replyTarget.threadId } : {}),
              }),
              requiredScopes,
            });
            const sent = (await sendRes.json().catch(() => ({}))) as { id?: string };
            const sentId = sent.id || 'sent';

            await recordGmailMessageReplied({
              db,
              uid: ctx.uid,
              workflowId: ctx.workflowId,
              executionId: ctx.executionId,
              messageId: replyTarget.id,
              toAddress,
              sentMessageId: sentId,
            }).catch(() => {});

            sentCount += 1;
            ctx.sentMessages.push({
              id: sentId,
              to: toAddress,
              subject: finalSubject,
            });
            if (sentSummaries.length < 4) {
              sentSummaries.push(`"${finalSubject}" -> ${toAddress}`);
            }
          }
        }

        if (sentCount === 0) {
          return {
            outcomeStatus: 'succeeded',
            detail:
              skippedAlreadyReplied > 0
                ? `No new Gmail replies sent (${skippedAlreadyReplied} matching email(s) already replied to earlier).`
                : 'No eligible external recipients found among matched emails.',
            itemsProcessed: 0,
          };
        }

        return {
          outcomeStatus: 'succeeded',
          detail: `${autoSendAuthorized ? 'Auto-sent' : 'Approved & sent'} ${sentCount} Gmail ${
            sentCount === 1 ? 'reply' : 'replies'
          }: ${sentSummaries.join(', ')}.`,
          itemsProcessed: sentCount,
        };
      }

      // Single-message or explicit fixed recipient send fallback
      const { toAddress, subject, replyTarget } = resolveSendEmailParameters(
        step,
        ctx
      );
      if (!toAddress || toAddress === 'me' || !toAddress.includes('@')) {
        throw new GoogleExecutorError(
          'Cannot send Gmail message because no valid recipient email address was resolved.',
          { httpStatus: 400, retryable: false, serviceId: 'gmail' }
        );
      }

      const db = getAdminFirestore();
      if (replyTarget?.id) {
        const alreadyRepliedSingle = await getAlreadyRepliedGmailMessageIds({
          db,
          uid: ctx.uid,
          workflowId: ctx.workflowId,
          messageIds: [replyTarget.id],
        }).catch(() => new Set<string>());
        if (alreadyRepliedSingle.has(replyTarget.id)) {
          return {
            outcomeStatus: 'succeeded',
            detail: `Skipped duplicate email reply — message ${replyTarget.id} was already replied to earlier.`,
            itemsProcessed: 0,
          };
        }
      }

      // Collision-resistant, step-unique idempotency key stored strictly in the
      // invisible X-FlowPilot-Idempotency header (never printed inside the body).
      const singleIdemHeader = computeStepIdempotencyHeader(idempotencyKey);
      const gmailRecord = await getStoredIntegrationRecord(ctx.uid, 'gmail').catch(
        () => null
      );
      const remoteSentSingle = await verifyGmailReplyOrSendAlreadySentRemote({
        apiFetch: (req) =>
          googleApiFetch({
            uid: ctx.uid,
            serviceId: 'gmail',
            url: req.url,
            requiredScopes: req.requiredScopes ?? [
              'https://www.googleapis.com/auth/gmail.readonly',
            ],
          }),
        grantedScopes: gmailRecord?.grantedScopes,
        idempotencyHeaderValue: singleIdemHeader,
        threadId: replyTarget?.threadId,
        toAddress,
        targetMessageIdHeader: replyTarget?.messageIdHeader,
      });
      if (remoteSentSingle) {
        if (replyTarget?.id) {
          await recordGmailMessageReplied({
            db,
            uid: ctx.uid,
            workflowId: ctx.workflowId,
            executionId: ctx.executionId,
            messageId: replyTarget.id,
            toAddress,
            sentMessageId: remoteSentSingle.id,
          }).catch(() => {});
        }
        // Inspect the remotely verified message so outcome verification preserves
        // the real subject & attachment filenames on retry instead of falsely failing.
        let verifiedSubject = subject;
        const verifiedAttachments: string[] = [];
        try {
          const metaRes = await googleApiFetch({
            uid: ctx.uid,
            serviceId: 'gmail',
            url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
              remoteSentSingle.id
            )}?format=full`,
            requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
          });
          if (metaRes.ok) {
            const metaJson = (await metaRes.json().catch(() => ({}))) as {
              payload?: {
                headers?: Array<{ name?: string; value?: string }>;
                parts?: Array<{ filename?: string }>;
              };
            };
            const hdrSubject = metaJson.payload?.headers?.find(
              (h) => h.name?.toLowerCase() === 'subject'
            )?.value;
            if (hdrSubject?.trim()) {
              verifiedSubject = hdrSubject.trim();
            }
            for (const part of metaJson.payload?.parts ?? []) {
              if (part.filename?.trim()) {
                verifiedAttachments.push(part.filename.trim());
              }
            }
          }
        } catch {
          // Best-effort metadata read; message ID itself is already verified
        }
        ctx.sentMessages.push({
          id: remoteSentSingle.id,
          to: toAddress,
          subject: verifiedSubject,
          ...(verifiedAttachments.length > 0
            ? { attachments: verifiedAttachments }
            : {}),
        });
        return {
          outcomeStatus: 'succeeded',
          detail: `Skipped duplicate email send — message (${remoteSentSingle.id}) already sent remotely (${remoteSentSingle.source})${
            verifiedAttachments.length > 0
              ? ` with attachment "${verifiedAttachments.join(', ')}"`
              : ''
          }.`,
          itemsProcessed: 1,
        };
      }

      // Detect whether this email step must export & attach a Google Sheet (.xlsx)
      const isThankYouStep = isThankYouFollowUpEmail({
        config: step.config,
        stepLabel: step.label,
        stepDescription: step.description,
        subject,
      });
      const needsSpreadsheetAttachment = shouldAttachSpreadsheetToEmail({
        config: step.config,
        stepLabel: step.label,
        stepDescription: step.description,
        subject,
        instructionSummary: ctx.spec.instructionSummary,
        hasLoadedSpreadsheet: Boolean(ctx.sheetsData.spreadsheetId),
      });

      let attachment:
        | { filename: string; contentType: string; dataBase64: string }
        | undefined;
      let attachedSheetMeta:
        | { spreadsheetId: string; title: string; webViewLink?: string }
        | undefined;

      if (needsSpreadsheetAttachment) {
        let sheetId = ctx.sheetsData.spreadsheetId;
        let sheetTitle = ctx.sheetsData.spreadsheetName || '';
        let sheetWebViewLink = ctx.sheetsData.webViewLink;

        if (!sheetId) {
          const destName = ctx.spec.destinationResources.find(
            (d) => d.serviceId === 'sheets'
          )?.targetName;
          const hint = extractSpreadsheetSearchHint({
            config: step.config,
            targetName: destName,
            stepLabel: step.label,
            stepDescription: step.description,
            instructionSummary: ctx.spec.instructionSummary,
          });
          const resolved = await resolveOrCreateSpreadsheet(
            ctx.uid,
            typeof step.config.spreadsheetName === 'string' &&
              !isPlaceholderTargetValue(step.config.spreadsheetName)
              ? step.config.spreadsheetName
              : hint || 'FlowPilot Automation Tracker',
            false,
            undefined,
            hint
          );
          sheetId = resolved.spreadsheetId;
          sheetTitle = resolved.title;
          sheetWebViewLink = resolved.webViewLink;
          ctx.sheetsData = {
            ...ctx.sheetsData,
            spreadsheetId: resolved.spreadsheetId,
            spreadsheetName: resolved.title,
            sheetTab: resolved.sheetTab,
            webViewLink: resolved.webViewLink,
          };
        }

        if (!sheetId) {
          throw new GoogleExecutorError(
            'Could not attach the requested spreadsheet because no matching Google Sheet was found in your Drive.',
            { httpStatus: 404, retryable: false, serviceId: 'sheets', errorSource: 'sheets_api' }
          );
        }

        const driveRec = await getStoredIntegrationRecord(ctx.uid, 'drive').catch(() => null);
        const sheetsRec = await getStoredIntegrationRecord(ctx.uid, 'sheets').catch(() => null);
        const hasFullDriveRead = (rec: typeof driveRec) =>
          Boolean(
            rec?.grantedScopes?.some(
              (s) =>
                s === 'https://www.googleapis.com/auth/drive.readonly' ||
                s === 'https://www.googleapis.com/auth/drive'
            )
          );
        const primaryExportService: GoogleServiceId = hasFullDriveRead(driveRec)
          ? 'drive'
          : hasFullDriveRead(sheetsRec)
            ? 'sheets'
            : driveRec?.grantedScopes?.length
              ? 'drive'
              : 'sheets';
        const fallbackExportService: GoogleServiceId | null =
          primaryExportService === 'drive' && sheetsRec?.grantedScopes?.length
            ? 'sheets'
            : primaryExportService === 'sheets' && driveRec?.grantedScopes?.length
              ? 'drive'
              : null;

        const exportUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
          sheetId
        )}/export?mimeType=${encodeURIComponent(XLSX_MIME_TYPE)}`;

        const performExport = (svc: GoogleServiceId) =>
          googleApiFetch({
            uid: ctx.uid,
            serviceId: svc,
            url: exportUrl,
            method: 'GET',
            requiredScopes: [],
            timeoutMs: 45_000,
            idempotent: true,
          });

        let exportRes: Response;
        try {
          exportRes = await performExport(primaryExportService);
        } catch (primaryErr) {
          const isAuthFailure =
            primaryErr instanceof GoogleExecutorError &&
            (primaryErr.httpStatus === 401 || primaryErr.httpStatus === 403);
          if (isAuthFailure && fallbackExportService) {
            try {
              exportRes = await performExport(fallbackExportService);
            } catch (fallbackErr) {
              const errObj =
                fallbackErr instanceof GoogleExecutorError
                  ? fallbackErr
                  : primaryErr;
              throw new GoogleExecutorError(
                `Could not export "${sheetTitle || sheetId}" as Excel (.xlsx): ${errObj.message}. Email was NOT sent without the attachment.`,
                {
                  httpStatus: errObj.httpStatus,
                  retryable: errObj.retryable,
                  retryAfterMs: errObj.retryAfterMs,
                  serviceId: 'drive',
                  errorSource: errObj.errorSource ?? 'drive_api',
                }
              );
            }
          } else if (primaryErr instanceof GoogleExecutorError) {
            throw new GoogleExecutorError(
              `Could not export "${sheetTitle || sheetId}" as Excel (.xlsx): ${primaryErr.message}. Email was NOT sent without the attachment.`,
              {
                httpStatus: primaryErr.httpStatus,
                retryable: primaryErr.retryable,
                retryAfterMs: primaryErr.retryAfterMs,
                serviceId: 'drive',
                errorSource: primaryErr.errorSource ?? 'drive_api',
              }
            );
          } else {
            throw new GoogleExecutorError(
              `Could not export "${sheetTitle || sheetId}" as Excel (.xlsx): ${
                primaryErr instanceof Error ? primaryErr.message : 'Drive export failed'
              }. Email was NOT sent without the attachment.`,
              {
                httpStatus: 502,
                retryable: true,
                serviceId: 'drive',
                errorSource: 'drive_api',
              }
            );
          }
        }

        const exportContentType = (exportRes.headers.get('content-type') || '').toLowerCase();
        if (
          exportContentType.includes('text/html') ||
          exportContentType.includes('application/json')
        ) {
          throw new GoogleExecutorError(
            `Google Drive returned an unexpected "${exportContentType}" response instead of an Excel (.xlsx) file for "${sheetTitle || sheetId}". Email was NOT sent.`,
            {
              httpStatus: 502,
              retryable: false,
              serviceId: 'drive',
              errorSource: 'drive_api',
            }
          );
        }

        const exportedBuf = Buffer.from(await exportRes.arrayBuffer());
        if (exportedBuf.length === 0) {
          throw new GoogleExecutorError(
            `Exported spreadsheet "${sheetTitle || sheetId}" was empty. Email was NOT sent without the attachment.`,
            { httpStatus: 502, retryable: true, serviceId: 'drive', errorSource: 'drive_api' }
          );
        }
        if (exportedBuf.length > MAX_GMAIL_ATTACHMENT_BYTES) {
          throw new GoogleExecutorError(
            `Spreadsheet "${sheetTitle || sheetId}" exceeds Gmail's safe attachment size limit (18 MB). Share the Google Sheet link instead.`,
            { httpStatus: 413, retryable: false, serviceId: 'drive', errorSource: 'validation' }
          );
        }
        if (!isValidZipArchiveBytes(exportedBuf)) {
          throw new GoogleExecutorError(
            `Google Drive did not return a valid .xlsx file for "${sheetTitle || sheetId}". Check Drive read permissions in Connections. Email was NOT sent.`,
            { httpStatus: 502, retryable: false, serviceId: 'drive', errorSource: 'drive_api' }
          );
        }

        const safeFileName = sanitizeAttachmentFilename(
          sheetTitle || 'Spreadsheet',
          '.xlsx'
        );
        attachment = {
          filename: safeFileName,
          contentType: XLSX_MIME_TYPE,
          dataBase64: exportedBuf.toString('base64'),
        };
        attachedSheetMeta = {
          spreadsheetId: sheetId,
          title: sheetTitle || safeFileName.replace(/\.xlsx$/i, ''),
          webViewLink:
            sheetWebViewLink ||
            `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/edit`,
        };
      }

      const senderName = resolveRealSenderDisplayName({
        senderDisplayName: ctx.senderDisplayName,
      });

      let bodyText = customBody;
      let finalSubject = subject;
      let draftFallbackReason: string | undefined;
      if (!bodyText) {
        const hasCustomDraftStyle =
          (typeof step.config.tone === 'string' &&
            step.config.tone.trim().length > 0 &&
            step.config.tone.trim().toLowerCase() !== 'professional') ||
          (typeof step.config.replyGoal === 'string' &&
            step.config.replyGoal.trim().length > 0);
        const canUseDeterministicNote =
          (Boolean(attachedSheetMeta && attachment) || isThankYouStep) &&
          !replyTarget;

        // Straightforward spreadsheet-attachment sends and standalone thank-you
        // follow-ups have all real facts locally (spreadsheet title, .xlsx file,
        // Google Sheet link, real sender display name). Do not stall or fail real
        // Gmail delivery waiting on Gemini AI unless a custom tone/replyGoal or
        // incoming email reply actually requires LLM drafting.
        if (canUseDeterministicNote && !hasCustomDraftStyle) {
          if (attachedSheetMeta && attachment) {
            bodyText = buildSpreadsheetAttachmentEmailBody({
              recipient: toAddress,
              spreadsheetTitle: attachedSheetMeta.title,
              attachmentFilename: attachment.filename,
              webViewLink: attachedSheetMeta.webViewLink,
              senderDisplayName: senderName || undefined,
            });
            if (!step.config.replySubject) {
              finalSubject = `${attachedSheetMeta.title} Spreadsheet`;
            }
          } else {
            bodyText = buildThankYouFollowUpEmailBody({
              spreadsheetTitle: ctx.sheetsData.spreadsheetName || undefined,
              senderDisplayName: senderName || undefined,
            });
            if (!step.config.replySubject) {
              finalSubject = 'Thank you';
            }
          }
        } else {
          try {
            const stepNotes = [...ctx.summaryNotes];
            if (attachedSheetMeta && attachment) {
              stepNotes.push(
                `Attached file: "${attachment.filename}" exported from Google Sheet "${attachedSheetMeta.title}" (${attachedSheetMeta.webViewLink}).`
              );
            }
            const stepGoalText = isThankYouStep
              ? `Write a brief, polite thank-you follow-up email to ${toAddress} (do NOT mention attaching any file).`
              : attachedSheetMeta && attachment
                ? `Send the attached Excel file "${attachment.filename}" (exported from Google Sheet "${attachedSheetMeta.title}") to ${toAddress} and include a brief helpful note.`
                : typeof step.config.replyGoal === 'string'
                  ? step.config.replyGoal
                  : step.description;

            const drafted = await draftContextualGmailReply({
              workflowName: ctx.workflowName,
              message: replyTarget,
              tone:
                typeof step.config.tone === 'string' ? step.config.tone : undefined,
              replyGoal: stepGoalText,
              workflowInstruction: isThankYouStep
                ? `${step.description}. Sign off cleanly with the sender's name.`
                : workflowInstruction,
              senderDisplayName: senderName || undefined,
              summaryNotes: stepNotes,
            });
            bodyText = drafted.bodyText;
            if (!step.config.replySubject) {
              finalSubject = drafted.subject;
            }
          } catch (err) {
            const rawReason = extractReadableGeminiErrorMessage(err);
            const isTimeoutOrNet =
              err instanceof Error &&
              (err.name === 'AbortError' ||
                err.name === 'TimeoutError' ||
                /timeout|timed out|high demand|heavy traffic|unavailable|fetch failed|econnreset/i.test(
                  rawReason
                ));
            const isGeminiTransientOrUnavailable =
              err instanceof GeminiServiceUnavailableError ||
              err instanceof GeminiAllModelsExhaustedError ||
              err instanceof GeminiKeyMissingError ||
              isTransientOverloadError(err) ||
              isTimeoutOrNet;

            if (canUseDeterministicNote && isGeminiTransientOrUnavailable) {
              draftFallbackReason =
                err instanceof GeminiAllModelsExhaustedError
                  ? 'Gemini AI quota reached'
                  : err instanceof GeminiKeyMissingError
                    ? 'Gemini AI key missing'
                    : 'Gemini AI temporarily unavailable';
              safeLogWarn(
                'GEMINI_DRAFT_FALLBACK_USED',
                `${step.actionType} (${isThankYouStep ? 'thank-you' : 'spreadsheet-attachment'}): ${draftFallbackReason}`,
                rawReason.slice(0, 180)
              );

              if (attachedSheetMeta && attachment) {
                bodyText = buildSpreadsheetAttachmentEmailBody({
                  recipient: toAddress,
                  spreadsheetTitle: attachedSheetMeta.title,
                  attachmentFilename: attachment.filename,
                  webViewLink: attachedSheetMeta.webViewLink,
                  senderDisplayName: senderName || undefined,
                });
                if (!step.config.replySubject) {
                  finalSubject = `${attachedSheetMeta.title} Spreadsheet`;
                }
              } else {
                bodyText = buildThankYouFollowUpEmailBody({
                  spreadsheetTitle: ctx.sheetsData.spreadsheetName || undefined,
                  senderDisplayName: senderName || undefined,
                });
                if (!step.config.replySubject) {
                  finalSubject = 'Thank you';
                }
              }
            } else {
              throw toGeminiExecutorError(err);
            }
          }
        }
      }

      // Remove any accidental [FP-Key:...] or placeholders and sign off with real user name
      bodyText = normalizeEmailBodySignOff(bodyText, senderName);

      // Include the real Google Sheets link alongside the .xlsx attachment
      if (attachedSheetMeta?.webViewLink) {
        bodyText = appendSpreadsheetLinkIfMissing(
          bodyText,
          attachedSheetMeta.title,
          attachedSheetMeta.webViewLink
        );
      }

      const referencesLine = [
        replyTarget?.referencesHeader,
        replyTarget?.messageIdHeader,
      ]
        .filter(Boolean)
        .join(' ')
        .trim();

      const rawMime = Buffer.from(
        buildRawMimeEmail({
          to: toAddress,
          subject: finalSubject,
          bodyText,
          idempotencyHeader: singleIdemHeader,
          inReplyTo: replyTarget?.messageIdHeader || undefined,
          references: referencesLine || undefined,
          attachment,
        }),
        'utf8'
      ).toString('base64url');

      const sendResult = await sendGmailMessageWithSafeRetry({
        maxAttempts: 3,
        baseDelayMs: 900,
        verifyAlreadySent: () =>
          verifyGmailReplyOrSendAlreadySentRemote({
            apiFetch: (req) =>
              googleApiFetch({
                uid: ctx.uid,
                serviceId: 'gmail',
                url: req.url,
                requiredScopes: req.requiredScopes ?? [
                  'https://www.googleapis.com/auth/gmail.readonly',
                ],
                idempotent: true,
              }),
            grantedScopes: gmailRecord?.grantedScopes,
            idempotencyHeaderValue: singleIdemHeader,
            threadId: replyTarget?.threadId,
            toAddress,
            targetMessageIdHeader: replyTarget?.messageIdHeader,
          }),
        sendFn: async () => {
          try {
            const res = await googleApiFetch({
              uid: ctx.uid,
              serviceId: 'gmail',
              url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                raw: rawMime,
                ...(replyTarget?.threadId ? { threadId: replyTarget.threadId } : {}),
              }),
              requiredScopes,
              timeoutMs: 30_000,
              // CRITICAL: Never let googleApiFetch blindly retry POST messages/send;
              // sendGmailMessageWithSafeRetry checks Sent first to prevent duplicates.
              idempotent: false,
            });
            const sent = (await res.json().catch(() => ({}))) as { id?: string };
            return {
              status: res.status,
              id: sent.id,
              retryable: false,
            };
          } catch (sendErr) {
            if (sendErr instanceof GoogleExecutorError) {
              return {
                status: sendErr.httpStatus,
                retryable: sendErr.retryable,
                retryAfterMs: sendErr.retryAfterMs,
                errorMessage: sendErr.message,
              };
            }
            return {
              status: 503,
              retryable: true,
              errorMessage:
                sendErr instanceof Error
                  ? sendErr.message
                  : 'Network error sending email via Gmail API.',
            };
          }
        },
        onError: (info) =>
          new GoogleExecutorError(
            `Gmail API send failed: ${info.message}`,
            {
              httpStatus: info.status,
              retryable: info.retryable,
              retryAfterMs: info.retryAfterMs,
              serviceId: 'gmail',
              errorSource: info.status === 401 || info.status === 403 ? 'oauth' : 'gmail_api',
            }
          ),
      });

      const sentId = sendResult.id;
      if (!isValidGmailMessageId(sentId)) {
        throw new GoogleExecutorError(
          'Gmail API did not return a valid message ID after sending. Email delivery could not be verified.',
          {
            httpStatus: 502,
            retryable: false,
            serviceId: 'gmail',
            errorSource: 'gmail_api',
          }
        );
      }

      if (replyTarget?.id) {
        await recordGmailMessageReplied({
          db,
          uid: ctx.uid,
          workflowId: ctx.workflowId,
          executionId: ctx.executionId,
          messageId: replyTarget.id,
          toAddress,
          sentMessageId: sentId,
        }).catch(() => {});
      }

      ctx.sentMessages.push({
        id: sentId,
        to: toAddress,
        subject: finalSubject,
        ...(attachment ? { attachments: [attachment.filename] } : {}),
      });

      const retryNote =
        sendResult.verifiedVia !== 'send_response'
          ? ` (confirmed via ${sendResult.verifiedVia})`
          : sendResult.attempts > 1
            ? ` (succeeded on retry attempt ${sendResult.attempts})`
            : '';
      const fallbackNote = draftFallbackReason
        ? ` Used a standard cover note because ${draftFallbackReason}.`
        : '';

      return {
        outcomeStatus: 'succeeded',
        detail: `${autoSendAuthorized ? 'Auto-sent' : 'Approved & sent'} email (${sentId}) to ${toAddress} with subject "${finalSubject}"${
          attachment ? ` and attached "${attachment.filename}"` : ''
        }${retryNote}.${fallbackNote}`,
        itemsProcessed: 1,
      };
    }

    case 'drive_search_files': {
      if (ctx.driveTriggerScanned) {
        const typeSummary = summarizeDriveFileTypes(ctx.driveFiles);
        ctx.driveReport.searchedCount = ctx.driveFiles.length;
        ctx.driveReport.sharedDrivesChecked = ctx.driveSharedDrivesCount;
        ctx.driveReport.fileTypesIdentified = typeSummary;

        const typeBreakdown = Object.entries(typeSummary)
          .map(([cat, count]) => `${count} ${cat}`)
          .join(', ');
        ctx.summaryNotes.push(
          `Used filtered Drive trigger scan (${ctx.driveSharedDrivesCount} Shared Drive(s)): ${ctx.driveFiles.length} unhandled file(s)${
            typeBreakdown ? ` (${typeBreakdown})` : ''
          }.`
        );

        return {
          outcomeStatus: 'succeeded',
          detail: `Reused filtered Drive trigger results (${ctx.driveFiles.length} unhandled file(s)${
            typeBreakdown ? ` [${typeBreakdown}]` : ''
          }).`,
          itemsProcessed: ctx.driveFiles.length,
        };
      }

      const stepCfg = step.config ?? {};
      const searchRes = await fetchRecentDriveFiles(ctx.uid, {
        folderName:
          typeof stepCfg.folderName === 'string'
            ? stepCfg.folderName
            : typeof ctx.spec.triggerConfig?.folderName === 'string'
              ? ctx.spec.triggerConfig.folderName
              : undefined,
        sourceFolder:
          typeof stepCfg.sourceFolder === 'string'
            ? stepCfg.sourceFolder
            : typeof ctx.spec.triggerConfig?.sourceFolder === 'string'
              ? ctx.spec.triggerConfig.sourceFolder
              : undefined,
        fileTypes: normalizeDriveConfigStringList(
          stepCfg.fileTypes ?? ctx.spec.triggerConfig?.fileTypes
        ),
        fileExtensions: normalizeDriveConfigStringList(
          stepCfg.fileExtensions ?? ctx.spec.triggerConfig?.fileExtensions
        ),
        keywords: normalizeDriveConfigStringList(
          stepCfg.keywords ?? ctx.spec.triggerConfig?.keywords
        ),
        includeSharedDrives: stepCfg.includeSharedDrives !== false,
        includeSubfolders: stepCfg.includeSubfolders === true,
        onlyOwnedByMe: stepCfg.onlyOwnedByMe === true,
        modifiedBeforeDays:
          typeof stepCfg.modifiedBeforeDays === 'number'
            ? stepCfg.modifiedBeforeDays
            : undefined,
        maxFiles: resolvePositiveIntConfig(stepCfg.maxFiles, 100, 1, 500),
        requiredScopes,
      });

      ctx.driveFiles = searchRes.files;
      ctx.driveSharedDrivesCount = searchRes.sharedDrivesCount;
      const typeSummary = summarizeDriveFileTypes(searchRes.files);
      ctx.driveReport.searchedCount = searchRes.files.length;
      ctx.driveReport.sharedDrivesChecked = searchRes.sharedDrivesCount;
      ctx.driveReport.fileTypesIdentified = typeSummary;

      const typeBreakdown = Object.entries(typeSummary)
        .map(([cat, count]) => `${count} ${cat}`)
        .join(', ');
      ctx.summaryNotes.push(
        `Searched Drive (${searchRes.sharedDrivesCount} Shared Drive(s)): found ${searchRes.files.length} file(s)${
          typeBreakdown ? ` (${typeBreakdown})` : ''
        }.`
      );

      return {
        outcomeStatus: 'succeeded',
        detail: `Searched My Drive & ${searchRes.sharedDrivesCount} Shared Drive(s); matched ${searchRes.files.length} file(s)${
          typeBreakdown ? ` [${typeBreakdown}]` : ''
        }.`,
        itemsProcessed: searchRes.files.length,
      };
    }

    case 'drive_read_and_analyze_files': {
      const stepCfg = step.config ?? {};
      const organizeStepCfg =
        ctx.spec.orderedActions.find(
          (a) => a.actionType === 'drive_organize_or_rename_file'
        )?.config ?? {};
      const hasClassifierStep = ctx.spec.orderedActions.some(
        (a) => a.actionType === 'drive_classify_documents'
      );
      const respectOwnership = organizeStepCfg.respectOwnership !== false;
      const fileTypes = normalizeDriveConfigStringList(
        stepCfg.fileTypes ?? ctx.spec.triggerConfig?.fileTypes
      );
      if (ctx.driveFiles.length === 0 && !ctx.driveTriggerScanned) {
        const searchRes = await fetchRecentDriveFiles(ctx.uid, {
          folderName:
            typeof stepCfg.folderName === 'string'
              ? stepCfg.folderName
              : undefined,
          fileTypes,
          keywords: normalizeDriveConfigStringList(stepCfg.keywords),
          includeSharedDrives: stepCfg.includeSharedDrives !== false,
          maxFiles: resolvePositiveIntConfig(stepCfg.maxFiles, 30, 1, 100),
          requiredScopes,
        });
        ctx.driveFiles = searchRes.files;
        ctx.driveSharedDrivesCount = searchRes.sharedDrivesCount;
      }

      const apiFetch = makeDriveApiFetcher(ctx.uid, requiredScopes);
      const maxToRead = resolvePositiveIntConfig(stepCfg.maxFiles, 20, 1, 40);
      let readableCount = 0;

      let enrichedFiles: FetchedDriveItem[];
      try {
        enrichedFiles = await mapInBatches(ctx.driveFiles, 4, async (file, i) => {
          if (i < maxToRead) {
            const skipPdfAi = shouldSkipPdfAiForUnmovableForeignFile(
              file,
              respectOwnership
            );
            const readItem = await readDriveFileMetadataAndContent(apiFetch, file, {
              enablePdfAiExtraction: i < 15 && !skipPdfAi,
              propagateAiErrors: hasClassifierStep,
            });
            if (readItem.contentReadable) readableCount += 1;
            return readItem;
          }
          return file;
        });
      } catch (err) {
        throw toGeminiExecutorError(err);
      }

      ctx.driveFiles = enrichedFiles;
      ctx.driveReport.searchedCount = Math.max(
        ctx.driveReport.searchedCount,
        enrichedFiles.length
      );
      ctx.driveReport.fileTypesIdentified =
        summarizeDriveFileTypes(enrichedFiles);
      ctx.driveReport.contentReadCount = readableCount;
      ctx.summaryNotes.push(
        `Analyzed metadata for ${enrichedFiles.length} Drive file(s) and extracted readable content from ${readableCount} supported document(s).`
      );

      return {
        outcomeStatus: 'succeeded',
        detail: `Read metadata for ${enrichedFiles.length} file(s) and extracted content from ${readableCount} supported document(s).`,
        itemsProcessed: enrichedFiles.length,
      };
    }

    case 'drive_classify_documents': {
      const stepCfg = step.config ?? {};
      const organizeStepCfg =
        ctx.spec.orderedActions.find(
          (a) => a.actionType === 'drive_organize_or_rename_file'
        )?.config ?? {};
      const respectOwnership =
        stepCfg.respectOwnership !== false &&
        organizeStepCfg.respectOwnership !== false;
      const clsMeta = getMergedDriveClassificationConfig(step, ctx);
      if (ctx.driveFiles.length === 0 && !ctx.driveTriggerScanned) {
        const searchRes = await fetchRecentDriveFiles(ctx.uid, {
          folderName:
            typeof stepCfg.folderName === 'string'
              ? stepCfg.folderName
              : undefined,
          sourceFolder:
            typeof stepCfg.sourceFolder === 'string'
              ? stepCfg.sourceFolder
              : undefined,
          fileTypes: clsMeta.fileTypes,
          includeSharedDrives: stepCfg.includeSharedDrives !== false,
          maxFiles: resolvePositiveIntConfig(stepCfg.maxFiles, 50, 1, 150),
          requiredScopes,
        });
        ctx.driveFiles = searchRes.files;
        ctx.driveSharedDrivesCount = searchRes.sharedDrivesCount;
      }

      const apiFetch = makeDriveApiFetcher(ctx.uid, requiredScopes);
      let readCount = 0;
      let updatedFiles: FetchedDriveItem[];
      try {
        updatedFiles = await mapInBatches(ctx.driveFiles, 4, async (file, i) => {
          if (file.contentPreview === undefined && !file.contentReadNote && i < 15) {
            const skipPdfAi = shouldSkipPdfAiForUnmovableForeignFile(
              file,
              respectOwnership
            );
            const readItem = await readDriveFileMetadataAndContent(apiFetch, file, {
              enablePdfAiExtraction: !skipPdfAi,
              propagateAiErrors: true,
            });
            if (readItem.contentReadable) readCount += 1;
            return readItem;
          }
          if (file.contentReadable) readCount += 1;
          return file;
        });
      } catch (err) {
        throw toGeminiExecutorError(err);
      }
      ctx.driveFiles = updatedFiles;
      ctx.driveReport.contentReadCount = Math.max(
        ctx.driveReport.contentReadCount,
        readCount
      );

      let classifications = ctx.driveClassifications;
      if (classifications.length === 0 && ctx.driveFiles.length > 0) {
        try {
          classifications = await classifyDriveDocumentsWithGemini(
            ctx.driveFiles,
            {
              categories: clsMeta.categories,
              classificationFolders: clsMeta.classificationFolders,
              askWhenUncertain: clsMeta.askWhenUncertain,
              confidenceThreshold: clsMeta.confidenceThreshold,
              maxFiles: resolvePositiveIntConfig(stepCfg.maxFiles, 25, 1, 50),
            }
          );
        } catch (err) {
          throw toGeminiExecutorError(err);
        }
      }

      if (clsMeta.skipDuplicates && ctx.driveDuplicateGroups.length === 0) {
        const groups = detectDriveDuplicates(ctx.driveFiles, 'all');
        ctx.driveDuplicateGroups = groups;
        ctx.driveReport.duplicateGroups = groups;
      }

      const { folderMapping } = parseClassificationFolderMapping(
        clsMeta.categories,
        clsMeta.classificationFolders
      );
      const initialPlanned = planDriveOperations({
        files: ctx.driveFiles,
        rules: parseDriveOrganizationRules(stepCfg.organizationRules),
        classifications,
        duplicateGroups: ctx.driveDuplicateGroups,
        userDecisions: ctx.driveUserDecisions,
        folderMapping,
        askWhenUncertain: clsMeta.askWhenUncertain,
        skipDuplicates: clsMeta.skipDuplicates,
        respectOwnership: stepCfg.respectOwnership !== false,
      });

      const preflight = await preflightDestinationFoldersAndDuplicates(apiFetch, {
        files: ctx.driveFiles,
        plannedOperations: initialPlanned,
        classifications,
        includeSharedDrives: stepCfg.includeSharedDrives !== false,
        requiredReadScopes: requiredScopes,
      });

      ctx.driveClassifications = preflight.classifications;
      ctx.drivePlannedOperations = preflight.plannedOperations;
      ctx.driveReport.searchedCount = Math.max(
        ctx.driveReport.searchedCount,
        ctx.driveFiles.length
      );
      ctx.driveReport.fileTypesIdentified = summarizeDriveFileTypes(
        ctx.driveFiles
      );
      ctx.driveReport.classifications = preflight.classifications;
      ctx.driveReport.classifiedCount = preflight.classifications.length;
      ctx.driveReport.uncertainCount = preflight.classifications.filter(
        (c) => c.uncertain
      ).length;
      ctx.driveReport.plannedOperations = preflight.plannedOperations;
      ctx.driveReport.duplicateSkippedCount =
        preflight.plannedOperations.filter(
          (o) => o.actionKind === 'skip_duplicate'
        ).length;
      ctx.driveReport.skippedPermissionCount =
        preflight.plannedOperations.filter(
          (o) => o.actionKind === 'skip_permission'
        ).length;

      const confidentCount = preflight.classifications.filter(
        (c) => !c.uncertain
      ).length;
      const uncertainCount = preflight.classifications.length - confidentCount;
      ctx.summaryNotes.push(
        `AI classified ${preflight.classifications.length} document(s) (${confidentCount} confident, ${uncertainCount} uncertain).`
      );

      return {
        outcomeStatus: 'succeeded',
        detail: `Classified ${preflight.classifications.length} document(s) (${confidentCount} confident, ${uncertainCount} needing clarification) across Drive.`,
        itemsProcessed: preflight.classifications.length,
      };
    }

    case 'drive_suggest_filenames': {
      const stepCfg = step.config ?? {};
      if (ctx.driveFiles.length === 0 && !ctx.driveTriggerScanned) {
        const searchRes = await fetchRecentDriveFiles(ctx.uid, {
          includeSharedDrives: true,
          maxFiles: resolvePositiveIntConfig(stepCfg.maxFiles, 25, 1, 50),
          requiredScopes,
        });
        ctx.driveFiles = searchRes.files;
        ctx.driveSharedDrivesCount = searchRes.sharedDrivesCount;
      }

      const suggestions = await suggestMeaningfulDriveFilenames(ctx.driveFiles, {
        namingPattern:
          typeof stepCfg.namingPattern === 'string'
            ? stepCfg.namingPattern
            : undefined,
        maxSuggestions: resolvePositiveIntConfig(stepCfg.maxFiles, 20, 1, 30),
      });
      ctx.driveSuggestions = suggestions;
      ctx.driveReport.suggestedNamesCount = suggestions.length;

      if (ctx.drivePlannedOperations.length === 0 && suggestions.length > 0) {
        const previewOps = planDriveOperations({
          files: ctx.driveFiles,
          rules: [],
          suggestions,
          respectOwnership: true,
        });
        ctx.drivePlannedOperations = previewOps;
        ctx.driveReport.plannedOperations = previewOps;
      }

      const changedCount = suggestions.filter(
        (s) => s.suggestedName !== s.currentName
      ).length;
      ctx.summaryNotes.push(
        `Generated ${suggestions.length} filename suggestion(s) (${changedCount} improvements proposed).`
      );

      return {
        outcomeStatus: 'succeeded',
        detail: `Generated ${suggestions.length} meaningful filename suggestion(s) (${changedCount} rename proposals prepared without modifying files).`,
        itemsProcessed: suggestions.length,
      };
    }

    case 'drive_save_attachment': {
      const apiFetch = makeDriveApiFetcher(ctx.uid, requiredScopes);
      let firestoreDb: ReturnType<typeof getAdminFirestore> | null = null;
      try {
        firestoreDb = getAdminFirestore();
      } catch {
        firestoreDb = null;
      }

      const ledgerAdapter: AttachmentLedgerAdapter | undefined = firestoreDb
        ? {
            checkByMessages: (pairs) =>
              checkProcessedAttachmentsByMessage(firestoreDb!, {
                uid: ctx.uid,
                workflowId: ctx.workflowId,
                pairs,
              }),
            checkBySha256: (sha256) =>
              checkProcessedAttachmentBySha256(firestoreDb!, {
                uid: ctx.uid,
                workflowId: ctx.workflowId,
                sha256,
              }),
            record: (rec) =>
              recordProcessedEmailAttachment(firestoreDb!, {
                uid: ctx.uid,
                workflowId: ctx.workflowId,
                ...rec,
              }),
          }
        : undefined;

      const fetchAttachmentBytes = async (
        messageId: string,
        attachmentId: string
      ): Promise<Buffer> => {
        const attRes = await googleApiFetch({
          uid: ctx.uid,
          serviceId: 'gmail',
          url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
            messageId
          )}/attachments/${encodeURIComponent(attachmentId)}`,
          requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        });
        const attJson = (await attRes.json().catch(() => ({}))) as {
          data?: string;
        };
        return Buffer.from(attJson.data || '', 'base64url');
      };

      return processGmailAttachmentsToDrive({
        ctx,
        step,
        requiredScopes,
        apiFetch,
        fetchAttachmentBytes,
        ledger: ledgerAdapter,
      });
    }

    case 'drive_detect_duplicates': {
      const stepCfg = step.config ?? {};
      if (ctx.driveFiles.length === 0 && !ctx.driveTriggerScanned) {
        const searchRes = await fetchRecentDriveFiles(ctx.uid, {
          folderName:
            typeof stepCfg.folderName === 'string'
              ? stepCfg.folderName
              : undefined,
          includeSharedDrives: stepCfg.includeSharedDrives !== false,
          maxFiles: resolvePositiveIntConfig(stepCfg.maxFiles, 150, 1, 500),
          requiredScopes,
        });
        ctx.driveFiles = searchRes.files;
        ctx.driveSharedDrivesCount = searchRes.sharedDrivesCount;
      }

      const matchBy =
        typeof stepCfg.matchBy === 'string' ? stepCfg.matchBy : 'all';
      const groups = detectDriveDuplicates(ctx.driveFiles, matchBy);
      ctx.driveDuplicateGroups = groups;
      ctx.driveReport.searchedCount = Math.max(
        ctx.driveReport.searchedCount,
        ctx.driveFiles.length
      );
      ctx.driveReport.sharedDrivesChecked = Math.max(
        ctx.driveReport.sharedDrivesChecked,
        ctx.driveSharedDrivesCount
      );
      ctx.driveReport.duplicateGroups = groups;

      if (groups.length > 0) {
        ctx.detectedDuplicates.push({
          source: 'drive',
          names: groups.map(
            (g) => `${g.files[0]?.name || 'File'} (${g.matchReason})`
          ),
        });
      }

      const totalDupFiles = groups.reduce((acc, g) => acc + g.files.length, 0);
      ctx.summaryNotes.push(
        groups.length > 0
          ? `Detected ${groups.length} duplicate group(s) (${totalDupFiles} files) using ID, checksum, size, and name checks. Nothing deleted.`
          : `Checked ${ctx.driveFiles.length} Drive file(s); 0 duplicate groups found.`
      );

      return {
        outcomeStatus: 'succeeded',
        detail:
          groups.length > 0
            ? `Inspected ${ctx.driveFiles.length} file(s); found ${groups.length} potential duplicate group(s) (${totalDupFiles} files via ID/checksum/name). No files deleted.`
            : `Inspected ${ctx.driveFiles.length} Drive file(s); no potential duplicates found.`,
        itemsProcessed: ctx.driveFiles.length,
      };
    }

    case 'drive_identify_old_files': {
      const stepCfg = step.config ?? {};
      if (ctx.driveFiles.length === 0 && !ctx.driveTriggerScanned) {
        const searchRes = await fetchRecentDriveFiles(ctx.uid, {
          folderName:
            typeof stepCfg.folderName === 'string'
              ? stepCfg.folderName
              : undefined,
          onlyOwnedByMe: stepCfg.onlyOwnedByMe === true,
          includeSharedDrives: stepCfg.includeSharedDrives !== false,
          maxFiles: resolvePositiveIntConfig(stepCfg.maxFiles, 150, 1, 500),
          requiredScopes,
        });
        ctx.driveFiles = searchRes.files;
        ctx.driveSharedDrivesCount = searchRes.sharedDrivesCount;
      }

      const inactiveDays = resolvePositiveIntConfig(
        stepCfg.inactiveDays,
        90,
        1,
        3650
      );
      const oldFiles = identifyOldOrUnusedDriveFiles(
        ctx.driveFiles,
        inactiveDays
      );
      ctx.driveOldFiles = oldFiles;
      ctx.driveReport.searchedCount = Math.max(
        ctx.driveReport.searchedCount,
        ctx.driveFiles.length
      );
      ctx.driveReport.oldOrUnusedFiles = oldFiles;

      ctx.summaryNotes.push(
        oldFiles.length > 0
          ? `Identified ${oldFiles.length} old/unused Drive file(s) inactive for >= ${inactiveDays} days. Never deleted automatically.`
          : `Checked ${ctx.driveFiles.length} Drive file(s); none inactive >= ${inactiveDays} days.`
      );

      return {
        outcomeStatus: 'succeeded',
        detail: `Audited ${ctx.driveFiles.length} Drive file(s); flagged ${oldFiles.length} old or unused file(s) (>= ${inactiveDays} days inactive). Never deleted automatically.`,
        itemsProcessed: oldFiles.length,
      };
    }

    case 'drive_organize_or_rename_file': {
      const planned =
        ctx.drivePlannedOperations.length > 0
          ? ctx.drivePlannedOperations
          : await prepareDrivePlanAndContext(step, ctx, requiredScopes);

      const result = await executeApprovedDriveOperations(
        makeDriveApiFetcher(ctx.uid, requiredScopes),
        planned,
        { requiredScopes }
      );

      ctx.driveReport.appliedCount += result.applied.length;
      ctx.driveReport.skippedPermissionCount = result.skippedPermission.filter(
        (o) => o.actionKind === 'skip_permission'
      ).length;
      ctx.driveReport.duplicateSkippedCount = result.skippedDuplicates.length;
      ctx.driveReport.uncertainCount = result.pendingClarification.length;
      ctx.driveReport.errorCount += result.errors.length;
      ctx.driveReport.permissionErrors = result.skippedPermission
        .filter((o) => o.actionKind === 'skip_permission')
        .map((p) => `${p.currentName}: ${p.skipReason || 'Permission restricted'}`)
        .concat(result.errors.map((e) => `${e.fileName}: ${e.message}`))
        .slice(0, 12);

      const appliedById = new Map(result.applied.map((op) => [op.fileId, op]));
      const permById = new Map(
        result.skippedPermission.map((op) => [op.fileId, op])
      );
      ctx.drivePlannedOperations = planned.map(
        (op) => appliedById.get(op.fileId) ?? permById.get(op.fileId) ?? op
      );
      ctx.driveReport.plannedOperations = ctx.drivePlannedOperations;

      if (ctx.workflowId) {
        const filesById = new Map(ctx.driveFiles.map((f) => [f.id, f]));
        const handledToRecord: Array<{
          fileId: string;
          fileName: string;
          modifiedTime?: string;
          outcome: 'organised' | 'user_skipped';
        }> = result.applied.map((op) => ({
          fileId: op.fileId,
          fileName: op.proposedName || op.currentName,
          modifiedTime: filesById.get(op.fileId)?.modifiedTime,
          outcome: 'organised',
        }));
        for (const op of planned) {
          if (op.actionKind === 'noop' && op.userDecision === 'skip') {
            handledToRecord.push({
              fileId: op.fileId,
              fileName: op.currentName,
              modifiedTime: filesById.get(op.fileId)?.modifiedTime,
              outcome: 'user_skipped',
            });
          }
        }
        if (handledToRecord.length > 0) {
          await recordDriveFilesHandled({
            db: getAdminFirestore(),
            uid: ctx.uid,
            workflowId: ctx.workflowId,
            executionId: ctx.executionId,
            files: handledToRecord,
          }).catch(() => undefined);
        }
      }

      const hasDriveErrors = result.errors.length > 0;
      const narrative = buildDriveCompletionNarrative({
        report: ctx.driveReport,
        appliedOperations: result.applied,
        status: hasDriveErrors ? 'failed' : 'succeeded',
      });
      ctx.driveReport.completionSummary = narrative;
      ctx.summaryNotes.push(narrative);

      if (hasDriveErrors) {
        return {
          outcomeStatus: 'failed',
          detail: `${narrative} (${result.errors[0].fileName}: ${result.errors[0].message})`,
          itemsProcessed: result.applied.length,
        };
      }

      return {
        outcomeStatus: 'succeeded',
        detail: narrative,
        itemsProcessed: result.applied.length,
      };
    }

    case 'sheets_append_row': {
      const sheetName =
        typeof step.config.spreadsheetName === 'string' &&
        !isPlaceholderTargetValue(step.config.spreadsheetName)
          ? step.config.spreadsheetName
          : ctx.spec.destinationResources.find((d) => d.serviceId === 'sheets')
              ?.targetName || 'FlowPilot Automation Tracker';
      const customTab =
        typeof step.config.sheetTab === 'string' && step.config.sheetTab.trim()
          ? step.config.sheetTab.trim()
          : undefined;
      const skipDuplicates = step.config.skipDuplicates !== false;
      const duplicateCheckBy = step.config.duplicateCheckBy;

      const targetSheet =
        (await resolveSpreadsheetForWorkflowStep(
          ctx,
          step,
          true,
          requiredScopes
        )) ??
        (await resolveOrCreateSpreadsheet(
          ctx.uid,
          sheetName,
          true,
          customTab
        ));

      const existingRes = await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'sheets',
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          targetSheet.spreadsheetId
        )}/values/${encodeURIComponent(`${targetSheet.sheetTab}!A1:Z2000`)}`,
        requiredScopes,
      });
      const existingData = (await existingRes.json().catch(() => ({}))) as {
        values?: string[][];
      };
      const existingRows = Array.isArray(existingData.values)
        ? existingData.values
        : [];
      ctx.sheetsData = {
        spreadsheetId: targetSheet.spreadsheetId,
        spreadsheetName: targetSheet.title,
        sheetTab: targetSheet.sheetTab,
        rows: existingRows,
      };

      const isInvoiceContext =
        ctx.spec.orderedActions.some((a) => a.actionType === 'gmail_extract_fields') &&
        (/\b(invoice|receipt|billing|expenses?)\b/i.test(
          `${ctx.workflowName} ${ctx.spec.instructionSummary}`
        ) ||
          ctx.spec.triggerConfig?.invoiceOnly === true);

      const configuredColumns = parseConfiguredFieldList(step.config.columns, []);
      const isAssistantSheetSetup =
        ctx.workflowName === 'AI Assistant' && ctx.extractedRecords.length === 0;

      const headers =
        existingRows.length > 0 && existingRows[0].length > 0
          ? existingRows[0]
          : configuredColumns.length > 0
            ? configuredColumns
            : isInvoiceContext
              ? [...DEFAULT_INVOICE_SHEET_COLUMNS]
              : [
                  'FlowPilot Row Key',
                  'Workflow',
                  'Date',
                  'Source / Sender',
                  'Subject / Summary',
                  'Amount / Status',
                ];

      const sheetDupIndex = buildSheetDuplicateIndex(existingRows);
      const rowsToAppend: string[][] = [];
      if (existingRows.length === 0) {
        rowsToAppend.push(headers);
      }

      const sourceRecords =
        ctx.extractedRecords.length > 0
          ? ctx.extractedRecords
          : isInvoiceContext || isAssistantSheetSetup
            ? []
            : [
                {
                  messageId: ctx.executionId,
                  date: new Date().toISOString().slice(0, 10),
                  sender: ctx.accountEmails.gmail || ctx.uid,
                  subject: ctx.workflowName,
                  amount: 'Processed',
                },
              ];

      let skippedDupRows = 0;
      const recordedForLedger: {
        rec: Record<string, string>;
        candidateIds: string[];
        dedupeKey: string;
        driveFileId?: string;
        driveFileName?: string;
      }[] = [];

      const mapInvoiceColumnValue = (
        colName: string,
        rec: Record<string, string>,
        dedupeKey: string,
        rowKey: string,
        driveFileName: string,
        driveWebLink: string,
        nowIso: string
      ): string => {
        const lowerCol = colName.trim().toLowerCase();
        if (lowerCol === 'invoice key' || lowerCol === 'flowpilot row key' || lowerCol === 'row key') {
          return dedupeKey || rowKey;
        }
        if (lowerCol.includes('invoice number') || lowerCol === 'invoice #' || lowerCol === 'invoice id') {
          return rec.invoiceNumber || '';
        }
        if (lowerCol === 'vendor' || lowerCol === 'supplier') {
          return rec.vendor || rec.sender || '';
        }
        if (lowerCol === 'category' || lowerCol === 'classification') {
          return rec.category || '';
        }
        if (lowerCol === 'invoice date' || lowerCol === 'date') {
          return rec.invoiceDate || rec.date || '';
        }
        if (lowerCol === 'due date') {
          return rec.dueDate || '';
        }
        if (lowerCol === 'currency') {
          return rec.currency || '';
        }
        if (lowerCol === 'total amount' || lowerCol === 'amount') {
          return rec.formattedAmount || rec.amount || rec.totalAmount || '';
        }
        if (lowerCol === 'status') {
          return rec.status || 'Processed';
        }
        if (lowerCol.includes('pdf') || lowerCol.includes('file')) {
          return driveFileName;
        }
        if (lowerCol.includes('drive') || lowerCol.includes('link')) {
          return driveWebLink;
        }
        if (lowerCol.includes('message id')) {
          return rec.messageId || '';
        }
        if (lowerCol.includes('processed')) {
          return nowIso;
        }
        if (lowerCol === 'workflow') return ctx.workflowName;
        if (lowerCol.includes('sender')) return rec.sender || 'Workspace';
        if (lowerCol.includes('subject')) return rec.subject || ctx.workflowName;
        return rec[colName] || '';
      };

      const nowIso = new Date().toISOString();
      for (const rec of sourceRecords) {
        const savedDrive = ctx.savedDriveFiles.find(
          (f) => f.messageId === rec.messageId
        );
        const driveFileName =
          rec.driveFileName || savedDrive?.fileName || rec.attachmentFilename || '';
        const driveWebLink =
          rec.driveWebViewLink || savedDrive?.webViewLink || '';
        const fps = computeInvoiceFingerprints(
          rec,
          savedDrive?.sha256 || rec.attachmentSha256
        );
        const dedupeKey = rec.dedupeKey || fps.dedupeKey;
        const rowKey = `${ctx.workflowId}:${rec.messageId || ctx.executionId}`;

        if (skipDuplicates || (ctx.attemptNumber ?? 1) > 1) {
          if (rec.duplicateStatus === 'duplicate_skipped') {
            skippedDupRows += 1;
            continue;
          }

          const ledgerMatch = await checkProcessedInvoicesLedger(
            ctx.uid,
            fps.candidateIds
          );
          const sheetMatch = isInvoiceRowInSheet(
            rec,
            dedupeKey,
            rowKey,
            sheetDupIndex,
            duplicateCheckBy
          );

          if (ledgerMatch.matched || sheetMatch.isDuplicate) {
            rec.duplicateStatus = 'duplicate_skipped';
            rec.duplicateReason =
              sheetMatch.reason || 'Invoice already processed previously.';
            if (
              !ctx.skippedDuplicates.some((d) => d.dedupeKey === dedupeKey)
            ) {
              ctx.skippedDuplicates.push({
                messageId: rec.messageId || '',
                vendor: rec.vendor || 'Vendor',
                invoiceNumber: rec.invoiceNumber || '',
                dedupeKey,
                reason: rec.duplicateReason,
              });
            }
            skippedDupRows += 1;
            continue;
          }
        }

        if (isInvoiceContext) {
          const mappedRow = headers.map((h) =>
            mapInvoiceColumnValue(
              h,
              rec,
              dedupeKey,
              rowKey,
              driveFileName,
              driveWebLink,
              nowIso
            )
          );
          rowsToAppend.push(mappedRow);
        } else {
          rowsToAppend.push([
            rowKey,
            ctx.workflowName,
            rec.date || nowIso.slice(0, 10),
            rec.sender || 'Workspace',
            rec.subject || ctx.workflowName,
            rec.amount || 'Processed',
          ]);
        }

        // Add into in-memory sheetDupIndex to block duplicates within the same batch too
        sheetDupIndex.rowKeys.add(dedupeKey.toLowerCase());
        sheetDupIndex.rowKeys.add(rowKey.toLowerCase());
        if (rec.messageId) sheetDupIndex.messageIds.add(rec.messageId);

        recordedForLedger.push({
          rec,
          candidateIds: fps.candidateIds,
          dedupeKey,
          driveFileId: rec.driveFileId || savedDrive?.fileId,
          driveFileName,
        });
      }

      if (rowsToAppend.length === 0) {
        return {
          outcomeStatus: 'succeeded',
          detail:
            skippedDupRows > 0
              ? `Skipped appending to "${targetSheet.title}" — ${skippedDupRows} duplicate row(s) already recorded.`
              : `No new invoice rows to append to "${targetSheet.title}".`,
          itemsProcessed: 0,
        };
      }

      await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'sheets',
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          targetSheet.spreadsheetId
        )}/values/${encodeURIComponent(
          `${targetSheet.sheetTab}!A1`
        )}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: rowsToAppend }),
        requiredScopes,
      });

      const appendedDataRows =
        existingRows.length === 0
          ? Math.max(0, rowsToAppend.length - 1)
          : rowsToAppend.length;

      ctx.sheetsUpdatedRows += appendedDataRows;

      const dataRowsOnly =
        existingRows.length === 0 ? rowsToAppend.slice(1) : rowsToAppend;
      const firstWrittenRowNumber =
        existingRows.length === 0 ? 2 : existingRows.length + 1;

      const colIndexToA1Col = (idx: number) => {
        let n = idx + 1;
        let out = '';
        while (n > 0) {
          const rem = (n - 1) % 26;
          out = String.fromCharCode(65 + rem) + out;
          n = Math.floor((n - 1) / 26);
        }
        return out;
      };

      const cellChanges = dataRowsOnly.flatMap((rowValues, rIdx) => {
        const sheetRowNum = firstWrittenRowNumber + rIdx;
        return rowValues
          .map((val, cIdx) => {
            if (!val) return null;
            const colHeader = headers[cIdx] || `Column ${cIdx + 1}`;
            const a1 = `'${targetSheet.sheetTab}'!${colIndexToA1Col(cIdx)}${sheetRowNum}`;
            return {
              changeId: `append-r${sheetRowNum}-c${cIdx}`,
              a1Notation: a1,
              sheetTab: targetSheet.sheetTab,
              rowNumber: sheetRowNum,
              colIndex: cIdx,
              columnHeader: colHeader,
              currentValue: '(empty)',
              proposedValue: val,
              isFormula: false,
              isProtected: false,
              actionKind: 'update' as const,
              reason: `Added from email/attachment into ${colHeader}`,
              selected: true,
            };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null);
      });

      const previewCore = {
        operationType: 'append_rows' as const,
        spreadsheetId: targetSheet.spreadsheetId,
        spreadsheetTitle: targetSheet.title,
        sheetTab: targetSheet.sheetTab,
        cellChanges: cellChanges.slice(0, 60),
        appendedRows: dataRowsOnly.map((vals, i) => ({
          rowId: `row-${firstWrittenRowNumber + i}`,
          values: vals,
          duplicateStatus: 'unique' as const,
        })),
        skippedFormulaCount: 0,
        skippedProtectedCount: 0,
        skippedDuplicateCount: skippedDupRows,
        readyChangeCount: appendedDataRows,
        warnings: [],
        summary: `Added ${appendedDataRows} new ${
          appendedDataRows === 1 ? 'row' : 'rows'
        } into "${targetSheet.title}" (${targetSheet.sheetTab})${
          skippedDupRows > 0 ? ` (${skippedDupRows} duplicate skipped)` : ''
        }.`,
      };

      ctx.sheetsPreview = {
        planId: `append-${ctx.executionId}`,
        planHash: computeSheetsPlanHash(previewCore),
        ...previewCore,
        createdAtMs: Date.now(),
      };

      // Persist fingerprints ONLY after Sheets append succeeds
      if (isInvoiceContext) {
        for (const item of recordedForLedger) {
          await recordProcessedInvoiceFingerprints({
            uid: ctx.uid,
            workflowId: ctx.workflowId,
            executionId: ctx.executionId,
            record: item.rec,
            candidateIds: item.candidateIds,
            dedupeKey: item.dedupeKey,
            driveFileId: item.driveFileId,
            driveFileName: item.driveFileName,
            spreadsheetId: targetSheet.spreadsheetId,
            spreadsheetTitle: targetSheet.title,
          });
        }
      }

      const createdHeadersOnly =
        existingRows.length === 0 && appendedDataRows === 0 && rowsToAppend.length === 1;
      const statusDetail = createdHeadersOnly
        ? `Created Google Sheet "${targetSheet.title}" (${targetSheet.sheetTab}) with ${headers.length} columns: ${headers.join(', ')}.`
        : `Appended ${appendedDataRows} unique row(s) to Google Sheet "${targetSheet.title}" (${targetSheet.sheetTab})${
            skippedDupRows > 0 ? ` (${skippedDupRows} duplicate skipped)` : ''
          }.`;

      await recordSheetsAuditLog({
        uid: ctx.uid,
        source: 'workflow',
        executionId: ctx.executionId,
        workflowId: ctx.workflowId,
        operationType: 'append_rows',
        spreadsheetId: targetSheet.spreadsheetId,
        spreadsheetTitle: targetSheet.title,
        sheetTab: targetSheet.sheetTab,
        status: 'applied',
        cellsModified: 0,
        rowsAppended: appendedDataRows,
        skippedFormulas: 0,
        skippedProtected: 0,
        skippedDuplicates: skippedDupRows,
        summary: statusDetail,
      });

      return {
        outcomeStatus: 'succeeded',
        detail: statusDetail,
        itemsProcessed: createdHeadersOnly ? headers.length : appendedDataRows,
      };
    }

    case 'sheets_read_data': {
      const target = await resolveSpreadsheetForWorkflowStep(ctx, step, false, requiredScopes);
      if (!target) {
        const searchHint = extractSpreadsheetSearchHint({
          config: step.config,
          targetName: ctx.spec.destinationResources.find((d) => d.serviceId === 'sheets')
            ?.targetName,
          stepLabel: step.label,
          stepDescription: step.description,
          instructionSummary: ctx.spec.instructionSummary,
        });
        return {
          outcomeStatus: 'failed',
          detail: `Target spreadsheet${searchHint ? ` "${searchHint}"` : ''} could not be found in Google Drive. Check the sheet name or Drive metadata permission in Connections.`,
          itemsProcessed: 0,
        };
      }
      const apiFetch = makeSheetsApiFetcher(ctx.uid, requiredScopes);
      const maxRows =
        typeof step.config.maxRows === 'number' && step.config.maxRows > 0
          ? Math.min(2500, step.config.maxRows)
          : 1000;
      const { metadata, matrix } = await readWorksheetDataPaginated(apiFetch, {
        spreadsheetId: target.spreadsheetId,
        sheetTab: target.sheetTab,
        maxRows,
        requiredScopes,
      });
      ctx.sheetsData = {
        spreadsheetId: metadata.spreadsheetId,
        spreadsheetName: metadata.title,
        sheetTab: matrix.sheetTab,
        webViewLink:
          target.webViewLink ||
          `https://docs.google.com/spreadsheets/d/${encodeURIComponent(
            metadata.spreadsheetId
          )}/edit`,
        rows: [matrix.headers, ...matrix.rows],
      };

      const requiredCols = parseConfigColumnList(step.config.requiredColumns);
      const missingRes = identifyMissingValues({
        matrix,
        requiredColumns: requiredCols.length > 0 ? requiredCols : undefined,
      });
      ctx.sheetsPreview = missingRes.preview;
      ctx.summaryNotes.push(
        `Read ${matrix.rows.length} row(s) from "${metadata.title}" (${matrix.sheetTab}): ${matrix.formulaCellCount} formulas, ${missingRes.report.totalMissingCount} missing values.`
      );
      return {
        outcomeStatus: 'succeeded',
        detail: `Read ${matrix.rows.length} row(s) from "${metadata.title}" (${matrix.sheetTab}) — ${missingRes.report.totalMissingCount} missing cell(s), ${matrix.formulaCellCount} formula(s) preserved.`,
        itemsProcessed: matrix.rows.length,
      };
    }

    case 'sheets_update_cells':
    case 'sheets_clean_or_deduplicate':
    case 'sheets_generate_calculations': {
      const target = await resolveSpreadsheetForWorkflowStep(ctx, step, false, requiredScopes);
      if (!target) {
        return {
          outcomeStatus: 'succeeded',
          detail: 'Target spreadsheet does not exist yet; scanned 0 rows cleanly.',
          itemsProcessed: 0,
        };
      }

      const apiFetch = makeSheetsApiFetcher(ctx.uid, requiredScopes);
      let plan = ctx.sheetsPreview;
      if (!plan || plan.spreadsheetId !== target.spreadsheetId) {
        const maxRows =
          typeof step.config.maxRows === 'number' && step.config.maxRows > 0
            ? Math.min(2500, step.config.maxRows)
            : 1000;
        const { metadata, matrix } = await readWorksheetDataPaginated(apiFetch, {
          spreadsheetId: target.spreadsheetId,
          sheetTab: target.sheetTab,
          maxRows,
          requiredScopes,
        });
        ctx.sheetsData = {
          spreadsheetId: metadata.spreadsheetId,
          spreadsheetName: metadata.title,
          sheetTab: matrix.sheetTab,
          rows: [matrix.headers, ...matrix.rows],
        };
        plan = buildWorkflowSheetsPreviewPlan({ step, metadata, matrix });
        ctx.sheetsPreview = plan;
      }

      if (step.config.dryRun === true || plan.readyChangeCount === 0) {
        return {
          outcomeStatus: 'succeeded',
          detail: `${plan.summary}${
            step.config.dryRun === true ? ' (dry-run preview mode)' : ''
          }`,
          itemsProcessed: plan.duplicateReport?.duplicateRowCount ?? plan.missingReport?.totalMissingCount ?? 0,
        };
      }

      const approvedIds = plan.cellChanges
        .filter((c) => {
          if (c.isFormula || c.isProtected || c.actionKind === 'noop') return false;
          const userDecision = ctx.sheetsUserDecisions?.[c.changeId];
          if (userDecision === 'skip') return false;
          if (userDecision === 'apply') return true;
          return c.selected !== false;
        })
        .map((c) => c.changeId);

      const applyRes = await applyApprovedSheetsPlan({
        uid: ctx.uid,
        apiFetch,
        plan,
        approvedChangeIds: approvedIds,
        source: 'workflow',
        executionId: ctx.executionId,
        workflowId: ctx.workflowId,
      });

      ctx.sheetsUpdatedRows += applyRes.cellsModified;
      ctx.summaryNotes.push(applyRes.summary);

      return {
        outcomeStatus: 'succeeded',
        detail: `${applyRes.summary} (${applyRes.skippedFormulas} formula(s) and ${applyRes.skippedProtected} protected cell(s) preserved).`,
        itemsProcessed: applyRes.cellsModified,
      };
    }

    case 'sheets_generate_summary_report': {
      const target = await resolveSpreadsheetForWorkflowStep(ctx, step, false, requiredScopes);
      if (!target) {
        return {
          outcomeStatus: 'succeeded',
          detail: 'Target spreadsheet does not exist yet; scanned 0 rows cleanly.',
          itemsProcessed: 0,
        };
      }

      const apiFetch = makeSheetsApiFetcher(ctx.uid, requiredScopes);
      const maxRows =
        typeof step.config.maxRows === 'number' && step.config.maxRows > 0
          ? Math.min(2500, step.config.maxRows)
          : 1000;
      const { metadata, matrix } = await readWorksheetDataPaginated(apiFetch, {
        spreadsheetId: target.spreadsheetId,
        sheetTab: target.sheetTab,
        maxRows,
        requiredScopes,
      });
      ctx.sheetsData = {
        spreadsheetId: metadata.spreadsheetId,
        spreadsheetName: metadata.title,
        sheetTab: matrix.sheetTab,
        rows: [matrix.headers, ...matrix.rows],
      };

      const pipelineResult = await runAutomatedSheetsReportingPipeline({
        uid: ctx.uid,
        workflowId: ctx.workflowId,
        workflowName: ctx.workflowName,
        executionId: ctx.executionId,
        instruction: [ctx.spec.instructionSummary, step.description].filter(Boolean).join(' '),
        config: step.config,
        metadata,
        matrix,
        accountEmail: ctx.accountEmails.gmail,
        makeSheetsFetcher: (scopes) => makeSheetsApiFetcher(ctx.uid, scopes),
        makeDriveFetcher: (scopes) => makeDriveApiFetcher(ctx.uid, scopes),
        sendGmailRaw: async (rawMimeBase64Url) => {
          const sendRes = await googleApiFetch({
            uid: ctx.uid,
            serviceId: 'gmail',
            url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ raw: rawMimeBase64Url }),
            requiredScopes: ['https://www.googleapis.com/auth/gmail.send'],
          });
          return (await sendRes.json().catch(() => ({}))) as { id?: string };
        },
        verifyGmailReportNotAlreadySent: async (idemKey, targetEmail) => {
          const gmailRecord = await getStoredIntegrationRecord(
            ctx.uid,
            'gmail'
          ).catch(() => null);
          const hit = await verifyGmailReplyOrSendAlreadySentRemote({
            apiFetch: (req) =>
              googleApiFetch({
                uid: ctx.uid,
                serviceId: 'gmail',
                url: req.url,
                requiredScopes: req.requiredScopes ?? [
                  'https://www.googleapis.com/auth/gmail.readonly',
                ],
              }),
            grantedScopes: gmailRecord?.grantedScopes,
            idempotencyHeaderValue: idemKey,
            toAddress: targetEmail,
          });
          return hit ? { id: hit.id } : null;
        },
      });

      if (pipelineResult.status === 'structure_changed_paused') {
        ctx.sheetsStructureAlert = pipelineResult.alert;
        ctx.pauseWorkflowOnStructureChange = true;
        ctx.summaryNotes.push(pipelineResult.alert.summary);
        return {
          outcomeStatus: 'failed',
          detail: pipelineResult.alert.summary,
          itemsProcessed: 0,
        };
      }

      const report = pipelineResult.report;
      ctx.sheetsAutomatedReport = report;

      // Also populate summaryReport/preview for backward-compatible viewers
      const groupBy =
        typeof step.config.groupBy === 'string' && step.config.groupBy.trim()
          ? step.config.groupBy.trim()
          : undefined;
      const summaryTabName =
        typeof step.config.summaryTabName === 'string' &&
        step.config.summaryTabName.trim()
          ? step.config.summaryTabName.trim()
          : undefined;
      const legacy = generateSheetSummaryReport({
        matrix,
        groupBy,
        summaryTabName,
      });
      ctx.sheetsSummaryReport = legacy.report;
      ctx.sheetsPreview = legacy.preview;
      ctx.summaryNotes.push(report.narrative);

      const savedDests = report.savedDestinations
        .filter((d) => d.status === 'saved' && d.destination !== 'in_app')
        .map((d) => d.targetLabel);
      const failedDests = report.savedDestinations.filter(
        (d) => d.status === 'failed'
      );
      const destNote = savedDests.length > 0 ? ` Saved to ${savedDests.join(', ')}.` : '';

      if (failedDests.length > 0) {
        const failDetail = failedDests
          .map((d) => `${d.targetLabel}: ${d.detail || 'delivery failed'}`)
          .join('; ');
        return {
          outcomeStatus: 'failed',
          detail: `Report generated, but destination delivery failed (${failDetail}).`,
          itemsProcessed: matrix.rows.length,
        };
      }

      return {
        outcomeStatus: 'succeeded',
        detail: `${report.headline} (${report.sourceDataRange.fullRangeA1}).${destNote}`,
        itemsProcessed: matrix.rows.length,
      };
    }

    case 'sheets_compare_data': {
      const leftTarget = await resolveSpreadsheetForWorkflowStep(ctx, step, false, requiredScopes);
      if (!leftTarget) {
        return {
          outcomeStatus: 'succeeded',
          detail: 'Primary comparison spreadsheet not found.',
          itemsProcessed: 0,
        };
      }
      const apiFetch = makeSheetsApiFetcher(ctx.uid, requiredScopes);
      const maxRows =
        typeof step.config.maxRows === 'number' && step.config.maxRows > 0
          ? Math.min(2500, step.config.maxRows)
          : 1000;

      const leftRead = await readWorksheetDataPaginated(apiFetch, {
        spreadsheetId: leftTarget.spreadsheetId,
        sheetTab: leftTarget.sheetTab,
        maxRows,
        requiredScopes,
      });

      const rightSpreadsheetId =
        typeof step.config.compareSpreadsheetId === 'string' &&
        step.config.compareSpreadsheetId.trim()
          ? extractSpreadsheetIdFromInput(step.config.compareSpreadsheetId)
          : typeof step.config.compareSpreadsheetName === 'string' &&
              !isPlaceholderTargetValue(step.config.compareSpreadsheetName)
            ? (
                await resolveOrCreateSpreadsheet(
                  ctx.uid,
                  step.config.compareSpreadsheetName,
                  false
                )
              ).spreadsheetId
            : leftTarget.spreadsheetId;

      const rightTab =
        typeof step.config.compareSheetTab === 'string' &&
        step.config.compareSheetTab.trim()
          ? step.config.compareSheetTab.trim()
          : leftRead.metadata.sheets[1]?.title ?? leftTarget.sheetTab;

      const rightRead = await readWorksheetDataPaginated(apiFetch, {
        spreadsheetId: rightSpreadsheetId,
        sheetTab: rightTab,
        maxRows,
        requiredScopes,
      });

      const keyColumns = parseConfigColumnList(step.config.keyColumns);
      const { comparison, preview } = compareWorksheets({
        left: leftRead.matrix,
        right: rightRead.matrix,
        keyColumns: keyColumns.length > 0 ? keyColumns : undefined,
      });

      ctx.sheetsComparison = comparison;
      ctx.sheetsPreview = preview;
      ctx.summaryNotes.push(preview.summary);

      const diffCount =
        comparison.addedRows.length +
        comparison.removedRows.length +
        comparison.modifiedCells.length;

      return {
        outcomeStatus: 'succeeded',
        detail: preview.summary,
        itemsProcessed: Math.max(diffCount, comparison.leftRowCount),
      };
    }

    case 'calendar_read_events': {
      const calState = await prepareCalendarContextWithApi({
        ctx,
        stepConfig: step.config,
        requiredScopes,
        includeFreeBusy: true,
      });
      ctx.calendarEvents = calState.events;
      const preview = await buildCalendarPreviewPlan({
        ctx,
        stepConfig: step.config ?? {},
        operationKind: 'read_events',
        prefs: calState.prefs,
        events: calState.events,
        busyBlocks: calState.busyBlocks,
        nowMs: calState.nowMs,
      });
      ctx.calendarPreview = preview;
      ctx.calendarReport = {
        calendarId: calState.prefs.calendarId,
        calendarName: calState.prefs.calendarName,
        ...(calState.prefs.calendarAccountEmail
          ? { calendarAccountEmail: calState.prefs.calendarAccountEmail }
          : {}),
        timeZone: calState.prefs.timeZone,
        operationKind: 'read_events',
        eventsReadCount: calState.events.length,
        upcomingMeetingsCount: calState.events.length,
        conflictCount: preview.conflicts.length,
        suggestedSlotCount: preview.suggestedSlots.length,
        createdCount: 0,
        updatedCount: 0,
        cancelledCount: 0,
        reminderUpdatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        attendeesNotifiedCount: 0,
        availabilityChecked: true,
        summary: `Read ${calState.events.length} upcoming event(s) from "${calState.prefs.calendarName}" (${calState.prefs.timeZone}).`,
        appliedChanges: [],
        upcomingEvents: preview.upcomingEvents,
        conflicts: preview.conflicts,
        suggestedSlots: preview.suggestedSlots,
        generatedAtMs: Date.now(),
      };
      ctx.summaryNotes.push(ctx.calendarReport.summary);
      return {
        outcomeStatus: 'succeeded',
        detail: ctx.calendarReport.summary,
        itemsProcessed: calState.events.length,
      };
    }

    case 'calendar_check_availability': {
      const calState = await prepareCalendarContextWithApi({
        ctx,
        stepConfig: step.config,
        requiredScopes,
        includeFreeBusy: true,
      });
      ctx.calendarEvents = calState.events;
      const preview = await buildCalendarPreviewPlan({
        ctx,
        stepConfig: step.config ?? {},
        operationKind: 'check_availability',
        prefs: calState.prefs,
        events: calState.events,
        busyBlocks: calState.busyBlocks,
        nowMs: calState.nowMs,
      });
      ctx.calendarPreview = preview;
      ctx.calendarReport = {
        calendarId: calState.prefs.calendarId,
        calendarName: calState.prefs.calendarName,
        ...(calState.prefs.calendarAccountEmail
          ? { calendarAccountEmail: calState.prefs.calendarAccountEmail }
          : {}),
        timeZone: calState.prefs.timeZone,
        operationKind: 'check_availability',
        eventsReadCount: calState.events.length,
        upcomingMeetingsCount: calState.events.length,
        conflictCount: preview.conflicts.length,
        suggestedSlotCount: preview.suggestedSlots.length,
        createdCount: 0,
        updatedCount: 0,
        cancelledCount: 0,
        reminderUpdatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        attendeesNotifiedCount: 0,
        availabilityChecked: true,
        summary: preview.availability?.summary || preview.summary,
        appliedChanges: [],
        upcomingEvents: preview.upcomingEvents,
        conflicts: preview.conflicts,
        suggestedSlots: preview.suggestedSlots,
        ...(preview.availability ? { availability: preview.availability } : {}),
        generatedAtMs: Date.now(),
      };
      ctx.summaryNotes.push(ctx.calendarReport.summary);
      return {
        outcomeStatus: 'succeeded',
        detail: ctx.calendarReport.summary,
        itemsProcessed: Math.max(calState.events.length, preview.suggestedSlots.length),
      };
    }

    case 'calendar_detect_conflicts': {
      const calState = await prepareCalendarContextWithApi({
        ctx,
        stepConfig: step.config,
        requiredScopes,
        includeFreeBusy: true,
      });
      ctx.calendarEvents = calState.events;
      const richConflicts = detectCalendarConflicts(
        calState.events,
        calState.prefs.bufferMinutes,
        calState.prefs.timeZone,
        {
          includeAllDay: step.config?.includeAllDay === true,
          includeDeclined: step.config?.includeDeclined === true,
        }
      );
      ctx.detectedConflicts = richConflicts.map((c) => ({
        eventA: c.eventA.summary,
        eventB: c.eventB?.summary || '',
        overlapWindow: c.summary,
      }));
      const preview = await buildCalendarPreviewPlan({
        ctx,
        stepConfig: step.config ?? {},
        operationKind: 'detect_conflicts',
        prefs: calState.prefs,
        events: calState.events,
        busyBlocks: calState.busyBlocks,
        nowMs: calState.nowMs,
      });
      ctx.calendarPreview = preview;
      const summary =
        richConflicts.length > 0
          ? `Reviewed ${calState.events.length} event(s) in ${calState.prefs.timeZone} and identified ${richConflicts.length} scheduling conflict(s) / buffer violation(s).`
          : `Reviewed ${calState.events.length} upcoming event(s) in ${calState.prefs.timeZone}; 0 scheduling conflicts found.`;
      ctx.calendarReport = {
        calendarId: calState.prefs.calendarId,
        calendarName: calState.prefs.calendarName,
        ...(calState.prefs.calendarAccountEmail
          ? { calendarAccountEmail: calState.prefs.calendarAccountEmail }
          : {}),
        timeZone: calState.prefs.timeZone,
        operationKind: 'detect_conflicts',
        eventsReadCount: calState.events.length,
        upcomingMeetingsCount: calState.events.length,
        conflictCount: richConflicts.length,
        suggestedSlotCount: preview.suggestedSlots.length,
        createdCount: 0,
        updatedCount: 0,
        cancelledCount: 0,
        reminderUpdatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        attendeesNotifiedCount: 0,
        availabilityChecked: true,
        summary,
        appliedChanges: [],
        upcomingEvents: preview.upcomingEvents,
        conflicts: richConflicts,
        suggestedSlots: preview.suggestedSlots,
        generatedAtMs: Date.now(),
      };
      ctx.summaryNotes.push(summary);
      return {
        outcomeStatus: 'succeeded',
        detail: summary,
        itemsProcessed: calState.events.length,
      };
    }

    case 'calendar_suggest_slots': {
      const calState = await prepareCalendarContextWithApi({
        ctx,
        stepConfig: step.config,
        requiredScopes,
        includeFreeBusy: true,
      });
      ctx.calendarEvents = calState.events;
      const defaultSlotCap = ctx.gmailMessages.length > 0 ? 3 : 6;
      const maxSlots =
        typeof step.config?.maxSlots === 'number' && step.config.maxSlots > 0
          ? Math.min(15, step.config.maxSlots)
          : defaultSlotCap;

      const preview = await buildCalendarPreviewPlan({
        ctx,
        stepConfig: step.config ?? {},
        operationKind: 'suggest_slots',
        prefs: calState.prefs,
        events: calState.events,
        busyBlocks: calState.busyBlocks,
        nowMs: calState.nowMs,
        priorPreview: ctx.calendarPreview,
        maxSuggestedSlots: maxSlots,
      });
      ctx.calendarPreview = preview;
      const slots = preview.suggestedSlots;
      const effDuration = preview.preferences.durationMinutes;
      const slotPreviewText = slots
        .slice(0, 3)
        .map((s) => s.localLabel)
        .join('; ');
      const summary = preview.clarificationNeeded
        ? preview.summary
        : slots.length > 0
          ? `Suggested ${slots.length} open ${effDuration}-minute slot(s) in ${calState.prefs.timeZone} (with ${calState.prefs.bufferMinutes}m buffer): ${slotPreviewText}${slots.length > 3 ? '…' : ''}.`
          : `Checked ${calState.prefs.calendarName} (${calState.prefs.timeZone}) and found 0 open ${effDuration}-minute slots within working hours (${calState.prefs.workingHoursStart}–${calState.prefs.workingHoursEnd}).`;
      ctx.calendarReport = {
        calendarId: calState.prefs.calendarId,
        calendarName: calState.prefs.calendarName,
        ...(calState.prefs.calendarAccountEmail
          ? { calendarAccountEmail: calState.prefs.calendarAccountEmail }
          : {}),
        timeZone: calState.prefs.timeZone,
        operationKind: 'suggest_slots',
        eventsReadCount: calState.events.length,
        upcomingMeetingsCount: calState.events.length,
        conflictCount: preview.conflicts.length,
        suggestedSlotCount: slots.length,
        createdCount: 0,
        updatedCount: 0,
        cancelledCount: 0,
        reminderUpdatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        attendeesNotifiedCount: 0,
        availabilityChecked: !preview.clarificationNeeded,
        summary,
        appliedChanges: [],
        upcomingEvents: preview.upcomingEvents,
        conflicts: preview.conflicts,
        suggestedSlots: slots,
        ...(preview.availability ? { availability: preview.availability } : {}),
        ...(preview.emailSchedulingRequest
          ? { emailSchedulingRequest: preview.emailSchedulingRequest }
          : {}),
        ...(preview.clarificationNeeded
          ? { clarificationNeeded: preview.clarificationNeeded }
          : {}),
        ...(preview.clarificationPrompt
          ? { clarificationPrompt: preview.clarificationPrompt }
          : {}),
        ...(preview.replyDraft ? { replyDraft: preview.replyDraft } : {}),
        ...(preview.eventConfirmed
          ? { eventConfirmed: preview.eventConfirmed }
          : {}),
        generatedAtMs: Date.now(),
      };
      ctx.summaryNotes.push(summary);
      return {
        outcomeStatus: 'succeeded',
        detail: summary,
        itemsProcessed: slots.length,
      };
    }

    case 'calendar_send_reminder_summary': {
      const calState = await prepareCalendarContextWithApi({
        ctx,
        stepConfig: step.config,
        requiredScopes,
        includeFreeBusy: true,
      });
      ctx.calendarEvents = calState.events;
      const preview = await buildCalendarPreviewPlan({
        ctx,
        stepConfig: step.config ?? {},
        operationKind: 'upcoming_brief',
        prefs: calState.prefs,
        events: calState.events,
        busyBlocks: calState.busyBlocks,
        nowMs: calState.nowMs,
      });
      ctx.calendarPreview = preview;
      const summary = `Detected ${calState.events.length} upcoming meeting(s) in ${calState.prefs.timeZone}${
        preview.conflicts.length > 0
          ? `, with ${preview.conflicts.length} conflict(s)`
          : ', with 0 conflicts'
      } and ${preview.suggestedSlots.length} open time slot(s).`;
      ctx.calendarReport = {
        calendarId: calState.prefs.calendarId,
        calendarName: calState.prefs.calendarName,
        ...(calState.prefs.calendarAccountEmail
          ? { calendarAccountEmail: calState.prefs.calendarAccountEmail }
          : {}),
        timeZone: calState.prefs.timeZone,
        operationKind: 'upcoming_brief',
        eventsReadCount: calState.events.length,
        upcomingMeetingsCount: calState.events.length,
        conflictCount: preview.conflicts.length,
        suggestedSlotCount: preview.suggestedSlots.length,
        createdCount: 0,
        updatedCount: 0,
        cancelledCount: 0,
        reminderUpdatedCount: 0,
        skippedCount: 0,
        failedCount: 0,
        attendeesNotifiedCount: 0,
        availabilityChecked: true,
        summary,
        appliedChanges: [],
        upcomingEvents: preview.upcomingEvents,
        conflicts: preview.conflicts,
        suggestedSlots: preview.suggestedSlots,
        generatedAtMs: Date.now(),
      };
      ctx.summaryNotes.push(summary);
      if (calState.events.length > 0) {
        await createFlowPilotNotification({
          uid: ctx.uid,
          workflowId: ctx.workflowId,
          workflowName: ctx.workflowName,
          executionId: ctx.executionId,
          kind: 'workflow_notice',
          title: `Upcoming meetings brief: ${calState.prefs.calendarName}`,
          message: summary,
          destinationSummary: normalizeTimeZone(calState.prefs.timeZone),
        }).catch(() => undefined);
      }
      return {
        outcomeStatus: 'succeeded',
        detail: summary,
        itemsProcessed: calState.events.length,
      };
    }

    case 'calendar_create_event_proposal':
    case 'calendar_update_event':
    case 'calendar_cancel_event':
    case 'calendar_set_reminders': {
      const opKindMap: Record<string, CalendarActionOperationKind> = {
        calendar_create_event_proposal: 'create_event',
        calendar_update_event: 'update_event',
        calendar_cancel_event: 'cancel_event',
        calendar_set_reminders: 'set_reminders',
      };
      const operationKind = opKindMap[step.actionType] ?? 'create_event';
      const apiFetch = makeCalendarApiFetcher(ctx.uid, requiredScopes);

      let preview = ctx.calendarPreview;
      if (!preview || preview.operationKind !== operationKind) {
        const calState = await prepareCalendarContextWithApi({
          ctx,
          stepConfig: step.config,
          requiredScopes,
          includeFreeBusy: true,
        });
        ctx.calendarEvents = calState.events;
        preview = await buildCalendarPreviewPlan({
          ctx,
          stepConfig: step.config ?? {},
          operationKind,
          prefs: calState.prefs,
          events: calState.events,
          busyBlocks: calState.busyBlocks,
          nowMs: calState.nowMs,
          priorPreview: ctx.calendarPreview,
        });
        ctx.calendarPreview = preview;
      }

      if (preview.operations.length === 0) {
        const emptySummary =
          preview.warnings[0] ||
          `No matching Google Calendar changes needed (${preview.calendarName}, ${preview.timeZone}).`;
        ctx.calendarReport = {
          calendarId: preview.calendarId,
          calendarName: preview.calendarName,
          ...(preview.calendarAccountEmail
            ? { calendarAccountEmail: preview.calendarAccountEmail }
            : {}),
          timeZone: preview.timeZone,
          operationKind,
          eventsReadCount: preview.upcomingEvents.length,
          upcomingMeetingsCount: preview.upcomingEvents.length,
          conflictCount: preview.conflicts.length,
          suggestedSlotCount: preview.suggestedSlots.length,
          createdCount: 0,
          updatedCount: 0,
          cancelledCount: 0,
          reminderUpdatedCount: 0,
          skippedCount: 0,
          failedCount: 0,
          attendeesNotifiedCount: 0,
          availabilityChecked: true,
          summary: emptySummary,
          appliedChanges: [],
          upcomingEvents: preview.upcomingEvents,
          conflicts: preview.conflicts,
          suggestedSlots: preview.suggestedSlots,
          ...(preview.availability ? { availability: preview.availability } : {}),
          ...(preview.emailSchedulingRequest
            ? { emailSchedulingRequest: preview.emailSchedulingRequest }
            : {}),
          ...(preview.replyDraft ? { replyDraft: preview.replyDraft } : {}),
          generatedAtMs: Date.now(),
        };
        return {
          outcomeStatus: 'succeeded',
          detail: emptySummary,
          itemsProcessed: 0,
        };
      }

      // Live re-verification right before creating/updating events so double booking cannot occur
      let liveEvents = preview.upcomingEvents;
      let liveBusyBlocks = preview.availability?.busyBlocks;
      try {
        const freshState = await prepareCalendarContextWithApi({
          ctx,
          stepConfig: step.config,
          requiredScopes: resolveMinimumScopesForService('calendar', [
            'calendar_read',
          ]).scopes,
          includeFreeBusy: true,
        });
        liveEvents = freshState.events;
        liveBusyBlocks = freshState.busyBlocks;
      } catch {
        // If live refresh fails transiently, applyApprovedCalendarPlan still verifies preview snapshot
      }

      const report = await applyApprovedCalendarPlan({
        uid: ctx.uid,
        workflowId: ctx.workflowId,
        workflowName: ctx.workflowName,
        executionId: ctx.executionId,
        preview,
        userDecisions: ctx.calendarUserDecisions,
        apiFetch,
        liveEvents,
        liveBusyBlocks,
      });
      ctx.calendarReport = report;
      ctx.summaryNotes.push(report.summary);

      const appliedTotal =
        report.createdCount +
        report.updatedCount +
        report.cancelledCount +
        report.reminderUpdatedCount;

      if (appliedTotal === 0 && report.failedCount > 0) {
        const firstErr =
          report.appliedChanges.find((c) => c.status === 'failed')?.error ||
          'Calendar change refused due to scheduling conflict or missing event.';
        const inferredStatus = /\b401\b|expired|revoked|unauthorized/i.test(firstErr)
          ? 401
          : /\b403\b|permission|forbidden/i.test(firstErr)
            ? 403
            : /\b404\b|not found/i.test(firstErr)
              ? 404
              : /\b429\b|rate limit|quota/i.test(firstErr)
                ? 429
                : /\b50[0234]\b|network|fetch failed|timed out/i.test(firstErr)
                  ? 503
                  : 409;
        throw new GoogleExecutorError(firstErr, {
          httpStatus: inferredStatus,
          retryable: inferredStatus === 429 || inferredStatus >= 500,
          serviceId: 'calendar',
        });
      }

      if (appliedTotal > 0) {
        await createFlowPilotNotification({
          uid: ctx.uid,
          workflowId: ctx.workflowId,
          workflowName: ctx.workflowName,
          executionId: ctx.executionId,
          kind: 'calendar_changes_applied',
          title: `Calendar updated: ${ctx.workflowName}`,
          message: report.summary,
          destinationSummary: `${report.calendarName} (${report.timeZone})`,
        }).catch(() => undefined);
      }

      if (report.failedCount > 0) {
        const firstErr =
          report.appliedChanges.find((c) => c.status === 'failed')?.error ||
          'One or more calendar updates failed.';
        return {
          outcomeStatus: 'failed',
          detail: `${report.summary} (${report.failedCount} failed: ${firstErr})`,
          itemsProcessed: appliedTotal,
        };
      }

      return {
        outcomeStatus: 'succeeded',
        detail: report.summary,
        itemsProcessed: appliedTotal,
      };
    }
  }
}

export function computeActionIdempotencyFingerprint(params: {
  uid: string;
  workflowId: string;
  executionId: string;
  step: StructuredOrderedAction;
}): string {
  const stepCfgHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(params.step.config ?? {}))
    .digest('hex')
    .slice(0, 12);
  return `action:${params.uid}:${params.workflowId}:${params.executionId}:step${params.step.stepNumber}:${params.step.actionType}:${stepCfgHash}`;
}
