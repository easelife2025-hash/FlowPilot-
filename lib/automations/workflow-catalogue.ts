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
  'drive_search_files',
  'drive_read_and_analyze_files',
  'drive_classify_documents',
  'drive_suggest_filenames',
  'drive_save_attachment',
  'drive_organize_or_rename_file',
  'drive_detect_duplicates',
  'drive_identify_old_files',
  'sheets_read_data',
  'sheets_append_row',
  'sheets_update_cells',
  'sheets_clean_or_deduplicate',
  'sheets_generate_calculations',
  'sheets_generate_summary_report',
  'sheets_compare_data',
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
  'monthly',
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
    label: 'Scan or watch Google Drive files',
    description:
      'Triggers when files are added, modified, or scanned across My Drive folders and Shared Drives.',
    allowedConfigKeys: [
      'folderName',
      'sourceFolder',
      'fileTypes',
      'fileExtensions',
      'keywords',
      'filenamePattern',
      'includeSharedDrives',
      'includeSubfolders',
      'onlyOwnedByMe',
      'modifiedBeforeDays',
      'maxFiles',
    ],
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
      'Runs at a defined recurring time (hourly, daily, weekdays, weekly, or monthly).',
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
    id: 'drive_search_files',
    serviceId: 'drive',
    label: 'Search Google Drive files & identify file types',
    description:
      'Searches My Drive and Shared Drives with pagination by folder, keywords, file type, or age and identifies file categories.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'folderName',
      'sourceFolder',
      'keywords',
      'fileTypes',
      'fileExtensions',
      'includeSharedDrives',
      'includeSubfolders',
      'onlyOwnedByMe',
      'modifiedBeforeDays',
      'maxFiles',
    ],
  },
  {
    id: 'drive_read_and_analyze_files',
    serviceId: 'drive',
    label: 'Read Drive metadata & supported document content',
    description:
      'Reads file metadata, checksums, permissions, and supported document text (Docs, Sheets, Slides, TXT, CSV, JSON, PDF) to classify content.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'folderName',
      'fileTypes',
      'keywords',
      'includeSharedDrives',
      'maxFiles',
    ],
  },
  {
    id: 'drive_classify_documents',
    serviceId: 'drive',
    label: 'Classify Drive documents with AI',
    description:
      'Uses AI to classify documents and PDFs (e.g., invoice, receipt, contract, report), verify confidence, and ask the user if uncertain.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'categories',
      'classificationFolders',
      'askWhenUncertain',
      'confidenceThreshold',
      'folderName',
      'sourceFolder',
      'fileTypes',
      'includeSharedDrives',
      'maxFiles',
    ],
  },
  {
    id: 'drive_suggest_filenames',
    serviceId: 'drive',
    label: 'Suggest meaningful Drive filenames',
    description:
      'Generates clean, consistent filename suggestions from document metadata and readable content without modifying files.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'namingPattern',
      'dateFormat',
      'maxFiles',
    ],
  },
  {
    id: 'drive_save_attachment',
    serviceId: 'drive',
    label: 'Organise & save Gmail attachments to Google Drive',
    description:
      'Analyses email context and stores supported attachments (PDF, Excel, CSV, Word, images, and more) into matched or created Drive folders with configurable fallback rules and duplicate detection.',
    accessMode: 'write',
    requiresHumanReview: false,
    baseRisk: 'medium',
    allowedConfigKeys: [
      'destinationFolder',
      'filenameTemplate',
      'fileTypes',
      'attachmentTypes',
      'fileExtensions',
      'organizationRules',
      'organizationInstructions',
      'fallbackFolderName',
      'fallbackRule',
      'aiContextRouting',
      'reprocessHandled',
      'includeSharedDrives',
      'invoiceOnly',
      'skipDuplicates',
    ],
  },
  {
    id: 'drive_organize_or_rename_file',
    serviceId: 'drive',
    label: 'Organise, move, or rename Drive files (with preview)',
    description:
      'Applies custom organisation rules, moves files between folders, and renames files after previewing changes and verifying ownership & permissions. Never permanently deletes.',
    accessMode: 'write',
    requiresHumanReview: true,
    baseRisk: 'medium',
    allowedConfigKeys: [
      'sourceFolder',
      'targetFolder',
      'folderName',
      'fileTypes',
      'categories',
      'classificationFolders',
      'askWhenUncertain',
      'confidenceThreshold',
      'organizationRules',
      'namingPattern',
      'dateFormat',
      'suggestMeaningfulNames',
      'previewBeforeApply',
      'respectOwnership',
      'skipDuplicates',
      'includeSharedDrives',
      'maxFiles',
    ],
  },
  {
    id: 'drive_detect_duplicates',
    serviceId: 'drive',
    label: 'Detect potential duplicate Drive files',
    description:
      'Detects duplicate files using file IDs, SHA-256/MD5 checksums, file sizes, and copy-pattern filenames across My Drive & Shared Drives without deleting anything.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'folderName',
      'matchBy',
      'includeSharedDrives',
      'maxFiles',
    ],
  },
  {
    id: 'drive_identify_old_files',
    serviceId: 'drive',
    label: 'Identify old or unused Drive files',
    description:
      'Flags stale files untouched or unviewed past your inactivity threshold across My Drive and Shared Drives for review without deleting anything.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'folderName',
      'inactiveDays',
      'onlyOwnedByMe',
      'includeSharedDrives',
      'maxFiles',
    ],
  },
  {
    id: 'sheets_read_data',
    serviceId: 'sheets',
    label: 'Read & inspect Google Sheets data',
    description:
      'Reads spreadsheet metadata, worksheets, formulas, protected ranges, missing values, and paginated rows without modifying cells.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'spreadsheetId',
      'spreadsheetName',
      'sheetTab',
      'requiredColumns',
      'maxRows',
      'startRow',
    ],
  },
  {
    id: 'sheets_append_row',
    serviceId: 'sheets',
    label: 'Append row to Google Sheets',
    description:
      'Adds structured rows of extracted fields to a target Google Spreadsheet and tab with duplicate prevention.',
    accessMode: 'write',
    requiresHumanReview: false,
    baseRisk: 'medium',
    allowedConfigKeys: [
      'spreadsheetId',
      'spreadsheetName',
      'sheetTab',
      'columns',
      'duplicateCheckBy',
      'skipDuplicates',
      'previewBeforeApply',
    ],
  },
  {
    id: 'sheets_update_cells',
    serviceId: 'sheets',
    label: 'Update selected cells in Google Sheets (with preview)',
    description:
      'Previews cell-by-cell diffs before applying targeted A1 updates while preserving existing formulas, protected ranges, and formatting.',
    accessMode: 'write',
    requiresHumanReview: true,
    baseRisk: 'high',
    allowedConfigKeys: [
      'spreadsheetId',
      'spreadsheetName',
      'sheetTab',
      'editsJson',
      'targetRange',
      'previewBeforeApply',
    ],
  },
  {
    id: 'sheets_clean_or_deduplicate',
    serviceId: 'sheets',
    label: 'Clean, standardize & deduplicate spreadsheet data (with preview)',
    description:
      'Detects duplicate records, flags missing values, cleans inconsistent formatting, and standardises dates and numbers after preview confirmation.',
    accessMode: 'write',
    requiresHumanReview: true,
    baseRisk: 'high',
    allowedConfigKeys: [
      'spreadsheetId',
      'spreadsheetName',
      'sheetTab',
      'keyColumns',
      'requiredColumns',
      'targetColumns',
      'dateColumns',
      'numberColumns',
      'dateFormat',
      'numberFormat',
      'flagDuplicates',
      'flagInColumnName',
      'normalizeEmails',
      'normalizeBooleans',
      'dayFirst',
      'previewBeforeApply',
      'dryRun',
      'maxRows',
    ],
  },
  {
    id: 'sheets_generate_calculations',
    serviceId: 'sheets',
    label: 'Generate spreadsheet calculations & formulas (with preview)',
    description:
      'Plans non-destructive summary footer or row-level calculation formulas (SUM, AVERAGE, MIN, MAX, COUNTA) without overwriting existing formulas.',
    accessMode: 'write',
    requiresHumanReview: true,
    baseRisk: 'medium',
    allowedConfigKeys: [
      'spreadsheetId',
      'spreadsheetName',
      'sheetTab',
      'calcMode',
      'calcOperations',
      'targetColumns',
      'calcColumn',
      'calcFormula',
      'previewBeforeApply',
      'maxRows',
    ],
  },
  {
    id: 'sheets_generate_summary_report',
    serviceId: 'sheets',
    label: 'Generate AI-powered spreadsheet report',
    description:
      'Reads paginated worksheet rows, identifies relevant columns, validates data without inventing missing values, compares periods, detects unusual changes, generates a readable report with source ranges & calculations, saves it to your destination, and notifies you.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'spreadsheetId',
      'spreadsheetName',
      'sheetTab',
      'comparisonPeriod',
      'metrics',
      'dateColumn',
      'groupBy',
      'reportDestination',
      'destinationTarget',
      'summaryTabName',
      'writeSummaryTab',
      'maxRows',
    ],
  },
  {
    id: 'sheets_compare_data',
    serviceId: 'sheets',
    label: 'Compare two Google Sheets or tabs',
    description:
      'Compares two worksheets by key columns and identifies added rows, removed rows, modified cells, and column schema differences.',
    accessMode: 'read',
    requiresHumanReview: false,
    baseRisk: 'low',
    allowedConfigKeys: [
      'spreadsheetId',
      'spreadsheetName',
      'sheetTab',
      'compareSpreadsheetId',
      'compareSpreadsheetName',
      'compareSheetTab',
      'keyColumns',
      'maxRows',
    ],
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
