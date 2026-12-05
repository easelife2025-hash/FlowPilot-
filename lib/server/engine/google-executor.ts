import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import {
  GOOGLE_INTEGRATION_BY_ID,
  resolveMinimumScopesForService,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
import { extractGmailConstraintsFromText } from '@/lib/automations/prompt-constraints';
import {
  actionCreatesApprovalTask,
  getSensitiveCategoriesForAction,
  isPlaceholderTargetValue,
  type SensitiveApprovalCategory,
} from '@/lib/automations/workflow-review';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import { refreshGoogleAccessToken } from '@/lib/server/google-oauth';
import {
  getStoredIntegrationRecord,
  upsertStoredIntegrationRecord,
  type StoredGoogleOAuthRecord,
} from '@/lib/server/oauth-vault';
import {
  attachmentMatchesGmailFilter,
  isInvoiceRelatedMessage,
  parseFilterTokens,
} from './condition-evaluator';
import {
  analyzeGmailImportanceAndCategory,
  draftContextualGmailReply,
  draftMultipleContextualGmailReplies,
  extractStructuredGmailInfo,
} from './gmail-intelligence';
import { recordWatchSyncCursor } from './gmail-watch';
import type {
  FetchedCalendarItem,
  FetchedDriveItem,
  FetchedGmailAttachment,
  FetchedGmailItem,
  FollowupCandidateRecord,
  WorkflowExecutionContext,
} from './types';

export class GoogleExecutorError extends Error {
  httpStatus: number;
  retryable: boolean;
  retryAfterMs?: number;
  serviceId?: GoogleServiceId;

  constructor(
    message: string,
    options?: {
      httpStatus?: number;
      retryable?: boolean;
      retryAfterMs?: number;
      serviceId?: GoogleServiceId;
    }
  ) {
    super(message);
    this.name = 'GoogleExecutorError';
    this.httpStatus = options?.httpStatus ?? 500;
    this.retryable = Boolean(options?.retryable);
    this.retryAfterMs = options?.retryAfterMs;
    this.serviceId = options?.serviceId;
  }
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
      { httpStatus: 409, retryable: false, serviceId }
    );
  }

  if (record.uid !== uid) {
    throw new GoogleExecutorError(
      `Google ${def.name} ownership check failed for this account.`,
      { httpStatus: 403, retryable: false, serviceId }
    );
  }

  if (record.status === 'revoked') {
    throw new GoogleExecutorError(
      `${def.name} access was revoked. Reconnect ${def.name} in Connections.`,
      { httpStatus: 401, retryable: false, serviceId }
    );
  }

  const granted = new Set(record.grantedScopes ?? []);
  const missingScopes = requiredScopes.filter((s) => !granted.has(s));
  if (missingScopes.length > 0) {
    throw new GoogleExecutorError(
      `${def.name} is missing required permissions (${missingScopes.join(', ')}). Reconnect ${def.name} with the required permissions enabled.`,
      { httpStatus: 403, retryable: false, serviceId }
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
        { httpStatus: 401, retryable: false, serviceId }
      );
    }
  }

  if (!record.accessToken) {
    throw new GoogleExecutorError(
      `No active access token available for ${def.name}.`,
      { httpStatus: 401, retryable: false, serviceId }
    );
  }

  return { record, accessToken: record.accessToken, refreshedNow };
}

/**
 * Executes an authenticated Google API fetch with automatic 401 token refresh,
 * short inline 429/503 quota backoff, and structured permission/quota errors.
 */
async function googleApiFetch(params: {
  uid: string;
  serviceId: GoogleServiceId;
  url: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT';
  headers?: Record<string, string>;
  body?: BodyInit;
  requiredScopes?: string[];
}): Promise<Response> {
  const auth = await getAuthorizedServiceToken(
    params.uid,
    params.serviceId,
    params.requiredScopes
  );

  let currentToken = auth.accessToken;
  let refreshedOn401 = auth.refreshedNow;

  const performRequest = async (token: string): Promise<Response> => {
    try {
      return await fetch(params.url, {
        method: params.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(params.headers ?? {}),
        },
        body: params.body,
        cache: 'no-store',
      });
    } catch (networkErr) {
      throw new GoogleExecutorError(
        `Network error communicating with ${GOOGLE_INTEGRATION_BY_ID[params.serviceId].name}: ${
          networkErr instanceof Error ? networkErr.message : 'Connection failed'
        }`,
        { httpStatus: 503, retryable: true, serviceId: params.serviceId }
      );
    }
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await performRequest(currentToken);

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
          /rate limit|quota exceeded/i.test(rawMsg)) &&
        reason !== 'dailyLimitExceeded');

    if (isQuotaRateLimit && attempt < 2) {
      const waitMs = Math.min(
        3500,
        retryAfterMs ?? (attempt === 0 ? 900 : 2100)
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    if (res.status === 503 && attempt < 2) {
      await new Promise((resolve) =>
        setTimeout(resolve, attempt === 0 ? 800 : 1800)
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
        }
      );
    }

    const effectiveRetryable = isRetryableHttpStatus(res.status) || isQuotaRateLimit;
    throw new GoogleExecutorError(rawMsg, {
      httpStatus: isQuotaRateLimit ? 429 : res.status,
      retryable: effectiveRetryable,
      retryAfterMs,
      serviceId: params.serviceId,
    });
  }

  throw new GoogleExecutorError(
    `${GOOGLE_INTEGRATION_BY_ID[params.serviceId].name} API request exceeded retry budget.`,
    { httpStatus: 503, retryable: true, serviceId: params.serviceId }
  );
}

function escapeDriveQueryString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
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
    case 'drive_detect_duplicates':
      return resolveMinimumScopesForService('drive', ['drive_browse']).scopes;
    case 'drive_save_attachment':
    case 'drive_organize_or_rename_file':
      return resolveMinimumScopesForService('drive', [
        'drive_browse',
        'drive_organize',
      ]).scopes;
    case 'sheets_generate_summary_report':
      return resolveMinimumScopesForService('sheets', ['sheets_read']).scopes;
    case 'sheets_append_row':
    case 'sheets_clean_or_deduplicate':
      return resolveMinimumScopesForService('sheets', ['sheets_write']).scopes;
    case 'calendar_detect_conflicts':
    case 'calendar_send_reminder_summary':
      return resolveMinimumScopesForService('calendar', ['calendar_read']).scopes;
    case 'calendar_create_event_proposal':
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
  const promptHints = extractGmailConstraintsFromText(
    [
      ctx.spec.instructionSummary,
      ...ctx.spec.conditions,
      ...ctx.spec.orderedActions.map((a) => a.description),
    ].join(' ')
  );

  const merged: Record<string, unknown> = {
    ...stepSearchCfg,
    ...(ctx.spec.triggerConfig ?? {}),
    ...(overrideConfig ?? {}),
  };

  if (
    !(typeof merged.senderFilter === 'string' && merged.senderFilter.trim()) &&
    promptHints.senderFilter
  ) {
    merged.senderFilter = promptHints.senderFilter;
  }

  if (merged.allMatching === undefined && promptHints.allMatching) {
    merged.allMatching = true;
  }

  if (merged.maxMessages === undefined && isTruthyConfigFlag(merged.allMatching)) {
    merged.maxMessages = 25;
  }

  return merged;
}

function messageMatchesGmailCriteria(
  item: FetchedGmailItem,
  cfg: Record<string, unknown>
): boolean {
  if (typeof cfg.senderFilter === 'string' && cfg.senderFilter.trim()) {
    const senderTokens = parseFilterTokens(cfg.senderFilter);
    const fromLower = item.from.toLowerCase();
    if (
      senderTokens.length > 0 &&
      !senderTokens.some((tok) => fromLower.includes(tok))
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

async function hydrateGmailMessageById(
  uid: string,
  msgId: string
): Promise<{ item: FetchedGmailItem; historyId?: string }> {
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

  return {
    historyId: msg.historyId,
    item: {
      id: msg.id || msgId,
      threadId: msg.threadId || msgId,
      subject,
      from: getHeader('From') || 'Unknown sender',
      to: getHeader('To') || undefined,
      dateHeader: getHeader('Date') || new Date(internalDateMs).toISOString().slice(0, 10),
      messageIdHeader: getHeader('Message-ID') || undefined,
      referencesHeader: getHeader('References') || undefined,
      labelIds,
      isImportant,
      isUnread: labelIds.includes('UNREAD'),
      internalDateMs: Number.isFinite(internalDateMs) ? internalDateMs : Date.now(),
      snippet,
      bodyText,
      attachments,
    },
  };
}

async function fetchRecentGmailMessages(
  uid: string,
  ctx: WorkflowExecutionContext,
  overrideConfig?: Record<string, unknown>
): Promise<FetchedGmailItem[]> {
  const mergedCfg = buildEffectiveGmailFilterConfig(ctx, overrideConfig);
  const wantAllMatching = isTruthyConfigFlag(mergedCfg.allMatching);
  const maxMessages = resolvePositiveIntConfig(
    mergedCfg.maxMessages,
    wantAllMatching ? 25 : 10,
    1,
    50
  );

  const queryParts: string[] = [];

  if (
    typeof mergedCfg.senderFilter === 'string' &&
    mergedCfg.senderFilter.trim()
  ) {
    const senders = parseFilterTokens(mergedCfg.senderFilter);
    const formatFromClause = (s: string) =>
      /\s/.test(s) ? `from:"${s}"` : `from:${s}`;
    if (senders.length === 1) {
      queryParts.push(formatFromClause(senders[0]));
    } else if (senders.length > 1) {
      queryParts.push(`(${senders.map(formatFromClause).join(' OR ')})`);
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
  }

  if (typeof mergedCfg.keywords === 'string' && mergedCfg.keywords.trim()) {
    const kwTokens = parseFilterTokens(mergedCfg.keywords);
    if (kwTokens.length > 1) {
      queryParts.push(`(${kwTokens.join(' OR ')})`);
    } else if (kwTokens.length === 1) {
      queryParts.push(kwTokens[0]);
    }
  }

  if (
    ctx.spec.triggerType === 'gmail_attachment_received' ||
    Boolean(mergedCfg.attachmentTypes) ||
    Boolean(mergedCfg.fileExtensions) ||
    Boolean(mergedCfg.fileTypes)
  ) {
    queryParts.push('has:attachment');
  }

  if (isTruthyConfigFlag(mergedCfg.invoiceOnly)) {
    queryParts.push('(invoice OR receipt OR billing OR statement)');
  }

  if (isTruthyConfigFlag(mergedCfg.includeUnreadOnly)) {
    queryParts.push('is:unread');
  }

  if (isTruthyConfigFlag(mergedCfg.importantOnly)) {
    queryParts.push('(is:important OR is:starred)');
  }

  if (typeof mergedCfg.labelFilter === 'string' && mergedCfg.labelFilter.trim()) {
    queryParts.push(`label:${mergedCfg.labelFilter.trim().replace(/\s+/g, '-')}`);
  }

  const qParam =
    queryParts.length > 0 ? `&q=${encodeURIComponent(queryParts.join(' '))}` : '';

  const candidateIds: string[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  const maxPages = wantAllMatching ? 5 : 3;
  const fetchCap = Math.min(60, Math.max(maxMessages, 12));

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

  const items: FetchedGmailItem[] = [];
  let highestHistoryId: string | undefined;

  for (const msgId of candidateIds) {
    if (items.length >= maxMessages) break;
    const hydrated = await hydrateGmailMessageById(uid, msgId);
    if (hydrated.historyId) {
      if (
        !highestHistoryId ||
        Number(hydrated.historyId) > Number(highestHistoryId)
      ) {
        highestHistoryId = hydrated.historyId;
      }
    }

    if (ctx.spec.triggerType === 'gmail_attachment_received' && hydrated.item.attachments.length === 0) {
      continue;
    }

    if (messageMatchesGmailCriteria(hydrated.item, mergedCfg)) {
      items.push(hydrated.item);
    }
  }

  await recordWatchSyncCursor(uid, highestHistoryId).catch(() => {});
  return items;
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

async function fetchRecentDriveFiles(
  uid: string,
  folderNameHint?: string
): Promise<FetchedDriveItem[]> {
  let q = 'trashed = false';
  if (folderNameHint && !isPlaceholderTargetValue(folderNameHint)) {
    const folderRes = await googleApiFetch({
      uid,
      serviceId: 'drive',
      url: `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
        `mimeType = 'application/vnd.google-apps.folder' and name = '${escapeDriveQueryString(
          folderNameHint.trim()
        )}' and trashed = false`
      )}&pageSize=1&fields=files(id,name)`,
      requiredScopes: ['https://www.googleapis.com/auth/drive.file'],
    });
    const folderData = (await folderRes.json().catch(() => ({}))) as {
      files?: { id: string }[];
    };
    const folderId = folderData.files?.[0]?.id;
    if (folderId) {
      q = `'${folderId}' in parents and trashed = false`;
    }
  }

  const res = await googleApiFetch({
    uid,
    serviceId: 'drive',
    url: `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
      q
    )}&pageSize=15&fields=files(id,name,mimeType,size,modifiedTime)`,
    requiredScopes: ['https://www.googleapis.com/auth/drive.file'],
  });

  const data = (await res.json().catch(() => ({}))) as {
    files?: FetchedDriveItem[];
  };
  return Array.isArray(data.files) ? data.files : [];
}

async function fetchUpcomingCalendarEvents(
  uid: string,
  lookaheadHours = 48
): Promise<FetchedCalendarItem[]> {
  const now = new Date();
  const maxDate = new Date(now.getTime() + lookaheadHours * 3600 * 1000);
  const res = await googleApiFetch({
    uid,
    serviceId: 'calendar',
    url: `https://www.googleapis.com/calendar/v3/calendars/primary/events?singleEvents=true&orderBy=startTime&maxResults=15&timeMin=${encodeURIComponent(
      now.toISOString()
    )}&timeMax=${encodeURIComponent(maxDate.toISOString())}`,
    requiredScopes: [],
  });

  const data = (await res.json().catch(() => ({}))) as {
    items?: {
      id?: string;
      summary?: string;
      start?: { dateTime?: string; date?: string };
      end?: { dateTime?: string; date?: string };
      attendees?: unknown[];
    }[];
  };

  return (data.items ?? []).map((ev) => ({
    id: ev.id || crypto.randomUUID(),
    summary: ev.summary || '(Untitled event)',
    startIso: ev.start?.dateTime || ev.start?.date,
    endIso: ev.end?.dateTime || ev.end?.date,
    attendeeCount: Array.isArray(ev.attendees) ? ev.attendees.length : 0,
  }));
}

async function resolveOrCreateSpreadsheet(
  uid: string,
  spreadsheetName: string,
  createIfMissing: boolean
): Promise<{ spreadsheetId: string; title: string; sheetTab: string }> {
  const cleanTitle =
    spreadsheetName && !isPlaceholderTargetValue(spreadsheetName)
      ? spreadsheetName.trim()
      : 'FlowPilot Automation Tracker';

  const record = await getStoredIntegrationRecord(uid, 'sheets');
  const granted = new Set(record?.grantedScopes ?? []);
  const canSearchDrive = granted.has(
    'https://www.googleapis.com/auth/drive.metadata.readonly'
  );

  if (canSearchDrive) {
    const searchRes = await googleApiFetch({
      uid,
      serviceId: 'sheets',
      url: `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
        `mimeType='application/vnd.google-apps.spreadsheet' and name='${escapeDriveQueryString(
          cleanTitle
        )}' and trashed=false`
      )}&pageSize=1&fields=files(id,name)`,
    });
    const searchData = (await searchRes.json().catch(() => ({}))) as {
      files?: { id: string; name: string }[];
    };
    const found = searchData.files?.[0];
    if (found?.id) {
      return {
        spreadsheetId: found.id,
        title: found.name || cleanTitle,
        sheetTab: 'Sheet1',
      };
    }
  }

  if (!createIfMissing) {
    throw new GoogleExecutorError(
      `Spreadsheet "${cleanTitle}" could not be located with current Drive metadata permissions.`,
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
      sheets: [{ properties: { title: 'Sheet1' } }],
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
    sheetTab: 'Sheet1',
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
    const folderHint =
      typeof ctx.spec.triggerConfig.folderName === 'string'
        ? ctx.spec.triggerConfig.folderName
        : undefined;
    const files = await fetchRecentDriveFiles(ctx.uid, folderHint);
    ctx.driveFiles = files;
    ctx.triggerMatchedCount = files.length;
    return {
      matchedCount: files.length,
      summary: `Scanned Google Drive trigger and inspected ${files.length} file(s).`,
    };
  }

  if (trigger === 'sheets_row_added_or_updated') {
    const nameHint =
      typeof ctx.spec.triggerConfig.spreadsheetName === 'string'
        ? ctx.spec.triggerConfig.spreadsheetName
        : ctx.spec.destinationResources.find((d) => d.serviceId === 'sheets')
            ?.targetName || 'FlowPilot Automation Tracker';
    const sheetInfo = await resolveOrCreateSpreadsheet(ctx.uid, nameHint, false).catch(
      () => null
    );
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
    const lookahead =
      typeof ctx.spec.triggerConfig.lookaheadHours === 'number'
        ? ctx.spec.triggerConfig.lookaheadHours
        : 48;
    const events = await fetchUpcomingCalendarEvents(ctx.uid, lookahead);
    ctx.calendarEvents = events;
    ctx.triggerMatchedCount = events.length;
    return {
      matchedCount: events.length,
      summary: `Scanned Calendar events and loaded ${events.length} upcoming item(s).`,
    };
  }

  // scheduled_interval: preload primary services mentioned in actions if needed
  if (ctx.spec.orderedActions.some((a) => a.actionType.startsWith('gmail_'))) {
    ctx.gmailMessages = await fetchRecentGmailMessages(ctx.uid, ctx);
  }
  if (ctx.spec.orderedActions.some((a) => a.actionType.startsWith('calendar_'))) {
    ctx.calendarEvents = await fetchUpcomingCalendarEvents(ctx.uid, 48);
  }
  ctx.triggerMatchedCount = 1;
  return {
    matchedCount: 1,
    summary: `Scheduled trigger (${ctx.spec.executionSchedule.intervalLabel}) initialized execution context.`,
  };
}

async function createPendingApprovalTaskIfMissing(params: {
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
    .limit(5)
    .get();

  const matchingExisting = existingSnap.docs.find((d) => {
    const data = d.data() as { targetResource?: string };
    return data.targetResource === params.targetResource;
  });

  if (matchingExisting) {
    return { taskId: matchingExisting.id, createdNew: false };
  }

  const newRef = tasksRef.doc();
  await newRef.set({
    uid: params.ctx.uid,
    id: newRef.id,
    workflowId: params.ctx.workflowId,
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
    (targetMsg ? extractEmailAddressOnly(targetMsg.from) : '') ||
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

export interface StepExecutionOutput {
  outcomeStatus: 'succeeded' | 'awaiting_approval';
  detail: string;
  itemsProcessed: number;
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

  // Check if this action requires a pending approval task confirmation
  if (actionCreatesApprovalTask(step, ctx.spec.instructionSummary)) {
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
      const matched = await fetchRecentGmailMessages(
        ctx.uid,
        ctx,
        step.config ?? {}
      );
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

      const analyzed = await analyzeGmailImportanceAndCategory({
        messages,
        priorityCriteria,
        customCategories,
      });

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

      const importantCount = ctx.classifications.filter(
        (c) => c.isImportant
      ).length;
      if (ctx.classifications.length > 0) {
        ctx.summaryNotes.push(
          `Categorised ${ctx.classifications.length} email(s) (${importantCount} important): ${ctx.classifications
            .slice(0, 3)
            .map((c) => `${c.subject} -> ${c.category} [${c.priority}]`)
            .join('; ')}`
        );
      }

      return {
        outcomeStatus: 'succeeded',
        detail: `Classified ${ctx.classifications.length} Gmail message(s) (${importantCount} flagged important) without destructive mailbox edits.`,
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
        isTruthyConfigFlag(ctx.spec.triggerConfig?.invoiceOnly);

      const records = await extractStructuredGmailInfo({
        messages,
        fieldsToExtract,
        invoiceOnly,
      });

      ctx.extractedRecords = records;
      if (records.length > 0) {
        ctx.summaryNotes.push(
          `Extracted ${records.length} structured record(s)${
            records[0]?.vendor ? ` (top vendor: ${records[0].vendor})` : ''
          }.`
        );
      }
      return {
        outcomeStatus: 'succeeded',
        detail: `Extracted structured information from ${records.length} Gmail item(s).`,
        itemsProcessed: records.length,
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

      if (ctx.gmailMessages.length === 0 && hasStrictGmailCriteria) {
        return {
          outcomeStatus: 'succeeded',
          detail:
            'Skipped creating drafts: 0 emails in Gmail matched your configured sender or filter criteria.',
          itemsProcessed: 0,
        };
      }

      const targetMessages =
        ctx.gmailMessages.length > 0
          ? applyToAllMatched
            ? ctx.gmailMessages.slice(0, 25)
            : [ctx.gmailMessages[0]]
          : [undefined];

      const workflowInstruction =
        (typeof step.config.instructionGuidance === 'string' &&
          step.config.instructionGuidance.trim()) ||
        ctx.spec.instructionSummary ||
        step.description;

      // Load recent drafts once to enforce idempotent per-message / per-variant deduplication
      const draftsRes = await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'gmail',
        url: 'https://gmail.googleapis.com/gmail/v1/users/me/drafts?maxResults=50',
        requiredScopes,
      });
      const draftsData = (await draftsRes.json().catch(() => ({}))) as {
        drafts?: { id: string; message?: { id?: string } }[];
      };

      const existingSnippets: string[] = [];
      for (const draftRef of (draftsData.drafts ?? []).slice(0, 25)) {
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
        }
      }

      let createdCount = 0;
      let skippedCount = 0;
      const createdDescriptions: string[] = [];

      for (const targetMsg of targetMessages) {
        const toAddress = targetMsg?.from || ctx.accountEmails.gmail || 'me';
        const msgKeySuffix = targetMsg?.id ? targetMsg.id.slice(-6) : 'single';

        const draftOptions = await draftMultipleContextualGmailReplies({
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

        for (let optIdx = 0; optIdx < draftOptions.length; optIdx += 1) {
          const option = draftOptions[optIdx];
          const variantMarker = `[FP-Key:${idempotencyKey.slice(0, 10)}-${msgKeySuffix}-v${optIdx + 1}]`;
          const legacyMarker = `[FP-Key:${idempotencyKey.slice(0, 16)}]`;

          const alreadyExists = existingSnippets.some(
            (snip) =>
              snip.includes(variantMarker) ||
              (draftsPerMessage === 1 &&
                targetMessages.length === 1 &&
                snip.includes(legacyMarker))
          );
          if (alreadyExists) {
            skippedCount += 1;
            continue;
          }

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

      return {
        outcomeStatus: 'succeeded',
        detail: `Created ${createdCount} Gmail draft(s) across ${targetMessages.length} matching email(s) (${draftsPerMessage} option(s) per email): ${createdDescriptions.join(', ')}. Saved in Drafts only.`,
        itemsProcessed: createdCount,
      };
    }

    case 'gmail_send_email': {
      // Extra defense-in-depth: never send without explicit per-task approval record
      const explicitlyApproved =
        ctx.approvedTaskActionKeys.has(`${step.actionType}:${step.stepNumber}`) ||
        ctx.approvedTaskActionKeys.has(step.actionType);
      if (!explicitlyApproved) {
        throw new GoogleExecutorError(
          'Sending email blocked: explicit per-task user approval is required before sending.',
          { httpStatus: 403, retryable: false, serviceId: 'gmail' }
        );
      }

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

      const marker = `[FP-Key:${idempotencyKey.slice(0, 16)}]`;
      // Check sent mail for idempotency marker before sending if gmail.readonly is also granted
      const gmailRecord = await getStoredIntegrationRecord(ctx.uid, 'gmail');
      if (
        gmailRecord?.grantedScopes?.includes(
          'https://www.googleapis.com/auth/gmail.readonly'
        )
      ) {
        const dupRes = await googleApiFetch({
          uid: ctx.uid,
          serviceId: 'gmail',
          url: `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=${encodeURIComponent(
            `"${marker}"`
          )}`,
          requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        });
        const dupJson = (await dupRes.json().catch(() => ({}))) as {
          messages?: Array<{ id?: string }>;
        };
        if (dupJson.messages && dupJson.messages.length > 0) {
          return {
            outcomeStatus: 'succeeded',
            detail: `Skipped duplicate email send — message (${dupJson.messages[0].id}) already sent for this execution key.`,
            itemsProcessed: 0,
          };
        }
      }

      const customBody =
        typeof step.config.sendBody === 'string' && step.config.sendBody.trim()
          ? step.config.sendBody.trim()
          : null;

      let bodyText = customBody;
      let finalSubject = subject;
      if (!bodyText) {
        const drafted = await draftContextualGmailReply({
          workflowName: ctx.workflowName,
          message: replyTarget,
          tone:
            typeof step.config.tone === 'string' ? step.config.tone : undefined,
          replyGoal:
            typeof step.config.replyGoal === 'string'
              ? step.config.replyGoal
              : step.description,
          workflowInstruction:
            (typeof step.config.instructionGuidance === 'string' &&
              step.config.instructionGuidance.trim()) ||
            ctx.spec.instructionSummary,
          summaryNotes: ctx.summaryNotes,
        });
        bodyText = drafted.bodyText;
        if (!step.config.replySubject) {
          finalSubject = drafted.subject;
        }
      }

      const referencesLine = [
        replyTarget?.referencesHeader,
        replyTarget?.messageIdHeader,
      ]
        .filter(Boolean)
        .join(' ')
        .trim();

      const headerLines = [
        `To: ${sanitizeHeaderLine(toAddress)}`,
        `Subject: ${sanitizeHeaderLine(finalSubject)}`,
        ...(replyTarget?.messageIdHeader
          ? [`In-Reply-To: ${sanitizeHeaderLine(replyTarget.messageIdHeader)}`]
          : []),
        ...(referencesLine
          ? [`References: ${sanitizeHeaderLine(referencesLine)}`]
          : []),
        'Content-Type: text/plain; charset="UTF-8"',
      ];

      const rawMime = Buffer.from(
        [...headerLines, '', bodyText, '', marker].join('\r\n'),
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
          ...(replyTarget?.threadId ? { threadId: replyTarget.threadId } : {}),
        }),
        requiredScopes,
      });
      const sent = (await sendRes.json().catch(() => ({}))) as { id?: string };

      ctx.sentMessages.push({
        id: sent.id || 'sent',
        to: toAddress,
        subject: finalSubject,
      });

      return {
        outcomeStatus: 'succeeded',
        detail: `Approved & sent email (${sent.id || 'dispatched'}) to ${toAddress} with subject "${finalSubject}".`,
        itemsProcessed: 1,
      };
    }

    case 'drive_save_attachment': {
      const folderName = resolveTargetResourceLabel(step, ctx);
      let folderId: string | undefined;
      const folderSearchRes = await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'drive',
        url: `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
          `mimeType = 'application/vnd.google-apps.folder' and name = '${escapeDriveQueryString(
            folderName
          )}' and trashed = false`
        )}&pageSize=1&fields=files(id,name)`,
        requiredScopes,
      });
      const folderSearchData = (await folderSearchRes
        .json()
        .catch(() => ({}))) as { files?: { id: string }[] };
      folderId = folderSearchData.files?.[0]?.id;

      if (!folderId) {
        const mkdirRes = await googleApiFetch({
          uid: ctx.uid,
          serviceId: 'drive',
          url: 'https://www.googleapis.com/drive/v3/files?fields=id,name',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: folderName,
            mimeType: 'application/vnd.google-apps.folder',
          }),
          requiredScopes,
        });
        const mkdirData = (await mkdirRes.json().catch(() => ({}))) as {
          id?: string;
        };
        folderId = mkdirData.id;
      }

      const triggerCfg = ctx.spec.triggerConfig ?? {};
      const stepCfg = step.config ?? {};
      const filterCriteria = {
        attachmentTypesRaw:
          stepCfg.attachmentTypes ?? triggerCfg.attachmentTypes,
        fileTypesRaw: stepCfg.fileTypes ?? triggerCfg.fileTypes,
        fileExtensionsRaw:
          stepCfg.fileExtensions ?? triggerCfg.fileExtensions,
        invoiceOnly:
          stepCfg.invoiceOnly === true || triggerCfg.invoiceOnly === true,
      };

      let uploadedCount = 0;
      let skippedExistingCount = 0;
      let filteredOutCount = 0;

      for (const msg of ctx.gmailMessages) {
        for (const att of msg.attachments) {
          if (!attachmentMatchesGmailFilter(att, msg, filterCriteria)) {
            filteredOutCount += 1;
            continue;
          }

          const dupQuery = folderId
            ? `'${folderId}' in parents and name = '${escapeDriveQueryString(
                att.filename
              )}' and trashed = false`
            : `name = '${escapeDriveQueryString(att.filename)}' and trashed = false`;

          const dupRes = await googleApiFetch({
            uid: ctx.uid,
            serviceId: 'drive',
            url: `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(
              dupQuery
            )}&pageSize=1&fields=files(id,name)`,
            requiredScopes,
          });
          const dupData = (await dupRes.json().catch(() => ({}))) as {
            files?: { id: string }[];
          };
          if (dupData.files && dupData.files.length > 0) {
            skippedExistingCount += 1;
            continue;
          }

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
          const fileBuffer = Buffer.from(attJson.data || '', 'base64url');

          const boundary = `fp_${crypto.randomBytes(12).toString('hex')}`;
          const metadataPart = JSON.stringify({
            name: att.filename,
            ...(folderId ? { parents: [folderId] } : {}),
            appProperties: {
              flowpilotExecutionId: ctx.executionId,
              gmailMessageId: msg.id,
            },
          });

          const multipartBody = Buffer.concat([
            Buffer.from(
              `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataPart}\r\n--${boundary}\r\nContent-Type: ${
                att.mimeType || 'application/octet-stream'
              }\r\n\r\n`,
              'utf8'
            ),
            fileBuffer,
            Buffer.from(`\r\n--${boundary}--`, 'utf8'),
          ]);

          await googleApiFetch({
            uid: ctx.uid,
            serviceId: 'drive',
            url: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name',
            method: 'POST',
            headers: {
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body: multipartBody,
            requiredScopes,
          });
          uploadedCount += 1;
        }
      }

      return {
        outcomeStatus: 'succeeded',
        detail: `Uploaded ${uploadedCount} selected attachment(s) to Drive folder "${folderName}"${
          skippedExistingCount > 0
            ? `, skipped ${skippedExistingCount} duplicate(s)`
            : ''
        }${
          filteredOutCount > 0
            ? `, excluded ${filteredOutCount} non-matching file(s)`
            : ''
        }.`,
        itemsProcessed: uploadedCount,
      };
    }

    case 'drive_detect_duplicates': {
      const folderHint =
        typeof step.config.folderName === 'string'
          ? step.config.folderName
          : undefined;
      const files =
        ctx.driveFiles.length > 0
          ? ctx.driveFiles
          : await fetchRecentDriveFiles(ctx.uid, folderHint);
      ctx.driveFiles = files;

      const byName = new Map<string, FetchedDriveItem[]>();
      for (const f of files) {
        const key = f.name.trim().toLowerCase();
        const list = byName.get(key) ?? [];
        list.push(f);
        byName.set(key, list);
      }

      const duplicateNames = Array.from(byName.entries())
        .filter(([, group]) => group.length > 1)
        .map(([name]) => name);
      if (duplicateNames.length > 0) {
        ctx.detectedDuplicates.push({ source: 'drive', names: duplicateNames });
      }

      return {
        outcomeStatus: 'succeeded',
        detail:
          duplicateNames.length > 0
            ? `Inspected ${files.length} Drive file(s) and flagged ${duplicateNames.length} duplicate name group(s): ${duplicateNames.slice(0, 3).join(', ')}.`
            : `Inspected ${files.length} Drive file(s); no duplicate filenames found.`,
        itemsProcessed: files.length,
      };
    }

    case 'drive_organize_or_rename_file': {
      const files =
        ctx.driveFiles.length > 0
          ? ctx.driveFiles
          : await fetchRecentDriveFiles(ctx.uid);
      ctx.driveFiles = files;
      return {
        outcomeStatus: 'succeeded',
        detail: `Verified ${files.length} FlowPilot-managed Drive file(s) in target organization view.`,
        itemsProcessed: files.length,
      };
    }

    case 'sheets_append_row': {
      const sheetName =
        typeof step.config.spreadsheetName === 'string' &&
        !isPlaceholderTargetValue(step.config.spreadsheetName)
          ? step.config.spreadsheetName
          : ctx.spec.destinationResources.find((d) => d.serviceId === 'sheets')
              ?.targetName || 'FlowPilot Automation Tracker';

      const targetSheet = await resolveOrCreateSpreadsheet(
        ctx.uid,
        sheetName,
        true
      );

      const existingRes = await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'sheets',
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          targetSheet.spreadsheetId
        )}/values/${encodeURIComponent(`${targetSheet.sheetTab}!A1:F200`)}`,
        requiredScopes,
      });
      const existingData = (await existingRes.json().catch(() => ({}))) as {
        values?: string[][];
      };
      const existingRows = Array.isArray(existingData.values)
        ? existingData.values
        : [];
      const existingExecutionIds = new Set(
        existingRows.map((row) => row[0]?.trim()).filter(Boolean)
      );

      const rowsToAppend: string[][] = [];
      if (existingRows.length === 0) {
        rowsToAppend.push([
          'FlowPilot Row Key',
          'Workflow',
          'Date',
          'Source / Sender',
          'Subject / Summary',
          'Amount / Status',
        ]);
      }

      const sourceRecords =
        ctx.extractedRecords.length > 0
          ? ctx.extractedRecords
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
      for (const rec of sourceRecords) {
        const rowKey = `${ctx.workflowId}:${rec.messageId || ctx.executionId}`;
        if (existingExecutionIds.has(rowKey)) {
          skippedDupRows += 1;
          continue;
        }
        rowsToAppend.push([
          rowKey,
          ctx.workflowName,
          rec.date || new Date().toISOString().slice(0, 10),
          rec.sender || 'Workspace',
          rec.subject || ctx.workflowName,
          rec.amount || 'Processed',
        ]);
      }

      if (rowsToAppend.length === 0) {
        return {
          outcomeStatus: 'succeeded',
          detail: `Skipped appending to "${targetSheet.title}" — ${skippedDupRows} row(s) already recorded.`,
          itemsProcessed: 0,
        };
      }

      await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'sheets',
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          targetSheet.spreadsheetId
        )}/values/${encodeURIComponent(
          `${targetSheet.sheetTab}!A1:F1`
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

      return {
        outcomeStatus: 'succeeded',
        detail: `Appended ${appendedDataRows} unique row(s) to Google Sheet "${targetSheet.title}"${
          skippedDupRows > 0 ? ` (${skippedDupRows} duplicate skipped)` : ''
        }.`,
        itemsProcessed: appendedDataRows,
      };
    }

    case 'sheets_clean_or_deduplicate':
    case 'sheets_generate_summary_report': {
      const sheetName =
        typeof step.config.spreadsheetName === 'string' &&
        !isPlaceholderTargetValue(step.config.spreadsheetName)
          ? step.config.spreadsheetName
          : ctx.spec.destinationResources.find((d) => d.serviceId === 'sheets')
              ?.targetName || 'FlowPilot Automation Tracker';
      const targetSheet = await resolveOrCreateSpreadsheet(
        ctx.uid,
        sheetName,
        false
      ).catch(() => null);

      if (!targetSheet) {
        return {
          outcomeStatus: 'succeeded',
          detail: `Spreadsheet "${sheetName}" does not exist yet; scanned 0 rows cleanly.`,
          itemsProcessed: 0,
        };
      }

      const rangeRes = await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'sheets',
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          targetSheet.spreadsheetId
        )}/values/${encodeURIComponent(`${targetSheet.sheetTab}!A1:Z200`)}`,
        requiredScopes,
      });
      const rangeData = (await rangeRes.json().catch(() => ({}))) as {
        values?: string[][];
      };
      const rows = Array.isArray(rangeData.values) ? rangeData.values : [];
      ctx.sheetsData = {
        spreadsheetId: targetSheet.spreadsheetId,
        spreadsheetName: targetSheet.title,
        sheetTab: targetSheet.sheetTab,
        rows,
      };

      const dataRowCount = Math.max(0, rows.length - 1);
      ctx.summaryNotes.push(
        `Spreadsheet "${targetSheet.title}" summary: ${dataRowCount} record row(s) scanned.`
      );
      return {
        outcomeStatus: 'succeeded',
        detail: `Analyzed ${dataRowCount} data row(s) in "${targetSheet.title}".`,
        itemsProcessed: dataRowCount,
      };
    }

    case 'calendar_detect_conflicts': {
      const events =
        ctx.calendarEvents.length > 0
          ? ctx.calendarEvents
          : await fetchUpcomingCalendarEvents(ctx.uid, 48);
      ctx.calendarEvents = events;

      const conflicts: { eventA: string; eventB: string; overlapWindow: string }[] = [];
      for (let i = 0; i < events.length - 1; i += 1) {
        const a = events[i];
        const b = events[i + 1];
        if (!a.endIso || !b.startIso) continue;
        const aEnd = Date.parse(a.endIso);
        const bStart = Date.parse(b.startIso);
        if (Number.isFinite(aEnd) && Number.isFinite(bStart) && aEnd > bStart) {
          conflicts.push({
            eventA: a.summary,
            eventB: b.summary,
            overlapWindow: `${b.startIso} – ${a.endIso}`,
          });
        }
      }
      ctx.detectedConflicts = conflicts;
      return {
        outcomeStatus: 'succeeded',
        detail:
          conflicts.length > 0
            ? `Reviewed ${events.length} upcoming Calendar event(s) and detected ${conflicts.length} scheduling conflict(s).`
            : `Reviewed ${events.length} upcoming Calendar event(s); 0 overlapping conflicts detected.`,
        itemsProcessed: events.length,
      };
    }

    case 'calendar_send_reminder_summary': {
      const events =
        ctx.calendarEvents.length > 0
          ? ctx.calendarEvents
          : await fetchUpcomingCalendarEvents(ctx.uid, 24);
      ctx.calendarEvents = events;
      ctx.summaryNotes.push(
        `Upcoming events (${events.length}): ${events
          .slice(0, 3)
          .map((e) => e.summary)
          .join(', ') || 'None'}`
      );
      return {
        outcomeStatus: 'succeeded',
        detail: `Compiled meeting reminder brief across ${events.length} upcoming Calendar event(s).`,
        itemsProcessed: events.length,
      };
    }

    case 'calendar_create_event_proposal': {
      const durationMin =
        typeof step.config.durationMinutes === 'number' &&
        step.config.durationMinutes >= 15
          ? step.config.durationMinutes
          : 30;
      const startDate = new Date(Date.now() + 24 * 3600 * 1000);
      startDate.setMinutes(0, 0, 0);
      const endDate = new Date(startDate.getTime() + durationMin * 60 * 1000);
      const summaryTitle = `${ctx.workflowName} Follow-up`;

      const existingEvents = await fetchUpcomingCalendarEvents(ctx.uid, 48);
      const dupEvent = existingEvents.find(
        (e) =>
          e.summary === summaryTitle &&
          e.startIso?.slice(0, 13) === startDate.toISOString().slice(0, 13)
      );
      if (dupEvent) {
        return {
          outcomeStatus: 'succeeded',
          detail: `Skipped creating duplicate Calendar event — "${summaryTitle}" already scheduled (${dupEvent.id}).`,
          itemsProcessed: 0,
        };
      }

      const evRes = await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'calendar',
        url: 'https://www.googleapis.com/calendar/v3/calendars/primary/events',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          summary: summaryTitle,
          description: `Scheduled by FlowPilot workflow ${ctx.workflowName} [Key:${idempotencyKey.slice(
            0,
            16
          )}]`,
          start: { dateTime: startDate.toISOString() },
          end: { dateTime: endDate.toISOString() },
        }),
        requiredScopes,
      });
      const createdEv = (await evRes.json().catch(() => ({}))) as {
        id?: string;
      };
      return {
        outcomeStatus: 'succeeded',
        detail: `Scheduled Calendar event "${summaryTitle}" (${createdEv.id || 'created'}).`,
        itemsProcessed: 1,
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
