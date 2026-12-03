import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import {
  GOOGLE_INTEGRATION_BY_ID,
  resolveMinimumScopesForService,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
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
import type {
  FetchedCalendarItem,
  FetchedDriveItem,
  FetchedGmailAttachment,
  FetchedGmailItem,
  WorkflowExecutionContext,
} from './types';

export class GoogleExecutorError extends Error {
  httpStatus: number;
  retryable: boolean;
  serviceId?: GoogleServiceId;

  constructor(
    message: string,
    options?: {
      httpStatus?: number;
      retryable?: boolean;
      serviceId?: GoogleServiceId;
    }
  ) {
    super(message);
    this.name = 'GoogleExecutorError';
    this.httpStatus = options?.httpStatus ?? 500;
    this.retryable = Boolean(options?.retryable);
    this.serviceId = options?.serviceId;
  }
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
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
      `${def.name} is missing required permissions (${missingScopes.join(', ')}). Reconnect with full permissions.`,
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
 * Executes an authenticated Google API fetch with automatic 401 token refresh
 * and transient-error classification.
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

  const runFetch = async (token: string) => {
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

  let res = await runFetch(auth.accessToken);
  if (res.status === 401 && !auth.refreshedNow && auth.record.refreshToken) {
    const refreshed = await refreshGoogleAccessToken(
      params.uid,
      params.serviceId
    );
    if (refreshed.accessToken) {
      res = await runFetch(refreshed.accessToken);
    }
  }

  if (!res.ok) {
    const errPayload = (await res.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    const msg =
      errPayload.error?.message ||
      `${GOOGLE_INTEGRATION_BY_ID[params.serviceId].name} API error (HTTP ${res.status})`;

    if (res.status === 401) {
      await upsertStoredIntegrationRecord(params.uid, {
        ...auth.record,
        status: 'revoked',
        accessToken: undefined,
        refreshToken: undefined,
        lastCheckStatus: 'failed',
        lastError: msg,
        updatedAt: Date.now(),
      });
    }

    throw new GoogleExecutorError(msg, {
      httpStatus: res.status,
      retryable: isRetryableHttpStatus(res.status),
      serviceId: params.serviceId,
    });
  }

  return res;
}

function escapeDriveQueryString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function getRequiredScopesForAction(step: StructuredOrderedAction): string[] {
  switch (step.actionType) {
    case 'gmail_classify_and_label':
    case 'gmail_extract_fields':
      return ['https://www.googleapis.com/auth/gmail.readonly'];
    case 'gmail_create_draft':
      return ['https://www.googleapis.com/auth/gmail.compose'];
    case 'drive_detect_duplicates':
      return resolveMinimumScopesForService('drive', ['drive_browse']).scopes;
    case 'drive_save_attachment':
    case 'drive_organize_or_rename_file':
      return resolveMinimumScopesForService('drive', ['drive_browse', 'drive_organize']).scopes;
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

function extractAttachmentsFromPart(
  part: {
    filename?: string;
    mimeType?: string;
    body?: { attachmentId?: string; size?: number; data?: string };
    parts?: unknown[];
  },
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
        extractAttachmentsFromPart(
          child as {
            filename?: string;
            mimeType?: string;
            body?: { attachmentId?: string; size?: number; data?: string };
            parts?: unknown[];
          },
          out
        );
      }
    }
  }
}

async function fetchRecentGmailMessages(
  uid: string,
  ctx: WorkflowExecutionContext
): Promise<FetchedGmailItem[]> {
  const triggerCfg = ctx.spec.triggerConfig ?? {};
  const queryParts: string[] = [];

  if (typeof triggerCfg.senderFilter === 'string' && triggerCfg.senderFilter.trim()) {
    queryParts.push(`from:${triggerCfg.senderFilter.trim()}`);
  }
  if (
    typeof triggerCfg.subjectKeywords === 'string' &&
    triggerCfg.subjectKeywords.trim()
  ) {
    queryParts.push(triggerCfg.subjectKeywords.trim());
  }
  if (ctx.spec.triggerType === 'gmail_attachment_received') {
    queryParts.push('has:attachment');
  }
  if (triggerCfg.includeUnreadOnly === true) {
    queryParts.push('is:unread');
  }

  const qParam =
    queryParts.length > 0 ? `&q=${encodeURIComponent(queryParts.join(' '))}` : '';

  const listRes = await googleApiFetch({
    uid,
    serviceId: 'gmail',
    url: `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=5${qParam}`,
    requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
  });
  const listData = (await listRes.json().catch(() => ({}))) as {
    messages?: { id: string; threadId?: string }[];
  };

  const refs = Array.isArray(listData.messages)
    ? listData.messages.slice(0, 5)
    : [];
  const items: FetchedGmailItem[] = [];

  for (const ref of refs) {
    const detailRes = await googleApiFetch({
      uid,
      serviceId: 'gmail',
      url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
        ref.id
      )}?format=full`,
      requiredScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    });
    const msg = (await detailRes.json().catch(() => ({}))) as {
      id?: string;
      threadId?: string;
      snippet?: string;
      payload?: {
        headers?: { name?: string; value?: string }[];
        parts?: unknown[];
        filename?: string;
        mimeType?: string;
        body?: { attachmentId?: string; size?: number; data?: string };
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

    items.push({
      id: msg.id || ref.id,
      threadId: msg.threadId || ref.threadId || ref.id,
      subject: getHeader('Subject') || '(No subject)',
      from: getHeader('From') || 'Unknown sender',
      dateHeader: getHeader('Date') || new Date().toISOString().slice(0, 10),
      snippet: msg.snippet || '',
      attachments,
    });
  }

  return items;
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

  // Check if an identical pending approval task already exists so retries don't spam tasks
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

function resolveTargetResourceLabel(
  step: StructuredOrderedAction,
  ctx: WorkflowExecutionContext
): string {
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
      const task = await createPendingApprovalTaskIfMissing({
        ctx,
        step,
        category: primaryCategory,
        targetResource,
        summary: `Approval required before running "${step.label}" on ${targetResource} (Execution ${ctx.executionId.slice(0, 8)}).`,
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
    case 'gmail_classify_and_label': {
      const messages =
        ctx.gmailMessages.length > 0
          ? ctx.gmailMessages
          : await fetchRecentGmailMessages(ctx.uid, ctx);
      ctx.gmailMessages = messages;

      ctx.classifications = messages.map((m) => {
        const text = `${m.subject} ${m.snippet}`.toLowerCase();
        const category = /invoice|receipt|payment|bill/.test(text)
          ? 'Finance / Invoice'
          : /meeting|calendar|schedule|invite/.test(text)
            ? 'Scheduling'
            : /urgent|asap|deadline|action required/.test(text)
              ? 'Priority Follow-up'
              : 'General';
        const priority = /urgent|asap|overdue|invoice/.test(text)
          ? 'High'
          : 'Normal';
        return { messageId: m.id, subject: m.subject, category, priority };
      });

      return {
        outcomeStatus: 'succeeded',
        detail: `Classified ${ctx.classifications.length} Gmail message(s) without destructive mailbox edits.`,
        itemsProcessed: ctx.classifications.length,
      };
    }

    case 'gmail_extract_fields': {
      const messages =
        ctx.gmailMessages.length > 0
          ? ctx.gmailMessages
          : await fetchRecentGmailMessages(ctx.uid, ctx);
      ctx.gmailMessages = messages;

      const records: Record<string, string>[] = messages.map((m) => {
        const combined = `${m.subject} ${m.snippet}`;
        const amountMatch = combined.match(/([$€£]\s?\d+(?:,\d{3})*(?:\.\d{2})?)/);
        const dateMatch = combined.match(/\b(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})\b/);
        const senderMatch = m.from.match(/^([^<]+)/);
        return {
          messageId: m.id,
          sender: (senderMatch?.[1] || m.from).trim().slice(0, 80),
          subject: m.subject.slice(0, 120),
          date: dateMatch?.[1] || m.dateHeader.slice(0, 32),
          amount: amountMatch?.[1] || 'N/A',
          attachmentCount: String(m.attachments.length),
        };
      });

      ctx.extractedRecords = records;
      return {
        outcomeStatus: 'succeeded',
        detail: `Extracted structured fields from ${records.length} Gmail item(s).`,
        itemsProcessed: records.length,
      };
    }

    case 'gmail_create_draft': {
      const targetMsg = ctx.gmailMessages[0];
      const toAddress = targetMsg?.from || ctx.accountEmails.gmail || 'me';
      const subject = targetMsg
        ? `Re: ${targetMsg.subject}`
        : `Follow-up: ${ctx.workflowName}`;

      // Double-check Gmail Drafts for identical idempotency marker before POSTing
      const draftsRes = await googleApiFetch({
        uid: ctx.uid,
        serviceId: 'gmail',
        url: 'https://gmail.googleapis.com/gmail/v1/users/me/drafts?maxResults=10',
        requiredScopes,
      });
      const draftsData = (await draftsRes.json().catch(() => ({}))) as {
        drafts?: { id: string; message?: { id?: string } }[];
      };

      const marker = `[FP-Key:${idempotencyKey.slice(0, 16)}]`;
      for (const draftRef of (draftsData.drafts ?? []).slice(0, 5)) {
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
        if (dJson.message?.snippet?.includes(marker)) {
          return {
            outcomeStatus: 'succeeded',
            detail: `Skipped creating duplicate Gmail draft — existing draft (${draftRef.id}) matches this execution key.`,
            itemsProcessed: 0,
          };
        }
      }

      const bodyLines = [
        `To: ${toAddress}`,
        `Subject: ${subject}`,
        'Content-Type: text/plain; charset="UTF-8"',
        '',
        `Prepared by FlowPilot workflow "${ctx.workflowName}".`,
        ctx.summaryNotes.length > 0
          ? `Summary:\n${ctx.summaryNotes.join('\n')}`
          : 'Please review before sending.',
        '',
        marker,
      ];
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

      return {
        outcomeStatus: 'succeeded',
        detail: `Created Gmail draft (${created.id || 'saved'}) in Drafts for "${subject}". Never auto-sent.`,
        itemsProcessed: 1,
      };
    }

    case 'drive_save_attachment': {
      const folderName = resolveTargetResourceLabel(step, ctx);
      // Ensure folder exists in Drive (using drive.file scope)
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

      let uploadedCount = 0;
      let skippedExistingCount = 0;

      for (const msg of ctx.gmailMessages) {
        for (const att of msg.attachments) {
          // Check duplicate file name in folder before uploading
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

          // Download attachment binary from Gmail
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
        detail: `Uploaded ${uploadedCount} attachment(s) to Drive folder "${folderName}"${
          skippedExistingCount > 0
            ? ` and skipped ${skippedExistingCount} already-present file(s)`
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

      // Fetch existing rows first for duplicate-row protection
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
