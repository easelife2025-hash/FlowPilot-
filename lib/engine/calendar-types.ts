export type CalendarActionOperationKind =
  | 'read_events'
  | 'check_availability'
  | 'detect_conflicts'
  | 'suggest_slots'
  | 'create_event'
  | 'update_event'
  | 'cancel_event'
  | 'set_reminders'
  | 'upcoming_brief';

export type CalendarReminderMethod = 'popup' | 'email' | 'both' | 'default';

export type CalendarSendUpdatesMode = 'all' | 'externalOnly' | 'none';

export type CalendarRecurringScope = 'single_instance' | 'series';

export interface CalendarListItemInfo {
  id: string;
  summary: string;
  primary: boolean;
  timeZone: string;
  accessRole?: string;
  backgroundColor?: string;
  accountEmail?: string;
}

export interface CalendarSchedulePreferences {
  calendarId: string;
  calendarName: string;
  calendarAccountEmail?: string;
  timeZone: string;
  workingHoursStart: string;
  workingHoursEnd: string;
  workingDays: number[];
  durationMinutes: number;
  bufferMinutes: number;
  reminderMinutes: number;
  reminderMethod: CalendarReminderMethod;
  useDefaultReminders: boolean;
  sendUpdates: CalendarSendUpdatesMode;
  recurringScope: CalendarRecurringScope;
  lookaheadHours: number;
}

export interface CalendarAttendeeInfo {
  email: string;
  displayName?: string;
  responseStatus?: string;
  self?: boolean;
  organizer?: boolean;
}

export interface CalendarReminderOverride {
  method: 'popup' | 'email';
  minutes: number;
}

export interface CalendarReminderConfig {
  useDefault: boolean;
  overrides: CalendarReminderOverride[];
}

export interface CalendarEventRecord {
  id: string;
  calendarId: string;
  summary: string;
  description?: string;
  location?: string;
  startIso: string;
  endIso: string;
  startMs: number;
  endMs: number;
  isAllDay: boolean;
  status: string;
  transparency?: 'opaque' | 'transparent';
  iCalUID?: string;
  recurringEventId?: string;
  originalStartTimeIso?: string;
  recurrenceRules?: string[];
  isRecurring: boolean;
  attendees: CalendarAttendeeInfo[];
  attendeeCount: number;
  reminders?: CalendarReminderConfig;
  htmlLink?: string;
  hangoutLink?: string;
  localRangeLabel?: string;
}

export interface CalendarBusyBlock {
  calendarId: string;
  startIso: string;
  endIso: string;
  startMs: number;
  endMs: number;
}

export interface CalendarAvailableSlot {
  slotId: string;
  startIso: string;
  endIso: string;
  startMs: number;
  endMs: number;
  localLabel: string;
  dayLabel: string;
  durationMinutes: number;
  score: number;
  reason: string;
  selected?: boolean;
}

export interface CalendarAvailabilityReport {
  timeZone: string;
  windowStartIso: string;
  windowEndIso: string;
  checkedCalendars: string[];
  busyBlocks: CalendarBusyBlock[];
  isProposedSlotAvailable: boolean;
  proposedStartIso?: string;
  proposedEndIso?: string;
  blockingEvents: Array<{
    eventId: string;
    summary: string;
    startIso: string;
    endIso: string;
    localRangeLabel: string;
    reason: string;
  }>;
  outsideWorkingHours: boolean;
  insufficientBuffer: boolean;
  summary: string;
}

export interface CalendarConflictRecord {
  conflictId: string;
  kind: 'overlap' | 'insufficient_buffer' | 'outside_working_hours';
  eventA: {
    id: string;
    summary: string;
    startIso: string;
    endIso: string;
    localRangeLabel: string;
    isRecurring: boolean;
  };
  eventB?: {
    id: string;
    summary: string;
    startIso: string;
    endIso: string;
    localRangeLabel: string;
    isRecurring: boolean;
  };
  overlapStartIso: string;
  overlapEndIso: string;
  overlapMinutes: number;
  bufferMinutesRequired: number;
  gapMinutes: number;
  summary: string;
  isRecurringInvolved: boolean;
}

export type CalendarOperationKind = 'create' | 'update' | 'cancel' | 'set_reminders';

export interface EmailSchedulingRequestDetails {
  messageId: string;
  threadId: string;
  from: string;
  senderEmail: string;
  senderName?: string;
  subject: string;
  snippet?: string;
  isMeetingRequest: boolean;
  requestedTitle?: string;
  requestedDateText?: string;
  rangeStartIso?: string;
  rangeEndIso?: string;
  proposedStartIso?: string;
  requestedDurationMinutes: number;
  durationSource: 'extracted' | 'default_preference';
  senderTimeZoneMention?: string;
  isDateAmbiguous: boolean;
  ambiguityReason?: string;
  clarificationQuestion?: string;
  confidence: 'high' | 'medium' | 'low';
  extractedVia: 'gemini_ai' | 'deterministic_parser';
}

export interface CalendarSchedulingReplyDraft {
  draftId?: string;
  messageId?: string;
  to: string;
  subject: string;
  bodyText: string;
  status: 'draft_saved_in_gmail' | 'ready_for_approval' | 'sent' | 'skipped';
  createdAtMs: number;
  sentAtMs?: number;
  includesSlotsCount: number;
}

export interface CalendarPlannedOperation {
  opId: string;
  kind: CalendarOperationKind;
  calendarId: string;
  calendarName: string;
  timeZone: string;
  targetEventId?: string;
  recurringEventId?: string;
  isRecurring: boolean;
  recurringScope: CalendarRecurringScope;
  originalStartTimeIso?: string;
  targetEventSummary?: string;
  currentStartIso?: string;
  currentEndIso?: string;
  currentLocalRangeLabel?: string;
  proposedTitle: string;
  proposedStartIso?: string;
  proposedEndIso?: string;
  proposedLocalRangeLabel?: string;
  proposedLocation?: string;
  proposedDescription?: string;
  attendees: string[];
  sendUpdates: CalendarSendUpdatesMode;
  reminders: CalendarReminderConfig;
  availabilityChecked: boolean;
  availabilityStatus:
    | 'available'
    | 'conflict_detected'
    | 'outside_working_hours'
    | 'unverified';
  availabilitySummary: string;
  conflictReasons: string[];
  alternativeSlots: CalendarAvailableSlot[];
  reason: string;
  selected: boolean;
  requiresTimeConfirmation?: boolean;
  confirmedSlotId?: string;
  idempotencyKey: string;
}

export interface CalendarPreviewPlan {
  planId: string;
  planHash: string;
  operationKind: CalendarActionOperationKind;
  calendarId: string;
  calendarName: string;
  calendarAccountEmail?: string;
  timeZone: string;
  preferences: CalendarSchedulePreferences;
  upcomingEvents: CalendarEventRecord[];
  availability?: CalendarAvailabilityReport;
  conflicts: CalendarConflictRecord[];
  suggestedSlots: CalendarAvailableSlot[];
  operations: CalendarPlannedOperation[];
  readyOperationCount: number;
  blockedOperationCount: number;
  warnings: string[];
  summary: string;
  emailSchedulingRequest?: EmailSchedulingRequestDetails;
  clarificationNeeded?: boolean;
  clarificationPrompt?: string;
  clarificationWindowOverride?: {
    startIso: string;
    endIso: string;
    label: string;
  };
  replyDraft?: CalendarSchedulingReplyDraft;
  eventConfirmed?: boolean;
  createdAtMs: number;
}

export interface CalendarUserDecision {
  action: 'apply' | 'skip';
  chosenSlotId?: string;
  confirmed?: boolean;
  sendUpdates?: CalendarSendUpdatesMode;
  recurringScope?: CalendarRecurringScope;
}

export interface CalendarAppliedChangeRecord {
  opId: string;
  kind: CalendarOperationKind;
  status: 'applied' | 'skipped' | 'failed';
  calendarId: string;
  calendarName: string;
  timeZone: string;
  eventId?: string;
  title: string;
  startIso?: string;
  endIso?: string;
  localRangeLabel?: string;
  attendeesNotified: number;
  sendUpdates: CalendarSendUpdatesMode;
  recurringScope?: CalendarRecurringScope;
  isRecurring: boolean;
  reminderSummary?: string;
  htmlLink?: string;
  deduplicated?: boolean;
  error?: string;
}

export interface CalendarReportSummary {
  calendarId: string;
  calendarName: string;
  calendarAccountEmail?: string;
  timeZone: string;
  operationKind: CalendarActionOperationKind;
  eventsReadCount: number;
  upcomingMeetingsCount: number;
  conflictCount: number;
  suggestedSlotCount: number;
  createdCount: number;
  updatedCount: number;
  cancelledCount: number;
  reminderUpdatedCount: number;
  skippedCount: number;
  failedCount: number;
  attendeesNotifiedCount: number;
  availabilityChecked: boolean;
  summary: string;
  appliedChanges: CalendarAppliedChangeRecord[];
  upcomingEvents: CalendarEventRecord[];
  conflicts: CalendarConflictRecord[];
  suggestedSlots: CalendarAvailableSlot[];
  availability?: CalendarAvailabilityReport;
  emailSchedulingRequest?: EmailSchedulingRequestDetails;
  clarificationNeeded?: boolean;
  clarificationPrompt?: string;
  replyDraft?: CalendarSchedulingReplyDraft;
  eventConfirmed?: boolean;
  generatedAtMs: number;
}

export interface CalendarAuditLogEntry {
  id: string;
  uid: string;
  workflowId: string;
  workflowName: string;
  executionId: string;
  opId: string;
  idempotencyKey?: string;
  kind: CalendarOperationKind;
  status: 'applied' | 'skipped' | 'failed';
  calendarId: string;
  calendarName: string;
  timeZone: string;
  eventId?: string;
  title: string;
  startIso?: string;
  endIso?: string;
  localRangeLabel?: string;
  isRecurring: boolean;
  recurringScope?: CalendarRecurringScope;
  sendUpdates: CalendarSendUpdatesMode;
  attendeesCount: number;
  reminderSummary?: string;
  htmlLink?: string;
  error?: string;
  createdAtMs: number;
}
