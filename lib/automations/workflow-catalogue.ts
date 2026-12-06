import type { GoogleServiceId } from '@/lib/integrations/google/catalog';

export const ALLOWED_TRIGGER_IDS = [
  'gmail_message_received',
  'gmail_attachment_received',
  'gmail_thread_unanswered',
  'drive_file_added',
  'sheets_row_added_or_updated',
  'calendar_event_upcoming',
  'calendar_schedule_check',
  'scheduled_interval',
] as const;

export type AllowedTriggerId = (typeof ALLOWED_TRIGGER_IDS)[number];

export const ALLOWED_ACTION_IDS = [
  'gmail_search_messages',
  'gmail_classify_and_label',
  'gmail_extract_fields',
  'gmail_detect_followups',
  'gmail_create_draft',
  'gmail_send_email',
  'drive_save_attachment',
  'drive_organize_or_rename_file',
  'drive_detect_duplicates',
  'sheets_append_row',
  'sheets_clean_or_deduplicate',
  'sheets_generate_summary_report',
  'calendar_detect_conflicts',
  'calendar_create_event_proposal',
  'calendar_send_reminder_summary',
] as const;

export type AllowedActionId = (typeof ALLOWED_ACTION_IDS)[number];

export const SCHEDULE_MODES = [
  'event_driven',
  'hourly',
  'daily',
  'weekdays',
  'weekly',
] as const;

export type ScheduleMode = (typeof SCHEDULE_MODES)[number];

export const RISK_LEVELS = ['low', 'medium', 'high'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export interface TriggerCatalogueEntry {
  id: AllowedTriggerId;
  serviceId: GoogleServiceId | 'schedule';
  label: string;
  description: string;
  allowedConfigKeys: readonly string[];
}

export interface ActionCatalogueEntry {
  id: AllowedActionId;
  serviceId: GoogleServiceId;
  label: string;
  description: string;
  accessMode: 'read' | 'write';
  requiresHumanReview: boolean;
  baseRisk: RiskLevel;
  allowedConfigKeys: readonly string[];
}

export const ALLOWED_TRIGGER_CATALOGUE: readonly TriggerCatalogueEntry[] = [
  {
    id: 'gmail_message_received',
    serviceId: 'gmail',
    label: 'Incoming Gmail message',
    description:
      'Triggers when a new email matches sender, subject, keywords, attachment type, or invoice filters.',
    allowedConfigKeys: [
      'senderFilter',
      'subjectFilter',
      'subjectKeywords',
      'keywords',
      'attachmentTypes',
      'fileExtensions',
      'invoiceOnly',
      'importantOnly',
      'labelFilter',
      'categoryFilter',
      'includeUnreadOnly',
      'allMatching',
      'maxMessages',
    ],
  },
  {
    id: 'gmail_attachment_received',
    serviceId: 'gmail',
    label: 'Incoming Gmail attachment',
    description:
      'Triggers when an email arrives containing matching file attachments (e.g., PDF, CSV, invoices).',
    allowedConfigKeys: [
      'senderFilter',
      'subjectFilter',
      'subjectKeywords',
      'keywords',
      'attachmentTypes',
      'fileExtensions',
      'fileTypes',
      'invoiceOnly',
      'importantOnly',
      'categoryFilter',
      'includeUnreadOnly',
      'allMatching',
      'minAttachmentCount',
      'maxMessages',
    ],
  },
  {
    id: 'gmail_thread_unanswered',
    serviceId: 'gmail',
    label: 'Unanswered Gmail thread',
    description:
      'Triggers on a scheduled scan when an email thread has waited without a reply past an age threshold.',
    allowedConfigKeys: [
      'waitHours',
      'senderScope',
      'senderFilter',
      'subjectFilter',
      'keywords',
      'labelFilter',
      'maxMessages',
    ],
  },
  {
    id: 'drive_file_added',
    serviceId: 'drive',
    label: 'New or updated Drive file',
    description:
      'Triggers when a file is added to or detected in a selected Google Drive folder.',
    allowedConfigKeys: ['folderName', 'fileTypes', 'filenamePattern'],
  },
  {
    id: 'sheets_row_added_or_updated',
    serviceId: 'sheets',
    label: 'Google Sheets rows updated',
    description:
      'Triggers when rows are checked or modified in a selected Google Spreadsheet.',
    allowedConfigKeys: ['spreadsheetName', 'sheetTab', 'range'],
  },
  {
    id: 'calendar_event_upcoming',
    serviceId: 'calendar',
    label: 'Upcoming Calendar event',
    description:
      'Triggers ahead of scheduled events within a lookahead window.',
    allowedConfigKeys: ['calendarName', 'lookaheadHours', 'includeAllDay'],
  },
  {
    id: 'calendar_schedule_check',
    serviceId: 'calendar',
    label: 'Scheduled Calendar scan',
    description:
      'Scans upcoming calendar events on a schedule for overlaps, free blocks, or follow-ups.',
    allowedConfigKeys: ['calendarName', 'windowHours', 'checkConflicts'],
  },
  {
    id: 'scheduled_interval',
    serviceId: 'schedule',
    label: 'Recurring time schedule',
    description:
      'Runs at a defined recurring time (hourly, daily, weekdays, or weekly).',
    allowedConfigKeys: ['cadence', 'timeOfDay', 'timezoneHint'],
  },
];

export const ALLOWED_ACTION_CATALOGUE: readonly ActionCatalogueEntry[] = [
  {
    id: 'gmail_search_messages',
    serviceId: 'gmail',
    label: 'Search Gmail messages by criteria',
    description:
      'Searches Gmail using sender, subject, keywords, attachment types, importance, or invoice filters with pagination.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'senderFilter',
      'subjectFilter',
      'keywords',
      'attachmentTypes',
      'invoiceOnly',
      'importantOnly',
      'labelFilter',
      'categoryFilter',
      'includeUnreadOnly',
      'allMatching',
      'maxMessages',
    ],
  },
  {
    id: 'gmail_classify_and_label',
    serviceId: 'gmail',
    label: 'Classify & identify important Gmail messages',
    description:
      'Identifies important emails and categorizes matching messages by priority, topic, or required action without destructive mailbox edits.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'categories',
      'priorityCriteria',
      'summaryFormat',
      'importantOnly',
      'maxMessages',
    ],
  },
  {
    id: 'gmail_extract_fields',
    serviceId: 'gmail',
    label: 'Extract structured details from email or PDF',
    description:
      'Extracts and validates invoice number, vendor, date, due date, currency, and total amount from PDF attachments and email bodies.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'fieldsToExtract',
      'requiredFields',
      'sourcePart',
      'currencyFormat',
      'invoiceOnly',
      'detectPdfAttachments',
      'requireApprovalWhenUnclear',
      'skipDuplicates',
    ],
  },
  {
    id: 'gmail_detect_followups',
    serviceId: 'gmail',
    label: 'Identify emails requiring follow-up',
    description:
      'Scans inbox threads to detect conversations waiting for a reply past your wait threshold.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: ['waitHours', 'senderScope', 'labelFilter', 'maxMessages'],
  },
  {
    id: 'gmail_create_draft',
    serviceId: 'gmail',
    label: 'Prepare Gmail reply draft',
    description:
      'Creates a contextual reply draft in Gmail Drafts for user review. Never sends emails automatically.',
    accessMode: 'write',
    requiresHumanReview: true,
    baseRisk: 'medium',
    allowedConfigKeys: [
      'tone',
      'replyGoal',
      'includeSummary',
      'draftsPerMessage',
      'applyToAllMatched',
      'instructionGuidance',
    ],
  },
  {
    id: 'gmail_send_email',
    serviceId: 'gmail',
    label: 'Send Gmail message',
    description:
      'Sends an outgoing email reply via Gmail automatically when enabled, or after you approve an Approval Task.',
    accessMode: 'write',
    requiresHumanReview: true,
    baseRisk: 'high',
    allowedConfigKeys: [
      'recipient',
      'replySubject',
      'sendBody',
      'tone',
      'autoSend',
      'applyToAllMatched',
      'instructionGuidance',
    ],
  },
  {
    id: 'drive_save_attachment',
    serviceId: 'drive',
    label: 'Save attachment to Google Drive',
    description:
      'Stores matching email attachments (filtered by attachment type or invoice criteria) into a chosen Drive folder managed with FlowPilot.',
    accessMode: 'write',
    requiresHumanReview: false,
    baseRisk: 'medium',
    allowedConfigKeys: [
      'destinationFolder',
      'filenameTemplate',
      'fileTypes',
      'attachmentTypes',
      'fileExtensions',
      'invoiceOnly',
      'skipDuplicates',
    ],
  },
  {
    id: 'drive_organize_or_rename_file',
    serviceId: 'drive',
    label: 'Organize or rename Drive files',
    description:
      'Sorts or renames FlowPilot-managed Drive files using consistent naming rules.',
    accessMode: 'write',
    requiresHumanReview: false,
    baseRisk: 'medium',
    allowedConfigKeys: ['targetFolder', 'namingPattern', 'dateFormat'],
  },
  {
    id: 'drive_detect_duplicates',
    serviceId: 'drive',
    label: 'Detect duplicate Drive files',
    description:
      'Identifies duplicate file names or sizes in a folder and lists them for review without deleting.',
    accessMode: 'read',
    requiresHumanReview: true,
    baseRisk: 'low',
    allowedConfigKeys: ['folderName', 'matchBy'],
  },
  {
    id: 'sheets_append_row',
    serviceId: 'sheets',
    label: 'Append row to Google Sheets',
    description:
      'Adds a structured row of extracted fields to a target Google Spreadsheet and tab with duplicate prevention.',
    accessMode: 'write',
    requiresHumanReview: false,
    baseRisk: 'medium',
    allowedConfigKeys: [
      'spreadsheetName',
      'sheetTab',
      'columns',
      'duplicateCheckBy',
      'skipDuplicates',
    ],
  },
  {
    id: 'sheets_clean_or_deduplicate',
    serviceId: 'sheets',
    label: 'Clean or deduplicate spreadsheet rows',
    description:
      'Standardizes formatting or flags duplicate rows in a connected Google Sheet.',
    accessMode: 'write',
    requiresHumanReview: true,
    baseRisk: 'high',
    allowedConfigKeys: ['spreadsheetName', 'sheetTab', 'keyColumns', 'dryRun'],
  },
  {
    id: 'sheets_generate_summary_report',
    serviceId: 'sheets',
    label: 'Generate spreadsheet summary report',
    description:
      'Reads spreadsheet rows and compiles totals, trends, or a structured digest.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: ['spreadsheetName', 'sheetTab', 'metrics', 'groupBy'],
  },
  {
    id: 'calendar_detect_conflicts',
    serviceId: 'calendar',
    label: 'Detect Calendar scheduling conflicts',
    description:
      'Checks upcoming Calendar events for overlapping times or missing prep buffers.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: ['calendarName', 'lookaheadHours', 'bufferMinutes'],
  },
  {
    id: 'calendar_create_event_proposal',
    serviceId: 'calendar',
    label: 'Create or update Calendar event',
    description:
      'Prepares or schedules a Google Calendar event using confirmed times and details.',
    accessMode: 'write',
    requiresHumanReview: true,
    baseRisk: 'medium',
    allowedConfigKeys: [
      'calendarName',
      'durationMinutes',
      'requireConfirmation',
    ],
  },
  {
    id: 'calendar_send_reminder_summary',
    serviceId: 'calendar',
    label: 'Generate upcoming meeting reminder brief',
    description:
      'Prepares a clear summary of upcoming meetings, attendees, and follow-up tasks.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: ['calendarName', 'lookaheadHours', 'includeFollowUps'],
  },
];

export const TRIGGER_BY_ID: Record<AllowedTriggerId, TriggerCatalogueEntry> =
  Object.fromEntries(
    ALLOWED_TRIGGER_CATALOGUE.map((entry) => [entry.id, entry])
  ) as Record<AllowedTriggerId, TriggerCatalogueEntry>;

export const ACTION_BY_ID: Record<AllowedActionId, ActionCatalogueEntry> =
  Object.fromEntries(
    ALLOWED_ACTION_CATALOGUE.map((entry) => [entry.id, entry])
  ) as Record<AllowedActionId, ActionCatalogueEntry>;

export function isAllowedTriggerId(value: unknown): value is AllowedTriggerId {
  return (
    typeof value === 'string' &&
    (ALLOWED_TRIGGER_IDS as readonly string[]).includes(value)
  );
}

export function isAllowedActionId(value: unknown): value is AllowedActionId {
  return (
    typeof value === 'string' &&
    (ALLOWED_ACTION_IDS as readonly string[]).includes(value)
  );
}
