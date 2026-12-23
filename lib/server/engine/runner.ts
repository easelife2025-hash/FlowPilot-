import crypto from 'node:crypto';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import {
  GOOGLE_INTEGRATION_BY_ID,
  isValidGoogleServiceId,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import {
  ACTION_BY_ID,
  isAllowedTriggerId,
} from '@/lib/automations/workflow-catalogue';
import { extractGmailConstraintsFromText } from '@/lib/automations/prompt-constraints';
import {
  buildStructuredSpecFromWorkflowData,
  evaluateWorkflowCompleteness,
  type SensitiveApprovalCategory,
} from '@/lib/automations/workflow-review';
import type { StructuredWorkflowSpec } from '@/lib/automations/planner-types';
import {
  buildFirestoreQuotaRemediation,
  checkBackendEngineHealth,
  getAdminFirestore,
  isAdminFirestoreCredentialError,
  isAdminFirestorePermissionError,
  isAdminFirestoreQuotaError,
  markAdminFirestoreQuotaExceeded,
  withFirestoreTimeout,
} from '@/lib/server/firebase-admin';
import type { BackendEngineDiagnostics } from '@/lib/engine/types';
import { listFreshPublicIntegrationStatuses } from '@/lib/server/google-oauth';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';
import {
  StructuredWorkflowZodSchema,
  evaluateGoogleAccountConnections,
} from '@/lib/server/workflow-schema-validator';
import {
  evaluatePostStepGuardRules,
  evaluateWorkflowStepWithConditions,
} from './condition-evaluator';
import {
  GoogleExecutorError,
  computeActionIdempotencyFingerprint,
  createPendingApprovalTaskIfMissing,
  executeAuthoritativeActionStep,
  scanWorkflowTriggerSource,
} from './google-executor';
import {
  acquireActionIdempotencyLock,
  claimTriggerIdempotency,
  commitActionIdempotency,
  releaseUncommittedActionLock,
} from './idempotency';
import { formatInvoiceExecutionNarrative } from '@/lib/automations/invoice-config';
import {
  countDuplicateItemsSkipped,
  formatCleanActivitySummary,
  resolveEffectiveExecutionStatus,
} from '@/lib/engine/activity-summary';
import {
  buildReadableExecutionTimeline,
  summarizeExecutionActionCounts,
} from '@/lib/engine/execution-timeline';
import {
  buildFailureNotificationPayload,
  classifyFailure,
  computeExponentialBackoffMs,
  resolveMaxAttemptsFromSpec,
  shouldAutoPauseWorkflowOnFailure,
} from '@/lib/engine/failure-management';
import type { FailureClassificationInfo } from '@/lib/engine/types';
import { createEmptyDriveReport } from './drive-automation';
import { createFlowPilotNotification } from './sheets-reporting';
import type { GmailDriveAttachmentResult } from '@/lib/engine/drive-types';
import type {
  ActionExecutionLog,
  AuthoritativeWorkflowRecord,
  ConditionalBranchDecision,
  DriveReportSummary,
  EngineExecutionStatus,
  ExecutionListPageResult,
  ExecutionQueueItem,
  ExecutionStageEvent,
  TriggerSource,
  WorkflowExecutionCheckpoint,
  WorkflowExecutionContext,
  WorkflowExecutionRecord,
} from './types';
import {
  computeScheduledSlotKey,
  extractScheduleConfigFromSpec,
} from '@/lib/engine/schedule-calculator';
import {
  claimDuePersistentSchedules,
  mutateUserSchedule,
  recordScheduledRunOutcome,
} from './scheduler';

export interface WorkflowOutcomeInput {
  workflowName: string;
  stepsCount: number;
  stepsSucceeded: number;
  stepsSkipped: number;
  totalItemsProcessed: number;
  attemptNumber: number;
  maxAttempts: number;
  awaitingApproval: boolean;
  failureError: {
    message: string;
    retryable: boolean;
    retryAfterMs?: number;
    classification?: FailureClassificationInfo;
  } | null;
  hasMeaningfulOutput: boolean;
  isGmailTriggeredOrSearch: boolean;
  isDriveWorkflow?: boolean;
  sentMessages: { id: string; to: string; subject: string }[];
  pendingApprovalCount: number;
  gmailScanStats?: WorkflowExecutionContext['gmailScanStats'];
  gmailAccountEmail?: string;
  stepsTotal?: number;
  failedActionCount?: number;
  driveReport?: DriveReportSummary;
  sheetsPreview?: WorkflowExecutionRecord['sheetsPreview'];
  sheetsSummaryReport?: WorkflowExecutionRecord['sheetsSummaryReport'];
  sheetsAutomatedReport?: WorkflowExecutionRecord['sheetsAutomatedReport'];
  calendarPreview?: WorkflowExecutionRecord['calendarPreview'];
  calendarReport?: WorkflowExecutionRecord['calendarReport'];
  attachmentFilingResults?: GmailDriveAttachmentResult[];
  stoppedByConditionReason?: string;
  pausedByConditionReason?: string;
}

export function summarizeWorkflowExecutionOutcome(input: WorkflowOutcomeInput): {
  finalStatus: Exclude<EngineExecutionStatus, 'running'>;
  summary: string;
} {
  if (input.failureError) {
    const canAutoRetry =
      input.failureError.retryable &&
      (input.failureError.classification
        ? input.failureError.classification.autoRetryEligible
        : true) &&
      input.attemptNumber < input.maxAttempts;
    if (canAutoRetry) {
      const label =
        input.failureError.classification?.label ?? 'Temporary error';
      return {
        finalStatus: 'queued',
        summary: `${label} (${input.failureError.message}) — paused briefly and scheduled for automatic retry (attempt ${input.attemptNumber} of ${input.maxAttempts}).`,
      };
    }
    const labelPrefix = input.failureError.classification
      ? `${input.failureError.classification.label}: `
      : 'Execution failed: ';
    return {
      finalStatus: 'failed',
      summary: `${labelPrefix}${input.failureError.message}`,
    };
  }

  if (input.awaitingApproval) {
    if (input.isDriveWorkflow && input.driveReport?.completionSummary) {
      return {
        finalStatus: 'awaiting_approval',
        summary: `Needs approval: ${input.driveReport.completionSummary}`,
      };
    }
    const plannedMoves = (input.driveReport?.plannedOperations ?? []).filter(
      (op) =>
        op.actionKind === 'move' ||
        op.actionKind === 'rename' ||
        op.actionKind === 'move_and_rename'
    ).length;
    if (input.isDriveWorkflow && plannedMoves > 0) {
      return {
        finalStatus: 'awaiting_approval',
        summary: `Needs approval: ${input.workflowName} prepared an itemized preview of ${plannedMoves} Google Drive move/rename change${plannedMoves === 1 ? '' : 's'} — review and approve before applying.`,
      };
    }
    if (input.sheetsPreview && input.sheetsPreview.readyChangeCount > 0) {
      return {
        finalStatus: 'awaiting_approval',
        summary: `Needs approval: ${input.sheetsPreview.summary} Review the cell diff preview and approve before writing.`,
      };
    }
    if (input.calendarPreview?.clarificationNeeded) {
      return {
        finalStatus: 'awaiting_approval',
        summary: `Needs clarification: ${input.calendarPreview.summary}`,
      };
    }
    if (
      input.calendarPreview?.emailSchedulingRequest &&
      input.calendarPreview.suggestedSlots.length > 0 &&
      !input.calendarPreview.eventConfirmed
    ) {
      return {
        finalStatus: 'awaiting_approval',
        summary:
          input.calendarPreview.replyDraft?.status === 'sent'
            ? `Reply sent with ${input.calendarPreview.suggestedSlots.length} open slot(s) — confirm the chosen meeting time to create the calendar event.`
            : `Needs approval: Prepared ${input.calendarPreview.suggestedSlots.length} available meeting option(s) and reply draft — approve reply before sending and confirm time before creating event.`,
      };
    }
    if (input.calendarPreview && input.calendarPreview.operations.length > 0) {
      return {
        finalStatus: 'awaiting_approval',
        summary: `Needs approval: ${input.calendarPreview.summary}`,
      };
    }
    const taskCount = Math.max(1, input.pendingApprovalCount);
    return {
      finalStatus: 'awaiting_approval',
      summary: `Needs approval: ${input.workflowName} created ${taskCount} approval task${taskCount === 1 ? '' : 's'} — open Review or Automations to approve before applying changes.`,
    };
  }

  if (input.pausedByConditionReason) {
    return {
      finalStatus: 'skipped',
      summary: input.pausedByConditionReason,
    };
  }

  if (input.stoppedByConditionReason) {
    return {
      finalStatus: 'skipped',
      summary: input.stoppedByConditionReason,
    };
  }

  const hasRequiredFailure =
    (input.failedActionCount ?? 0) > 0 ||
    (input.driveReport?.errorCount ?? 0) > 0 ||
    (input.calendarReport?.failedCount ?? 0) > 0 ||
    Boolean(
      input.sheetsAutomatedReport?.savedDestinations?.some(
        (d) => d.status === 'failed'
      )
    ) ||
    Boolean(input.attachmentFilingResults?.some((r) => r.status === 'failed'));

  if (hasRequiredFailure) {
    const reason =
      input.driveReport?.permissionErrors?.[0] ||
      input.calendarReport?.appliedChanges?.find((c) => c.status === 'failed')
        ?.error ||
      input.sheetsAutomatedReport?.savedDestinations?.find(
        (d) => d.status === 'failed'
      )?.detail ||
      input.attachmentFilingResults?.find((r) => r.status === 'failed')
        ?.errorDetail ||
      `One or more required actions in ${input.workflowName} failed.`;
    return {
      finalStatus: 'failed',
      summary: `Execution failed: ${reason}`,
    };
  }

  if (
    (input.stepsSucceeded === 0 && input.stepsSkipped === input.stepsCount) ||
    (input.isGmailTriggeredOrSearch && !input.hasMeaningfulOutput)
  ) {
    if (input.isDriveWorkflow && !input.isGmailTriggeredOrSearch) {
      if (input.driveReport?.completionSummary) {
        return {
          finalStatus: 'skipped',
          summary: input.driveReport.completionSummary,
        };
      }
      const scanned = input.driveReport?.searchedCount ?? 0;
      const sharedNote =
        (input.driveReport?.sharedDrivesChecked ?? 0) > 0
          ? ` across ${input.driveReport!.sharedDrivesChecked} Shared Drive(s)`
          : '';
      return {
        finalStatus: 'skipped',
        summary: `Checked Google Drive for ${input.workflowName} — scanned ${scanned} file(s)${sharedNote}, and 0 items needed changes.`,
      };
    }

    const skippedDupAtts = (input.attachmentFilingResults ?? []).filter(
      (r) => r.status === 'skipped_duplicate'
    );
    if (skippedDupAtts.length > 0) {
      return {
        finalStatus: 'skipped',
        summary: `All caught up for ${input.workflowName} — checked ${input.attachmentFilingResults!.length} attachment(s), all already filed earlier (skipped silently to prevent duplicates).`,
      };
    }

    const stats = input.gmailScanStats;
    if (stats) {
      const filterText =
        stats.activeFilterNotes.length > 0
          ? ` (filters: ${stats.activeFilterNotes.join(', ')})`
          : '';
      if ((stats.skippedAlreadyProcessedCount ?? 0) > 0) {
        return {
          finalStatus: 'skipped',
          summary: `All caught up for ${input.workflowName}: checked ${stats.queryReturnedCount} recent Gmail message(s), and all ${stats.skippedAlreadyProcessedCount} matching attachment(s) were already filed earlier (skipped silently to prevent duplicates).`,
        };
      }
      if (stats.skippedAlreadyRepliedCount > 0) {
        return {
          finalStatus: 'skipped',
          summary: `All caught up for ${input.workflowName}: checked ${stats.queryReturnedCount} recent Gmail message(s), and all ${stats.skippedAlreadyRepliedCount} matching email(s) were already replied to earlier. New incoming emails will be handled automatically when they arrive.`,
        };
      }
      if (stats.skippedSelfOrOutboundCount > 0 && stats.skippedCriteriaCount === 0) {
        const selfNote = input.gmailAccountEmail
          ? ` from your own address (${input.gmailAccountEmail})`
          : '';
        return {
          finalStatus: 'skipped',
          summary: `Checked ${stats.queryReturnedCount} recent Gmail message(s) for ${input.workflowName} — skipped ${stats.skippedSelfOrOutboundCount} message(s)${selfNote} or Sent/Drafts to prevent reply loops; 0 new external incoming emails matched.`,
        };
      }
      if (stats.skippedCriteriaCount > 0) {
        return {
          finalStatus: 'skipped',
          summary: `Checked ${stats.queryReturnedCount} recent Gmail message(s) for ${input.workflowName}, and 0 matched your configured rules${filterText}.`,
        };
      }
      return {
        finalStatus: 'skipped',
        summary: `Checked Gmail for ${input.workflowName}${filterText} — 0 incoming messages found outside Sent, Drafts, Spam, and Trash.`,
      };
    }

    return {
      finalStatus: 'skipped',
      summary: `All caught up for ${input.workflowName} — checked Gmail and found 0 new un-replied matches.`,
    };
  }

  if (input.attachmentFilingResults && input.attachmentFilingResults.length > 0) {
    const uploaded = input.attachmentFilingResults.filter(
      (r) => r.status === 'uploaded'
    );
    const skippedDup = input.attachmentFilingResults.filter(
      (r) => r.status === 'skipped_duplicate'
    );
    const failed = input.attachmentFilingResults.filter(
      (r) => r.status === 'failed'
    );
    const reusedFolders = new Set(
      uploaded
        .filter((r) => r.folderResolution === 'reused')
        .map((r) => r.folderId || r.folderPath)
    ).size;
    const createdFolders = new Set(
      uploaded
        .filter((r) => r.folderResolution === 'created')
        .map((r) => r.folderId || r.folderPath)
    ).size;
    const folderParts: string[] = [];
    if (reusedFolders > 0) folderParts.push(`${reusedFolders} folder(s) reused`);
    if (createdFolders > 0) folderParts.push(`${createdFolders} created`);
    const folderNote =
      folderParts.length > 0 ? ` (${folderParts.join(', ')})` : '';
    const extraParts: string[] = [];
    if (skippedDup.length > 0) {
      extraParts.push(`${skippedDup.length} duplicate(s) skipped`);
    }
    if (failed.length > 0) {
      extraParts.push(`${failed.length} failed`);
    }
    const extraNote = extraParts.length > 0 ? `; ${extraParts.join(', ')}` : '';
    if (uploaded.length === 1) {
      const only = uploaded[0];
      return {
        finalStatus: 'succeeded',
        summary: `Saved ${only.attachmentFilename} → ${only.folderPath}${extraNote}`,
      };
    }
    if (uploaded.length > 1) {
      const preview = uploaded
        .slice(0, 2)
        .map((u) => `${u.attachmentFilename} → ${u.folderPath}`)
        .join('; ');
      const remaining =
        uploaded.length > 2 ? `; +${uploaded.length - 2} more` : '';
      return {
        finalStatus: 'succeeded',
        summary: `Saved ${uploaded.length} files (${preview}${remaining})${folderNote}${extraNote}.`,
      };
    }
    if (skippedDup.length > 0 && failed.length === 0) {
      return {
        finalStatus: 'skipped',
        summary: `All caught up for ${input.workflowName} — checked ${input.attachmentFilingResults.length} attachment(s), all already filed earlier (skipped silently to prevent duplicates).`,
      };
    }
  }

  if (input.sentMessages.length > 0) {
    const recipientPreview = Array.from(
      new Set(
        input.sentMessages
          .map((m) => m.to.trim())
          .filter(Boolean)
      )
    ).slice(0, 3);
    const recipientText =
      recipientPreview.length > 0
        ? ` to ${recipientPreview.join(', ')}${
            input.sentMessages.length > recipientPreview.length ? '…' : ''
          }`
        : '';
    return {
      finalStatus: 'succeeded',
      summary: `Sent ${input.sentMessages.length} Gmail ${
        input.sentMessages.length === 1 ? 'reply' : 'replies'
      } automatically${recipientText}.`,
    };
  }

  if (input.isDriveWorkflow && input.driveReport) {
    if (input.driveReport.completionSummary) {
      return {
        finalStatus: 'succeeded',
        summary: input.driveReport.completionSummary,
      };
    }
    const dr = input.driveReport;
    const parts: string[] = [];
    if (dr.searchedCount > 0) parts.push(`scanned ${dr.searchedCount} Drive item(s)`);
    if (dr.contentReadCount > 0) parts.push(`read ${dr.contentReadCount} document(s)`);
    if ((dr.classifiedCount ?? 0) > 0) {
      parts.push(`classified ${dr.classifiedCount} document(s)`);
    }
    if (dr.suggestedNamesCount > 0) parts.push(`${dr.suggestedNamesCount} name suggestion(s)`);
    if (dr.duplicateGroups.length > 0) {
      parts.push(`${dr.duplicateGroups.length} duplicate group(s)`);
    }
    if (dr.oldOrUnusedFiles.length > 0) {
      parts.push(`${dr.oldOrUnusedFiles.length} old/unused file(s)`);
    }
    if (dr.appliedCount > 0) {
      parts.push(`organised/renamed ${dr.appliedCount} file(s)`);
    }
    if (dr.skippedPermissionCount > 0) {
      parts.push(`skipped ${dr.skippedPermissionCount} read-only/restricted item(s)`);
    }
    if (parts.length > 0) {
      return {
        finalStatus: 'succeeded',
        summary: `Google Drive completed: ${parts.join(', ')}.`,
      };
    }
  }

  if (input.calendarReport?.summary) {
    return {
      finalStatus: 'succeeded',
      summary: input.calendarReport.summary,
    };
  }

  return {
    finalStatus: 'succeeded',
    summary: `Completed ${input.stepsSucceeded}/${input.stepsCount} actions (${input.totalItemsProcessed} item${
      input.totalItemsProcessed === 1 ? '' : 's'
    } processed).`,
  };
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v !== undefined) {
          out[k] = stripUndefinedDeep(v);
        }
      }
      return out as T;
    }
  }
  return value;
}

export function buildSanitizedCheckpoint(
  ctx: WorkflowExecutionContext
): WorkflowExecutionCheckpoint {
  const sanitizedMessages = ctx.gmailMessages.slice(0, 25).map((msg) => ({
    ...msg,
    bodyText: (msg.bodyText || '').slice(0, 2500),
    attachments: msg.attachments.map((att) => ({
      attachmentId: att.attachmentId,
      filename: att.filename,
      mimeType: att.mimeType,
      size: att.size,
      ...(att.sha256 ? { sha256: att.sha256 } : {}),
    })),
  }));

  const sanitizedDriveFiles = (ctx.driveFiles ?? []).slice(0, 60).map((file) => ({
    ...file,
    ...(file.contentPreview
      ? { contentPreview: file.contentPreview.slice(0, 300) }
      : {}),
  }));

  const rawReport = ctx.driveReport ?? createEmptyDriveReport();
  const compactDriveReport: DriveReportSummary = {
    ...rawReport,
    classifications: (rawReport.classifications ?? []).slice(0, 50),
    duplicateGroups: (rawReport.duplicateGroups ?? []).slice(0, 25),
    oldOrUnusedFiles: (rawReport.oldOrUnusedFiles ?? []).slice(0, 50),
    plannedOperations: (rawReport.plannedOperations ?? []).slice(0, 50),
    permissionErrors: (rawReport.permissionErrors ?? []).slice(0, 20),
  };

  return stripUndefinedDeep({
    triggerCompleted: true,
    triggerMatchedCount: ctx.triggerMatchedCount,
    gmailMessages: sanitizedMessages,
    followupCandidates: ctx.followupCandidates.slice(0, 25),
    ...(ctx.driveTriggerScanned ? { driveTriggerScanned: true } : {}),
    driveFiles: sanitizedDriveFiles,
    driveClassifications: (ctx.driveClassifications ?? []).slice(0, 50),
    driveUserDecisions:
      ctx.driveUserDecisions && Object.keys(ctx.driveUserDecisions).length > 0
        ? ctx.driveUserDecisions
        : undefined,
    driveSuggestions: (ctx.driveSuggestions ?? []).slice(0, 30),
    driveDuplicateGroups: (ctx.driveDuplicateGroups ?? []).slice(0, 25),
    driveOldFiles: (ctx.driveOldFiles ?? []).slice(0, 50),
    drivePlannedOperations: (ctx.drivePlannedOperations ?? []).slice(0, 50),
    driveReport: compactDriveReport,
    extractedRecords: ctx.extractedRecords.slice(0, 25),
    savedDriveFiles: ctx.savedDriveFiles.slice(0, 50),
    skippedDuplicates: ctx.skippedDuplicates.slice(0, 50),
    ...(ctx.attachmentFilingResults && ctx.attachmentFilingResults.length > 0
      ? { attachmentFilingResults: ctx.attachmentFilingResults.slice(0, 50) }
      : {}),
    sheetsUpdatedRows: ctx.sheetsUpdatedRows,
    ...(ctx.sheetsData.spreadsheetName
      ? { spreadsheetTitle: ctx.sheetsData.spreadsheetName }
      : {}),
    ...(ctx.sheetsPreview
      ? {
          sheetsPreview: {
            ...ctx.sheetsPreview,
            cellChanges: ctx.sheetsPreview.cellChanges.slice(0, 250),
            appendedRows: ctx.sheetsPreview.appendedRows.slice(0, 100),
          },
        }
      : {}),
    ...(ctx.sheetsSummaryReport ? { sheetsSummaryReport: ctx.sheetsSummaryReport } : {}),
    ...(ctx.sheetsAutomatedReport ? { sheetsAutomatedReport: ctx.sheetsAutomatedReport } : {}),
    ...(ctx.sheetsStructureAlert ? { sheetsStructureAlert: ctx.sheetsStructureAlert } : {}),
    ...(ctx.sheetsComparison ? { sheetsComparison: ctx.sheetsComparison } : {}),
    ...(ctx.sheetsUserDecisions && Object.keys(ctx.sheetsUserDecisions).length > 0
      ? { sheetsUserDecisions: ctx.sheetsUserDecisions }
      : {}),
    ...(Array.isArray(ctx.calendarEvents) && ctx.calendarEvents.length > 0
      ? { calendarEvents: ctx.calendarEvents.slice(0, 40) }
      : {}),
    ...(ctx.calendarPreview
      ? {
          calendarPreview: {
            ...ctx.calendarPreview,
            upcomingEvents: ctx.calendarPreview.upcomingEvents.slice(0, 25),
            conflicts: ctx.calendarPreview.conflicts.slice(0, 25),
            suggestedSlots: ctx.calendarPreview.suggestedSlots.slice(0, 12),
            operations: ctx.calendarPreview.operations.slice(0, 20),
          },
        }
      : {}),
    ...(ctx.calendarReport
      ? {
          calendarReport: {
            ...ctx.calendarReport,
            upcomingEvents: ctx.calendarReport.upcomingEvents.slice(0, 25),
            conflicts: ctx.calendarReport.conflicts.slice(0, 25),
            suggestedSlots: ctx.calendarReport.suggestedSlots.slice(0, 12),
            appliedChanges: ctx.calendarReport.appliedChanges.slice(0, 25),
          },
        }
      : {}),
    ...(ctx.calendarUserDecisions && Object.keys(ctx.calendarUserDecisions).length > 0
      ? { calendarUserDecisions: ctx.calendarUserDecisions }
      : {}),
    summaryNotes: ctx.summaryNotes.slice(0, 20),
    ...(ctx.lastFailedStepLabel
      ? { lastFailedStepLabel: ctx.lastFailedStepLabel }
      : {}),
    ...(ctx.extractionFailed ? { extractionFailed: true } : {}),
    ...(ctx.extractionFailureReason
      ? { extractionFailureReason: ctx.extractionFailureReason.slice(0, 240) }
      : {}),
    updatedAtMs: Date.now(),
  });
}

export function restoreContextFromCheckpoint(
  ctx: WorkflowExecutionContext,
  checkpoint: Partial<WorkflowExecutionCheckpoint> | undefined
): boolean {
  if (!checkpoint || checkpoint.triggerCompleted !== true) {
    return false;
  }

  ctx.hadCheckpointRestore = true;
  ctx.triggerMatchedCount =
    typeof checkpoint.triggerMatchedCount === 'number'
      ? checkpoint.triggerMatchedCount
      : 0;
  if (Array.isArray(checkpoint.gmailMessages)) {
    ctx.gmailMessages = checkpoint.gmailMessages;
  }
  if (Array.isArray(checkpoint.followupCandidates)) {
    ctx.followupCandidates = checkpoint.followupCandidates;
  }
  if (
    checkpoint.driveTriggerScanned === true ||
    ctx.spec.triggerType === 'drive_file_added'
  ) {
    ctx.driveTriggerScanned = true;
  }
  if (Array.isArray(checkpoint.driveFiles)) {
    ctx.driveFiles = checkpoint.driveFiles;
  }
  if (Array.isArray(checkpoint.driveClassifications)) {
    ctx.driveClassifications = checkpoint.driveClassifications;
  }
  if (
    checkpoint.driveUserDecisions &&
    typeof checkpoint.driveUserDecisions === 'object'
  ) {
    ctx.driveUserDecisions = checkpoint.driveUserDecisions;
  }
  if (Array.isArray(checkpoint.driveSuggestions)) {
    ctx.driveSuggestions = checkpoint.driveSuggestions;
  }
  if (Array.isArray(checkpoint.driveDuplicateGroups)) {
    ctx.driveDuplicateGroups = checkpoint.driveDuplicateGroups;
  }
  if (Array.isArray(checkpoint.driveOldFiles)) {
    ctx.driveOldFiles = checkpoint.driveOldFiles;
  }
  if (Array.isArray(checkpoint.drivePlannedOperations)) {
    ctx.drivePlannedOperations = checkpoint.drivePlannedOperations;
  }
  if (checkpoint.driveReport && typeof checkpoint.driveReport === 'object') {
    ctx.driveReport = checkpoint.driveReport;
    ctx.driveSharedDrivesCount = checkpoint.driveReport.sharedDrivesChecked ?? 0;
  }
  if (Array.isArray(checkpoint.extractedRecords)) {
    ctx.extractedRecords = checkpoint.extractedRecords;
  }
  if (Array.isArray(checkpoint.savedDriveFiles)) {
    ctx.savedDriveFiles = checkpoint.savedDriveFiles;
  }
  if (Array.isArray(checkpoint.skippedDuplicates)) {
    ctx.skippedDuplicates = checkpoint.skippedDuplicates;
  }
  if (Array.isArray(checkpoint.attachmentFilingResults)) {
    ctx.attachmentFilingResults = checkpoint.attachmentFilingResults;
  }
  if (typeof checkpoint.sheetsUpdatedRows === 'number') {
    ctx.sheetsUpdatedRows = checkpoint.sheetsUpdatedRows;
  }
  if (checkpoint.spreadsheetTitle) {
    ctx.sheetsData.spreadsheetName = checkpoint.spreadsheetTitle;
  }
  if (checkpoint.sheetsPreview) {
    ctx.sheetsPreview = checkpoint.sheetsPreview;
  }
  if (checkpoint.sheetsSummaryReport) {
    ctx.sheetsSummaryReport = checkpoint.sheetsSummaryReport;
  }
  if (checkpoint.sheetsAutomatedReport) {
    ctx.sheetsAutomatedReport = checkpoint.sheetsAutomatedReport;
  }
  if (checkpoint.sheetsStructureAlert) {
    ctx.sheetsStructureAlert = checkpoint.sheetsStructureAlert;
  }
  if (checkpoint.sheetsComparison) {
    ctx.sheetsComparison = checkpoint.sheetsComparison;
  }
  if (
    checkpoint.sheetsUserDecisions &&
    typeof checkpoint.sheetsUserDecisions === 'object'
  ) {
    ctx.sheetsUserDecisions = checkpoint.sheetsUserDecisions;
  }
  if (Array.isArray(checkpoint.calendarEvents)) {
    ctx.calendarEvents = checkpoint.calendarEvents;
  }
  if (checkpoint.calendarPreview) {
    ctx.calendarPreview = checkpoint.calendarPreview;
  }
  if (checkpoint.calendarReport) {
    ctx.calendarReport = checkpoint.calendarReport;
  }
  if (
    checkpoint.calendarUserDecisions &&
    typeof checkpoint.calendarUserDecisions === 'object'
  ) {
    ctx.calendarUserDecisions = checkpoint.calendarUserDecisions;
  }
  if (Array.isArray(checkpoint.summaryNotes)) {
    ctx.summaryNotes = checkpoint.summaryNotes;
  }
  if (checkpoint.lastFailedStepLabel) {
    ctx.lastFailedStepLabel = checkpoint.lastFailedStepLabel;
  }
  if (checkpoint.extractionFailed) {
    ctx.extractionFailed = true;
  }
  if (checkpoint.extractionFailureReason) {
    ctx.extractionFailureReason = checkpoint.extractionFailureReason;
  }

  return true;
}

export class BackendEngineError extends Error {
  status: number;
  code: string;
  diagnostics?: BackendEngineDiagnostics;

  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      diagnostics?: BackendEngineDiagnostics;
    }
  ) {
    super(message);
    this.name = 'BackendEngineError';
    this.status = options?.status ?? 500;
    this.code = options?.code ?? 'ENGINE_ERROR';
    this.diagnostics = options?.diagnostics;
  }
}

function tsToMs(value: unknown): number {
  if (value instanceof Timestamp) return value.toMillis();
  if (
    value &&
    typeof value === 'object' &&
    'toMillis' in value &&
    typeof (value as { toMillis?: unknown }).toMillis === 'function'
  ) {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return Date.now();
}

async function requireAdminFirestore(): Promise<Firestore> {
  try {
    return getAdminFirestore();
  } catch (err) {
    const diagnostics = await checkBackendEngineHealth().catch(() => undefined);
    throw new BackendEngineError(
      err instanceof Error
        ? err.message
        : 'Backend Firestore service is not configured.',
      { status: 503, code: 'BACKEND_UNCONFIGURED', diagnostics }
    );
  }
}

async function wrapFirestoreFailure(err: unknown): Promise<never> {
  if (err instanceof BackendEngineError) throw err;
  if (isAdminFirestoreQuotaError(err)) {
    markAdminFirestoreQuotaExceeded();
    throw new BackendEngineError(
      `Firestore daily quota exceeded. ${buildFirestoreQuotaRemediation()}`,
      {
        status: 429,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
      }
    );
  }
  if (
    isAdminFirestorePermissionError(err) ||
    isAdminFirestoreCredentialError(err)
  ) {
    const diagnostics = await checkBackendEngineHealth().catch(() => undefined);
    const firestoreDiag = diagnostics?.services.find(
      (s) => s.id === 'firestore_admin'
    );
    throw new BackendEngineError(
      firestoreDiag?.summary ||
        'Backend Firestore database is not configured or lacks IAM permission for server-side execution.',
      {
        status: 503,
        code: isAdminFirestorePermissionError(err)
          ? 'FIRESTORE_PERMISSION_DENIED'
          : 'FIRESTORE_UNCONFIGURED',
        diagnostics,
      }
    );
  }
  throw err;
}

function sanitizeCategoryList(raw: unknown): SensitiveApprovalCategory[] {
  const valid = new Set<SensitiveApprovalCategory>([
    'send_emails',
    'overwrite_files',
    'delete_files',
    'modify_sensitive_records',
  ]);
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw.filter(
        (v): v is SensitiveApprovalCategory =>
          typeof v === 'string' && valid.has(v as SensitiveApprovalCategory)
      )
    )
  );
}

function parseAuthoritativeWorkflowDoc(
  uid: string,
  docId: string,
  raw: Record<string, unknown>
): AuthoritativeWorkflowRecord {
  const services = Array.isArray(raw.services)
    ? Array.from(new Set(raw.services.filter(isValidGoogleServiceId))).slice(
        0,
        4
      )
    : [];

  return {
    uid: String(raw.uid ?? ''),
    id: String(raw.id ?? docId),
    name: String(raw.name ?? ''),
    instruction: String(raw.instruction ?? ''),
    services,
    status:
      raw.status === 'active'
        ? 'active'
        : raw.status === 'paused'
          ? 'paused'
          : 'draft',
    triggerType:
      typeof raw.triggerType === 'string' ? raw.triggerType : undefined,
    riskLevel:
      raw.riskLevel === 'low' ||
      raw.riskLevel === 'medium' ||
      raw.riskLevel === 'high'
        ? raw.riskLevel
        : undefined,
    scheduleLabel:
      typeof raw.scheduleLabel === 'string' ? raw.scheduleLabel : undefined,
    workflowPlan:
      raw.workflowPlan && typeof raw.workflowPlan === 'object'
        ? (raw.workflowPlan as StructuredWorkflowSpec)
        : undefined,
    approvedSensitiveCategories: sanitizeCategoryList(
      raw.approvedSensitiveCategories
    ),
    lastExecutionAtMs: raw.lastExecutionAt
      ? tsToMs(raw.lastExecutionAt)
      : undefined,
    lastExecutionStatus:
      typeof raw.lastExecutionStatus === 'string'
        ? raw.lastExecutionStatus
        : undefined,
    lastTriggerCheckedAtMs: raw.lastTriggerCheckedAt
      ? tsToMs(raw.lastTriggerCheckedAt)
      : undefined,
  };
}

/**
 * Loads an authoritative workflow directly from Firestore (never trusting browser-supplied instructions),
 * verifies user ownership, active status, strict Zod schema validity, and live Google Workspace
 * account/scope permissions.
 */
export async function loadAndAuthorizeWorkflow(
  uid: string,
  workflowId: string,
  options?: { allowPaused?: boolean }
): Promise<{
  workflow: AuthoritativeWorkflowRecord;
  spec: StructuredWorkflowSpec;
  accountEmails: Partial<Record<GoogleServiceId, string>>;
}> {
  if (!uid || !workflowId || !/^[a-zA-Z0-9_-]{1,128}$/.test(workflowId)) {
    throw new BackendEngineError('Invalid workflow identifier.', {
      status: 400,
      code: 'INVALID_WORKFLOW_ID',
    });
  }

  const db = await requireAdminFirestore();
  let snap;
  try {
    snap = await db
      .collection('users')
      .doc(uid)
      .collection('workflows')
      .doc(workflowId)
      .get();
  } catch (err) {
    await wrapFirestoreFailure(err);
  }

  if (!snap!.exists) {
    throw new BackendEngineError(
      'Workflow not found in your persisted account records.',
      { status: 404, code: 'WORKFLOW_NOT_FOUND' }
    );
  }

  const workflow = parseAuthoritativeWorkflowDoc(
    uid,
    snap!.id,
    snap!.data() as Record<string, unknown>
  );

  if (workflow.uid !== uid) {
    void recordSecurityAuditLog({
      uid,
      category: 'access_control',
      action: 'workflow_ownership_denied',
      outcome: 'blocked',
      resourceType: 'workflow',
      resourceId: workflowId,
      summary: 'Blocked workflow authorization because stored owner did not match authenticated user.',
    });
    throw new BackendEngineError(
      'Permission denied: workflow ownership check failed.',
      { status: 403, code: 'OWNERSHIP_MISMATCH' }
    );
  }

  if (workflow.status === 'draft') {
    throw new BackendEngineError(
      `"${workflow.name}" is still a draft. Approve and activate it before running.`,
      { status: 409, code: 'WORKFLOW_NOT_ACTIVE' }
    );
  }
  if (workflow.status === 'paused' && !options?.allowPaused) {
    throw new BackendEngineError(
      `"${workflow.name}" is currently paused. Resume it before running.`,
      { status: 409, code: 'WORKFLOW_PAUSED' }
    );
  }

  const spec = buildStructuredSpecFromWorkflowData({
    id: workflow.id,
    name: workflow.name,
    instruction: workflow.instruction,
    services: workflow.services,
    triggerType: workflow.triggerType,
    riskLevel: workflow.riskLevel,
    scheduleLabel: workflow.scheduleLabel,
    workflowPlan: workflow.workflowPlan,
  });

  // Strict schema + catalogue enforcement on stored plan before execution
  if (workflow.workflowPlan) {
    const parsed = StructuredWorkflowZodSchema.safeParse(spec);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const issueDetail = firstIssue
        ? ` (${firstIssue.path.join('.') || 'workflow'}: ${firstIssue.message})`
        : '';
      throw new BackendEngineError(
        `Persisted workflow "${workflow.name}" failed strict schema validation.${issueDetail}`,
        { status: 409, code: 'INVALID_WORKFLOW_SCHEMA' }
      );
    }
  } else {
    if (!isAllowedTriggerId(spec.triggerType)) {
      throw new BackendEngineError('Workflow trigger type is not permitted.', {
        status: 409,
        code: 'DISALLOWED_TRIGGER',
      });
    }
    for (const act of spec.orderedActions) {
      if (!ACTION_BY_ID[act.actionType]) {
        throw new BackendEngineError(
          `Action "${act.actionType}" is not in FlowPilot's allowed catalogue.`,
          { status: 409, code: 'DISALLOWED_ACTION' }
        );
      }
    }
  }

  // Live Google account & scope verification (auto-refreshing near-expiry tokens)
  const publicConnections = await listFreshPublicIntegrationStatuses(uid);

  // Grace upgrade for saved auto-send workflows that were originally planned as gmail_create_draft
  const promptHints = extractGmailConstraintsFromText(
    workflow.instruction || spec.instructionSummary
  );
  const gmailScopes = publicConnections.gmail?.grantedScopes ?? [];
  const hasGmailSendScope = gmailScopes.includes(
    'https://www.googleapis.com/auth/gmail.send'
  );
  if (
    promptHints.autoSend &&
    !/\bdrafts?\b/i.test(workflow.instruction || spec.instructionSummary) &&
    workflow.approvedSensitiveCategories.includes('send_emails') &&
    hasGmailSendScope &&
    spec.orderedActions.some((a) => a.actionType === 'gmail_create_draft') &&
    !spec.orderedActions.some((a) => a.actionType === 'gmail_send_email')
  ) {
    spec.orderedActions = spec.orderedActions.map((act) =>
      act.actionType === 'gmail_create_draft'
        ? {
            ...act,
            actionType: 'gmail_send_email',
            label: ACTION_BY_ID.gmail_send_email.label,
            description: ACTION_BY_ID.gmail_send_email.description,
            config: {
              ...act.config,
              autoSend: true,
              applyToAllMatched: true,
            },
          }
        : act
    );
  }

  const connectionCheck = evaluateGoogleAccountConnections(
    spec,
    publicConnections
  );
  const missingScopesByService: Partial<Record<GoogleServiceId, string[]>> = {};
  for (const svcId of spec.requiredGoogleIntegrations) {
    const missing = connectionCheck.services[svcId]?.missingScopes;
    if (missing && missing.length > 0) {
      missingScopesByService[svcId] = missing;
    }
  }
  const completeness = evaluateWorkflowCompleteness(
    spec,
    publicConnections,
    workflow.approvedSensitiveCategories,
    missingScopesByService
  );

  if (!completeness.isStructureComplete) {
    throw new BackendEngineError(
      `Workflow "${workflow.name}" is incomplete: ${
        completeness.blockingIssues[0]?.message || 'missing required configuration.'
      }`,
      { status: 409, code: 'INCOMPLETE_WORKFLOW' }
    );
  }

  if (!connectionCheck.allConnected) {
    const missingNames = connectionCheck.missingIntegrations.map(
      (id) => GOOGLE_INTEGRATION_BY_ID[id].name
    );
    const scopeNames = connectionCheck.servicesWithMissingScopes.map(
      (id) => GOOGLE_INTEGRATION_BY_ID[id].name
    );
    const reasons: string[] = [];
    if (missingNames.length > 0) {
      reasons.push(`disconnected service(s): ${missingNames.join(', ')}`);
    }
    if (scopeNames.length > 0) {
      reasons.push(`missing OAuth permissions for: ${scopeNames.join(', ')}`);
    }
    throw new BackendEngineError(
      `Cannot run "${workflow.name}" because of ${reasons.join(' and ')}.`,
      { status: 409, code: 'GOOGLE_PERMISSIONS_MISSING' }
    );
  }

  const accountEmails: Partial<Record<GoogleServiceId, string>> = {};
  for (const svc of spec.requiredGoogleIntegrations) {
    if (publicConnections[svc]?.accountEmail) {
      accountEmails[svc] = publicConnections[svc].accountEmail;
    }
  }

  return { workflow, spec, accountEmails };
}

function getTimeZoneBucketParts(
  nowMs: number,
  timezoneHint: unknown
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sun, 6 = Sat
  dateKey: string;
} {
  const d = new Date(nowMs);
  const fallback = () => ({
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    weekday: d.getUTCDay(),
    dateKey: d.toISOString().slice(0, 10),
  });

  if (typeof timezoneHint !== 'string' || !timezoneHint.trim()) {
    return fallback();
  }

  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezoneHint.trim(),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    });
    const parts = fmt.formatToParts(d);
    const lookup = new Map(parts.map((p) => [p.type, p.value]));
    const year = Number(lookup.get('year'));
    const month = Number(lookup.get('month'));
    const day = Number(lookup.get('day'));
    const hour = Number(lookup.get('hour')) % 24;
    const minute = Number(lookup.get('minute'));
    const wdLabel = (lookup.get('weekday') || '').toLowerCase();
    const weekdayMap: Record<string, number> = {
      sun: 0,
      mon: 1,
      tue: 2,
      wed: 3,
      thu: 4,
      fri: 5,
      sat: 6,
    };
    const weekday = weekdayMap[wdLabel.slice(0, 3)] ?? d.getUTCDay();
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
      return fallback();
    }
    return {
      year,
      month,
      day,
      hour: Number.isFinite(hour) ? hour : 0,
      minute: Number.isFinite(minute) ? minute : 0,
      weekday,
      dateKey: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    };
  } catch {
    return fallback();
  }
}

function parseScheduledTimeOfDayMinutes(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const m = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const meridiem = m[3];
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) {
    return null;
  }
  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  if (hour < 0 || hour > 23) return null;
  return hour * 60 + minute;
}

function computeScheduleBucketKey(spec: StructuredWorkflowSpec, nowMs: number): string {
  const mode = spec.executionSchedule.mode;
  if (mode === 'once' || mode === 'custom') {
    const config = extractScheduleConfigFromSpec(
      spec,
      typeof spec.triggerConfig?.timeZone === 'string'
        ? spec.triggerConfig.timeZone
        : typeof spec.triggerConfig?.timezoneHint === 'string'
          ? spec.triggerConfig.timezoneHint
          : 'UTC'
    );
    return computeScheduledSlotKey(config, nowMs);
  }
  const parts = getTimeZoneBucketParts(
    nowMs,
    spec.triggerConfig?.timeZone ?? spec.triggerConfig?.timezoneHint
  );
  if (mode === 'hourly') {
    return `${parts.dateKey}T${String(parts.hour).padStart(2, '0')}`;
  }
  if (mode === 'daily' || mode === 'weekdays') {
    return parts.dateKey;
  }
  if (mode === 'weekly') {
    const week = Math.floor(nowMs / (7 * 24 * 60 * 60 * 1000));
    return `week-${week}`;
  }
  if (mode === 'monthly') {
    return `${parts.dateKey.slice(0, 7)}`;
  }
  // Event-driven trigger scans are bucketed in 1-minute polling windows
  const oneMinBucket = Math.floor(nowMs / 60_000);
  return `poll-${oneMinBucket}`;
}

/**
 * Enqueues a workflow execution into `/users/{uid}/executionQueue` and creates
 * a persistent `/users/{uid}/executions/{executionId}` record with a unique UUID.
 */
export async function enqueueWorkflowExecution(params: {
  uid: string;
  workflowId: string;
  triggerSource: TriggerSource;
  triggerFingerprint?: string;
  forceReprocess?: boolean;
  scheduleId?: string;
  scheduledForMs?: number;
  scheduleSlotKey?: string;
}): Promise<{
  enqueued: boolean;
  duplicateSkipped: boolean;
  executionId: string;
  queueItemId?: string;
}> {
  const db = await requireAdminFirestore();
  const { workflow, spec } = await loadAndAuthorizeWorkflow(
    params.uid,
    params.workflowId
  );

  const nowMs = Date.now();
  const fingerprint =
    params.triggerFingerprint ||
    (params.triggerSource === 'manual_run'
      ? `manual:${crypto.randomUUID()}`
      : `${params.triggerSource}:${computeScheduleBucketKey(spec, nowMs)}`);

  const executionId = crypto.randomUUID();
  const queueItemId = crypto.randomUUID();

  try {
    if (
      params.triggerSource === 'manual_run' ||
      params.triggerSource === 'event_trigger_scan' ||
      params.triggerSource === 'scheduled_trigger' ||
      params.triggerSource === 'gmail_push_notification'
    ) {
      const activeSnap = await withFirestoreTimeout(
        db
          .collection('users')
          .doc(params.uid)
          .collection('executionQueue')
          .where('status', 'in', ['queued', 'processing'])
          .limit(25)
          .get(),
        5_000,
        'enqueue_active_queue_check'
      );

      const blockingDoc = activeSnap.docs.find((docSnap) => {
        const data = docSnap.data() as Partial<ExecutionQueueItem>;
        if (data.workflowId !== workflow.id) return false;
        if (data.status === 'queued') return true;
        if (data.status === 'processing') {
          const leaseActive =
            typeof data.leaseExpiresAtMs !== 'number' ||
            data.leaseExpiresAtMs > nowMs - 15_000;
          return leaseActive;
        }
        return false;
      });

      if (blockingDoc) {
        const existingData = blockingDoc.data() as Partial<ExecutionQueueItem>;
        void recordSecurityAuditLog({
          uid: params.uid,
          category: 'workflow',
          action: 'duplicate_execution_blocked',
          outcome: 'blocked',
          resourceType: 'workflow',
          resourceId: workflow.id,
          summary: `Blocked duplicate workflow run while execution ${existingData.executionId || 'active'} is still ${existingData.status || 'queued'}.`,
        });
        return {
          enqueued: false,
          duplicateSkipped: true,
          executionId: existingData.executionId || executionId,
          queueItemId: existingData.id,
        };
      }
    }

    const claim = await claimTriggerIdempotency({
      db,
      uid: params.uid,
      workflowId: workflow.id,
      executionId,
      triggerFingerprint: fingerprint,
    });

    if (!claim.claimed) {
      void recordSecurityAuditLog({
        uid: params.uid,
        category: 'workflow',
        action: 'duplicate_execution_blocked',
        outcome: 'blocked',
        resourceType: 'workflow',
        resourceId: workflow.id,
        summary: `Blocked duplicate workflow run matching trigger idempotency ledger (${claim.existingExecutionId || 'prior run'}).`,
      });
      return {
        enqueued: false,
        duplicateSkipped: true,
        executionId: claim.existingExecutionId || executionId,
      };
    }

    const batch = db.batch();
    const queueRef = db
      .collection('users')
      .doc(params.uid)
      .collection('executionQueue')
      .doc(queueItemId);
    const execRef = db
      .collection('users')
      .doc(params.uid)
      .collection('executions')
      .doc(executionId);

    const configuredMaxAttempts = resolveMaxAttemptsFromSpec(
      spec.errorHandling
    );

    const queueJob: ExecutionQueueItem = {
      id: queueItemId,
      executionId,
      uid: params.uid,
      workflowId: workflow.id,
      triggerSource: params.triggerSource,
      triggerFingerprint: fingerprint,
      ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
      ...(typeof params.scheduledForMs === 'number'
        ? { scheduledForMs: params.scheduledForMs }
        : {}),
      ...(params.scheduleSlotKey ? { scheduleSlotKey: params.scheduleSlotKey } : {}),
      ...(params.forceReprocess ? { forceReprocess: true } : {}),
      status: 'queued',
      attemptCount: 0,
      maxAttempts: configuredMaxAttempts,
      nextAttemptAtMs: nowMs,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    const execRecord: WorkflowExecutionRecord = {
      id: executionId,
      uid: params.uid,
      workflowId: workflow.id,
      workflowName: workflow.name,
      queueItemId,
      triggerType: spec.triggerType,
      triggerSource: params.triggerSource,
      triggerFingerprint: fingerprint,
      ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
      ...(typeof params.scheduledForMs === 'number'
        ? { scheduledForMs: params.scheduledForMs }
        : {}),
      ...(params.scheduleSlotKey ? { scheduleSlotKey: params.scheduleSlotKey } : {}),
      services: spec.requiredGoogleIntegrations,
      status: 'queued',
      attemptCount: 0,
      maxAttempts: configuredMaxAttempts,
      retryable: false,
      summary: `Queued for backend execution (${params.triggerSource}).`,
      tasksProcessed: 0,
      stepsTotal: spec.orderedActions.length,
      stepsSucceeded: 0,
      stepsSkipped: 0,
      branchDecisions: [],
      queuedAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    batch.set(queueRef, {
      ...stripUndefinedDeep(queueJob),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    batch.set(execRef, {
      ...stripUndefinedDeep(execRecord),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    await batch.commit();
    return {
      enqueued: true,
      duplicateSkipped: false,
      executionId,
      queueItemId,
    };
  } catch (err) {
    await wrapFirestoreFailure(err);
    throw err;
  }
}

function isWorkflowDueForTriggerScan(
  workflow: AuthoritativeWorkflowRecord,
  spec: StructuredWorkflowSpec,
  nowMs: number
): boolean {
  const lastAt = workflow.lastTriggerCheckedAtMs ?? workflow.lastExecutionAtMs ?? 0;
  const elapsed = nowMs - lastAt;
  const mode = spec.executionSchedule.mode;
  const parts = getTimeZoneBucketParts(
    nowMs,
    spec.triggerConfig?.timeZone ?? spec.triggerConfig?.timezoneHint
  );
  const targetMinutes = parseScheduledTimeOfDayMinutes(spec.triggerConfig?.timeOfDay);
  const nowMinutes = parts.hour * 60 + parts.minute;

  if (mode === 'event_driven') {
    return elapsed >= 120 * 1000;
  }
  if (mode === 'hourly') {
    return elapsed >= 55 * 60 * 1000;
  }
  if (mode === 'weekdays') {
    if (parts.weekday === 0 || parts.weekday === 6) return false;
    if (targetMinutes !== null && nowMinutes < targetMinutes) return false;
    return elapsed >= 20 * 60 * 60 * 1000;
  }
  if (mode === 'weekly') {
    if (targetMinutes !== null && nowMinutes < targetMinutes) return false;
    return elapsed >= 6.5 * 24 * 60 * 60 * 1000;
  }
  if (mode === 'monthly') {
    if (targetMinutes !== null && nowMinutes < targetMinutes) return false;
    return elapsed >= 27 * 24 * 60 * 60 * 1000;
  }
  // daily / fallback
  if (targetMinutes !== null && nowMinutes < targetMinutes) {
    return false;
  }
  return elapsed >= 20 * 60 * 60 * 1000;
}

/**
 * Trigger processor: evaluates due persistent schedules via atomic Firestore
 * transactions (`claimDuePersistentSchedules`) and scans event-driven workflows,
 * enqueueing jobs without duplicate executions.
 */
export async function processDueWorkflowTriggers(options: {
  uid?: string;
  forceAllActive?: boolean;
  maxEnqueue?: number;
}): Promise<{
  scannedCount: number;
  enqueuedCount: number;
  duplicateSkippedCount: number;
  ineligibleCount: number;
  enqueued: { uid: string; workflowId: string; executionId: string }[];
  ineligible: { workflowId: string; reason: string }[];
}> {
  const db = await requireAdminFirestore();
  const maxEnqueue = Math.max(1, Math.min(25, options.maxEnqueue ?? 10));
  const nowMs = Date.now();

  const enqueued: { uid: string; workflowId: string; executionId: string }[] = [];
  const ineligible: { workflowId: string; reason: string }[] = [];
  let skippedDuplicates = 0;
  let scheduledScannedCount = 0;

  if (!options.forceAllActive) {
    const claimedResult = await claimDuePersistentSchedules({
      uid: options.uid,
      nowMs,
      maxClaim: maxEnqueue,
    });
    scheduledScannedCount = claimedResult.scannedCount;
    skippedDuplicates += claimedResult.duplicateSkippedCount;

    for (const claimedItem of claimedResult.claimed) {
      if (enqueued.length >= maxEnqueue) break;
      const { schedule, claimedForMs, slotKey } = claimedItem;
      try {
        const queued = await enqueueWorkflowExecution({
          uid: schedule.uid,
          workflowId: schedule.workflowId,
          triggerSource: 'scheduled_trigger',
          triggerFingerprint: `scheduled:${schedule.id}:${slotKey}`,
          scheduleId: schedule.id,
          scheduledForMs: claimedForMs,
          scheduleSlotKey: slotKey,
        });

        await db
          .collection('users')
          .doc(schedule.uid)
          .collection('workflows')
          .doc(schedule.workflowId)
          .set(
            { lastTriggerCheckedAt: FieldValue.serverTimestamp() },
            { merge: true }
          );

        if (queued.duplicateSkipped) {
          skippedDuplicates += 1;
        } else if (queued.enqueued) {
          enqueued.push({
            uid: schedule.uid,
            workflowId: schedule.workflowId,
            executionId: queued.executionId,
          });
        }
      } catch (err) {
        const reason =
          err instanceof Error ? err.message : 'Scheduled trigger preflight failed.';
        ineligible.push({
          workflowId: schedule.workflowId,
          reason,
        });
        await recordScheduledRunOutcome({
          uid: schedule.uid,
          scheduleId: schedule.id,
          executionId: `preflight-${slotKey}`,
          status: 'failed',
          summary: reason,
          completedAtMs: nowMs,
        });
      }
    }
  }

  let snap;
  try {
    snap = options.uid
      ? await db
          .collection('users')
          .doc(options.uid)
          .collection('workflows')
          .where('status', '==', 'active')
          .get()
      : await db
          .collectionGroup('workflows')
          .where('status', '==', 'active')
          .limit(50)
          .get();
  } catch (err) {
    await wrapFirestoreFailure(err);
  }

  for (const docSnap of snap!.docs) {
    if (enqueued.length >= maxEnqueue) break;
    const raw = docSnap.data() as Record<string, unknown>;
    const docUid = typeof raw.uid === 'string' ? raw.uid : '';
    if (!docUid || (options.uid && docUid !== options.uid)) continue;

    const workflow = parseAuthoritativeWorkflowDoc(docUid, docSnap.id, raw);
    const spec = buildStructuredSpecFromWorkflowData({
      id: workflow.id,
      name: workflow.name,
      instruction: workflow.instruction,
      services: workflow.services,
      triggerType: workflow.triggerType,
      riskLevel: workflow.riskLevel,
      scheduleLabel: workflow.scheduleLabel,
      workflowPlan: workflow.workflowPlan,
    });

    // When not forcing all active runs, time-based schedules are handled authoritatively above
    if (!options.forceAllActive) {
      if (spec.executionSchedule.mode !== 'event_driven') {
        continue;
      }
      if (!isWorkflowDueForTriggerScan(workflow, spec, nowMs)) {
        continue;
      }
    }

    try {
      const triggerSource: TriggerSource =
        spec.executionSchedule.mode === 'event_driven'
          ? 'event_trigger_scan'
          : 'scheduled_trigger';

      const queued = await enqueueWorkflowExecution({
        uid: docUid,
        workflowId: workflow.id,
        triggerSource,
      });

      await docSnap.ref.set(
        { lastTriggerCheckedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );

      if (queued.duplicateSkipped) {
        skippedDuplicates += 1;
      } else if (queued.enqueued) {
        enqueued.push({
          uid: docUid,
          workflowId: workflow.id,
          executionId: queued.executionId,
        });
      }
    } catch (err) {
      ineligible.push({
        workflowId: workflow.id,
        reason: err instanceof Error ? err.message : 'Trigger preflight failed.',
      });
    }
  }

  return {
    scannedCount: Math.max(snap!.size, scheduledScannedCount),
    enqueuedCount: enqueued.length,
    duplicateSkippedCount: skippedDuplicates,
    ineligibleCount: ineligible.length,
    enqueued,
    ineligible,
  };
}

/**
 * Atomically claims eligible queued jobs (or stale lease-expired processing jobs)
 * and executes each step in strict order with conditional branching and idempotency.
 */
export async function claimAndProcessQueue(options: {
  uid?: string;
  targetQueueId?: string;
  maxJobs?: number;
}): Promise<{
  workerId: string;
  claimedCount: number;
  executions: WorkflowExecutionRecord[];
}> {
  const db = await requireAdminFirestore();
  const workerId = `worker-${crypto.randomUUID().slice(0, 8)}`;
  const maxJobs = Math.max(1, Math.min(20, options.maxJobs ?? 5));
  const batchStartedAtMs = Date.now();
  const leaseDurationMs = 58 * 1000;

  let candidateDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];

  try {
    if (options.uid && options.targetQueueId) {
      const targetDoc = await db
        .collection('users')
        .doc(options.uid)
        .collection('executionQueue')
        .doc(options.targetQueueId)
        .get();
      if (targetDoc.exists) {
        candidateDocs = [targetDoc as FirebaseFirestore.QueryDocumentSnapshot];
      }
    } else if (options.uid) {
      const snap = await db
        .collection('users')
        .doc(options.uid)
        .collection('executionQueue')
        .where('status', 'in', ['queued', 'processing'])
        .limit(25)
        .get();
      candidateDocs = snap.docs;
    } else {
      const snap = await db
        .collectionGroup('executionQueue')
        .where('status', 'in', ['queued', 'processing'])
        .limit(30)
        .get();
      candidateDocs = snap.docs;
    }
  } catch (err) {
    await wrapFirestoreFailure(err);
  }

  const claimedJobs: {
    ref: FirebaseFirestore.DocumentReference;
    job: ExecutionQueueItem;
  }[] = [];
  const exhaustedFailures: Array<{
    job: ExecutionQueueItem;
    classification: FailureClassificationInfo;
    message: string;
    completedAtMs: number;
  }> = [];

  const eligibleCandidates = candidateDocs.filter((docSnap) => {
    const raw = docSnap.data() as Partial<ExecutionQueueItem>;
    if (!raw.uid || !raw.workflowId || !raw.executionId) return false;
    if (options.uid && raw.uid !== options.uid) return false;
    return true;
  });

  const CLAIM_CONCURRENCY = 4;
  let claimCursor = 0;
  let remainingBudget = Math.max(0, maxJobs);

  const claimWorker = async () => {
    while (true) {
      if (remainingBudget <= 0) break;
      const idx = claimCursor;
      if (idx >= eligibleCandidates.length) break;
      claimCursor += 1;
      remainingBudget -= 1;
      const docSnap = eligibleCandidates[idx];

      let exhaustedRecord: {
        job: ExecutionQueueItem;
        classification: FailureClassificationInfo;
        message: string;
        completedAtMs: number;
      } | null = null;

      let claimed: ExecutionQueueItem | null = null;
      try {
        claimed = await db.runTransaction(async (tx) => {
          const fresh = await tx.get(docSnap.ref);
          if (!fresh.exists) return null;
          const job = fresh.data() as ExecutionQueueItem;
          const txNow = Date.now();

          const canClaimQueued =
            job.status === 'queued' && (job.nextAttemptAtMs ?? 0) <= txNow;
          const canRecoverLease =
            job.status === 'processing' &&
            typeof job.leaseExpiresAtMs === 'number' &&
            job.leaseExpiresAtMs <= txNow;

          if (!canClaimQueued && !canRecoverLease) {
            return null;
          }

          if ((job.attemptCount ?? 0) >= (job.maxAttempts ?? 3)) {
            const exhaustedMsg =
              job.lastError ||
              'Maximum configured automatic retry attempts were reached.';
            const classification = classifyFailure({
              message: exhaustedMsg,
              code: job.lastErrorCode,
              httpStatus: job.lastHttpStatus,
            });
            const autoPause = shouldAutoPauseWorkflowOnFailure(classification);
            tx.set(
              docSnap.ref,
              { status: 'failed', updatedAtMs: txNow, updatedAt: FieldValue.serverTimestamp() },
              { merge: true }
            );
            if (job.executionId) {
              tx.set(
                db
                  .collection('users')
                  .doc(job.uid)
                  .collection('executions')
                  .doc(job.executionId),
                {
                  status: 'failed',
                  retryable: true,
                  ...(autoPause ? { workflowPausedOnFailure: true } : {}),
                  errorDetail: exhaustedMsg.slice(0, 400),
                  failureClassification: classification,
                  nextRetryAtMs: FieldValue.delete(),
                  completedAtMs: txNow,
                  updatedAtMs: txNow,
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
            }
            exhaustedRecord = {
              job,
              classification,
              message: exhaustedMsg,
              completedAtMs: txNow,
            };
            return null;
          }

          const nextAttempt = (job.attemptCount ?? 0) + 1;
          const updatedJob: ExecutionQueueItem = {
            ...job,
            status: 'processing',
            attemptCount: nextAttempt,
            leaseExpiresAtMs: txNow + leaseDurationMs,
            lockedByWorkerId: workerId,
            updatedAtMs: txNow,
          };

          tx.set(
            docSnap.ref,
            {
              status: 'processing',
              attemptCount: nextAttempt,
              leaseExpiresAtMs: txNow + leaseDurationMs,
              lockedByWorkerId: workerId,
              updatedAtMs: txNow,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return updatedJob;
        });
      } catch (err) {
        remainingBudget += 1;
        throw err;
      }

      if (exhaustedRecord) {
        exhaustedFailures.push(exhaustedRecord);
      }

      if (claimed) {
        claimedJobs.push({ ref: docSnap.ref, job: claimed });
      } else {
        remainingBudget += 1;
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(CLAIM_CONCURRENCY, eligibleCandidates.length, Math.max(0, maxJobs)) },
      () => claimWorker()
    )
  );

  for (const exhausted of exhaustedFailures) {
    const { job, classification, message, completedAtMs } = exhausted;
    const autoPause = shouldAutoPauseWorkflowOnFailure(classification);
    const wfSnap = await db
      .collection('users')
      .doc(job.uid)
      .collection('workflows')
      .doc(job.workflowId)
      .get()
      .catch(() => null);
    const wfData = (wfSnap?.data() || {}) as Record<string, unknown>;
    const wfName =
      typeof wfData.name === 'string' && wfData.name ? wfData.name : 'Workflow';
    const notifyOnFailure =
      (wfData.workflowPlan as { errorHandling?: { notifyOnFailure?: boolean } } | undefined)
        ?.errorHandling?.notifyOnFailure !== false;

    if (autoPause) {
      await mutateUserSchedule({
        uid: job.uid,
        scheduleId: job.scheduleId || job.workflowId,
        action: 'pause',
      }).catch(() => {});
    }
    if (notifyOnFailure) {
      const payload = buildFailureNotificationPayload({
        workflowName: wfName,
        classification,
        attemptCount: job.attemptCount ?? job.maxAttempts ?? 1,
        maxAttempts: job.maxAttempts ?? 1,
        errorDetail: message,
        workflowPaused: autoPause,
      });
      await createFlowPilotNotification({
        uid: job.uid,
        workflowId: job.workflowId,
        workflowName: wfName,
        executionId: job.executionId,
        kind: autoPause ? 'workflow_paused' : 'workflow_failed',
        ...payload,
      }).catch(() => {});
    }
    if (job.triggerSource === 'scheduled_trigger' || job.scheduleId) {
      await recordScheduledRunOutcome({
        uid: job.uid,
        scheduleId: job.scheduleId || job.workflowId,
        executionId: job.executionId,
        status: 'failed',
        summary: `${classification.label}: ${message.slice(0, 140)}`,
        completedAtMs,
      }).catch(() => {});
    }
  }

  const executions: WorkflowExecutionRecord[] = [];
  const CONCURRENCY = 3;
  const BATCH_DEADLINE_MS = 46_000;

  for (let i = 0; i < claimedJobs.length; i += CONCURRENCY) {
    if (i > 0 && Date.now() - batchStartedAtMs >= BATCH_DEADLINE_MS) {
      // Release leases on unstarted claimed jobs immediately instead of stranding them until lease expiry
      const remaining = claimedJobs.slice(i);
      const releaseNowMs = Date.now();
      await Promise.all(
        remaining.map(({ ref }) =>
          ref
            .set(
              {
                status: 'queued',
                leaseExpiresAtMs: FieldValue.delete(),
                lockedByWorkerId: FieldValue.delete(),
                updatedAtMs: releaseNowMs,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            )
            .catch(() => {})
        )
      );
      break;
    }

    const chunk = claimedJobs.slice(i, i + CONCURRENCY);
    const chunkResults = await Promise.all(
      chunk.map(({ ref, job }) => executeClaimedQueueJob(db, ref, job))
    );
    executions.push(...chunkResults);
  }

  return {
    workerId,
    claimedCount: claimedJobs.length,
    executions,
  };
}

async function executeClaimedQueueJob(
  db: Firestore,
  queueRef: FirebaseFirestore.DocumentReference,
  job: ExecutionQueueItem
): Promise<WorkflowExecutionRecord> {
  const startedAtMs = Date.now();
  const attemptNumber = job.attemptCount;
  const execRef = db
    .collection('users')
    .doc(job.uid)
    .collection('executions')
    .doc(job.executionId);
  const workflowRef = db
    .collection('users')
    .doc(job.uid)
    .collection('workflows')
    .doc(job.workflowId);

  const initialExecSnap = await execRef.get().catch(() => null);
  const existingCheckpoint = (
    initialExecSnap?.data() as { checkpoint?: WorkflowExecutionCheckpoint } | undefined
  )?.checkpoint;

  const existingStages: ExecutionStageEvent[] = Array.isArray(
    (initialExecSnap?.data() as { stages?: ExecutionStageEvent[] } | undefined)
      ?.stages
  )
    ? [
        ...((
          initialExecSnap?.data() as { stages?: ExecutionStageEvent[] } | undefined
        )?.stages ?? []),
      ]
    : [];
  const stageList: ExecutionStageEvent[] = existingStages.slice(-12);
  let currentStageLabel = 'Starting automation run';
  let stageWriteChain: Promise<void> = Promise.resolve();

  const recordStage = (
    event: Omit<ExecutionStageEvent, 'timestampMs'> & { timestampMs?: number },
    persistImmediately = true
  ): Promise<void> => {
    const nextEvent: ExecutionStageEvent = {
      stageKey: event.stageKey,
      label: event.label.slice(0, 120),
      ...(event.detail ? { detail: event.detail.slice(0, 240) } : {}),
      status: event.status,
      timestampMs: event.timestampMs ?? Date.now(),
    };
    const idx = stageList.findIndex((s) => s.stageKey === nextEvent.stageKey);
    if (idx >= 0) {
      stageList[idx] = nextEvent;
    } else {
      stageList.push(nextEvent);
      if (stageList.length > 14) {
        stageList.splice(0, stageList.length - 14);
      }
    }
    currentStageLabel = nextEvent.label;
    if (!persistImmediately) {
      return Promise.resolve();
    }
    const snapshotStages = stageList.map((s) => ({ ...s }));
    const snapshotLabel = currentStageLabel;
    stageWriteChain = stageWriteChain
      .then(() =>
        execRef.set(
          stripUndefinedDeep({
            currentStageLabel: snapshotLabel,
            stages: snapshotStages,
            updatedAtMs: Date.now(),
          }),
          { merge: true }
        )
      )
      .then(() => undefined)
      .catch(() => undefined);
    return stageWriteChain;
  };

  await recordStage(
    {
      stageKey: 'trigger_check',
      label: 'Checking trigger & permissions',
      status: 'in_progress',
    },
    false
  );

  await execRef.set(
    {
      status: 'running',
      attemptCount: attemptNumber,
      startedAtMs,
      currentStageLabel,
      stages: stageList,
      updatedAtMs: startedAtMs,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  const actionLogs: ActionExecutionLog[] = [];
  const branchDecisions: ConditionalBranchDecision[] = [];
  let totalItemsProcessed = 0;
  let stepsSucceeded = 0;
  let stepsSkipped = 0;
  let awaitingApproval = false;
  let activeCtx: WorkflowExecutionContext | null = null;
  let activeLockKey: string | null = null;

  const EXECUTION_TIMEOUT_MS = 48_000;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  const executionTimeoutPromise = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => {
      reject(
        new GoogleExecutorError(
          'Workflow execution exceeded the 48s worker budget and was queued for safe automatic retry.',
          { httpStatus: 504, retryable: true, retryAfterMs: 5_000 }
        )
      );
    }, EXECUTION_TIMEOUT_MS);
  });

  try {
    const runExecutionCore = async () => {
    let stepFailureError: {
      message: string;
      retryable: boolean;
      retryAfterMs?: number;
      classification?: FailureClassificationInfo;
    } | null = null;
    // 1. Re-verify authoritative workflow, ownership, status, and Google scopes right before running
    const { workflow, spec, accountEmails } = await loadAndAuthorizeWorkflow(
      job.uid,
      job.workflowId
    );

    // Load explicit approved tasks for this workflow from Firestore
    const approvedTasksSnap = await db
      .collection('users')
      .doc(job.uid)
      .collection('approvalTasks')
      .where('workflowId', '==', workflow.id)
      .where('status', '==', 'approved')
      .get();

    const approvedTaskActionKeys = new Set<string>();
    for (const taskDoc of approvedTasksSnap.docs) {
      const data = taskDoc.data() as { actionType?: string; executionId?: string };
      if (typeof data.actionType === 'string' && data.actionType) {
        if (data.executionId) {
          if (data.executionId === job.executionId) {
            approvedTaskActionKeys.add(data.actionType);
          }
        } else if (!data.actionType.startsWith('calendar_')) {
          approvedTaskActionKeys.add(data.actionType);
        }
      }
    }

    const ctx: WorkflowExecutionContext = {
      executionId: job.executionId,
      uid: job.uid,
      workflowId: workflow.id,
      workflowName: workflow.name,
      spec,
      approvedSensitiveCategories: new Set(workflow.approvedSensitiveCategories),
      approvedTaskActionKeys,
      accountEmails,
      triggerSource: job.triggerSource,
      attemptNumber,
      forceReprocess: job.forceReprocess === true,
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
      onProgress: (ev) => recordStage(ev, true),
    };
    activeCtx = ctx;

    // 2. Restore preserved trigger & step state on resume, or run fresh trigger scan
    const restored = restoreContextFromCheckpoint(ctx, existingCheckpoint);
    if (restored) {
      totalItemsProcessed += ctx.triggerMatchedCount;
      await recordStage({
        stageKey: 'trigger_check',
        label: 'Resumed from checkpoint',
        detail: `Restored ${ctx.triggerMatchedCount} matched item(s) without repeating completed steps.`,
        status: 'completed',
      });
    } else {
      const triggerScan = await scanWorkflowTriggerSource(ctx);
      totalItemsProcessed += triggerScan.matchedCount;
      await recordStage({
        stageKey: 'trigger_check',
        label:
          triggerScan.matchedCount > 0
            ? 'Trigger matched'
            : 'Trigger checked',
        detail: triggerScan.summary,
        status: 'completed',
      });
      await execRef.set(
        {
          checkpoint: buildSanitizedCheckpoint(ctx),
          hasCheckpoint: true,
          updatedAtMs: Date.now(),
        },
        { merge: true }
      );
    }

    // 3. Ordered sequential action execution with conditional branching, checkpointing & per-action idempotency
    for (const step of spec.orderedActions) {
      const stepStartMs = Date.now();
      const idempotencyKey = computeActionIdempotencyFingerprint({
        uid: job.uid,
        workflowId: workflow.id,
        executionId: job.executionId,
        step,
      });

      const condEval = evaluateWorkflowStepWithConditions(step, ctx);
      const branch = condEval.decision;
      branchDecisions.push(branch);

      if (condEval.directive === 'stop_workflow') {
        stepsSkipped += 1;
        ctx.stoppedByConditionReason = branch.reason;
        await recordStage({
          stageKey: `step_${step.stepNumber}`,
          label: `Stopped safely: ${step.label}`,
          detail: branch.reason,
          status: 'skipped',
        });
        actionLogs.push({
          id: `attempt-${attemptNumber}-step-${step.stepNumber}`,
          executionId: job.executionId,
          uid: job.uid,
          workflowId: workflow.id,
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          actionLabel: step.label,
          serviceId: step.serviceId,
          status: 'skipped_condition',
          idempotencyKey,
          detail: branch.reason,
          itemsProcessed: 0,
          attemptNumber,
          durationMs: Date.now() - stepStartMs,
          createdAtMs: Date.now(),
        });
        break;
      }

      if (condEval.directive === 'pause_and_notify') {
        stepsSkipped += 1;
        const pauseMsg = condEval.notifyMessage || branch.reason;
        ctx.pausedByConditionReason = pauseMsg;
        await recordStage({
          stageKey: `step_${step.stepNumber}`,
          label: `Paused workflow: ${step.label}`,
          detail: pauseMsg,
          status: 'skipped',
        });
        await createFlowPilotNotification({
          uid: job.uid,
          workflowId: workflow.id,
          workflowName: workflow.name,
          executionId: job.executionId,
          kind: 'workflow_paused',
          title: `${workflow.name} paused by condition`,
          message: pauseMsg,
        }).catch(() => {});
        actionLogs.push({
          id: `attempt-${attemptNumber}-step-${step.stepNumber}`,
          executionId: job.executionId,
          uid: job.uid,
          workflowId: workflow.id,
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          actionLabel: step.label,
          serviceId: step.serviceId,
          status: 'skipped_condition',
          idempotencyKey,
          detail: pauseMsg,
          itemsProcessed: 0,
          attemptNumber,
          durationMs: Date.now() - stepStartMs,
          createdAtMs: Date.now(),
        });
        break;
      }

      if (condEval.directive === 'require_approval') {
        const approvalCategory =
          step.serviceId === 'drive'
            ? 'overwrite_files'
            : step.serviceId === 'gmail'
              ? 'send_emails'
              : 'modify_sensitive_records';
        const approvalSummary = condEval.approvalReason || branch.reason;
        const task = await createPendingApprovalTaskIfMissing({
          ctx,
          step,
          category: approvalCategory,
          targetResource: step.label,
          summary: approvalSummary,
        });
        awaitingApproval = true;
        const detail = task.createdNew
          ? `${approvalSummary} Created Approval Task (${task.taskId}).`
          : `${approvalSummary} Waiting on Approval Task (${task.taskId}).`;
        await recordStage({
          stageKey: `step_${step.stepNumber}`,
          label: `Awaiting approval: ${step.label}`,
          detail,
          status: 'in_progress',
        });
        actionLogs.push({
          id: `attempt-${attemptNumber}-step-${step.stepNumber}`,
          executionId: job.executionId,
          uid: job.uid,
          workflowId: workflow.id,
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          actionLabel: step.label,
          serviceId: step.serviceId,
          status: 'awaiting_approval',
          idempotencyKey,
          detail,
          itemsProcessed: 0,
          attemptNumber,
          durationMs: Date.now() - stepStartMs,
          createdAtMs: Date.now(),
        });
        break;
      }

      if (condEval.directive === 'skip_step' || !branch.shouldExecute) {
        stepsSkipped += 1;
        actionLogs.push({
          id: `attempt-${attemptNumber}-step-${step.stepNumber}`,
          executionId: job.executionId,
          uid: job.uid,
          workflowId: workflow.id,
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          actionLabel: step.label,
          serviceId: step.serviceId,
          status: 'skipped_condition',
          idempotencyKey,
          detail: branch.reason,
          itemsProcessed: 0,
          attemptNumber,
          durationMs: Date.now() - stepStartMs,
          createdAtMs: Date.now(),
        });
        continue;
      }

      const lock = await acquireActionIdempotencyLock({
        db,
        uid: job.uid,
        workflowId: workflow.id,
        executionId: job.executionId,
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        idempotencyKey,
      });

      if (lock.alreadyCommitted) {
        stepsSucceeded += 1;
        actionLogs.push({
          id: `attempt-${attemptNumber}-step-${step.stepNumber}`,
          executionId: job.executionId,
          uid: job.uid,
          workflowId: workflow.id,
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          actionLabel: step.label,
          serviceId: step.serviceId,
          status: 'skipped_duplicate',
          idempotencyKey,
          detail: `Duplicate side effect prevented on resume: ${lock.committedSummary}`,
          itemsProcessed: 0,
          attemptNumber,
          durationMs: Date.now() - stepStartMs,
          createdAtMs: Date.now(),
        });
        continue;
      }

      if (!lock.acquired) {
        throw new GoogleExecutorError(
          lock.reason || `Concurrent lock prevented running "${step.label}".`,
          { httpStatus: 409, retryable: true, serviceId: step.serviceId }
        );
      }

      activeLockKey = idempotencyKey;
      await recordStage({
        stageKey: `step_${step.stepNumber}`,
        label: `Running: ${step.label}`,
        detail: step.description,
        status: 'in_progress',
      });
      try {
        const result = await executeAuthoritativeActionStep(
          step,
          ctx,
          idempotencyKey
        );

        if (result.outcomeStatus === 'awaiting_approval') {
          await releaseUncommittedActionLock({
            db,
            uid: job.uid,
            idempotencyKey,
          });
          activeLockKey = null;
          awaitingApproval = true;
          await recordStage({
            stageKey: `step_${step.stepNumber}`,
            label: `Awaiting approval: ${step.label}`,
            detail: result.detail,
            status: 'in_progress',
          });
          actionLogs.push({
            id: `attempt-${attemptNumber}-step-${step.stepNumber}`,
            executionId: job.executionId,
            uid: job.uid,
            workflowId: workflow.id,
            stepNumber: step.stepNumber,
            actionType: step.actionType,
            actionLabel: step.label,
            serviceId: step.serviceId,
            status: 'awaiting_approval',
            idempotencyKey,
            detail: result.detail,
            itemsProcessed: 0,
            attemptNumber,
            durationMs: Date.now() - stepStartMs,
            createdAtMs: Date.now(),
          });
          // Pause before running downstream steps until user decides the Approval Task
          break;
        } else if (result.outcomeStatus === 'failed') {
          await releaseUncommittedActionLock({
            db,
            uid: job.uid,
            idempotencyKey,
          });
          activeLockKey = null;
          ctx.lastFailedStepLabel = step.label;
          await recordStage({
            stageKey: `step_${step.stepNumber}`,
            label: `Paused: ${step.label}`,
            detail: result.detail,
            status: 'failed',
          });
          actionLogs.push({
            id: `attempt-${attemptNumber}-step-${step.stepNumber}`,
            executionId: job.executionId,
            uid: job.uid,
            workflowId: workflow.id,
            stepNumber: step.stepNumber,
            actionType: step.actionType,
            actionLabel: step.label,
            serviceId: step.serviceId,
            status: 'failed',
            idempotencyKey,
            detail: result.detail,
            itemsProcessed: 0,
            attemptNumber,
            durationMs: Date.now() - stepStartMs,
            createdAtMs: Date.now(),
            error: result.detail,
          });
          const stepClassification = classifyFailure({
            message: result.detail,
            serviceId: step.serviceId,
            retryableHint: false,
            sheetsStructureAlert: Boolean(ctx.sheetsStructureAlert),
          });
          stepFailureError = {
            message: result.detail,
            retryable: stepClassification.autoRetryEligible,
            classification: stepClassification,
          };
          break;
        } else {
          await commitActionIdempotency({
            db,
            uid: job.uid,
            idempotencyKey,
            resultSummary: result.detail,
          });
          activeLockKey = null;
          stepsSucceeded += 1;
          totalItemsProcessed += result.itemsProcessed;
          await recordStage({
            stageKey: `step_${step.stepNumber}`,
            label: `Completed: ${step.label}`,
            detail: result.detail,
            status: 'completed',
          });
          actionLogs.push({
            id: `attempt-${attemptNumber}-step-${step.stepNumber}`,
            executionId: job.executionId,
            uid: job.uid,
            workflowId: workflow.id,
            stepNumber: step.stepNumber,
            actionType: step.actionType,
            actionLabel: step.label,
            serviceId: step.serviceId,
            status: 'succeeded',
            idempotencyKey,
            detail: result.detail,
            itemsProcessed: result.itemsProcessed,
            attemptNumber,
            durationMs: Date.now() - stepStartMs,
            createdAtMs: Date.now(),
          });

          // Preserve incremental step progress in checkpoint so later failures resume cleanly
          await execRef.set(
            {
              checkpoint: buildSanitizedCheckpoint(ctx),
              hasCheckpoint: true,
              updatedAtMs: Date.now(),
            },
            { merge: true }
          );

          const postGuard = evaluatePostStepGuardRules(step, ctx);
          if (postGuard) {
            branchDecisions.push(postGuard.decision);
            if (postGuard.directive === 'pause_and_notify') {
              const pauseMsg = postGuard.notifyMessage || postGuard.decision.reason;
              ctx.pausedByConditionReason = pauseMsg;
              await recordStage({
                stageKey: `cond_guard_${step.stepNumber}`,
                label: 'Paused workflow & notifying user',
                detail: pauseMsg,
                status: 'skipped',
              });
              await createFlowPilotNotification({
                uid: job.uid,
                workflowId: workflow.id,
                workflowName: workflow.name,
                executionId: job.executionId,
                kind: 'workflow_paused',
                title: `${workflow.name} paused by condition`,
                message: pauseMsg,
              }).catch(() => {});
              break;
            }
            if (postGuard.directive === 'stop_workflow') {
              ctx.stoppedByConditionReason = postGuard.decision.reason;
              await recordStage({
                stageKey: `cond_guard_${step.stepNumber}`,
                label: 'Stopped safely by condition',
                detail: postGuard.decision.reason,
                status: 'skipped',
              });
              break;
            }
          }
        }
      } catch (stepErr) {
        await releaseUncommittedActionLock({
          db,
          uid: job.uid,
          idempotencyKey,
        }).catch(() => {});
        activeLockKey = null;

        const message =
          stepErr instanceof Error ? stepErr.message : 'Step execution failed.';
        const httpStatus =
          stepErr instanceof GoogleExecutorError
            ? stepErr.httpStatus
            : stepErr instanceof BackendEngineError
              ? stepErr.status
              : undefined;
        const serviceId =
          stepErr instanceof GoogleExecutorError
            ? stepErr.serviceId ?? step.serviceId
            : step.serviceId;
        const retryableHint =
          stepErr instanceof GoogleExecutorError ? stepErr.retryable : undefined;
        const retryAfterMs =
          stepErr instanceof GoogleExecutorError ? stepErr.retryAfterMs : undefined;
        const stepClassification = classifyFailure({
          message,
          httpStatus,
          code: stepErr instanceof BackendEngineError ? stepErr.code : undefined,
          serviceId,
          retryableHint,
          sheetsStructureAlert: Boolean(ctx.sheetsStructureAlert),
        });
        const retryable = stepClassification.autoRetryEligible;

        ctx.lastFailedStepLabel = step.label;
        await recordStage({
          stageKey: `step_${step.stepNumber}`,
          label: `Failed: ${step.label}`,
          detail: message,
          status: 'failed',
        });
        actionLogs.push({
          id: `attempt-${attemptNumber}-step-${step.stepNumber}`,
          executionId: job.executionId,
          uid: job.uid,
          workflowId: workflow.id,
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          actionLabel: step.label,
          serviceId: step.serviceId,
          status: 'failed',
          idempotencyKey,
          detail: `Action "${step.label}" failed: ${message}`,
          itemsProcessed: 0,
          attemptNumber,
          durationMs: Date.now() - stepStartMs,
          createdAtMs: Date.now(),
          error: message,
        });
        stepFailureError = {
          message,
          retryable,
          retryAfterMs,
          classification: stepClassification,
        };
        break;
      }
    }
    return { workflow, spec, ctx, failureError: stepFailureError };
    };

    const { workflow, spec, ctx, failureError } = await Promise.race([
      runExecutionCore(),
      executionTimeoutPromise,
    ]);
    if (timeoutTimer) clearTimeout(timeoutTimer);
    await stageWriteChain;

    const hasMeaningfulOutput =
      ctx.sentMessages.length > 0 ||
      ctx.savedDriveFiles.length > 0 ||
      (ctx.attachmentFilingResults?.some(
        (r) => r.status === 'uploaded' || r.status === 'failed'
      ) ??
        false) ||
      ctx.driveFiles.length > 0 ||
      ctx.driveClassifications.length > 0 ||
      ctx.driveDuplicateGroups.length > 0 ||
      ctx.driveOldFiles.length > 0 ||
      ctx.drivePlannedOperations.length > 0 ||
      ctx.driveSuggestions.length > 0 ||
      ctx.sheetsUpdatedRows > 0 ||
      Boolean(ctx.sheetsPreview) ||
      Boolean(ctx.sheetsSummaryReport) ||
      Boolean(ctx.sheetsAutomatedReport) ||
      Boolean(ctx.sheetsComparison) ||
      Boolean(ctx.calendarPreview) ||
      Boolean(ctx.calendarReport) ||
      ctx.calendarEvents.length > 0 ||
      ctx.extractedRecords.length > 0 ||
      ctx.classifications.length > 0 ||
      ctx.followupCandidates.length > 0 ||
      ctx.detectedDuplicates.length > 0 ||
      ctx.detectedConflicts.length > 0 ||
      actionLogs.some((l) => l.status === 'succeeded' && l.itemsProcessed > 0);

    const isGmailTriggeredOrSearch =
      spec.triggerType.startsWith('gmail_') ||
      spec.orderedActions.some(
        (a) =>
          a.actionType === 'gmail_search_messages' ||
          a.actionType === 'gmail_send_email' ||
          a.actionType === 'gmail_create_draft'
      );

    const isDriveWorkflow =
      spec.triggerType.startsWith('drive_') ||
      spec.orderedActions.some((a) => a.serviceId === 'drive');

    const stepFailedCount =
      actionLogs.filter((l) => l.status === 'failed').length +
      (ctx.attachmentFilingResults?.filter((r) => r.status === 'failed')
        .length ?? 0) +
      (ctx.driveReport?.errorCount ?? 0) +
      (ctx.calendarReport?.failedCount ?? 0) +
      (ctx.sheetsAutomatedReport?.savedDestinations?.filter(
        (d) => d.status === 'failed'
      ).length ?? 0);

    const outcome = summarizeWorkflowExecutionOutcome({
      workflowName: workflow.name,
      stepsCount: spec.orderedActions.length,
      stepsSucceeded,
      stepsSkipped,
      totalItemsProcessed,
      attemptNumber,
      maxAttempts: job.maxAttempts,
      awaitingApproval,
      failureError,
      failedActionCount: stepFailedCount,
      hasMeaningfulOutput,
      isGmailTriggeredOrSearch,
      isDriveWorkflow,
      sentMessages: ctx.sentMessages,
      pendingApprovalCount: ctx.pendingApprovalTasksCreated.length,
      gmailScanStats: ctx.gmailScanStats,
      gmailAccountEmail: ctx.accountEmails.gmail,
      driveReport: ctx.driveReport,
      sheetsPreview: ctx.sheetsPreview,
      sheetsSummaryReport: ctx.sheetsSummaryReport,
      sheetsAutomatedReport: ctx.sheetsAutomatedReport,
      calendarPreview: ctx.calendarPreview,
      calendarReport: ctx.calendarReport,
      attachmentFilingResults: ctx.attachmentFilingResults,
      stoppedByConditionReason: ctx.stoppedByConditionReason,
      pausedByConditionReason: ctx.pausedByConditionReason,
    });
    let finalStatus = outcome.finalStatus;
    let summary = outcome.summary;
    if (finalStatus === 'succeeded' && stepFailedCount > 0) {
      finalStatus = 'failed';
    }

    const isInvoiceWorkflow =
      spec.orderedActions.some((a) => a.actionType === 'gmail_extract_fields') &&
      (/\b(invoice|invoices|receipt|receipts|billing|expenses?)\b/i.test(
        `${workflow.name} ${spec.instructionSummary}`
      ) ||
        spec.triggerConfig?.invoiceOnly === true ||
        spec.orderedActions.some((a) => a.config?.invoiceOnly === true));

    const configuredSheetTitle =
      ctx.sheetsData.spreadsheetName ||
      (typeof spec.orderedActions.find((a) => a.actionType === 'sheets_append_row')
        ?.config?.spreadsheetName === 'string'
        ? String(
            spec.orderedActions.find((a) => a.actionType === 'sheets_append_row')
              ?.config?.spreadsheetName
          )
        : spec.destinationResources.find((d) => d.serviceId === 'sheets')
            ?.targetName);

    const classCounts = new Map<string, number>();
    for (const c of ctx.classifications) {
      if (c.category) {
        classCounts.set(c.category, (classCounts.get(c.category) ?? 0) + 1);
      }
    }
    const classifiedSummary =
      classCounts.size > 0
        ? Array.from(classCounts.entries())
            .map(([cat, count]) => `${count} ${cat}`)
            .join(', ')
        : undefined;

    const invoiceSummary = formatInvoiceExecutionNarrative({
      workflowName: workflow.name,
      isInvoiceWorkflow,
      finalStatus,
      records: ctx.extractedRecords,
      savedPdfCount: ctx.savedDriveFiles.length,
      rowsAddedCount: ctx.sheetsUpdatedRows,
      duplicatesSkippedCount: ctx.skippedDuplicates.length,
      unclearCount: ctx.extractedRecords.filter(
        (r) => r.validationStatus === 'unclear' && r.duplicateStatus !== 'duplicate_skipped'
      ).length,
      sentReplyCount: ctx.sentMessages.length,
      classifiedSummary,
      spreadsheetTitle: configuredSheetTitle,
      failedStepLabel: ctx.lastFailedStepLabel,
      errorMessage: failureError?.message,
      hasPreservedCheckpoint: true,
    });
    if (
      invoiceSummary &&
      !ctx.stoppedByConditionReason &&
      !ctx.pausedByConditionReason
    ) {
      summary = invoiceSummary;
    }

    const completedAtMs = Date.now();
    const batch = db.batch();
    for (const log of actionLogs) {
      batch.set(execRef.collection('actionLogs').doc(log.id), {
        ...stripUndefinedDeep(log),
        createdAt: FieldValue.serverTimestamp(),
      });
    }

    let scheduledNextRetryAtMs: number | undefined;
    if (finalStatus === 'queued' && failureError) {
      const backoffMs = computeExponentialBackoffMs(attemptNumber, {
        retryAfterMs: failureError.retryAfterMs,
      });
      scheduledNextRetryAtMs = completedAtMs + backoffMs;
      batch.set(
        queueRef,
        {
          status: 'queued',
          nextAttemptAtMs: scheduledNextRetryAtMs,
          leaseExpiresAtMs: FieldValue.delete(),
          lockedByWorkerId: FieldValue.delete(),
          lastError: failureError.message.slice(0, 400),
          ...(failureError.classification?.httpStatus
            ? { lastHttpStatus: failureError.classification.httpStatus }
            : {}),
          updatedAtMs: completedAtMs,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } else {
      batch.set(
        queueRef,
        {
          status: finalStatus === 'failed' ? 'failed' : 'completed',
          leaseExpiresAtMs: FieldValue.delete(),
          lockedByWorkerId: FieldValue.delete(),
          ...(failureError
            ? {
                lastError: failureError.message.slice(0, 400),
                ...(failureError.classification?.httpStatus
                  ? { lastHttpStatus: failureError.classification.httpStatus }
                  : {}),
              }
            : {}),
          updatedAtMs: completedAtMs,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    const preserveCheckpoint =
      finalStatus === 'failed' ||
      finalStatus === 'queued' ||
      finalStatus === 'awaiting_approval';

    const hasDrivePreview = ctx.drivePlannedOperations.length > 0;
    const hasDriveClassifications = ctx.driveClassifications.length > 0;
    const hasDriveDecisions = Object.keys(ctx.driveUserDecisions).length > 0;
    const hasDriveReport =
      isDriveWorkflow ||
      ctx.driveReport.searchedCount > 0 ||
      ctx.driveReport.duplicateGroups.length > 0 ||
      ctx.driveReport.oldOrUnusedFiles.length > 0 ||
      ctx.driveReport.appliedCount > 0;

    const compactedDrivePreview = hasDrivePreview
      ? ctx.drivePlannedOperations.slice(0, 50)
      : undefined;
    const compactedDriveClassifications = hasDriveClassifications
      ? ctx.driveClassifications.slice(0, 50)
      : undefined;
    const compactedDriveReport: DriveReportSummary | undefined = hasDriveReport
      ? {
          ...ctx.driveReport,
          classifications: (ctx.driveReport.classifications ?? []).slice(0, 50),
          duplicateGroups: ctx.driveReport.duplicateGroups.slice(0, 25),
          oldOrUnusedFiles: ctx.driveReport.oldOrUnusedFiles.slice(0, 50),
          plannedOperations: ctx.driveReport.plannedOperations.slice(0, 50),
          permissionErrors: ctx.driveReport.permissionErrors.slice(0, 20),
        }
      : undefined;

    const hasAttachmentFilingResults =
      (ctx.attachmentFilingResults?.length ?? 0) > 0;
    const compactedAttachmentFilingResults = hasAttachmentFilingResults
      ? ctx.attachmentFilingResults!.slice(0, 50)
      : undefined;

    await recordStage(
      {
        stageKey: 'outcome',
        label:
          finalStatus === 'succeeded'
            ? 'Completed'
            : finalStatus === 'awaiting_approval'
              ? 'Waiting for approval'
              : finalStatus === 'skipped'
                ? 'Skipped (no new work)'
                : finalStatus === 'queued'
                  ? 'Queued for retry'
                  : ctx.lastFailedStepLabel
                    ? `Failed at ${ctx.lastFailedStepLabel}`
                    : 'Failed',
        detail: summary.slice(0, 240),
        status:
          finalStatus === 'failed'
            ? 'failed'
            : finalStatus === 'skipped'
              ? 'skipped'
              : finalStatus === 'awaiting_approval' || finalStatus === 'queued'
                ? 'in_progress'
                : 'completed',
      },
      false
    );

    const compactedSavedDriveFiles =
      ctx.savedDriveFiles.length > 0
        ? ctx.savedDriveFiles.slice(0, 50).map((item) => ({
            messageId: item.messageId,
            fileId: item.fileId,
            fileName: item.fileName,
            folderName: item.folderName,
            ...(item.webViewLink ? { webViewLink: item.webViewLink } : {}),
          }))
        : undefined;
    const compactedSkippedDuplicates =
      ctx.skippedDuplicates.length > 0
        ? ctx.skippedDuplicates.slice(0, 50).map((item) => ({
            messageId: item.messageId,
            vendor: item.vendor,
            invoiceNumber: item.invoiceNumber,
            dedupeKey: item.dedupeKey,
            reason: item.reason,
          }))
        : undefined;

    const computedShortSummary = formatCleanActivitySummary({
      status: finalStatus,
      workflowName: workflow.name,
      services: spec.requiredGoogleIntegrations,
      summary: summary.slice(0, 400),
      tasksProcessed: totalItemsProcessed,
      stepsSucceeded,
      stepsTotal: spec.orderedActions.length,
      failedStepLabel: ctx.lastFailedStepLabel,
      failureClassification: failureError?.classification,
      nextRetryAtMs: scheduledNextRetryAtMs,
      attemptCount: attemptNumber,
      maxAttempts: job.maxAttempts,
      attachmentFilingResults: compactedAttachmentFilingResults,
      savedDriveFiles: compactedSavedDriveFiles,
      skippedDuplicates: compactedSkippedDuplicates,
      driveReport: compactedDriveReport,
      drivePreview: compactedDrivePreview,
      sheetsPreview: ctx.sheetsPreview,
      sheetsSummaryReport: ctx.sheetsSummaryReport,
      sheetsAutomatedReport: ctx.sheetsAutomatedReport,
      sheetsStructureAlert: ctx.sheetsStructureAlert,
      sheetsComparison: ctx.sheetsComparison,
      calendarPreview: ctx.calendarPreview,
      calendarReport: ctx.calendarReport,
    });
    const duplicateSkippedCount = countDuplicateItemsSkipped({
      attachmentFilingResults: compactedAttachmentFilingResults,
      skippedDuplicates: compactedSkippedDuplicates,
      driveReport: compactedDriveReport,
      sheetsPreview: ctx.sheetsPreview,
    });
    const durationMs = Math.max(0, completedAtMs - startedAtMs);
    const failedActionCount = stepFailedCount;
    const completedActionCount = Math.max(
      stepsSucceeded,
      actionLogs.filter((l) => l.status === 'succeeded').length
    );
    const pendingApprovalCount = Math.max(
      ctx.pendingApprovalTasksCreated.length,
      actionLogs.filter((l) => l.status === 'awaiting_approval').length,
      finalStatus === 'awaiting_approval' ? 1 : 0
    );
    const timeline = buildReadableExecutionTimeline(
      {
        id: job.executionId,
        uid: job.uid,
        workflowId: workflow.id,
        workflowName: workflow.name,
        queueItemId: job.id,
        triggerType: spec.triggerType,
        triggerSource: job.triggerSource,
        triggerFingerprint: job.triggerFingerprint,
        services: spec.requiredGoogleIntegrations,
        status: finalStatus,
        attemptCount: attemptNumber,
        maxAttempts: job.maxAttempts,
        retryable:
          finalStatus === 'failed' || finalStatus === 'awaiting_approval',
        summary: summary.slice(0, 400),
        shortSummary: computedShortSummary.slice(0, 220),
        ...(failureError ? { errorDetail: failureError.message.slice(0, 400) } : {}),
        ...(failureError?.classification
          ? { failureClassification: failureError.classification }
          : {}),
        ...(ctx.lastFailedStepLabel
          ? { failedStepLabel: ctx.lastFailedStepLabel.slice(0, 120) }
          : {}),
        currentStageLabel,
        stages: stageList,
        tasksProcessed: totalItemsProcessed,
        stepsTotal: spec.orderedActions.length,
        stepsSucceeded,
        stepsSkipped,
        duplicateSkippedCount,
        durationMs,
        completedActionCount,
        failedActionCount,
        pendingApprovalCount,
        branchDecisions,
        queuedAtMs: job.createdAtMs,
        startedAtMs,
        completedAtMs: finalStatus === 'queued' ? undefined : completedAtMs,
        updatedAtMs: completedAtMs,
        drivePreview: compactedDrivePreview,
        driveReport: compactedDriveReport,
        sheetsPreview: ctx.sheetsPreview,
        sheetsSummaryReport: ctx.sheetsSummaryReport,
        sheetsAutomatedReport: ctx.sheetsAutomatedReport,
        sheetsStructureAlert: ctx.sheetsStructureAlert,
        sheetsComparison: ctx.sheetsComparison,
        calendarPreview: ctx.calendarPreview,
        calendarReport: ctx.calendarReport,
        attachmentFilingResults: compactedAttachmentFilingResults,
        savedDriveFiles: compactedSavedDriveFiles,
        skippedDuplicates: compactedSkippedDuplicates,
        actionLogs,
      },
      {
        extractedRecords: ctx.extractedRecords,
        sentMessages: ctx.sentMessages,
        spreadsheetTitle: configuredSheetTitle,
        gmailMessages: ctx.gmailMessages,
        forceRebuild: true,
      }
    );

    const autoPauseOnPermanentFailure =
      finalStatus === 'failed' &&
      shouldAutoPauseWorkflowOnFailure(failureError?.classification);
    if (autoPauseOnPermanentFailure) {
      ctx.pausedOnPermanentFailure = true;
    }

    const execFinalFields = stripUndefinedDeep({
      status: finalStatus,
      attemptCount: attemptNumber,
      retryable:
        finalStatus === 'failed' || finalStatus === 'awaiting_approval',
      ...(autoPauseOnPermanentFailure ? { workflowPausedOnFailure: true } : {}),
      summary: summary.slice(0, 400),
      shortSummary: computedShortSummary.slice(0, 220),
      duplicateSkippedCount,
      durationMs,
      completedActionCount,
      failedActionCount,
      pendingApprovalCount,
      timeline,
      ...(failureError
        ? { errorDetail: failureError.message.slice(0, 400) }
        : { errorDetail: FieldValue.delete() }),
      ...(failureError?.classification
        ? { failureClassification: failureError.classification }
        : { failureClassification: FieldValue.delete() }),
      ...(typeof scheduledNextRetryAtMs === 'number'
        ? { nextRetryAtMs: scheduledNextRetryAtMs }
        : { nextRetryAtMs: FieldValue.delete() }),
      ...(ctx.lastFailedStepLabel
        ? { failedStepLabel: ctx.lastFailedStepLabel.slice(0, 120) }
        : { failedStepLabel: FieldValue.delete() }),
      currentStageLabel,
      stages: stageList,
      tasksProcessed: totalItemsProcessed,
      stepsSucceeded,
      stepsSkipped,
      branchDecisions,
      ...(compactedDrivePreview ? { drivePreview: compactedDrivePreview } : {}),
      ...(compactedDriveClassifications
        ? { driveClassifications: compactedDriveClassifications }
        : {}),
      ...(hasDriveDecisions ? { driveUserDecisions: ctx.driveUserDecisions } : {}),
      ...(compactedDriveReport ? { driveReport: compactedDriveReport } : {}),
      ...(ctx.sheetsPreview
        ? {
            sheetsPreview: {
              ...ctx.sheetsPreview,
              cellChanges: ctx.sheetsPreview.cellChanges.slice(0, 100),
              appendedRows: ctx.sheetsPreview.appendedRows.slice(0, 50),
            },
          }
        : {}),
      ...(ctx.sheetsSummaryReport
        ? { sheetsSummaryReport: ctx.sheetsSummaryReport }
        : {}),
      ...(ctx.sheetsAutomatedReport
        ? { sheetsAutomatedReport: ctx.sheetsAutomatedReport }
        : {}),
      ...(ctx.sheetsStructureAlert
        ? { sheetsStructureAlert: ctx.sheetsStructureAlert }
        : {}),
      ...(ctx.sheetsComparison ? { sheetsComparison: ctx.sheetsComparison } : {}),
      ...(ctx.sheetsUserDecisions && Object.keys(ctx.sheetsUserDecisions).length > 0
        ? { sheetsUserDecisions: ctx.sheetsUserDecisions }
        : {}),
      ...(ctx.calendarPreview
        ? {
            calendarPreview: {
              ...ctx.calendarPreview,
              upcomingEvents: ctx.calendarPreview.upcomingEvents.slice(0, 25),
              conflicts: ctx.calendarPreview.conflicts.slice(0, 25),
              suggestedSlots: ctx.calendarPreview.suggestedSlots.slice(0, 12),
              operations: ctx.calendarPreview.operations.slice(0, 20),
            },
          }
        : {}),
      ...(ctx.calendarReport
        ? {
            calendarReport: {
              ...ctx.calendarReport,
              upcomingEvents: ctx.calendarReport.upcomingEvents.slice(0, 25),
              conflicts: ctx.calendarReport.conflicts.slice(0, 25),
              suggestedSlots: ctx.calendarReport.suggestedSlots.slice(0, 12),
              appliedChanges: ctx.calendarReport.appliedChanges.slice(0, 25),
            },
          }
        : {}),
      ...(ctx.calendarUserDecisions && Object.keys(ctx.calendarUserDecisions).length > 0
        ? { calendarUserDecisions: ctx.calendarUserDecisions }
        : {}),
      ...(compactedAttachmentFilingResults
        ? { attachmentFilingResults: compactedAttachmentFilingResults }
        : {}),
      ...(compactedSavedDriveFiles
        ? { savedDriveFiles: compactedSavedDriveFiles }
        : {}),
      ...(compactedSkippedDuplicates
        ? { skippedDuplicates: compactedSkippedDuplicates }
        : {}),
      checkpoint: buildSanitizedCheckpoint(ctx),
      hasCheckpoint: preserveCheckpoint,
      ...(finalStatus === 'queued' ? {} : { completedAtMs }),
      updatedAtMs: completedAtMs,
      updatedAt: FieldValue.serverTimestamp(),
    });
    batch.set(execRef, execFinalFields, { merge: true });

    // Emit /activity doc & workflow summary only on meaningful outcomes (never clutter Activity with silent skips)
    const shouldWriteActivity =
      finalStatus !== 'queued' && finalStatus !== 'skipped';
    const activityStatus: 'succeeded' | 'failed' | 'awaiting_approval' =
      finalStatus === 'failed'
        ? 'failed'
        : finalStatus === 'awaiting_approval'
          ? 'awaiting_approval'
          : 'succeeded';
    if (shouldWriteActivity) {
      batch.set(
        db
          .collection('users')
          .doc(job.uid)
          .collection('activity')
          .doc(job.executionId),
        stripUndefinedDeep({
          uid: job.uid,
          id: job.executionId,
          workflowId: workflow.id,
          workflowName: workflow.name.slice(0, 120),
          services: spec.requiredGoogleIntegrations,
          status: activityStatus,
          summary: computedShortSummary.slice(0, 220),
          tasksProcessed: Math.max(0, Math.min(10000, totalItemsProcessed)),
          ...(failureError
            ? { errorDetail: failureError.message.slice(0, 400) }
            : {}),
          executedAt: Timestamp.fromMillis(completedAtMs),
        })
      );
      batch.set(
        workflowRef,
        {
          ...((ctx.pauseWorkflowOnStructureChange && ctx.sheetsStructureAlert) ||
          ctx.pausedByConditionReason ||
          autoPauseOnPermanentFailure
            ? { status: 'paused' }
            : {}),
          lastExecutionId: job.executionId,
          lastExecutionAt: Timestamp.fromMillis(completedAtMs),
          lastExecutionStatus: activityStatus,
          lastExecutionSummary: computedShortSummary.slice(0, 220),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } else if (ctx.pausedByConditionReason) {
      batch.set(
        workflowRef,
        {
          status: 'paused',
          lastExecutionId: job.executionId,
          lastExecutionAt: Timestamp.fromMillis(completedAtMs),
          lastExecutionSummary: computedShortSummary.slice(0, 220),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    await batch.commit();

    if (
      finalStatus === 'failed' &&
      failureError?.classification &&
      !ctx.sheetsStructureAlert &&
      spec.errorHandling?.notifyOnFailure !== false
    ) {
      const ntfPayload = buildFailureNotificationPayload({
        workflowName: workflow.name,
        classification: failureError.classification,
        failedStepLabel: ctx.lastFailedStepLabel,
        attemptCount: attemptNumber,
        maxAttempts: job.maxAttempts,
        errorDetail: failureError.message,
        workflowPaused: autoPauseOnPermanentFailure,
      });
      await createFlowPilotNotification({
        uid: job.uid,
        workflowId: workflow.id,
        workflowName: workflow.name,
        executionId: job.executionId,
        kind: autoPauseOnPermanentFailure ? 'workflow_paused' : 'workflow_failed',
        ...ntfPayload,
      }).catch(() => {});
    }

    if (ctx.pausedByConditionReason || autoPauseOnPermanentFailure) {
      await mutateUserSchedule({
        uid: job.uid,
        scheduleId: job.scheduleId || workflow.id,
        action: 'pause',
      }).catch(() => {});
    }

    if (job.triggerSource === 'scheduled_trigger' || job.scheduleId) {
      await recordScheduledRunOutcome({
        uid: job.uid,
        scheduleId: job.scheduleId || workflow.id,
        executionId: job.executionId,
        status: finalStatus,
        summary: computedShortSummary,
        completedAtMs,
      });
    }

    return {
      uid: job.uid,
      id: job.executionId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      queueItemId: job.id,
      triggerType: spec.triggerType,
      triggerSource: job.triggerSource,
      triggerFingerprint: job.triggerFingerprint,
      ...(job.scheduleId ? { scheduleId: job.scheduleId } : {}),
      ...(typeof job.scheduledForMs === 'number'
        ? { scheduledForMs: job.scheduledForMs }
        : {}),
      ...(job.scheduleSlotKey ? { scheduleSlotKey: job.scheduleSlotKey } : {}),
      services: spec.requiredGoogleIntegrations,
      status: finalStatus,
      attemptCount: attemptNumber,
      maxAttempts: job.maxAttempts,
      retryable:
        finalStatus === 'failed' || finalStatus === 'awaiting_approval',
      ...(autoPauseOnPermanentFailure ? { workflowPausedOnFailure: true } : {}),
      summary,
      shortSummary: computedShortSummary,
      duplicateSkippedCount,
      durationMs,
      completedActionCount,
      failedActionCount,
      pendingApprovalCount,
      timeline,
      errorDetail: failureError?.message,
      ...(failureError?.classification
        ? { failureClassification: failureError.classification }
        : {}),
      ...(typeof scheduledNextRetryAtMs === 'number'
        ? { nextRetryAtMs: scheduledNextRetryAtMs }
        : {}),
      ...(ctx.lastFailedStepLabel
        ? { failedStepLabel: ctx.lastFailedStepLabel }
        : {}),
      currentStageLabel,
      stages: stageList,
      tasksProcessed: totalItemsProcessed,
      stepsTotal: spec.orderedActions.length,
      stepsSucceeded,
      stepsSkipped,
      branchDecisions,
      ...(compactedDrivePreview ? { drivePreview: compactedDrivePreview } : {}),
      ...(compactedDriveClassifications
        ? { driveClassifications: compactedDriveClassifications }
        : {}),
      ...(hasDriveDecisions ? { driveUserDecisions: ctx.driveUserDecisions } : {}),
      ...(compactedDriveReport ? { driveReport: compactedDriveReport } : {}),
      ...(ctx.sheetsPreview
        ? {
            sheetsPreview: {
              ...ctx.sheetsPreview,
              cellChanges: ctx.sheetsPreview.cellChanges.slice(0, 100),
              appendedRows: ctx.sheetsPreview.appendedRows.slice(0, 50),
            },
          }
        : {}),
      ...(ctx.sheetsSummaryReport
        ? { sheetsSummaryReport: ctx.sheetsSummaryReport }
        : {}),
      ...(ctx.sheetsAutomatedReport
        ? { sheetsAutomatedReport: ctx.sheetsAutomatedReport }
        : {}),
      ...(ctx.sheetsStructureAlert
        ? { sheetsStructureAlert: ctx.sheetsStructureAlert }
        : {}),
      ...(ctx.sheetsComparison ? { sheetsComparison: ctx.sheetsComparison } : {}),
      ...(ctx.sheetsUserDecisions && Object.keys(ctx.sheetsUserDecisions).length > 0
        ? { sheetsUserDecisions: ctx.sheetsUserDecisions }
        : {}),
      ...(compactedAttachmentFilingResults
        ? { attachmentFilingResults: compactedAttachmentFilingResults }
        : {}),
      ...(compactedSavedDriveFiles
        ? { savedDriveFiles: compactedSavedDriveFiles }
        : {}),
      ...(compactedSkippedDuplicates
        ? { skippedDuplicates: compactedSkippedDuplicates }
        : {}),
      queuedAtMs: job.createdAtMs,
      startedAtMs,
      completedAtMs: finalStatus === 'queued' ? undefined : completedAtMs,
      updatedAtMs: completedAtMs,
      hasCheckpoint: preserveCheckpoint,
      hasDetails: true,
      actionLogs,
    };
  } catch (err) {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (activeLockKey) {
      await releaseUncommittedActionLock({
        db,
        uid: job.uid,
        idempotencyKey: activeLockKey,
      }).catch(() => {});
      activeLockKey = null;
    }
    const completedAtMs = Date.now();
    const message =
      err instanceof Error ? err.message : 'Unexpected backend execution error.';
    const httpStatus =
      err instanceof GoogleExecutorError
        ? err.httpStatus
        : err instanceof BackendEngineError
          ? err.status
          : undefined;
    const serviceId =
      err instanceof GoogleExecutorError ? err.serviceId : undefined;
    const retryableHint =
      err instanceof GoogleExecutorError
        ? err.retryable
        : err instanceof BackendEngineError
          ? err.status >= 500
          : undefined;
    const retryAfterMs =
      err instanceof GoogleExecutorError ? err.retryAfterMs : undefined;

    const errorCode =
      err instanceof BackendEngineError ? err.code : undefined;
    const classification = classifyFailure({
      message,
      httpStatus,
      code: errorCode,
      serviceId,
      retryableHint,
    });
    const canAutoRetry =
      classification.autoRetryEligible && attemptNumber < job.maxAttempts;
    const finalStatus: EngineExecutionStatus = canAutoRetry
      ? 'queued'
      : 'failed';
    const autoPauseOnCatch =
      !canAutoRetry && shouldAutoPauseWorkflowOnFailure(classification);
    const backoffMs = canAutoRetry
      ? computeExponentialBackoffMs(attemptNumber, { retryAfterMs })
      : 0;
    const nextRetryAtMs = canAutoRetry ? completedAtMs + backoffMs : undefined;
    const summary = canAutoRetry
      ? `${classification.label} (${message}) — queued for automatic retry (attempt ${attemptNumber} of ${job.maxAttempts}).`
      : `${classification.label}: ${message}`;

    const snapBefore = await execRef.get().catch(() => null);
    const stored = (snapBefore?.data() || {}) as Partial<WorkflowExecutionRecord>;
    const workflowRef = db
      .collection('users')
      .doc(job.uid)
      .collection('workflows')
      .doc(job.workflowId);
    const wfSnap = await workflowRef.get().catch(() => null);
    const wfData = (wfSnap?.data() || {}) as Record<string, unknown>;
    const resolvedWorkflowName =
      stored.workflowName ||
      (typeof wfData.name === 'string' && wfData.name) ||
      'Workflow';
    const resolvedServices = Array.isArray(stored.services)
      ? stored.services
      : Array.isArray(wfData.services)
        ? wfData.services.filter(isValidGoogleServiceId)
        : [];
    const notifyOnFailure =
      (wfData.workflowPlan as { errorHandling?: { notifyOnFailure?: boolean } } | undefined)
        ?.errorHandling?.notifyOnFailure !== false;

    const capturedCtx = activeCtx as WorkflowExecutionContext | null;
    const shortFailureSummary = formatCleanActivitySummary({
      status: finalStatus,
      workflowName: resolvedWorkflowName,
      services: resolvedServices,
      summary,
      tasksProcessed: totalItemsProcessed,
      stepsSucceeded,
      stepsTotal: stored.stepsTotal ?? 0,
      failedStepLabel: capturedCtx?.lastFailedStepLabel,
      failureClassification: classification,
      nextRetryAtMs,
      attemptCount: attemptNumber,
      maxAttempts: job.maxAttempts,
    });

    const batch = db.batch();
    for (const log of actionLogs) {
      batch.set(execRef.collection('actionLogs').doc(log.id), {
        ...stripUndefinedDeep(log),
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    batch.set(
      queueRef,
      {
        status: canAutoRetry ? 'queued' : 'failed',
        nextAttemptAtMs: nextRetryAtMs ?? completedAtMs,
        leaseExpiresAtMs: FieldValue.delete(),
        lockedByWorkerId: FieldValue.delete(),
        lastError: message.slice(0, 400),
        ...(errorCode ? { lastErrorCode: errorCode } : {}),
        ...(typeof httpStatus === 'number' ? { lastHttpStatus: httpStatus } : {}),
        updatedAtMs: completedAtMs,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    const partialAttachmentResults =
      capturedCtx?.attachmentFilingResults &&
      capturedCtx.attachmentFilingResults.length > 0
        ? capturedCtx.attachmentFilingResults.slice(0, 50)
        : undefined;
    await recordStage(
      {
        stageKey: 'outcome',
        label: canAutoRetry
          ? 'Queued for automatic retry'
          : capturedCtx?.lastFailedStepLabel
            ? `Failed at ${capturedCtx.lastFailedStepLabel}`
            : classification.label,
        detail: message.slice(0, 240),
        status: canAutoRetry ? 'in_progress' : 'failed',
      },
      false
    );
    const catchDurationMs = Math.max(0, completedAtMs - startedAtMs);
    const catchCompletedCount = Math.max(
      stepsSucceeded,
      actionLogs.filter((l) => l.status === 'succeeded').length
    );
    const catchFailedCount = Math.max(
      1,
      actionLogs.filter((l) => l.status === 'failed').length +
        (partialAttachmentResults?.filter((r) => r.status === 'failed').length ??
          0)
    );
    const catchTimeline = buildReadableExecutionTimeline(
      {
        id: job.executionId,
        uid: job.uid,
        workflowId: job.workflowId,
        workflowName: resolvedWorkflowName,
        queueItemId: job.id,
        triggerType: stored.triggerType || 'manual',
        triggerSource: job.triggerSource,
        triggerFingerprint: job.triggerFingerprint,
        services: resolvedServices,
        status: finalStatus,
        attemptCount: attemptNumber,
        maxAttempts: job.maxAttempts,
        retryable: !canAutoRetry,
        summary: summary.slice(0, 400),
        shortSummary: shortFailureSummary.slice(0, 220),
        errorDetail: message.slice(0, 400),
        failureClassification: classification,
        ...(capturedCtx?.lastFailedStepLabel
          ? { failedStepLabel: capturedCtx.lastFailedStepLabel }
          : {}),
        currentStageLabel,
        stages: stageList,
        tasksProcessed: totalItemsProcessed,
        stepsTotal: stored.stepsTotal ?? 0,
        stepsSucceeded,
        stepsSkipped,
        durationMs: catchDurationMs,
        completedActionCount: catchCompletedCount,
        failedActionCount: catchFailedCount,
        pendingApprovalCount: 0,
        branchDecisions,
        queuedAtMs: job.createdAtMs,
        startedAtMs,
        completedAtMs: canAutoRetry ? undefined : completedAtMs,
        updatedAtMs: completedAtMs,
        attachmentFilingResults: partialAttachmentResults,
        savedDriveFiles: capturedCtx?.savedDriveFiles,
        actionLogs,
      },
      {
        extractedRecords: capturedCtx?.extractedRecords,
        sentMessages: capturedCtx?.sentMessages,
        gmailMessages: capturedCtx?.gmailMessages,
        forceRebuild: true,
      }
    );
    batch.set(
      execRef,
      stripUndefinedDeep({
        status: finalStatus,
        attemptCount: attemptNumber,
        retryable: !canAutoRetry,
        ...(autoPauseOnCatch ? { workflowPausedOnFailure: true } : {}),
        summary: summary.slice(0, 400),
        shortSummary: shortFailureSummary.slice(0, 220),
        errorDetail: message.slice(0, 400),
        failureClassification: classification,
        durationMs: catchDurationMs,
        completedActionCount: catchCompletedCount,
        failedActionCount: catchFailedCount,
        pendingApprovalCount: 0,
        timeline: catchTimeline,
        ...(typeof nextRetryAtMs === 'number'
          ? { nextRetryAtMs }
          : { nextRetryAtMs: FieldValue.delete() }),
        ...(capturedCtx?.lastFailedStepLabel
          ? { failedStepLabel: capturedCtx.lastFailedStepLabel.slice(0, 120) }
          : {}),
        currentStageLabel,
        stages: stageList,
        ...(partialAttachmentResults
          ? { attachmentFilingResults: partialAttachmentResults }
          : {}),
        ...(capturedCtx
          ? { checkpoint: buildSanitizedCheckpoint(capturedCtx), hasCheckpoint: true }
          : {}),
        updatedAtMs: completedAtMs,
        ...(canAutoRetry ? {} : { completedAtMs }),
        updatedAt: FieldValue.serverTimestamp(),
      }),
      { merge: true }
    );

    if (!canAutoRetry) {
      batch.set(
        db
          .collection('users')
          .doc(job.uid)
          .collection('activity')
          .doc(job.executionId),
        stripUndefinedDeep({
          uid: job.uid,
          id: job.executionId,
          workflowId: job.workflowId,
          workflowName: resolvedWorkflowName.slice(0, 120),
          services: resolvedServices,
          status: 'failed',
          summary: shortFailureSummary.slice(0, 220),
          tasksProcessed: Math.max(0, Math.min(10000, totalItemsProcessed)),
          errorDetail: message.slice(0, 400),
          executedAt: Timestamp.fromMillis(completedAtMs),
        })
      );
      if (wfSnap?.exists) {
        batch.set(
          workflowRef,
          {
            ...(autoPauseOnCatch ? { status: 'paused' } : {}),
            lastExecutionId: job.executionId,
            lastExecutionAt: Timestamp.fromMillis(completedAtMs),
            lastExecutionStatus: 'failed',
            lastExecutionSummary: shortFailureSummary.slice(0, 220),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    }

    await batch.commit();

    if (autoPauseOnCatch) {
      await mutateUserSchedule({
        uid: job.uid,
        scheduleId: job.scheduleId || job.workflowId,
        action: 'pause',
      }).catch(() => {});
    }

    if (!canAutoRetry && notifyOnFailure) {
      const ntfPayload = buildFailureNotificationPayload({
        workflowName: resolvedWorkflowName,
        classification,
        failedStepLabel: capturedCtx?.lastFailedStepLabel,
        attemptCount: attemptNumber,
        maxAttempts: job.maxAttempts,
        errorDetail: message,
        workflowPaused: autoPauseOnCatch,
      });
      await createFlowPilotNotification({
        uid: job.uid,
        workflowId: job.workflowId,
        workflowName: resolvedWorkflowName,
        executionId: job.executionId,
        kind: autoPauseOnCatch ? 'workflow_paused' : 'workflow_failed',
        ...ntfPayload,
      }).catch(() => {});
    }

    if (
      !canAutoRetry &&
      (job.triggerSource === 'scheduled_trigger' || job.scheduleId)
    ) {
      await recordScheduledRunOutcome({
        uid: job.uid,
        scheduleId: job.scheduleId || job.workflowId,
        executionId: job.executionId,
        status: 'failed',
        summary: shortFailureSummary,
        completedAtMs,
      });
    }

    return {
      uid: job.uid,
      id: job.executionId,
      workflowId: job.workflowId,
      workflowName: resolvedWorkflowName,
      queueItemId: job.id,
      triggerType: stored.triggerType || 'manual',
      triggerSource: job.triggerSource,
      triggerFingerprint: job.triggerFingerprint,
      ...(job.scheduleId ? { scheduleId: job.scheduleId } : {}),
      ...(typeof job.scheduledForMs === 'number'
        ? { scheduledForMs: job.scheduledForMs }
        : {}),
      ...(job.scheduleSlotKey ? { scheduleSlotKey: job.scheduleSlotKey } : {}),
      services: resolvedServices,
      status: finalStatus,
      attemptCount: attemptNumber,
      maxAttempts: job.maxAttempts,
      retryable: !canAutoRetry,
      ...(autoPauseOnCatch ? { workflowPausedOnFailure: true } : {}),
      summary,
      shortSummary: shortFailureSummary,
      durationMs: catchDurationMs,
      completedActionCount: catchCompletedCount,
      failedActionCount: catchFailedCount,
      pendingApprovalCount: 0,
      timeline: catchTimeline,
      errorDetail: message,
      failureClassification: classification,
      ...(typeof nextRetryAtMs === 'number' ? { nextRetryAtMs } : {}),
      ...(capturedCtx?.lastFailedStepLabel
        ? { failedStepLabel: capturedCtx.lastFailedStepLabel }
        : {}),
      currentStageLabel,
      stages: stageList,
      tasksProcessed: totalItemsProcessed,
      stepsTotal: stored.stepsTotal ?? 0,
      stepsSucceeded,
      stepsSkipped,
      branchDecisions,
      ...(partialAttachmentResults
        ? { attachmentFilingResults: partialAttachmentResults }
        : Array.isArray(stored.attachmentFilingResults)
          ? { attachmentFilingResults: stored.attachmentFilingResults }
          : {}),
      queuedAtMs: job.createdAtMs,
      startedAtMs,
      completedAtMs: canAutoRetry ? undefined : completedAtMs,
      updatedAtMs: completedAtMs,
      hasCheckpoint: Boolean(activeCtx || stored.hasCheckpoint),
      actionLogs,
    };
  }
}

/**
 * Safely retries an existing failed or approval-waiting execution by reusing
 * its original executionId so committed step idempotency keys prevent duplicate
 * email drafts, Drive uploads, Calendar events, or Sheets rows.
 */
export async function retryWorkflowExecution(params: {
  uid: string;
  executionId: string;
  resumeWorkflow?: boolean;
}): Promise<WorkflowExecutionRecord> {
  if (
    !params.uid ||
    !params.executionId ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(params.executionId)
  ) {
    throw new BackendEngineError('Invalid execution ID.', {
      status: 400,
      code: 'INVALID_EXECUTION_ID',
    });
  }

  const db = await requireAdminFirestore();
  let execSnap;
  try {
    execSnap = await db
      .collection('users')
      .doc(params.uid)
      .collection('executions')
      .doc(params.executionId)
      .get();
  } catch (err) {
    await wrapFirestoreFailure(err);
  }

  if (!execSnap!.exists) {
    throw new BackendEngineError('Execution record not found.', {
      status: 404,
      code: 'EXECUTION_NOT_FOUND',
    });
  }

  const execData = execSnap!.data() as WorkflowExecutionRecord;
  if (execData.uid !== params.uid) {
    void recordSecurityAuditLog({
      uid: params.uid,
      category: 'access_control',
      action: 'execution_ownership_denied',
      outcome: 'blocked',
      resourceType: 'execution',
      resourceId: params.executionId,
      summary: 'Blocked execution retry because stored owner did not match authenticated user.',
    });
    throw new BackendEngineError('Permission denied.', {
      status: 403,
      code: 'OWNERSHIP_MISMATCH',
    });
  }

  if (execData.status === 'running' || execData.status === 'queued') {
    throw new BackendEngineError(
      'This execution is already queued or running.',
      { status: 409, code: 'ALREADY_IN_PROGRESS' }
    );
  }

  if (execData.status === 'succeeded' || execData.status === 'skipped') {
    throw new BackendEngineError(
      'This execution already finished cleanly and does not need a retry.',
      { status: 409, code: 'ALREADY_COMPLETED' }
    );
  }

  const { workflow, spec } = await loadAndAuthorizeWorkflow(
    params.uid,
    execData.workflowId,
    { allowPaused: params.resumeWorkflow === true }
  );

  const targetScheduleId = execData.scheduleId || workflow.id;
  let resumedScheduleForRetry = false;

  if (workflow.status === 'paused' && params.resumeWorkflow === true) {
    await mutateUserSchedule({
      uid: params.uid,
      scheduleId: targetScheduleId,
      action: 'resume',
    });
    resumedScheduleForRetry = true;
  }

  const nowMs = Date.now();
  const retryQueueId = crypto.randomUUID();
  const configuredMaxAttempts = resolveMaxAttemptsFromSpec(spec.errorHandling);
  const additionalRetries = Math.max(1, configuredMaxAttempts - 1);
  const queueRef = db
    .collection('users')
    .doc(params.uid)
    .collection('executionQueue')
    .doc(retryQueueId);

  try {
    await db.runTransaction(async (tx) => {
      const latestSnap = await tx.get(execSnap!.ref);
      if (!latestSnap.exists) {
        throw new BackendEngineError('Execution record not found.', {
          status: 404,
          code: 'EXECUTION_NOT_FOUND',
        });
      }
      const latestData = latestSnap.data() as WorkflowExecutionRecord;
      if (latestData.uid !== params.uid) {
        throw new BackendEngineError('Permission denied.', {
          status: 403,
          code: 'OWNERSHIP_MISMATCH',
        });
      }
      if (latestData.status === 'running' || latestData.status === 'queued') {
        throw new BackendEngineError(
          'This execution is already queued or running.',
          { status: 409, code: 'ALREADY_IN_PROGRESS' }
        );
      }
      if (
        latestData.status === 'succeeded' ||
        latestData.status === 'skipped'
      ) {
        throw new BackendEngineError(
          'This execution already finished cleanly and does not need a retry.',
          { status: 409, code: 'ALREADY_COMPLETED' }
        );
      }

      const currentAttemptCount = latestData.attemptCount ?? 1;
      const nextMaxAttempts = Math.max(
        configuredMaxAttempts,
        currentAttemptCount + additionalRetries
      );

      const retryJob: ExecutionQueueItem = {
        id: retryQueueId,
        executionId: latestData.id,
        uid: params.uid,
        workflowId: latestData.workflowId,
        triggerSource: 'manual_retry',
        triggerFingerprint: latestData.triggerFingerprint,
        status: 'queued',
        attemptCount: currentAttemptCount,
        maxAttempts: nextMaxAttempts,
        nextAttemptAtMs: nowMs,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };

      tx.set(queueRef, {
        ...stripUndefinedDeep(retryJob),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
      tx.set(
        execSnap!.ref,
        {
          queueItemId: retryQueueId,
          status: 'queued',
          maxAttempts: nextMaxAttempts,
          nextRetryAtMs: FieldValue.delete(),
          summary: `Re-queued for safe idempotent retry (attempt ${
            currentAttemptCount + 1
          }).`,
          updatedAtMs: nowMs,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
  } catch (err) {
    if (resumedScheduleForRetry) {
      await mutateUserSchedule({
        uid: params.uid,
        scheduleId: targetScheduleId,
        action: 'pause',
      }).catch(() => undefined);
    }
    await wrapFirestoreFailure(err);
  }

  const processed = await claimAndProcessQueue({
    uid: params.uid,
    targetQueueId: retryQueueId,
    maxJobs: 1,
  });

  if (processed.executions[0]) {
    return processed.executions[0];
  }

  const updatedSnap = await execSnap!.ref.get();
  return updatedSnap.data() as WorkflowExecutionRecord;
}

export async function listUserExecutionSummaries(params: {
  uid: string;
  limit?: number;
  cursorQueuedAtMs?: number;
  includeSkipped?: boolean;
  includeQueueDepth?: boolean;
}): Promise<ExecutionListPageResult> {
  const db = await requireAdminFirestore();
  const pageSize = Math.max(1, Math.min(50, params.limit ?? 10));
  const includeSkipped = params.includeSkipped === true;
  const includeQueueDepth = params.includeQueueDepth !== false;

  try {
    const execCollection = db
      .collection('users')
      .doc(params.uid)
      .collection('executions');

    const collected: WorkflowExecutionRecord[] = [];
    let skippedCount = 0;
    let scanCursor =
      typeof params.cursorQueuedAtMs === 'number' &&
      Number.isFinite(params.cursorQueuedAtMs)
        ? params.cursorQueuedAtMs
        : undefined;
    let lastScannedQueuedAtMs: number | null = null;
    let exhausted = false;

    const queueDepthPromise = includeQueueDepth
      ? db
          .collection('users')
          .doc(params.uid)
          .collection('executionQueue')
          .where('status', 'in', ['queued', 'processing'])
          .limit(25)
          .get()
      : Promise.resolve(null);

    // Bounded single-field paginated scan (avoids needing composite Firestore indexes)
    const maxScans = 3;
    for (let scan = 0; scan < maxScans; scan += 1) {
      const remainingNeeded = pageSize - collected.length;
      const chunkSize = includeSkipped
        ? remainingNeeded + 1
        : Math.min(60, Math.max(remainingNeeded * 2 + 4, 20));

      let q = execCollection.orderBy('queuedAtMs', 'desc');
      if (scanCursor !== undefined) {
        q = q.startAfter(scanCursor);
      }
      const snap = await q.limit(chunkSize).get();
      if (snap.empty) {
        exhausted = true;
        break;
      }

      for (const docSnap of snap.docs) {
        const raw = docSnap.data() as WorkflowExecutionRecord & {
          checkpoint?: WorkflowExecutionCheckpoint;
        };
        const {
          checkpoint,
          drivePreview,
          driveClassifications,
          driveReport,
          sheetsPreview,
          sheetsSummaryReport,
          sheetsAutomatedReport,
          sheetsStructureAlert,
          sheetsComparison,
          calendarPreview,
          calendarReport,
          attachmentFilingResults,
          savedDriveFiles,
          skippedDuplicates,
          stages,
          branchDecisions,
          actionLogs,
          ...lightweight
        } = raw;

        lastScannedQueuedAtMs = raw.queuedAtMs;

        if (!includeSkipped && raw.status === 'skipped') {
          skippedCount += 1;
          continue;
        }

        if (collected.length < pageSize) {
          const resolvedAlert =
            sheetsStructureAlert ?? checkpoint?.sheetsStructureAlert;
          const resolvedAutomatedReport =
            sheetsAutomatedReport ?? checkpoint?.sheetsAutomatedReport;
          const resolvedCalendarPreview =
            calendarPreview ?? checkpoint?.calendarPreview;
          const resolvedCalendarReport =
            calendarReport ?? checkpoint?.calendarReport;
          const resolvedAttachmentResults =
            attachmentFilingResults ?? checkpoint?.attachmentFilingResults;
          const enrichedForSummary: WorkflowExecutionRecord = {
            ...raw,
            savedDriveFiles:
              savedDriveFiles ?? checkpoint?.savedDriveFiles,
            skippedDuplicates:
              skippedDuplicates ?? checkpoint?.skippedDuplicates,
            attachmentFilingResults: resolvedAttachmentResults,
            sheetsAutomatedReport: resolvedAutomatedReport,
            sheetsStructureAlert: resolvedAlert,
            calendarPreview: resolvedCalendarPreview,
            calendarReport: resolvedCalendarReport,
          };
          const effectiveStatus =
            resolveEffectiveExecutionStatus(enrichedForSummary);
          const resolvedTimeline = buildReadableExecutionTimeline(
            {
              ...enrichedForSummary,
              status: effectiveStatus,
            },
            {
              extractedRecords: checkpoint?.extractedRecords,
              spreadsheetTitle: checkpoint?.spreadsheetTitle,
              gmailMessages: checkpoint?.gmailMessages,
            }
          );
          const actionCounts = summarizeExecutionActionCounts(
            { ...enrichedForSummary, status: effectiveStatus },
            resolvedTimeline
          );
          const shortSummary = formatCleanActivitySummary({
            ...enrichedForSummary,
            status: effectiveStatus,
          });
          const duplicateSkippedCount =
            countDuplicateItemsSkipped(enrichedForSummary);
          const keepApprovalPayload = effectiveStatus === 'awaiting_approval';

          collected.push({
            ...lightweight,
            status: effectiveStatus,
            shortSummary,
            duplicateSkippedCount,
            ...(actionCounts.durationMs !== null
              ? { durationMs: actionCounts.durationMs }
              : {}),
            completedActionCount: actionCounts.completedCount,
            failedActionCount: actionCounts.failedCount,
            pendingApprovalCount: actionCounts.pendingApprovalCount,
            timeline: resolvedTimeline,
            hasCheckpoint: Boolean(raw.hasCheckpoint || checkpoint),
            hasDetails: true,
            branchDecisions: [],
            ...(resolvedAlert ? { sheetsStructureAlert: resolvedAlert } : {}),
            ...(keepApprovalPayload && drivePreview ? { drivePreview } : {}),
            ...(keepApprovalPayload && driveClassifications
              ? { driveClassifications }
              : {}),
            ...(keepApprovalPayload && driveReport ? { driveReport } : {}),
            ...(keepApprovalPayload && sheetsPreview ? { sheetsPreview } : {}),
            ...(keepApprovalPayload && sheetsSummaryReport
              ? { sheetsSummaryReport }
              : {}),
            ...(keepApprovalPayload && sheetsComparison
              ? { sheetsComparison }
              : {}),
            ...(keepApprovalPayload && resolvedCalendarPreview
              ? { calendarPreview: resolvedCalendarPreview }
              : {}),
            ...(keepApprovalPayload && resolvedCalendarReport
              ? { calendarReport: resolvedCalendarReport }
              : {}),
            ...(Array.isArray(actionLogs)
              ? { actionLogsCount: actionLogs.length }
              : Array.isArray(stages)
                ? { actionLogsCount: stages.length }
                : {}),
          });
        } else {
          // We already have a full page plus at least one more matching record
          exhausted = false;
          const queueSnap = await queueDepthPromise;
          const nextCursor =
            collected.length > 0
              ? collected[collected.length - 1].queuedAtMs
              : lastScannedQueuedAtMs;
          return {
            executions: collected,
            queueDepth: queueSnap ? queueSnap.size : 0,
            nextCursor,
            hasMore: true,
            skippedCount,
          };
        }

        // Preserve unused destructured variables explicitly for lint hygiene
        void branchDecisions;
        void attachmentFilingResults;
      }

      if (snap.size < chunkSize) {
        exhausted = true;
        break;
      }
      scanCursor = lastScannedQueuedAtMs ?? undefined;
    }

    const queueSnap = await queueDepthPromise;
    const hasMore = !exhausted && lastScannedQueuedAtMs !== null;
    const nextCursor = hasMore ? lastScannedQueuedAtMs : null;

    return {
      executions: collected,
      queueDepth: queueSnap ? queueSnap.size : 0,
      nextCursor,
      hasMore,
      skippedCount,
    };
  } catch (err) {
    await wrapFirestoreFailure(err);
    throw err;
  }
}

export async function getUserExecutionDetail(params: {
  uid: string;
  executionId: string;
}): Promise<WorkflowExecutionRecord> {
  if (
    !params.uid ||
    !params.executionId ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(params.executionId)
  ) {
    throw new BackendEngineError('Invalid execution ID.', {
      status: 400,
      code: 'INVALID_EXECUTION_ID',
    });
  }

  const db = await requireAdminFirestore();
  try {
    const execRef = db
      .collection('users')
      .doc(params.uid)
      .collection('executions')
      .doc(params.executionId);
    const [execSnap, logsSnap] = await Promise.all([
      execRef.get(),
      execRef
        .collection('actionLogs')
        .orderBy('createdAtMs', 'asc')
        .limit(100)
        .get(),
    ]);

    if (!execSnap.exists) {
      throw new BackendEngineError('Execution record not found.', {
        status: 404,
        code: 'EXECUTION_NOT_FOUND',
      });
    }

    const raw = execSnap.data() as WorkflowExecutionRecord & {
      checkpoint?: WorkflowExecutionCheckpoint;
    };
    if (raw.uid !== params.uid) {
      void recordSecurityAuditLog({
        uid: params.uid,
        category: 'access_control',
        action: 'execution_ownership_denied',
        outcome: 'blocked',
        resourceType: 'execution',
        resourceId: params.executionId,
        summary: 'Blocked execution detail inspection because stored owner did not match authenticated user.',
      });
      throw new BackendEngineError('Permission denied.', {
        status: 403,
        code: 'OWNERSHIP_MISMATCH',
      });
    }

    const { checkpoint, ...rest } = raw;
    const actionLogs = logsSnap.docs.map((l) => l.data() as ActionExecutionLog);
    const savedDriveFiles =
      rest.savedDriveFiles ?? checkpoint?.savedDriveFiles;
    const skippedDuplicates =
      rest.skippedDuplicates ?? checkpoint?.skippedDuplicates;
    const sheetsAutomatedReport =
      rest.sheetsAutomatedReport ?? checkpoint?.sheetsAutomatedReport;
    const sheetsStructureAlert =
      rest.sheetsStructureAlert ?? checkpoint?.sheetsStructureAlert;
    const calendarPreview =
      rest.calendarPreview ?? checkpoint?.calendarPreview;
    const calendarReport =
      rest.calendarReport ?? checkpoint?.calendarReport;
    const calendarUserDecisions =
      rest.calendarUserDecisions ?? checkpoint?.calendarUserDecisions;
    const enriched: WorkflowExecutionRecord = {
      ...rest,
      actionLogs,
      ...(savedDriveFiles && savedDriveFiles.length > 0
        ? { savedDriveFiles }
        : {}),
      ...(skippedDuplicates && skippedDuplicates.length > 0
        ? { skippedDuplicates }
        : {}),
      ...(sheetsAutomatedReport ? { sheetsAutomatedReport } : {}),
      ...(sheetsStructureAlert ? { sheetsStructureAlert } : {}),
      ...(calendarPreview ? { calendarPreview } : {}),
      ...(calendarReport ? { calendarReport } : {}),
      ...(calendarUserDecisions ? { calendarUserDecisions } : {}),
    };

    const effectiveStatus = resolveEffectiveExecutionStatus(enriched);
    const resolvedTimeline = buildReadableExecutionTimeline(
      { ...enriched, status: effectiveStatus },
      {
        extractedRecords: checkpoint?.extractedRecords,
        spreadsheetTitle: checkpoint?.spreadsheetTitle,
        gmailMessages: checkpoint?.gmailMessages,
      }
    );
    const actionCounts = summarizeExecutionActionCounts(
      { ...enriched, status: effectiveStatus },
      resolvedTimeline
    );

    return {
      ...enriched,
      status: effectiveStatus,
      shortSummary: formatCleanActivitySummary({
        ...enriched,
        status: effectiveStatus,
      }),
      duplicateSkippedCount: countDuplicateItemsSkipped(enriched),
      ...(actionCounts.durationMs !== null
        ? { durationMs: actionCounts.durationMs }
        : {}),
      completedActionCount: actionCounts.completedCount,
      failedActionCount: actionCounts.failedCount,
      pendingApprovalCount: actionCounts.pendingApprovalCount,
      timeline: resolvedTimeline,
      hasCheckpoint: Boolean(rest.hasCheckpoint || checkpoint),
      hasDetails: true,
      actionLogs,
      actionLogsCount: actionLogs.length,
    };
  } catch (err) {
    await wrapFirestoreFailure(err);
    throw err;
  }
}

export async function listUserExecutionsWithLogs(params: {
  uid: string;
  limit?: number;
}): Promise<{
  executions: WorkflowExecutionRecord[];
  queueDepth: number;
}> {
  const db = await requireAdminFirestore();
  const maxItems = Math.max(1, Math.min(15, params.limit ?? 10));

  try {
    const [execSnap, queueSnap] = await Promise.all([
      db
        .collection('users')
        .doc(params.uid)
        .collection('executions')
        .orderBy('queuedAtMs', 'desc')
        .limit(maxItems)
        .get(),
      db
        .collection('users')
        .doc(params.uid)
        .collection('executionQueue')
        .where('status', 'in', ['queued', 'processing'])
        .limit(25)
        .get(),
    ]);

    let detailedLogQueries = 0;
    const executions: WorkflowExecutionRecord[] = await Promise.all(
      execSnap.docs.map(async (docSnap) => {
        const raw = docSnap.data() as WorkflowExecutionRecord & {
          checkpoint?: unknown;
        };
        const { checkpoint, ...rest } = raw;
        const shouldFetchActionLogs =
          maxItems > 1 && rest.status !== 'skipped' && detailedLogQueries < 5;
        let logs: ActionExecutionLog[] = [];
        if (shouldFetchActionLogs) {
          detailedLogQueries += 1;
          const logsSnap = await docSnap.ref
            .collection('actionLogs')
            .orderBy('createdAtMs', 'asc')
            .limit(15)
            .get();
          logs = logsSnap.docs.map((l) => l.data() as ActionExecutionLog);
        }
        return {
          ...rest,
          shortSummary: formatCleanActivitySummary(raw),
          duplicateSkippedCount: countDuplicateItemsSkipped(raw),
          hasCheckpoint: Boolean(rest.hasCheckpoint || checkpoint),
          hasDetails: true,
          actionLogs: logs,
        };
      })
    );

    return {
      executions,
      queueDepth: queueSnap.size,
    };
  } catch (err) {
    await wrapFirestoreFailure(err);
    throw err;
  }
}
