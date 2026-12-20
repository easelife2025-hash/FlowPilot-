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
  type AssistantPlannedStep,
  type AssistantResultItem,
  type AssistantStepProgress,
} from '@/lib/assistant/types';
import { checkAssistantServiceAuthorization } from '@/lib/server/assistant/planner';
import { createEmptyDriveReport } from '@/lib/server/engine/drive-automation';
import { executeAuthoritativeActionStep } from '@/lib/server/engine/google-executor';
import type { WorkflowExecutionContext } from '@/lib/server/engine/types';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export interface AssistantExecutionCallbacks {
  onStep?: (step: AssistantStepProgress) => Promise<void> | void;
}

export interface AssistantExecutionSummary {
  status: 'completed' | 'awaiting_approval' | 'blocked' | 'error';
  steps: AssistantStepProgress[];
  results: AssistantResultItem[];
  approvals: AssistantApprovalRequest[];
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
    push({
      id: `sent:${sent.id}`,
      kind: 'email',
      serviceId: 'gmail',
      title: `Sent: ${sent.subject}`,
      subtitle: `To: ${sent.to}`,
      href: sanitizeExternalHttpsUrl(
        `https://mail.google.com/mail/u/0/#sent/${encodeURIComponent(sent.id)}`
      ),
    });
  }

  return results;
}

export function classifyFailureRecovery(
  detail: string,
  serviceId: GoogleServiceId
): { recoveryHint: string; retryable: boolean } {
  const lower = detail.toLowerCase();
  const svcName = GOOGLE_INTEGRATION_BY_ID[serviceId].name;

  if (
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('insufficient') ||
    lower.includes('permission') ||
    lower.includes('scope') ||
    lower.includes('expired') ||
    lower.includes('revoked') ||
    lower.includes('unauthorized')
  ) {
    return {
      recoveryHint: `Reconnect ${svcName} in Google Connections to refresh access and permissions, then retry.`,
      retryable: false,
    };
  }
  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('quota')) {
    return {
      recoveryHint: `${svcName} temporarily limited requests. Wait a moment and tap Retry.`,
      retryable: true,
    };
  }
  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('network')
  ) {
    return {
      recoveryHint: `${svcName} did not respond in time. No partial data was fabricated—tap Retry to try again safely.`,
      retryable: true,
    };
  }
  if (lower.includes('404') || lower.includes('not found') || lower.includes('could not be located')) {
    return {
      recoveryHint: `That item could not be found in ${svcName}. Double-check its name or let me create a new one.`,
      retryable: false,
    };
  }

  return {
    recoveryHint: `Review the error above and tap Retry once resolved.`,
    retryable: true,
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
    const recovery = failed[0].recoveryHint ? ` ${failed[0].recoveryHint}` : '';
    return {
      status: 'error',
      summary: `Completed ${completed.length} step${completed.length === 1 ? '' : 's'}, but ${failed.length} step${failed.length === 1 ? '' : 's'} failed: ${failed[0].detail || 'unexpected error.'}${recovery}`,
    };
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

/**
 * Executes a validated list of AI Assistant steps through FlowPilot's existing
 * `executeAuthoritativeActionStep` engine with live authorization checks,
 * sensitive-action approval gating, and streaming progress updates.
 */
export async function executeAssistantPlan(params: {
  uid: string;
  turnId: string;
  originalPrompt: string;
  steps: AssistantPlannedStep[];
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  timeZone: string;
  approvedStepNumbers?: number[];
  callbacks?: AssistantExecutionCallbacks;
  stepRunner?: typeof executeAuthoritativeActionStep;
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

  const ctx: WorkflowExecutionContext = {
    executionId,
    uid: params.uid,
    workflowId: `assistant_${params.turnId}`,
    workflowName: 'AI Assistant',
    spec,
    approvedSensitiveCategories,
    approvedTaskActionKeys,
    accountEmails,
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
  };

  const runStep = params.stepRunner ?? executeAuthoritativeActionStep;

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
      await params.callbacks?.onStep?.({ ...state });
      continue;
    }

    state.status = 'running';
    state.detail = `Executing via ${GOOGLE_INTEGRATION_BY_ID[step.serviceId].name}...`;
    await params.callbacks?.onStep?.({ ...state });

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
      } else {
        state.status = 'completed';
      }
    } catch (err) {
      state.status = 'failed';
      state.detail = sanitizeErrorMessage(
        err,
        `Could not execute "${step.label}".`
      );
      const recovery = classifyFailureRecovery(state.detail, step.serviceId);
      state.recoveryHint = recovery.recoveryHint;
      state.retryable = recovery.retryable;
    }

    await params.callbacks?.onStep?.({ ...state });
  }

  const results = extractVerifiedAssistantResults(ctx);
  const { status, summary } = buildHonestExecutionSummary({
    steps: stepStates,
    results,
    approvals,
  });

  void recordSecurityAuditLog({
    uid: params.uid,
    category: 'workflow',
    action: 'ai_assistant_executed',
    outcome: status === 'blocked' ? 'blocked' : 'allowed',
    resourceType: 'assistant_turn',
    resourceId: params.turnId,
    summary: `AI Assistant turn finished (${status}) across ${params.steps.length} step(s); ${results.length} verified result(s), ${approvals.length} pending approval(s).`,
  });

  return {
    status,
    steps: stepStates,
    results,
    approvals,
    summary,
  };
}
