import type { GoogleServiceId } from '@/lib/integrations/google/catalog';
import type {
  DriveDocumentClassification,
  DriveDuplicateGroup,
  DriveFileCategory,
  DriveFilenameSuggestion,
  DriveOldFileCandidate,
  DriveOrganizationRule,
  DrivePlannedOperation,
  DriveReportSummary,
  DriveUserClarificationDecision,
  GmailDriveAttachmentResult,
} from '@/lib/engine/drive-types';
import type {
  SheetCellMatrix,
  SheetProtectedRangeInfo,
  SheetsAppendRowPreview,
  SheetsApplyResult,
  SheetsAuditLogEntry,
  SheetsAutomatedReport,
  SheetsCalculatedMetric,
  SheetsColumnRoleMapping,
  SheetsColumnStat,
  SheetsComparisonResult,
  SheetsDataValidationReport,
  SheetsDateTargetFormat,
  SheetsDuplicateGroup,
  SheetsDuplicateReport,
  SheetsMissingCell,
  SheetsMissingColumnSummary,
  SheetsMissingValueReport,
  SheetsNumberTargetFormat,
  SheetsOperationType,
  SheetsPlannedCellChange,
  SheetsPreviewPlan,
  SheetsReportDestinationType,
  SheetsReportingPeriodMode,
  SheetsSavedDestinationResult,
  SheetsStructureBaseline,
  SheetsStructureChangeAlert,
  SheetsSummaryReport,
  SheetsUnusualChange,
  SpreadsheetListItem,
  SpreadsheetMetadataInfo,
  WorksheetTabMetadata,
} from '@/lib/engine/sheets-types';
import type {
  CalendarActionOperationKind,
  CalendarAppliedChangeRecord,
  CalendarAttendeeInfo,
  CalendarAuditLogEntry,
  CalendarAvailabilityReport,
  CalendarAvailableSlot,
  CalendarBusyBlock,
  CalendarConflictRecord,
  CalendarEventRecord,
  CalendarListItemInfo,
  CalendarOperationKind,
  CalendarPlannedOperation,
  CalendarPreviewPlan,
  CalendarRecurringScope,
  CalendarReminderConfig,
  CalendarReminderMethod,
  CalendarReminderOverride,
  CalendarReportSummary,
  CalendarSchedulePreferences,
  CalendarSchedulingReplyDraft,
  CalendarSendUpdatesMode,
  CalendarUserDecision,
  EmailSchedulingRequestDetails,
} from '@/lib/engine/calendar-types';
import type {
  CustomIntervalUnit,
  CustomScheduleKind,
  ExecutionScheduleConfig,
  ScheduleLifecycleStatus,
  SchedulerAvailabilityState,
  SchedulerInfrastructureStatus,
  WorkflowScheduleRecord,
} from '@/lib/engine/schedule-types';
import type { ConditionalBranchOutcome } from '@/lib/engine/condition-types';

export type {
  CustomIntervalUnit,
  CustomScheduleKind,
  ExecutionScheduleConfig,
  ScheduleLifecycleStatus,
  SchedulerAvailabilityState,
  SchedulerInfrastructureStatus,
  WorkflowScheduleRecord,
  CalendarActionOperationKind,
  CalendarAppliedChangeRecord,
  CalendarAttendeeInfo,
  CalendarAuditLogEntry,
  CalendarAvailabilityReport,
  CalendarAvailableSlot,
  CalendarBusyBlock,
  CalendarConflictRecord,
  CalendarEventRecord,
  CalendarListItemInfo,
  CalendarOperationKind,
  CalendarPlannedOperation,
  CalendarPreviewPlan,
  CalendarRecurringScope,
  CalendarReminderConfig,
  CalendarReminderMethod,
  CalendarReminderOverride,
  CalendarReportSummary,
  CalendarSchedulePreferences,
  CalendarSchedulingReplyDraft,
  CalendarSendUpdatesMode,
  CalendarUserDecision,
  EmailSchedulingRequestDetails,
  DriveDocumentClassification,
  DriveDuplicateGroup,
  DriveFileCategory,
  DriveFilenameSuggestion,
  DriveOldFileCandidate,
  DriveOrganizationRule,
  DrivePlannedOperation,
  DriveReportSummary,
  DriveUserClarificationDecision,
  GmailDriveAttachmentResult,
  SheetCellMatrix,
  SheetProtectedRangeInfo,
  SheetsAppendRowPreview,
  SheetsApplyResult,
  SheetsAuditLogEntry,
  SheetsAutomatedReport,
  SheetsCalculatedMetric,
  SheetsColumnRoleMapping,
  SheetsColumnStat,
  SheetsComparisonResult,
  SheetsDataValidationReport,
  SheetsDateTargetFormat,
  SheetsDuplicateGroup,
  SheetsDuplicateReport,
  SheetsMissingCell,
  SheetsMissingColumnSummary,
  SheetsMissingValueReport,
  SheetsNumberTargetFormat,
  SheetsOperationType,
  SheetsPlannedCellChange,
  SheetsPreviewPlan,
  SheetsReportDestinationType,
  SheetsReportingPeriodMode,
  SheetsSavedDestinationResult,
  SheetsStructureBaseline,
  SheetsStructureChangeAlert,
  SheetsSummaryReport,
  SheetsUnusualChange,
  SpreadsheetListItem,
  SpreadsheetMetadataInfo,
  WorksheetTabMetadata,
  ConditionalBranchOutcome,
};

export type BackendServiceId =
  | 'firestore_admin'
  | 'oauth_client'
  | 'encryption_key'
  | 'worker_auth';

export type BackendServiceStatus = 'configured' | 'permission_denied' | 'missing';

export interface BackendServiceDiagnostic {
  id: BackendServiceId;
  name: string;
  status: BackendServiceStatus;
  summary: string;
  remediation?: string;
}

export interface GmailSyncDiagnostic {
  mode: 'push_active' | 'polling_fallback';
  pubsubConfigured: boolean;
  watchActive: boolean;
  watchExpirationMs?: number;
  lastHistoryId?: string;
  lastSyncedAtMs?: number;
  lastError?: string;
  summary: string;
}

export interface BackendEngineDiagnostics {
  checkedAtMs: number;
  interactiveExecutionReady: boolean;
  autonomousWorkerReady: boolean;
  services: BackendServiceDiagnostic[];
  gmailSync?: GmailSyncDiagnostic;
  schedulerStatus?: SchedulerInfrastructureStatus;
}

export type EngineExecutionStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'succeeded'
  | 'failed'
  | 'skipped';

export type ActionExecutionStatus =
  | 'succeeded'
  | 'skipped_condition'
  | 'skipped_duplicate'
  | 'awaiting_approval'
  | 'failed';

export type TriggerSource =
  | 'manual_run'
  | 'scheduled_trigger'
  | 'event_trigger_scan'
  | 'gmail_push_notification'
  | 'manual_retry';

export interface ConditionalBranchDecision {
  stepNumber: number;
  actionType: string;
  shouldExecute: boolean;
  reason: string;
  ruleId?: string;
  ruleName?: string;
  branchTaken?: ConditionalBranchOutcome;
  stopWorkflow?: boolean;
  pauseWorkflow?: boolean;
  requiresApproval?: boolean;
  matchedClauses?: string[];
}

export interface ActionExecutionLog {
  id: string;
  executionId: string;
  uid: string;
  workflowId: string;
  stepNumber: number;
  actionType: string;
  actionLabel: string;
  serviceId: GoogleServiceId;
  status: ActionExecutionStatus;
  idempotencyKey: string;
  detail: string;
  itemsProcessed: number;
  attemptNumber: number;
  durationMs: number;
  createdAtMs: number;
  error?: string;
}

export interface ExecutionStageEvent {
  stageKey: string;
  label: string;
  detail?: string;
  status: 'in_progress' | 'completed' | 'failed' | 'skipped';
  timestampMs: number;
}

export interface SavedDriveFileSummary {
  messageId: string;
  fileId: string;
  fileName: string;
  folderName: string;
  webViewLink?: string;
}

export interface SkippedDuplicateSummary {
  messageId: string;
  vendor: string;
  invoiceNumber: string;
  dedupeKey: string;
  reason: string;
}

export type FailureCategory =
  | 'google_api_error'
  | 'expired_authorization'
  | 'permission_denied'
  | 'network_failure'
  | 'invalid_data'
  | 'missing_file'
  | 'sheets_structure_changed'
  | 'duplicate_execution';

export interface FailureClassificationInfo {
  category: FailureCategory;
  label: string;
  explanation: string;
  remediation: string;
  autoRetryEligible: boolean;
  isPermanent: boolean;
  shouldAutoPause?: boolean;
  httpStatus?: number;
  serviceId?: GoogleServiceId;
}

export type TimelineStepStatus =
  | 'completed'
  | 'failed'
  | 'awaiting_approval'
  | 'running'
  | 'skipped';

export interface ExecutionTimelineEntry {
  id: string;
  stepNumber?: number;
  serviceId?: GoogleServiceId;
  status: TimelineStepStatus;
  title: string;
  detail?: string;
  timestampMs?: number;
  durationMs?: number;
}

export interface WorkflowExecutionRecord {
  id: string;
  uid: string;
  workflowId: string;
  workflowName: string;
  queueItemId: string;
  triggerType: string;
  triggerSource: TriggerSource;
  triggerFingerprint: string;
  scheduleId?: string;
  scheduledForMs?: number;
  scheduleSlotKey?: string;
  services: GoogleServiceId[];
  status: EngineExecutionStatus;
  attemptCount: number;
  maxAttempts: number;
  retryable: boolean;
  workflowPausedOnFailure?: boolean;
  summary: string;
  shortSummary?: string;
  errorDetail?: string;
  failureClassification?: FailureClassificationInfo;
  nextRetryAtMs?: number;
  tasksProcessed: number;
  stepsTotal: number;
  stepsSucceeded: number;
  stepsSkipped: number;
  duplicateSkippedCount?: number;
  durationMs?: number;
  completedActionCount?: number;
  failedActionCount?: number;
  pendingApprovalCount?: number;
  timeline?: ExecutionTimelineEntry[];
  branchDecisions: ConditionalBranchDecision[];
  queuedAtMs: number;
  startedAtMs?: number;
  completedAtMs?: number;
  updatedAtMs: number;
  hasCheckpoint?: boolean;
  hasDetails?: boolean;
  currentStageLabel?: string;
  failedStepLabel?: string;
  stages?: ExecutionStageEvent[];
  drivePreview?: DrivePlannedOperation[];
  driveClassifications?: DriveDocumentClassification[];
  driveUserDecisions?: Record<string, DriveUserClarificationDecision>;
  driveReport?: DriveReportSummary;
  sheetsPreview?: SheetsPreviewPlan;
  sheetsSummaryReport?: SheetsSummaryReport;
  sheetsAutomatedReport?: SheetsAutomatedReport;
  sheetsStructureAlert?: SheetsStructureChangeAlert;
  sheetsComparison?: SheetsComparisonResult;
  sheetsUserDecisions?: Record<string, 'apply' | 'skip'>;
  calendarPreview?: CalendarPreviewPlan;
  calendarReport?: CalendarReportSummary;
  calendarUserDecisions?: Record<string, CalendarUserDecision>;
  attachmentFilingResults?: GmailDriveAttachmentResult[];
  savedDriveFiles?: SavedDriveFileSummary[];
  skippedDuplicates?: SkippedDuplicateSummary[];
  actionLogs?: ActionExecutionLog[];
  actionLogsCount?: number;
}

export interface ExecutionListPageResult {
  executions: WorkflowExecutionRecord[];
  queueDepth: number;
  nextCursor: number | null;
  hasMore: boolean;
  skippedCount?: number;
}

export interface FlowPilotNotificationRecord {
  id: string;
  uid: string;
  workflowId: string;
  workflowName: string;
  executionId?: string;
  kind:
    | 'sheets_report_ready'
    | 'sheets_structure_changed'
    | 'workflow_paused'
    | 'workflow_failed'
    | 'calendar_changes_applied'
    | 'calendar_approval_needed'
    | 'workflow_notice';
  title: string;
  message: string;
  read: boolean;
  createdAtMs: number;
  destinationSummary?: string;
}

