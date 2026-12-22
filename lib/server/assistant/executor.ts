import type { StructuredWorkflowSpec } from '@/lib/automations/planner-types';
import type { SensitiveApprovalCategory } from '@/lib/automations/workflow-review';
import {
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  sanitizeExternalHttpsUrl,
  type AssistantApprovalRequest,
  type AssistantErrorSource,
  type AssistantExecutionBreakdown,
  type AssistantExecutionStage,
  type AssistantOutcomeSummary,
  type AssistantPlannedStep,
  type AssistantRequirementCheck,
  type AssistantResultItem,
  type AssistantSheetsEnhancement,
  type AssistantStepProgress,
} from '@/lib/assistant/types';
import {
  checkAssistantServiceAuthorization,
  extractPromptRequirements,
} from '@/lib/server/assistant/planner';
import {
  executeSheetsEnhancement,
  makeDefaultSheetsWorkspaceFetcher,
  type SheetsWorkspaceApiFetch,
} from '@/lib/server/assistant/sheets-workspace-ops';
import { createEmptyDriveReport } from '@/lib/server/engine/drive-automation';
import {
  isThankYouFollowUpEmail,
  isValidGmailMessageId,
  shouldAttachSpreadsheetToEmail,
} from '@/lib/server/engine/gmail-send-helpers';
import {
  GoogleExecutorError,
  executeAuthoritativeActionStep,
} from '@/lib/server/engine/google-executor';
import type { WorkflowExecutionContext } from '@/lib/server/engine/types';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export interface AssistantExecutionCallbacks {
  onStep?: (step: AssistantStepProgress) => Promise<void> | void;
  onStage?: (stage: AssistantExecutionStage) => Promise<void> | void;
}

export interface AssistantExecutionSummary {
  status: 'completed' | 'awaiting_approval' | 'blocked' | 'error';
  steps: AssistantStepProgress[];
  stages: AssistantExecutionStage[];
  breakdown: AssistantExecutionBreakdown;
  results: AssistantResultItem[];
  approvals: AssistantApprovalRequest[];
  requirements: AssistantRequirementCheck[];
  outcome: AssistantOutcomeSummary;
  summary: string;
}

const ALL_SENSITIVE_CATEGORIES: SensitiveApprovalCategory[] = [
  'send_emails',
  'overwrite_files',
  'delete_files',
  'modify_sensitive_records',
];

function buildAssistantExecutionSpec(params: {
  turnId: string;
  originalPrompt: string;
  steps: AssistantPlannedStep[];
  timeZone: string;
}): StructuredWorkflowSpec {
  const requiredServices = Array.from(
    new Set(params.steps.map((s) => s.serviceId))
  );
  const triggerType = requiredServices.includes('gmail')
    ? 'gmail_message_received'
    : requiredServices.includes('drive')
      ? 'drive_file_added'
      : requiredServices.includes('sheets')
        ? 'sheets_row_added_or_updated'
        : 'calendar_schedule_check';

  const destinationResources = params.steps
    .filter((s) => Boolean(s.targetResource))
    .map((s) => ({
      serviceId: s.serviceId,
      resourceType:
        s.serviceId === 'drive'
          ? 'drive_folder'
          : s.serviceId === 'sheets'
            ? 'spreadsheet'
            : s.serviceId === 'calendar'
              ? 'calendar'
              : 'email_inbox',
      targetName: s.targetResource!,
      detail: s.label,
    }));

  return {
    id: `assistant_${params.turnId}`,
    workflowName: 'AI Assistant Request',
    description: params.originalPrompt.slice(0, 200),
    instructionSummary: params.originalPrompt.slice(0, 500),
    triggerType,
    triggerLabel: 'On-demand AI Assistant request',
    triggerConfig: {},
    requiredGoogleIntegrations: requiredServices,
    conditions: ['Requested directly by authenticated user in AI Assistant'],
    orderedActions: params.steps.map((s) => ({
      stepNumber: s.stepNumber,
      actionType: s.actionType,
      serviceId: s.serviceId,
      label: s.label,
      description: s.description,
      config: s.config,
    })),
    inputData: ['On-demand user instruction'],
    destinationResources,
    executionSchedule: {
      mode: 'event_driven',
      intervalLabel: 'On-demand',
      frequencySummary: 'Runs once on request',
      timezone: params.timeZone || 'UTC',
    },
    approvalRequirements: {
      requiresExplicitActivation: true,
      requiresHumanReviewBeforeExecution: params.steps.some(
        (s) => s.requiresApproval
      ),
      requiredApprovalSteps: params.steps
        .filter((s) => s.requiresApproval)
        .map((s) => s.label),
      permissions: [],
    },
    riskClassification: {
      level: params.steps.some((s) => s.riskLevel === 'high')
        ? 'high'
        : params.steps.some((s) => s.riskLevel === 'medium')
          ? 'medium'
          : 'low',
      summary: 'One-off AI Assistant request.',
      factors: [],
    },
  };
}

/**
 * Extracts real, verified artifacts from the execution engine context—never
 * fabricates file names, emails, dates, or links.
 */
export function extractVerifiedAssistantResults(
  ctx: WorkflowExecutionContext
): AssistantResultItem[] {
  const results: AssistantResultItem[] = [];
  const seenIds = new Set<string>();
  const push = (item: AssistantResultItem) => {
    if (seenIds.has(item.id) || results.length >= 60) return;
    seenIds.add(item.id);
    results.push(item);
  };

  for (const msg of ctx.gmailMessages.slice(0, 12)) {
    const attachmentNames = msg.attachments
      .map((a) => a.filename)
      .filter(Boolean)
      .slice(0, 3);
    push({
      id: `gmail:${msg.id}`,
      kind: 'email',
      serviceId: 'gmail',
      title: msg.subject || '(No subject)',
      subtitle: msg.from || 'Unknown sender',
      meta: [
        msg.dateHeader ? msg.dateHeader.slice(0, 22) : undefined,
        attachmentNames.length > 0
          ? `${attachmentNames.length} attachment${attachmentNames.length === 1 ? '' : 's'}: ${attachmentNames.join(', ')}`
          : undefined,
      ]
        .filter(Boolean)
        .join(' · '),
      href: sanitizeExternalHttpsUrl(
        `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(msg.id)}`
      ),
    });
  }

  for (let i = 0; i < Math.min(ctx.extractedRecords.length, 15); i += 1) {
    const rec = ctx.extractedRecords[i];
    const vendor = rec.vendor || rec.sender || 'Extracted record';
    const invNo = rec.invoiceNumber ? ` · #${rec.invoiceNumber}` : '';
    push({
      id: `inv:${i}:${vendor}:${rec.invoiceNumber ?? ''}`,
      kind: 'invoice',
      serviceId: 'gmail',
      title: `${vendor}${invNo}`,
      subtitle: rec.totalAmount || rec.amount ? `Amount: ${rec.totalAmount || rec.amount}` : undefined,
      meta: [rec.invoiceDate || rec.date, rec.category].filter(Boolean).join(' · ') || undefined,
    });
  }

  const folderCounts = new Map<string, number>();
  for (const saved of ctx.savedDriveFiles.slice(0, 20)) {
    if (saved.folderName) {
      folderCounts.set(saved.folderName, (folderCounts.get(saved.folderName) ?? 0) + 1);
    }
    push({
      id: `saved_drive:${saved.fileId}`,
      kind: 'file',
      serviceId: 'drive',
      title: saved.fileName,
      subtitle: saved.folderName ? `Folder: ${saved.folderName}` : 'Saved to Drive',
      href: sanitizeExternalHttpsUrl(
        saved.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(saved.fileId)}/view`
      ),
    });
  }
  for (const [folderName, count] of folderCounts.entries()) {
    push({
      id: `folder_summary:${folderName}`,
      kind: 'folder',
      serviceId: 'drive',
      title: folderName,
      subtitle: `${count} file${count === 1 ? '' : 's'} organised in this folder`,
    });
  }

  for (const file of ctx.driveFiles.slice(0, 15)) {
    push({
      id: `drive:${file.id}`,
      kind: 'file',
      serviceId: 'drive',
      title: file.name,
      subtitle: file.category ? `Category: ${file.category}` : file.mimeType,
      meta: file.modifiedTime ? file.modifiedTime.slice(0, 10) : undefined,
      href: sanitizeExternalHttpsUrl(
        file.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(file.id)}/view`
      ),
    });
  }

  for (const group of ctx.driveDuplicateGroups.slice(0, 10)) {
    push({
      id: `drive_dup:${group.groupId}`,
      kind: 'duplicate_group',
      serviceId: 'drive',
      title: `${group.files.length} duplicate Drive files (${group.matchReason.replace(/_/g, ' ')})`,
      subtitle: group.files
        .slice(0, 3)
        .map((f) => f.name)
        .join(', '),
    });
  }

  const sheetUrl = (spreadsheetId?: string) =>
    spreadsheetId
      ? sanitizeExternalHttpsUrl(
          `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`
        )
      : undefined;

  if (ctx.sheetsSummaryReport) {
    push({
      id: `sheet_summary:${ctx.sheetsSummaryReport.spreadsheetTitle || 'sheet'}`,
      kind: 'sheet_summary',
      serviceId: 'sheets',
      title: ctx.sheetsSummaryReport.spreadsheetTitle || 'Spreadsheet summary',
      subtitle: ctx.sheetsSummaryReport.narrative?.slice(0, 180),
      meta: [
        ctx.sheetsSummaryReport.sheetTab,
        `${ctx.sheetsSummaryReport.totalRows} rows scanned`,
      ]
        .filter(Boolean)
        .join(' · '),
      href: sheetUrl(ctx.sheetsSummaryReport.spreadsheetId || ctx.sheetsData.spreadsheetId),
    });
  } else if (ctx.sheetsPreview) {
    const dupGroupsCount = ctx.sheetsPreview.duplicateReport?.groups?.length ?? 0;
    const isCreatedEmptySheet =
      ctx.sheetsPreview.operationType === 'append_rows' &&
      ctx.sheetsPreview.readyChangeCount === 0 &&
      ctx.sheetsData.rows.length === 0;
    push({
      id: `sheet_preview:${ctx.sheetsPreview.spreadsheetId || 'preview'}`,
      kind: 'sheet_summary',
      serviceId: 'sheets',
      title: ctx.sheetsPreview.spreadsheetTitle || 'Google Sheet',
      subtitle: isCreatedEmptySheet
        ? `Ready with tab "${ctx.sheetsPreview.sheetTab}" and tailored header columns`
        : ctx.sheetsPreview.summary?.slice(0, 180),
      meta: [
        ctx.sheetsPreview.sheetTab,
        dupGroupsCount > 0 ? `${dupGroupsCount} duplicate group(s)` : undefined,
      ]
        .filter(Boolean)
        .join(' · '),
      href: sheetUrl(ctx.sheetsPreview.spreadsheetId),
    });
  } else if (ctx.sheetsUpdatedRows > 0) {
    push({
      id: `sheet_updated:${ctx.executionId}`,
      kind: 'sheet_summary',
      serviceId: 'sheets',
      title: `Updated ${ctx.sheetsUpdatedRows} spreadsheet row${ctx.sheetsUpdatedRows === 1 ? '' : 's'}`,
      subtitle: ctx.sheetsData.spreadsheetName || ctx.sheetsData.sheetTab,
      href: sheetUrl(ctx.sheetsData.spreadsheetId),
    });
  }

  for (const ev of ctx.calendarEvents.slice(0, 15)) {
    push({
      id: `cal_ev:${ev.id}`,
      kind: 'calendar_event',
      serviceId: 'calendar',
      title: ev.summary || '(Untitled event)',
      subtitle: ev.localRangeLabel || ev.startIso?.slice(0, 16).replace('T', ' '),
      meta: ev.location || undefined,
      href: sanitizeExternalHttpsUrl(ev.htmlLink || ev.hangoutLink),
    });
  }

  const slots = ctx.calendarPreview?.suggestedSlots ?? [];
  for (const slot of slots.slice(0, 8)) {
    push({
      id: `cal_slot:${slot.slotId}`,
      kind: 'calendar_slot',
      serviceId: 'calendar',
      title: slot.localLabel,
      subtitle: slot.reason,
      meta: `${slot.dayLabel} · ${slot.durationMinutes} min`,
    });
  }

  for (const dup of ctx.skippedDuplicates.slice(0, 10)) {
    push({
      id: `skip_dup:${dup.dedupeKey}`,
      kind: 'note',
      serviceId: 'drive',
      title: `Skipped duplicate: ${dup.vendor} ${dup.invoiceNumber ? `#${dup.invoiceNumber}` : ''}`.trim(),
      subtitle: dup.reason,
    });
  }

  for (const sent of ctx.sentMessages.slice(0, 10)) {
    const attList = sent.attachments?.filter(Boolean) ?? [];
    push({
      id: `sent:${sent.id}`,
      kind: 'email',
      serviceId: 'gmail',
      title: `Sent: ${sent.subject}`,
      subtitle:
        attList.length > 0
          ? `To: ${sent.to} · Attached: ${attList.join(', ')}`
          : `To: ${sent.to}`,
      meta: attList.length > 0 ? `${attList.length} attachment${attList.length === 1 ? '' : 's'}` : undefined,
      href: sanitizeExternalHttpsUrl(
        `https://mail.google.com/mail/u/0/#sent/${encodeURIComponent(sent.id)}`
      ),
    });
  }

  return results;
}

function inferErrorSource(
  detail: string,
  serviceId: GoogleServiceId,
  explicit?: AssistantErrorSource
): AssistantErrorSource {
  if (explicit) return explicit;
  const lower = detail.toLowerCase();
  if (
    lower.includes('gemini ai') ||
    lower.includes('our ai service') ||
    lower.includes('our ai planner') ||
    lower.includes('gemini_api_key')
  ) {
    return 'gemini_ai';
  }
  if (
    lower.includes('google drive') &&
    (lower.includes('export') || lower.includes('valid .xlsx'))
  ) {
    return 'drive_api';
  }
  if (
    lower.includes('missing required permissions') ||
    lower.includes('oauth') ||
    lower.includes('token refresh failed') ||
    lower.includes('access was revoked')
  ) {
    return 'oauth';
  }
  if (lower.includes('network error') || lower.includes('timed out')) {
    return 'network';
  }
  if (serviceId === 'gmail') return 'gmail_api';
  if (serviceId === 'drive') return 'drive_api';
  if (serviceId === 'sheets') return 'sheets_api';
  if (serviceId === 'calendar') return 'calendar_api';
  return 'network';
}

export function classifyFailureRecovery(
  detail: string,
  serviceId: GoogleServiceId,
  options?: { errorSource?: AssistantErrorSource; errorStatus?: number }
): { recoveryHint: string; retryable: boolean; errorSource: AssistantErrorSource } {
  const lower = detail.toLowerCase();
  const svcName = GOOGLE_INTEGRATION_BY_ID[serviceId].name;
  const source = inferErrorSource(detail, serviceId, options?.errorSource);
  const status = options?.errorStatus;

  if (source === 'gemini_ai') {
    if (status === 403 || lower.includes('api key')) {
      return {
        recoveryHint:
          'This error came from Gemini AI (not Gmail). Verify GEMINI_API_KEY in server configuration.',
        retryable: false,
        errorSource: source,
      };
    }
    if (status === 429 || lower.includes('quota') || lower.includes('rate')) {
      return {
        recoveryHint:
          'Gemini AI hit a temporary rate or quota limit (Gmail was not the source). Wait briefly and tap Retry.',
        retryable: true,
        errorSource: source,
      };
    }
    return {
      recoveryHint:
        'Gemini AI was temporarily unavailable while drafting (Gmail was not the source). Tap Retry safely to continue without sending duplicates.',
      retryable: true,
      errorSource: source,
    };
  }

  if (
    source === 'oauth' ||
    status === 401 ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('insufficient') ||
    lower.includes('permission') ||
    lower.includes('scope') ||
    lower.includes('expired') ||
    lower.includes('revoked') ||
    lower.includes('unauthorized')
  ) {
    const targetName =
      source === 'drive_api' ? 'Google Drive' : svcName;
    return {
      recoveryHint: `Reconnect ${targetName} in Google Connections to refresh access and permissions, then retry.`,
      retryable: false,
      errorSource: source === 'drive_api' ? 'drive_api' : 'oauth',
    };
  }
  if (
    status === 429 ||
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    const targetName = source === 'drive_api' ? 'Google Drive' : svcName;
    return {
      recoveryHint: `${targetName} temporarily limited requests. Wait a moment and tap Retry.`,
      retryable: true,
      errorSource: source,
    };
  }
  if (
    source === 'network' ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('network')
  ) {
    const targetName = source === 'drive_api' ? 'Google Drive' : svcName;
    return {
      recoveryHint: `${targetName} did not respond reliably. No partial data was fabricated and completed steps were preserved—tap Retry to check remote state and continue safely without duplicates.`,
      retryable: true,
      errorSource: source,
    };
  }
  if (
    status === 404 ||
    lower.includes('404') ||
    lower.includes('not found') ||
    lower.includes('could not be located')
  ) {
    return {
      recoveryHint: `That item could not be found in ${svcName}. Double-check its name or let me create a new one.`,
      retryable: false,
      errorSource: source,
    };
  }

  return {
    recoveryHint: `Review the error above and tap Retry once resolved.`,
    retryable: true,
    errorSource: source,
  };
}

export function buildExecutionBreakdown(params: {
  ctx: WorkflowExecutionContext;
  steps: AssistantStepProgress[];
  approvals: AssistantApprovalRequest[];
  results: AssistantResultItem[];
}): AssistantExecutionBreakdown {
  const completedActions = params.steps
    .filter((s) => s.status === 'completed')
    .map((s) => ({
      label: s.label,
      ...(s.detail ? { detail: s.detail } : {}),
      ...(typeof s.itemsProcessed === 'number' ? { count: s.itemsProcessed } : {}),
      serviceId: s.serviceId,
    }));

  const skippedDuplicates: AssistantExecutionBreakdown['skippedDuplicates'] = [];
  const seenSkipKeys = new Set<string>();

  for (const dup of params.ctx.skippedDuplicates) {
    const key = dup.dedupeKey || `${dup.messageId}:${dup.vendor}`;
    if (seenSkipKeys.has(key)) continue;
    seenSkipKeys.add(key);
    skippedDuplicates.push({
      title: dup.invoiceNumber ? `${dup.vendor} #${dup.invoiceNumber}` : dup.vendor,
      reason: dup.reason || 'Already processed earlier',
      serviceId: 'drive',
    });
  }

  for (const filing of params.ctx.attachmentFilingResults ?? []) {
    if (filing.status !== 'skipped_duplicate') continue;
    const key = `${filing.messageId}::${filing.attachmentId}`;
    if (seenSkipKeys.has(key)) continue;
    seenSkipKeys.add(key);
    skippedDuplicates.push({
      title: filing.attachmentFilename,
      reason: filing.reason || `Already exists in ${filing.folderPath}`,
      serviceId: 'drive',
    });
  }

  const failedActions: AssistantExecutionBreakdown['failedActions'] = params.steps
    .filter((s) => s.status === 'failed')
    .map((s) => ({
      label: s.label,
      detail: s.detail || 'Action failed unexpectedly.',
      ...(s.recoveryHint ? { recoveryHint: s.recoveryHint } : {}),
      serviceId: s.serviceId,
      ...(s.errorSource ? { errorSource: s.errorSource } : {}),
      ...(typeof s.errorStatus === 'number' ? { errorStatus: s.errorStatus } : {}),
    }));

  for (const filing of params.ctx.attachmentFilingResults ?? []) {
    if (filing.status !== 'failed') continue;
    failedActions.push({
      label: `Save ${filing.attachmentFilename}`,
      detail: filing.errorDetail || 'Drive upload failed.',
      serviceId: 'drive',
      errorSource: 'drive_api',
    });
  }

  const pendingApprovals = params.approvals
    .filter((a) => a.status === 'pending')
    .map((a) => ({
      label: a.label,
      targetResource: a.targetResource,
      riskLevel: a.riskLevel,
      serviceId: a.serviceId,
    }));

  const folderMap = new Map<
    string,
    { name: string; path: string; count: number; href?: string }
  >();
  for (const filing of params.ctx.attachmentFilingResults ?? []) {
    if (filing.status !== 'uploaded') continue;
    const existing = folderMap.get(filing.folderPath);
    if (existing) {
      existing.count += 1;
    } else {
      folderMap.set(filing.folderPath, {
        name: filing.folderName,
        path: filing.folderPath,
        count: 1,
        href: filing.folderId
          ? sanitizeExternalHttpsUrl(
              `https://drive.google.com/drive/folders/${encodeURIComponent(filing.folderId)}`
            )
          : undefined,
      });
    }
  }
  if (folderMap.size === 0) {
    for (const saved of params.ctx.savedDriveFiles) {
      if (!saved.folderName) continue;
      const path = `My Drive / ${saved.folderName}`;
      const existing = folderMap.get(path);
      if (existing) existing.count += 1;
      else folderMap.set(path, { name: saved.folderName, path, count: 1 });
    }
  }

  const seenUrls = new Set<string>();
  const resourceLinks: AssistantExecutionBreakdown['resourceLinks'] = [];
  for (const item of params.results) {
    const safe = sanitizeExternalHttpsUrl(item.href);
    if (!safe || seenUrls.has(safe) || resourceLinks.length >= 10) continue;
    seenUrls.add(safe);
    resourceLinks.push({
      label: item.title,
      href: safe,
      serviceId: item.serviceId,
    });
  }

  return {
    completedActions,
    skippedDuplicates,
    failedActions,
    pendingApprovals,
    destinationFolders: Array.from(folderMap.values()),
    resourceLinks,
  };
}

/**
 * Builds an honest, API-grounded summary strictly from actual step outcomes
 * and returned artifacts—never claims an unexecuted or 0-item step succeeded.
 */
export function buildHonestExecutionSummary(params: {
  steps: AssistantStepProgress[];
  results: AssistantResultItem[];
  approvals: AssistantApprovalRequest[];
  breakdown?: AssistantExecutionBreakdown;
}): {
  status: AssistantExecutionSummary['status'];
  summary: string;
} {
  const completed = params.steps.filter((s) => s.status === 'completed');
  const failed = params.steps.filter((s) => s.status === 'failed');
  const blocked = params.steps.filter((s) => s.status === 'blocked');
  const awaiting = params.approvals.filter((a) => a.status === 'pending');

  if (failed.length > 0 && completed.length === 0 && awaiting.length === 0) {
    const recovery = failed[0].recoveryHint ? ` ${failed[0].recoveryHint}` : '';
    return {
      status: 'error',
      summary: `${failed[0].detail || 'The requested Google Workspace action failed.'}${recovery}`,
    };
  }

  if (blocked.length > 0 && completed.length === 0 && awaiting.length === 0) {
    return {
      status: 'blocked',
      summary:
        blocked[0].detail ||
        'Connect and authorize the required Google service in Connections before running this request.',
    };
  }

  if (awaiting.length > 0) {
    const completedNote =
      completed.length > 0
        ? `Completed ${completed.length} step${completed.length === 1 ? '' : 's'}${params.results.length > 0 ? ` (${params.results.length} verified item${params.results.length === 1 ? '' : 's'})` : ''}. `
        : '';
    return {
      status: 'awaiting_approval',
      summary: `${completedNote}Waiting for your approval before running ${awaiting.length} sensitive action${awaiting.length === 1 ? '' : 's'}.`,
    };
  }

  if (failed.length > 0) {
    const okParts = completed.map((s) => s.label).slice(0, 3).join(', ');
    const failParts = failed
      .map((s) => `${s.label}: ${(s.detail || 'failed').trim().replace(/\.+$/, '')}`)
      .slice(0, 2)
      .join('; ');
    const recovery = failed[0].recoveryHint ? ` ${failed[0].recoveryHint}` : '';
    return {
      status: 'error',
      summary: `Partially completed (${completed.length} succeeded, ${failed.length} failed).${okParts ? ` Succeeded: ${okParts}.` : ''} Failed: ${failParts}.${recovery}`,
    };
  }

  // Rich natural sentence for multi-step Gmail -> Drive attachment runs
  const emailCount = params.results.filter((r) => r.kind === 'email').length;
  const savedFilesCount = params.results.filter((r) => r.kind === 'file').length;
  const skippedCount = params.breakdown?.skippedDuplicates.length ?? 0;
  const folders = params.breakdown?.destinationFolders ?? [];

  if (folders.length > 0 || (emailCount > 0 && (savedFilesCount > 0 || skippedCount > 0))) {
    const sentences: string[] = ['Completed successfully.'];
    if (emailCount > 0) {
      sentences.push(`Found ${emailCount} matching email${emailCount === 1 ? '' : 's'}.`);
    }
    if (folders.length > 0) {
      const folderDesc = folders
        .map((f) => `${f.count} new file${f.count === 1 ? '' : 's'} to ${f.path}`)
        .join(', ');
      sentences.push(`Saved ${folderDesc}.`);
    } else if (savedFilesCount > 0) {
      sentences.push(`Saved ${savedFilesCount} new attachment${savedFilesCount === 1 ? '' : 's'}.`);
    }
    if (skippedCount > 0) {
      sentences.push(
        `${skippedCount} duplicate attachment${skippedCount === 1 ? ' was' : 's were'} already saved and ${skippedCount === 1 ? 'was' : 'were'} skipped.`
      );
    }
    return { status: 'completed', summary: sentences.join(' ') };
  }

  if (params.results.length === 0) {
    return {
      status: 'completed',
      summary:
        completed[0]?.detail ||
        'Finished checking your authorized Google Workspace data. No matching items were returned.',
    };
  }

  // Highlight created/updated spreadsheet or folder directly in summary when present
  const sheetItem = params.results.find((r) => r.kind === 'sheet_summary');
  const folderItem = params.results.find((r) => r.kind === 'folder');
  if (sheetItem && completed.length === 1) {
    return {
      status: 'completed',
      summary: completed[0]?.detail || `Ready: "${sheetItem.title}". Open the link below to view it.`,
    };
  }
  if (folderItem) {
    return {
      status: 'completed',
      summary: `Done — completed ${completed.length} step${completed.length === 1 ? '' : 's'} and saved results in "${folderItem.title}" (${params.results.length} verified item${params.results.length === 1 ? '' : 's'}).`,
    };
  }

  return {
    status: 'completed',
    summary: `Done — completed ${completed.length} step${completed.length === 1 ? '' : 's'} and returned ${params.results.length} verified result${params.results.length === 1 ? '' : 's'} directly from Google APIs.`,
  };
}

export function buildOutcomeSummaryFromVerification(params: {
  originalPrompt: string;
  requirements: AssistantRequirementCheck[];
  results: AssistantResultItem[];
  savedLocation?: string;
}): AssistantOutcomeSummary {
  const completed = params.requirements
    .filter((r) => r.status === 'verified')
    .map((r) => (r.evidence ? `${r.requirement} (${r.evidence})` : r.requirement));
  const incomplete = params.requirements
    .filter((r) => r.status !== 'verified')
    .map((r) => (r.evidence ? `${r.requirement} — ${r.evidence}` : r.requirement));

  const seenUrls = new Set<string>();
  const links: { label: string; href: string }[] = [];
  for (const item of params.results) {
    const safe = sanitizeExternalHttpsUrl(item.href);
    if (!safe || seenUrls.has(safe) || links.length >= 6) continue;
    seenUrls.add(safe);
    links.push({
      label:
        item.kind === 'sheet_summary'
          ? `Open Sheet: ${item.title}`
          : item.kind === 'file'
            ? `Open File: ${item.title}`
            : item.kind === 'email'
              ? `Open Email: ${item.title}`
              : item.kind === 'calendar_event'
                ? `Open Event: ${item.title}`
                : `Open: ${item.title}`,
      href: safe,
    });
  }

  return {
    requested: params.originalPrompt.slice(0, 280),
    completed,
    ...(params.savedLocation ? { savedLocation: params.savedLocation } : {}),
    links,
    incomplete,
    allRequirementsVerified: incomplete.length === 0 && completed.length > 0,
  };
}

export function verifyOutcomeAgainstRequirements(params: {
  originalPrompt: string;
  declaredRequirements: string[];
  steps: AssistantStepProgress[];
  results: AssistantResultItem[];
  approvals: AssistantApprovalRequest[];
  sheetsChecks?: AssistantRequirementCheck[];
  savedLocation?: string;
}): {
  requirements: AssistantRequirementCheck[];
  outcome: AssistantOutcomeSummary;
} {
  if (params.sheetsChecks && params.sheetsChecks.length > 0) {
    return {
      requirements: params.sheetsChecks,
      outcome: buildOutcomeSummaryFromVerification({
        originalPrompt: params.originalPrompt,
        requirements: params.sheetsChecks,
        results: params.results,
        savedLocation: params.savedLocation,
      }),
    };
  }

  const reqs =
    params.declaredRequirements.length > 0
      ? params.declaredRequirements
      : extractPromptRequirements(params.originalPrompt);

  const hasFailed = params.steps.some((s) => s.status === 'failed');
  const hasBlocked = params.steps.some((s) => s.status === 'blocked');
  const hasAwaiting = params.approvals.some((a) => a.status === 'pending');

  const checks: AssistantRequirementCheck[] = reqs.map((req, idx) => {
    const lower = req.toLowerCase();
    const id = `req_${idx + 1}`;

    if (
      (lower.includes('thank') || lower.includes('follow-up') || lower.includes('follow up')) &&
      (lower.includes('gmail') || lower.includes('email') || lower.includes('message'))
    ) {
      const sentEmails = params.results.filter(
        (r) => r.kind === 'email' && r.id.startsWith('sent:')
      );
      const thankMail = sentEmails.find((r) =>
        /\b(thank|thanks|thanking|appreciation|follow[- ]up)\b/i.test(r.title)
      );
      const sentMultiple = sentEmails.length >= 2;
      const awaitGmail = params.approvals.some(
        (a) => a.serviceId === 'gmail' && a.status === 'pending'
      );
      const blockedGmail = params.steps.some(
        (s) => s.serviceId === 'gmail' && s.status === 'blocked'
      );
      return {
        id,
        requirement: req,
        status:
          thankMail || sentMultiple
            ? 'verified'
            : awaitGmail
              ? 'awaiting_approval'
              : blockedGmail
                ? 'blocked'
                : 'incomplete',
        evidence: thankMail
          ? `Sent "${thankMail.title.replace(/^Sent:\s*/i, '')}"`
          : sentMultiple
            ? `Sent ${sentEmails.length} distinct emails`
            : awaitGmail
              ? 'Waiting for your approval'
              : 'Thanking message was not sent',
      };
    }

    if (
      (lower.includes('attach') || lower.includes('send')) &&
      (lower.includes('sheet') || lower.includes('spreadsheet') || lower.includes('tracker'))
    ) {
      const sentWithAtt = params.results.find(
        (r) =>
          r.kind === 'email' &&
          r.id.startsWith('sent:') &&
          Boolean(r.subtitle?.includes('Attached:'))
      );
      const awaitGmail = params.approvals.some(
        (a) => a.serviceId === 'gmail' && a.status === 'pending'
      );
      const blockedGmail = params.steps.some(
        (s) => s.serviceId === 'gmail' && s.status === 'blocked'
      );
      return {
        id,
        requirement: req,
        status: sentWithAtt
          ? 'verified'
          : awaitGmail
            ? 'awaiting_approval'
            : blockedGmail
              ? 'blocked'
              : 'incomplete',
        evidence: sentWithAtt
          ? `${sentWithAtt.title} (${sentWithAtt.subtitle})`
          : awaitGmail
            ? 'Waiting for your approval'
            : 'Spreadsheet attachment email was not verified',
      };
    }

    if (lower.includes('locate') && (lower.includes('sheet') || lower.includes('spreadsheet'))) {
      const sheetFound = params.results.find((r) => r.kind === 'sheet_summary');
      const sentWithAtt = params.results.find(
        (r) =>
          r.kind === 'email' &&
          r.id.startsWith('sent:') &&
          Boolean(r.subtitle?.includes('Attached:'))
      );
      const readStepOk = params.steps.some(
        (s) =>
          s.serviceId === 'sheets' &&
          s.actionType === 'sheets_read_data' &&
          s.status === 'completed'
      );
      return {
        id,
        requirement: req,
        status: sheetFound || sentWithAtt || readStepOk ? 'verified' : hasBlocked ? 'blocked' : 'incomplete',
        evidence: sheetFound
          ? `${sheetFound.title}${sheetFound.meta ? ` (${sheetFound.meta})` : ''}`
          : sentWithAtt
            ? `Located and exported (${sentWithAtt.subtitle})`
            : readStepOk
              ? 'Located requested Google Sheet'
              : 'Requested spreadsheet could not be found in Google Drive',
      };
    }

    if (lower.includes('gmail') || lower.includes('email')) {
      const emails = params.results.filter((r) => r.kind === 'email');
      const stepDone = params.steps.some((s) => s.serviceId === 'gmail' && s.status === 'completed');
      return {
        id,
        requirement: req,
        status: emails.length > 0 || stepDone ? 'verified' : hasBlocked ? 'blocked' : 'incomplete',
        evidence:
          emails.length > 0
            ? `Found ${emails.length} matching email(s)`
            : stepDone
              ? 'Checked authorized Gmail (0 matching emails)'
              : 'Gmail step did not complete',
      };
    }

    if (lower.includes('extract')) {
      const extracted = params.results.filter((r) => r.kind === 'invoice');
      return {
        id,
        requirement: req,
        status: extracted.length > 0 ? 'verified' : hasBlocked ? 'blocked' : 'incomplete',
        evidence:
          extracted.length > 0
            ? `Extracted ${extracted.length} structured record(s)`
            : 'No structured records were extracted',
      };
    }

    if (lower.includes('drive') || lower.includes('folder') || lower.includes('file')) {
      const files = params.results.filter((r) => r.kind === 'file');
      const folder = params.results.find((r) => r.kind === 'folder');
      const blockedDrive = params.steps.some((s) => s.serviceId === 'drive' && s.status === 'blocked');
      const awaitDrive = params.approvals.some((a) => a.serviceId === 'drive' && a.status === 'pending');
      return {
        id,
        requirement: req,
        status:
          files.length > 0
            ? 'verified'
            : awaitDrive
              ? 'awaiting_approval'
              : blockedDrive
                ? 'blocked'
                : 'incomplete',
        evidence:
          files.length > 0
            ? `${files.length} file(s)${folder ? ` in "${folder.title}"` : ''}`
            : awaitDrive
              ? 'Waiting for your approval'
              : 'No Drive files verified yet',
      };
    }

    if (lower.includes('sheet') || lower.includes('spreadsheet') || lower.includes('chart') || lower.includes('pie') || lower.includes('graph')) {
      const sheet = params.results.find((r) => r.kind === 'sheet_summary');
      const chart = params.results.find((r) => r.kind === 'chart');
      const awaitSheet = params.approvals.some((a) => a.serviceId === 'sheets' && a.status === 'pending');
      const needsChart = lower.includes('chart') || lower.includes('pie') || lower.includes('graph');
      if (needsChart && !chart) {
        return {
          id,
          requirement: req,
          status: 'incomplete',
          evidence: 'Requested chart was not verified in the spreadsheet',
        };
      }
      return {
        id,
        requirement: req,
        status: sheet
          ? 'verified'
          : awaitSheet
            ? 'awaiting_approval'
            : hasBlocked
              ? 'blocked'
              : 'incomplete',
        evidence: sheet
          ? `${sheet.title}${sheet.meta ? ` (${sheet.meta})` : ''}`
          : awaitSheet
            ? 'Waiting for your approval'
            : 'Spreadsheet update was not verified',
      };
    }

    if (lower.includes('calendar') || lower.includes('availability') || lower.includes('event')) {
      const calItems = params.results.filter(
        (r) => r.kind === 'calendar_event' || r.kind === 'calendar_slot'
      );
      const stepDone = params.steps.some((s) => s.serviceId === 'calendar' && s.status === 'completed');
      return {
        id,
        requirement: req,
        status: calItems.length > 0 || stepDone ? 'verified' : hasBlocked ? 'blocked' : 'incomplete',
        evidence:
          calItems.length > 0
            ? `Returned ${calItems.length} event(s)/open slot(s)`
            : stepDone
              ? 'Checked live Calendar (0 events in window)'
              : 'Calendar check did not complete',
      };
    }

    const allDone = !hasFailed && !hasBlocked && !hasAwaiting && params.steps.some((s) => s.status === 'completed');
    return {
      id,
      requirement: req,
      status: allDone
        ? 'verified'
        : hasAwaiting
          ? 'awaiting_approval'
          : hasBlocked
            ? 'blocked'
            : 'incomplete',
      evidence: allDone ? 'Completed and verified' : undefined,
    };
  });

  const inferredLocation =
    params.savedLocation ||
    (() => {
      const sheet = params.results.find((r) => r.kind === 'sheet_summary');
      if (sheet) return `Google Sheets · ${sheet.title}`;
      const folder = params.results.find((r) => r.kind === 'folder');
      if (folder) return `Google Drive · ${folder.title}`;
      return undefined;
    })();

  return {
    requirements: checks,
    outcome: buildOutcomeSummaryFromVerification({
      originalPrompt: params.originalPrompt,
      requirements: checks,
      results: params.results,
      savedLocation: inferredLocation,
    }),
  };
}

/**
 * Executes a validated list of AI Assistant steps through FlowPilot's existing
 * `executeAuthoritativeActionStep` engine (plus native Sheets sample-data &
 * chart operations when requested), verifies every requirement against live
 * Google API readbacks, and streams real-time progress.
 */
export async function executeAssistantPlan(params: {
  uid: string;
  turnId: string;
  originalPrompt: string;
  steps: AssistantPlannedStep[];
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  timeZone: string;
  senderDisplayName?: string;
  approvedStepNumbers?: number[];
  requirements?: string[];
  sheetsEnhancement?: AssistantSheetsEnhancement;
  callbacks?: AssistantExecutionCallbacks;
  stepRunner?: typeof executeAuthoritativeActionStep;
  sheetsApiFetch?: SheetsWorkspaceApiFetch;
}): Promise<AssistantExecutionSummary> {
  const approvedSet = new Set(params.approvedStepNumbers ?? []);
  const stepStates: AssistantStepProgress[] = params.steps.map((s) => ({
    stepNumber: s.stepNumber,
    actionType: s.actionType,
    serviceId: s.serviceId,
    label: s.label,
    accessMode: s.accessMode,
    status: 'pending',
  }));
  const approvals: AssistantApprovalRequest[] = [];
  const executionId = `ast_${params.turnId}_${Date.now()}`;

  const accountEmails: Partial<Record<GoogleServiceId, string>> = {};
  for (const [svc, conn] of Object.entries(params.connections) as [
    GoogleServiceId,
    PublicGoogleIntegrationStatus,
  ][]) {
    if (conn?.status === 'connected' && conn.accountEmail) {
      accountEmails[svc] = conn.accountEmail;
    }
  }

  const approvedTaskActionKeys = new Set<string>();
  const approvedSensitiveCategories = new Set<SensitiveApprovalCategory>();
  for (const s of params.steps) {
    if (approvedSet.has(s.stepNumber)) {
      approvedTaskActionKeys.add(s.actionType);
      approvedTaskActionKeys.add(`${s.actionType}:${s.stepNumber}`);
      for (const cat of ALL_SENSITIVE_CATEGORIES) {
        approvedSensitiveCategories.add(cat);
      }
    } else if (!s.requiresApproval) {
      // Non-destructive act-first actions (e.g. creating a new Google Sheet or
      // saving copies of attachments) are already cleared by the assistant
      // policy, so prevent the underlying Automation Builder engine from
      // stalling them behind a redundant explicit approval task.
      approvedTaskActionKeys.add(s.actionType);
      approvedTaskActionKeys.add(`${s.actionType}:${s.stepNumber}`);
    }
  }

  const spec = buildAssistantExecutionSpec({
    turnId: params.turnId,
    originalPrompt: params.originalPrompt,
    steps: params.steps,
    timeZone: params.timeZone,
  });

  const stages: AssistantExecutionStage[] = [];
  const emitStage = async (input: {
    stageKey: string;
    label: string;
    detail?: string;
    status: AssistantExecutionStage['status'];
    serviceId?: GoogleServiceId;
  }) => {
    const existingIdx = stages.findIndex((s) => s.stageKey === input.stageKey);
    const stage: AssistantExecutionStage = {
      id: existingIdx >= 0 ? stages[existingIdx].id : `stg_${input.stageKey}_${Date.now()}`,
      stageKey: input.stageKey,
      label: input.label,
      ...(input.detail ? { detail: input.detail } : {}),
      status: input.status,
      ...(input.serviceId ? { serviceId: input.serviceId } : {}),
      timestampMs: Date.now(),
    };
    if (existingIdx >= 0) {
      stages[existingIdx] = stage;
    } else {
      stages.push(stage);
    }
    await params.callbacks?.onStage?.(stage);
  };

  const ctx: WorkflowExecutionContext = {
    executionId,
    uid: params.uid,
    workflowId: `assistant_${params.turnId}`,
    workflowName: 'AI Assistant',
    spec,
    approvedSensitiveCategories,
    approvedTaskActionKeys,
    accountEmails,
    ...(params.senderDisplayName?.trim()
      ? { senderDisplayName: params.senderDisplayName.trim() }
      : {}),
    triggerSource: 'manual_run',
    attemptNumber: 1,
    triggerMatchedCount: 0,
    gmailMessages: [],
    followupCandidates: [],
    sentMessages: [],
    driveFiles: [],
    driveSharedDrivesCount: 0,
    driveClassifications: [],
    driveUserDecisions: {},
    driveSuggestions: [],
    driveDuplicateGroups: [],
    driveOldFiles: [],
    drivePlannedOperations: [],
    driveReport: createEmptyDriveReport(),
    calendarEvents: [],
    calendarUserDecisions: {},
    sheetsData: { rows: [] },
    extractedRecords: [],
    savedDriveFiles: [],
    skippedDuplicates: [],
    attachmentFilingResults: [],
    sheetsUpdatedRows: 0,
    sheetsUserDecisions: {},
    classifications: [],
    detectedDuplicates: [],
    detectedConflicts: [],
    pendingApprovalTasksCreated: [],
    summaryNotes: [],
    onProgress: async (progress) => {
      await emitStage({
        stageKey: progress.stageKey,
        label: progress.label,
        detail: progress.detail,
        status: progress.status,
      });
    },
  };

  const runStep = params.stepRunner ?? executeAuthoritativeActionStep;
  const hasSpreadsheetSendStep = params.steps.some(
    (s) =>
      s.actionType === 'gmail_send_email' &&
      shouldAttachSpreadsheetToEmail({
        config: s.config,
        stepLabel: s.label,
        stepDescription: s.description,
        subject:
          typeof s.config.replySubject === 'string'
            ? s.config.replySubject
            : undefined,
        instructionSummary: params.originalPrompt,
        hasLoadedSpreadsheet: params.steps.some((p) => p.serviceId === 'sheets'),
      })
  );
  let spreadsheetEmailFailed = false;
  let spreadsheetEmailVerified = false;
  let spreadsheetEmailAwaitingApproval = false;

  for (let i = 0; i < params.steps.length; i += 1) {
    const step = params.steps[i];
    const state = stepStates[i];
    const svcAuth = checkAssistantServiceAuthorization(
      [step.serviceId],
      [step],
      params.connections
    );

    if (svcAuth.length > 0) {
      const missing = svcAuth[0];
      state.status = 'blocked';
      state.detail =
        missing.reason === 'not_connected'
          ? `${missing.name} is not connected. Connect it in Connections before running this step.`
          : `${missing.name} is missing required permission(s): ${missing.missingScopes.join(', ')}. Reconnect in Connections to grant access.`;
      await params.callbacks?.onStep?.({ ...state });
      continue;
    }

    const isFollowUpThanks =
      step.actionType === 'gmail_send_email' &&
      isThankYouFollowUpEmail({
        config: step.config,
        stepLabel: step.label,
        stepDescription: step.description,
        subject:
          typeof step.config.replySubject === 'string'
            ? step.config.replySubject
            : undefined,
      });

    if (isFollowUpThanks && hasSpreadsheetSendStep && !spreadsheetEmailVerified) {
      state.status = 'blocked';
      state.detail = spreadsheetEmailFailed
        ? 'Skipped follow-up thanking message because the preceding spreadsheet email failed to send.'
        : spreadsheetEmailAwaitingApproval
          ? 'Follow-up thanking message is waiting until the spreadsheet email is approved, sent, and verified.'
          : 'Skipped follow-up thanking message because the preceding spreadsheet email has not been verified as sent with an attachment.';
      await params.callbacks?.onStep?.({ ...state });
      await emitStage({
        stageKey: `step_${step.stepNumber}_${step.actionType}`,
        label: step.label,
        detail: state.detail,
        status: 'skipped',
        serviceId: step.serviceId,
      });
      continue;
    }

    if (step.requiresApproval && !approvedSet.has(step.stepNumber)) {
      const svcName = GOOGLE_INTEGRATION_BY_ID[step.serviceId].name;
      state.status = 'awaiting_approval';
      state.detail = `Approval required before running "${step.label}" in ${svcName}.`;
      approvals.push({
        id: `${params.turnId}:step:${step.stepNumber}`,
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        serviceId: step.serviceId,
        label: step.label,
        summary: step.description,
        targetResource: step.targetResource || svcName,
        riskLevel: step.riskLevel,
        status: 'pending',
      });
      if (
        step.actionType === 'gmail_send_email' &&
        shouldAttachSpreadsheetToEmail({
          config: step.config,
          stepLabel: step.label,
          stepDescription: step.description,
          subject:
            typeof step.config.replySubject === 'string'
              ? step.config.replySubject
              : undefined,
          instructionSummary: params.originalPrompt,
          hasLoadedSpreadsheet:
            Boolean(ctx.sheetsData.spreadsheetId) ||
            params.steps.some((p) => p.serviceId === 'sheets'),
        })
      ) {
        spreadsheetEmailAwaitingApproval = true;
      }
      await params.callbacks?.onStep?.({ ...state });
      continue;
    }

    state.status = 'running';
    state.detail = `Executing via ${GOOGLE_INTEGRATION_BY_ID[step.serviceId].name}...`;
    await params.callbacks?.onStep?.({ ...state });
    await emitStage({
      stageKey: `step_${step.stepNumber}_${step.actionType}`,
      label: step.label,
      detail: `Running via ${GOOGLE_INTEGRATION_BY_ID[step.serviceId].name}`,
      status: 'in_progress',
      serviceId: step.serviceId,
    });

    const isSpreadsheetSendStep =
      step.actionType === 'gmail_send_email' &&
      shouldAttachSpreadsheetToEmail({
        config: step.config,
        stepLabel: step.label,
        stepDescription: step.description,
        subject:
          typeof step.config.replySubject === 'string'
            ? step.config.replySubject
            : undefined,
        instructionSummary: params.originalPrompt,
        hasLoadedSpreadsheet:
          Boolean(ctx.sheetsData.spreadsheetId) ||
          params.steps.some((p) => p.serviceId === 'sheets'),
      });
    const sentCountBefore = ctx.sentMessages.length;

    try {
      const idempotencyKey = `assistant:${params.uid}:${params.turnId}:step:${step.stepNumber}:${step.actionType}`;
      const output = await runStep(
        {
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          serviceId: step.serviceId,
          label: step.label,
          description: step.description,
          config: step.config,
        },
        ctx,
        idempotencyKey
      );

      state.itemsProcessed = output.itemsProcessed;
      state.detail = output.detail;

      if (output.outcomeStatus === 'awaiting_approval') {
        state.status = 'awaiting_approval';
        if (isSpreadsheetSendStep) {
          spreadsheetEmailAwaitingApproval = true;
        }
        approvals.push({
          id: `${params.turnId}:step:${step.stepNumber}`,
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          serviceId: step.serviceId,
          label: step.label,
          summary: output.detail,
          targetResource:
            step.targetResource || GOOGLE_INTEGRATION_BY_ID[step.serviceId].name,
          riskLevel: step.riskLevel,
          status: 'pending',
        });
      } else if (output.outcomeStatus === 'failed') {
        state.status = 'failed';
        const recovery = classifyFailureRecovery(output.detail, step.serviceId);
        state.recoveryHint = recovery.recoveryHint;
        state.retryable = recovery.retryable;
        state.errorSource = recovery.errorSource;
        if (isSpreadsheetSendStep) {
          spreadsheetEmailFailed = true;
        }
      } else {
        state.status = 'completed';
        if (isSpreadsheetSendStep) {
          const newSent = ctx.sentMessages.slice(sentCountBefore);
          const hasVerifiedAttachmentSend = newSent.some(
            (m) =>
              isValidGmailMessageId(m.id) &&
              Array.isArray(m.attachments) &&
              m.attachments.length > 0
          );
          if (hasVerifiedAttachmentSend) {
            spreadsheetEmailVerified = true;
          } else {
            spreadsheetEmailFailed = true;
          }
        }
      }
    } catch (err) {
      state.status = 'failed';
      state.detail = sanitizeErrorMessage(
        err,
        `Could not execute "${step.label}".`
      );
      const explicitSource =
        err instanceof GoogleExecutorError ? err.errorSource : undefined;
      const explicitStatus =
        err instanceof GoogleExecutorError ? err.httpStatus : undefined;
      const recovery = classifyFailureRecovery(state.detail, step.serviceId, {
        errorSource: explicitSource,
        errorStatus: explicitStatus,
      });
      state.recoveryHint = recovery.recoveryHint;
      state.retryable =
        err instanceof GoogleExecutorError ? err.retryable : recovery.retryable;
      state.errorSource = recovery.errorSource;
      if (typeof explicitStatus === 'number') {
        state.errorStatus = explicitStatus;
      }
      if (isSpreadsheetSendStep) {
        spreadsheetEmailFailed = true;
      }
    }

    await params.callbacks?.onStep?.({ ...state });
    await emitStage({
      stageKey: `step_${step.stepNumber}_${step.actionType}`,
      label: step.label,
      detail: state.detail,
      status:
        state.status === 'completed'
          ? 'completed'
          : state.status === 'failed'
            ? 'failed'
            : 'skipped',
      serviceId: step.serviceId,
    });
  }

  // Specialised Sheets Workspace path: existing-spreadsheet lookup, preservation,
  // realistic sample data, formula-linked summary, native Column Graph + Pie Chart,
  // and independent live readback verification.
  let extraResults: AssistantResultItem[] = [];
  let sheetsChecks: AssistantRequirementCheck[] | undefined;
  let savedLocation: string | undefined;

  if (params.sheetsEnhancement?.enabled) {
    const sheetsStepState: AssistantStepProgress = {
      stepNumber: stepStates.length + 1,
      actionType: 'sheets_append_row',
      serviceId: 'sheets',
      label: params.sheetsEnhancement.preferExisting
        ? 'Inspect & update existing Google Sheet with data & charts'
        : 'Populate Google Sheet with data & charts',
      accessMode: 'write',
      status: 'pending',
    };
    stepStates.push(sheetsStepState);

    const sheetsConn = params.connections.sheets;
    const hasSheetsWrite =
      sheetsConn?.status === 'connected' &&
      sheetsConn.grantedScopes.includes('https://www.googleapis.com/auth/spreadsheets');
    const hasDriveMeta =
      sheetsConn?.status === 'connected' &&
      sheetsConn.grantedScopes.includes(
        'https://www.googleapis.com/auth/drive.metadata.readonly'
      );

    if (!sheetsConn || sheetsConn.status !== 'connected' || !hasSheetsWrite || (params.sheetsEnhancement.preferExisting && !hasDriveMeta)) {
      sheetsStepState.status = 'blocked';
      sheetsStepState.detail = !sheetsConn || sheetsConn.status !== 'connected'
        ? 'Google Sheets is not connected. Connect it in Connections first.'
        : !hasSheetsWrite
          ? 'Google Sheets write permission is required to populate data and add charts. Reconnect in Connections.'
          : 'Google Drive metadata permission is required to locate your existing spreadsheet. Reconnect Google Sheets in Connections.';
      await params.callbacks?.onStep?.({ ...sheetsStepState });
    } else {
      sheetsStepState.status = 'running';
      sheetsStepState.detail = params.sheetsEnhancement.preferExisting
        ? 'Inspecting existing spreadsheet, writing table & summary, adding charts, and verifying live readback...'
        : `Creating formatted ${params.sheetsEnhancement.monthLabel ? `${params.sheetsEnhancement.monthLabel} ` : ''}spreadsheet with Overview dashboard, table & charts, then verifying live readback...`;
      await params.callbacks?.onStep?.({ ...sheetsStepState });

      try {
        const enhRes = await executeSheetsEnhancement({
          apiFetch: params.sheetsApiFetch ?? makeDefaultSheetsWorkspaceFetcher(params.uid),
          enhancement: params.sheetsEnhancement,
          userMessage: params.originalPrompt,
          onStage: async (stage) => {
            await emitStage({
              ...stage,
              serviceId: 'sheets',
            });
          },
        });

        extraResults = enhRes.results;
        sheetsChecks = enhRes.checks;
        if (enhRes.spreadsheetTitle) {
          savedLocation = `${enhRes.usedExisting ? 'Existing Google Sheet' : 'New Google Sheet'} "${enhRes.spreadsheetTitle}"${enhRes.summaryTab || enhRes.tableTab ? ` · tabs: ${[enhRes.summaryTab, enhRes.tableTab].filter(Boolean).join(', ')}` : ''}`;
        }

        sheetsStepState.status = enhRes.status === 'completed' ? 'completed' : 'failed';
        sheetsStepState.detail = enhRes.detail;
        sheetsStepState.itemsProcessed = enhRes.verifiedTableRowCount + enhRes.verifiedCharts.length;
        if (enhRes.recoveryHint) {
          sheetsStepState.recoveryHint = enhRes.recoveryHint;
          sheetsStepState.retryable = enhRes.status === 'failed';
        }
        await emitStage({
          stageKey: 'sheets_verify',
          label: 'Verifying spreadsheet data and charts',
          detail: enhRes.detail,
          status: enhRes.status === 'completed' ? 'completed' : 'failed',
          serviceId: 'sheets',
        });
      } catch (err) {
        sheetsStepState.status = 'failed';
        sheetsStepState.detail = sanitizeErrorMessage(
          err,
          'Could not update the Google Sheet with data and charts.'
        );
        const recovery = classifyFailureRecovery(sheetsStepState.detail, 'sheets', {
          errorSource: err instanceof GoogleExecutorError ? err.errorSource : undefined,
          errorStatus: err instanceof GoogleExecutorError ? err.httpStatus : undefined,
        });
        sheetsStepState.recoveryHint = recovery.recoveryHint;
        sheetsStepState.retryable =
          err instanceof GoogleExecutorError ? err.retryable : recovery.retryable;
        sheetsStepState.errorSource = recovery.errorSource;
        if (err instanceof GoogleExecutorError) {
          sheetsStepState.errorStatus = err.httpStatus;
        }
        await emitStage({
          stageKey: 'sheets_verify',
          label: 'Verifying spreadsheet data and charts',
          detail: sheetsStepState.detail,
          status: 'failed',
          serviceId: 'sheets',
        });
      }
      await params.callbacks?.onStep?.({ ...sheetsStepState });
    }
  }

  const results = [...extractVerifiedAssistantResults(ctx), ...extraResults];
  const breakdown = buildExecutionBreakdown({
    ctx,
    steps: stepStates,
    approvals,
    results,
  });
  const verification = verifyOutcomeAgainstRequirements({
    originalPrompt: params.originalPrompt,
    declaredRequirements: params.requirements ?? [],
    steps: stepStates,
    results,
    approvals,
    sheetsChecks,
    savedLocation,
  });

  let { status, summary } = buildHonestExecutionSummary({
    steps: stepStates,
    results,
    approvals,
    breakdown,
  });

  // Never report full completion when explicit requirements remain unverified
  if (
    status === 'completed' &&
    verification.outcome.incomplete.length > 0 &&
    (params.sheetsEnhancement?.enabled ||
      stepStates.some((s) => s.actionType === 'gmail_send_email'))
  ) {
    status = 'error';
    summary = `Some requested requirements were not verified: ${verification.outcome.incomplete.join('; ')}.`;
  }

  void recordSecurityAuditLog({
    uid: params.uid,
    category: 'workflow',
    action: 'ai_assistant_executed',
    outcome: status === 'blocked' ? 'blocked' : 'allowed',
    resourceType: 'assistant_turn',
    resourceId: params.turnId,
    summary: `AI Assistant turn finished (${status}) across ${stepStates.length} step(s); ${results.length} verified result(s), ${verification.outcome.completed.length}/${verification.requirements.length} requirement(s) verified.`,
  });

  return {
    status,
    steps: stepStates,
    stages,
    breakdown,
    results,
    approvals,
    requirements: verification.requirements,
    outcome: verification.outcome,
    summary,
  };
}
