import type { GoogleServiceId } from '@/lib/integrations/google/catalog';
import type { StructuredWorkflowSpec } from '@/lib/automations/planner-types';
import type { SensitiveApprovalCategory } from '@/lib/automations/workflow-review';
import type {
  ActionExecutionLog,
  ActionExecutionStatus,
  CalendarActionOperationKind,
  CalendarAppliedChangeRecord,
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
  CalendarReportSummary,
  CalendarSchedulePreferences,
  CalendarSchedulingReplyDraft,
  CalendarSendUpdatesMode,
  CalendarUserDecision,
  ConditionalBranchDecision,
  DriveDocumentClassification,
  DriveDuplicateGroup,
  DriveFileCategory,
  DriveFilenameSuggestion,
  DriveOldFileCandidate,
  DriveOrganizationRule,
  DrivePlannedOperation,
  DriveReportSummary,
  DriveUserClarificationDecision,
  EmailSchedulingRequestDetails,
  EngineExecutionStatus,
  ExecutionListPageResult,
  ExecutionStageEvent,
  ExecutionTimelineEntry,
  FlowPilotNotificationRecord,
  GmailDriveAttachmentResult,
  SheetsAutomatedReport,
  SheetsComparisonResult,
  SheetsPreviewPlan,
  SheetsStructureChangeAlert,
  SheetsSummaryReport,
  TimelineStepStatus,
  TriggerSource,
  WorkflowExecutionRecord,
} from '@/lib/engine/types';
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
  ActionExecutionLog,
  ActionExecutionStatus,
  CalendarActionOperationKind,
  CalendarAppliedChangeRecord,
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
  CalendarReportSummary,
  CalendarSchedulePreferences,
  CalendarSchedulingReplyDraft,
  CalendarSendUpdatesMode,
  CalendarUserDecision,
  ConditionalBranchDecision,
  DriveDocumentClassification,
  DriveDuplicateGroup,
  DriveFileCategory,
  DriveFilenameSuggestion,
  DriveOldFileCandidate,
  DriveOrganizationRule,
  DrivePlannedOperation,
  DriveReportSummary,
  DriveUserClarificationDecision,
  EmailSchedulingRequestDetails,
  EngineExecutionStatus,
  ExecutionListPageResult,
  ExecutionStageEvent,
  ExecutionTimelineEntry,
  FlowPilotNotificationRecord,
  GmailDriveAttachmentResult,
  SheetsAutomatedReport,
  SheetsComparisonResult,
  SheetsPreviewPlan,
  SheetsStructureChangeAlert,
  SheetsSummaryReport,
  TimelineStepStatus,
  TriggerSource,
  WorkflowExecutionRecord,
  ConditionalBranchOutcome,
};

export type QueueJobStatus = 'queued' | 'processing' | 'completed' | 'failed';

export interface ExecutionQueueItem {
  id: string;
  executionId: string;
  uid: string;
  workflowId: string;
  triggerSource: TriggerSource;
  triggerFingerprint: string;
  scheduleId?: string;
  scheduledForMs?: number;
  scheduleSlotKey?: string;
  forceReprocess?: boolean;
  status: QueueJobStatus;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAtMs: number;
  leaseExpiresAtMs?: number;
  lockedByWorkerId?: string;
  lastError?: string;
  lastErrorCode?: string;
  lastHttpStatus?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AuthoritativeWorkflowRecord {
  uid: string;
  id: string;
  name: string;
  instruction: string;
  services: GoogleServiceId[];
  status: 'draft' | 'active' | 'paused';
  triggerType?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  scheduleLabel?: string;
  workflowPlan?: StructuredWorkflowSpec;
  approvedSensitiveCategories: SensitiveApprovalCategory[];
  lastExecutionAtMs?: number;
  lastExecutionStatus?: string;
  lastTriggerCheckedAtMs?: number;
}

export interface FetchedGmailAttachment {
  attachmentId: string;
  filename: string;
  mimeType: string;
  size: number;
  base64UrlData?: string;
  sha256?: string;
}

export interface FetchedGmailItem {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  replyTo?: string;
  to?: string;
  dateHeader: string;
  messageIdHeader?: string;
  referencesHeader?: string;
  labelIds: string[];
  isImportant: boolean;
  isUnread: boolean;
  internalDateMs: number;
  snippet: string;
  bodyText: string;
  attachments: FetchedGmailAttachment[];
}

export interface FollowupCandidateRecord {
  threadId: string;
  messageId: string;
  subject: string;
  from: string;
  ageHours: number;
  snippet: string;
}

export interface FetchedDriveItem {
  id: string;
  name: string;
  mimeType: string;
  category?: DriveFileCategory;
  size?: string;
  sizeBytes?: number;
  md5Checksum?: string;
  sha256Checksum?: string;
  parents?: string[];
  driveId?: string;
  shared?: boolean;
  ownedByMe?: boolean;
  ownerEmails?: string[];
  capabilities?: {
    canEdit?: boolean;
    canRename?: boolean;
    canMoveItemWithinDrive?: boolean;
    canMoveItemOutOfDrive?: boolean;
    canTrash?: boolean;
  };
  createdTime?: string;
  modifiedTime?: string;
  viewedByMeTime?: string;
  webViewLink?: string;
  shortcutDetails?: {
    targetId?: string;
    targetMimeType?: string;
  };
  contentPreview?: string;
  contentReadable?: boolean;
  contentReadNote?: string;
}

export type FetchedCalendarItem = CalendarEventRecord;

export interface FetchedSheetsContext {
  spreadsheetId?: string;
  spreadsheetName?: string;
  sheetTab?: string;
  webViewLink?: string;
  rows: string[][];
}

export interface SavedDriveFileRecord {
  messageId: string;
  fileId: string;
  fileName: string;
  folderName: string;
  webViewLink?: string;
  sha256?: string;
}

export interface SkippedDuplicateInvoiceRecord {
  messageId: string;
  vendor: string;
  invoiceNumber: string;
  dedupeKey: string;
  reason: string;
}

export interface WorkflowExecutionCheckpoint {
  triggerCompleted: boolean;
  triggerMatchedCount: number;
  gmailMessages: FetchedGmailItem[];
  followupCandidates: FollowupCandidateRecord[];
  driveTriggerScanned?: boolean;
  driveFiles?: FetchedDriveItem[];
  driveClassifications?: DriveDocumentClassification[];
  driveUserDecisions?: Record<string, DriveUserClarificationDecision>;
  driveSuggestions?: DriveFilenameSuggestion[];
  driveDuplicateGroups?: DriveDuplicateGroup[];
  driveOldFiles?: DriveOldFileCandidate[];
  drivePlannedOperations?: DrivePlannedOperation[];
  driveReport?: DriveReportSummary;
  extractedRecords: Record<string, string>[];
  savedDriveFiles: SavedDriveFileRecord[];
  attachmentFilingResults?: GmailDriveAttachmentResult[];
  skippedDuplicates: SkippedDuplicateInvoiceRecord[];
  sheetsUpdatedRows: number;
  spreadsheetTitle?: string;
  sheetsPreview?: SheetsPreviewPlan;
  sheetsSummaryReport?: SheetsSummaryReport;
  sheetsAutomatedReport?: SheetsAutomatedReport;
  sheetsStructureAlert?: SheetsStructureChangeAlert;
  sheetsComparison?: SheetsComparisonResult;
  sheetsUserDecisions?: Record<string, 'apply' | 'skip'>;
  calendarEvents?: CalendarEventRecord[];
  calendarPreview?: CalendarPreviewPlan;
  calendarReport?: CalendarReportSummary;
  calendarUserDecisions?: Record<string, CalendarUserDecision>;
  summaryNotes: string[];
  lastFailedStepLabel?: string;
  extractionFailed?: boolean;
  extractionFailureReason?: string;
  updatedAtMs: number;
}

export interface WorkflowExecutionContext {
  executionId: string;
  uid: string;
  workflowId: string;
  workflowName: string;
  spec: StructuredWorkflowSpec;
  approvedSensitiveCategories: Set<SensitiveApprovalCategory>;
  approvedTaskActionKeys: Set<string>;
  accountEmails: Partial<Record<GoogleServiceId, string>>;
  senderDisplayName?: string;
  triggerSource: TriggerSource;
  attemptNumber?: number;
  forceReprocess?: boolean;
  triggerMatchedCount: number;
  gmailMessages: FetchedGmailItem[];
  followupCandidates: FollowupCandidateRecord[];
  sentMessages: { id: string; to: string; subject: string; attachments?: string[] }[];
  driveTriggerScanned?: boolean;
  driveFiles: FetchedDriveItem[];
  driveSharedDrivesCount: number;
  driveClassifications: DriveDocumentClassification[];
  driveUserDecisions: Record<string, DriveUserClarificationDecision>;
  driveSuggestions: DriveFilenameSuggestion[];
  driveDuplicateGroups: DriveDuplicateGroup[];
  driveOldFiles: DriveOldFileCandidate[];
  drivePlannedOperations: DrivePlannedOperation[];
  driveReport: DriveReportSummary;
  calendarEvents: CalendarEventRecord[];
  calendarPreview?: CalendarPreviewPlan;
  calendarReport?: CalendarReportSummary;
  calendarUserDecisions?: Record<string, CalendarUserDecision>;
  sheetsData: FetchedSheetsContext;
  extractedRecords: Record<string, string>[];
  savedDriveFiles: SavedDriveFileRecord[];
  attachmentFilingResults?: GmailDriveAttachmentResult[];
  skippedDuplicates: SkippedDuplicateInvoiceRecord[];
  sheetsUpdatedRows: number;
  sheetsPreview?: SheetsPreviewPlan;
  sheetsSummaryReport?: SheetsSummaryReport;
  sheetsAutomatedReport?: SheetsAutomatedReport;
  sheetsStructureAlert?: SheetsStructureChangeAlert;
  pauseWorkflowOnStructureChange?: boolean;
  sheetsComparison?: SheetsComparisonResult;
  sheetsUserDecisions?: Record<string, 'apply' | 'skip'>;
  hadCheckpointRestore?: boolean;
  lastFailedStepLabel?: string;
  classifications: {
    messageId: string;
    subject: string;
    category: string;
    priority: string;
    isImportant?: boolean;
    reason?: string;
  }[];
  detectedDuplicates: { source: string; names: string[] }[];
  detectedConflicts: { eventA: string; eventB: string; overlapWindow: string }[];
  pendingApprovalTasksCreated: {
    id: string;
    actionType: string;
    actionLabel: string;
    serviceId: GoogleServiceId;
    category: SensitiveApprovalCategory;
    summary: string;
    targetResource: string;
  }[];
  gmailScanAttempted?: boolean;
  gmailScanConfigSignature?: string;
  gmailScanStats?: {
    queryReturnedCount: number;
    skippedAlreadyRepliedCount: number;
    skippedAlreadyProcessedCount?: number;
    skippedSelfOrOutboundCount: number;
    skippedCriteriaCount: number;
    matchedCount: number;
    activeFilterNotes: string[];
  };
  summaryNotes: string[];
  extractionFailed?: boolean;
  extractionFailureReason?: string;
  stoppedByConditionReason?: string;
  pausedByConditionReason?: string;
  pausedOnPermanentFailure?: boolean;
  onProgress?: (
    event: Omit<ExecutionStageEvent, 'timestampMs'> & { timestampMs?: number }
  ) => Promise<void> | void;
}
