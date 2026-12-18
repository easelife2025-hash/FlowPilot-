import {
  GOOGLE_INTEGRATION_BY_ID,
  formatScopeShortName,
  hasSatisfiedGoogleScope,
  resolveMinimumScopesForService,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  ACTION_BY_ID,
  TRIGGER_BY_ID,
  isAllowedActionId,
  isAllowedTriggerId,
  type AllowedActionId,
  type AllowedTriggerId,
  type RiskLevel,
} from './workflow-catalogue';
import type {
  DestinationResourceSpec,
  PlannerPermissionItem,
  SafeConfigMap,
  StructuredOrderedAction,
  StructuredWorkflowSpec,
} from './planner-types';
import type { AutomationTemplate } from './templates';
import { extractGmailConstraintsFromText } from './prompt-constraints';
import {
  buildExecutionScheduleSpecFromConfig,
  extractScheduleConfigFromSpec,
  validateScheduleConfig,
} from '@/lib/engine/schedule-calculator';
import {
  buildConditionSummaryList,
  normalizeConditionalLogic,
  validateConditionalLogic,
} from '@/lib/engine/condition-validator';
import { inferConditionLogicFromPrompt } from '@/lib/engine/condition-parser';

export type SensitiveApprovalCategory =
  | 'send_emails'
  | 'overwrite_files'
  | 'delete_files'
  | 'modify_sensitive_records';

export interface SensitiveApprovalRequirement {
  category: SensitiveApprovalCategory;
  title: string;
  warning: string;
  checkboxLabel: string;
  approvalTaskPolicy: string;
}

export interface WorkflowTestStepResult {
  stepNumber: number;
  actionType: AllowedActionId;
  serviceId: GoogleServiceId;
  label: string;
  mode: 'read_checked' | 'simulated_safe' | 'approval_task_required' | 'blocked';
  outcome: string;
  createsApprovalTask: boolean;
}

export interface WorkflowTestReport {
  testedAtMs: number;
  overallStatus: 'passed' | 'needs_attention' | 'blocked';
  headline: string;
  summary: string;
  readChecks: {
    serviceId: GoogleServiceId;
    serviceName: string;
    ok: boolean;
    accountEmail?: string;
    detail: string;
    sampleItems: string[];
  }[];
  stepPreviews: WorkflowTestStepResult[];
  approvalTasksPreview: {
    actionLabel: string;
    category: SensitiveApprovalCategory;
    reason: string;
    targetResource: string;
  }[];
  warnings: string[];
}

export interface WorkflowApprovalTask {
  uid: string;
  id: string;
  workflowId: string;
  executionId?: string;
  workflowName: string;
  actionType: string;
  actionLabel: string;
  serviceId: GoogleServiceId;
  category: SensitiveApprovalCategory;
  summary: string;
  targetResource: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAtMs: number;
  updatedAtMs: number;
  decidedAtMs?: number;
}

export interface CompletenessIssue {
  id: string;
  section:
    | 'name'
    | 'instruction'
    | 'trigger'
    | 'conditions'
    | 'actions'
    | 'destinations'
    | 'schedule'
    | 'connections'
    | 'approvals'
    | 'coverage';
  message: string;
}

export interface WorkflowCompletenessReport {
  isStructureComplete: boolean;
  areConnectionsReady: boolean;
  areApprovalsConfirmed: boolean;
  canActivate: boolean;
  blockingIssues: CompletenessIssue[];
  sensitiveRequirements: SensitiveApprovalRequirement[];
  riskWarnings: string[];
  coverageWarnings: string[];
}

const SENSITIVE_CATEGORY_METADATA: Record<
  SensitiveApprovalCategory,
  SensitiveApprovalRequirement
> = {
  send_emails: {
    category: 'send_emails',
    title: 'Sending or preparing outgoing emails',
    warning:
      'Outgoing messages reach real recipients. FlowPilot saves drafts and creates an approval task instead of sending emails silently.',
    checkboxLabel:
      'I understand this workflow prepares email replies and I will review each approval task before sending.',
    approvalTaskPolicy:
      'Creates a Gmail draft and an approval task for your review before anything is sent.',
  },
  overwrite_files: {
    category: 'overwrite_files',
    title: 'Overwriting, moving, or renaming Drive files',
    warning:
      'Saving, moving, or renaming files can alter your existing Google Drive folder structure or replace similarly named items.',
    checkboxLabel:
      'I approve saving, moving, or renaming files in the target Drive folders listed above.',
    approvalTaskPolicy:
      'Creates an approval task before overwriting or renaming existing files.',
  },
  delete_files: {
    category: 'delete_files',
    title: 'Deleting or removing files or spreadsheet rows',
    warning:
      'Removing duplicate files or cleaning rows can permanently discard records if rules match the wrong item.',
    checkboxLabel:
      'I approve flagging items for deletion or cleanup and requiring my confirmation on each approval task.',
    approvalTaskPolicy:
      'Never deletes silently — flags items and creates an approval task for your final confirmation.',
  },
  modify_sensitive_records: {
    category: 'modify_sensitive_records',
    title: 'Modifying spreadsheets, financial logs, or calendar records',
    warning:
      'Updating expense ledgers, client trackers, or calendar events changes shared business records.',
    checkboxLabel:
      'I approve creating or updating records in the Google Sheets or Calendar destinations shown above.',
    approvalTaskPolicy:
      'Creates an approval task for sensitive record updates rather than changing records silently.',
  },
};

export const CONFIG_KEY_HUMAN_LABELS: Record<string, string> = {
  senderFilter: 'From sender',
  subjectFilter: 'Subject contains',
  subjectKeywords: 'Subject keywords',
  keywords: 'Body / email keywords',
  attachmentTypes: 'Attachment types (e.g. pdf, csv, docx)',
  invoiceOnly: 'Invoice-related emails only',
  importantOnly: 'Important / priority emails only',
  maxMessages: 'Max emails per run',
  labelFilter: 'Gmail label',
  categoryFilter: 'Gmail category (e.g. promotions, social, updates)',
  includeUnreadOnly: 'Unread emails only',
  allMatching: 'Process all matching emails',
  draftsPerMessage: 'Draft options per email',
  autoSend: 'Send replies automatically (no manual approval pause)',
  applyToAllMatched: 'Create for every matching email',
  instructionGuidance: 'Exact writing instructions',
  fileExtensions: 'Attachment extensions',
  minAttachmentCount: 'Minimum attachments',
  waitHours: 'Wait window (hours)',
  senderScope: 'Senders to check',
  recipient: 'Recipient email',
  replySubject: 'Email subject override',
  sendBody: 'Outgoing message text',
  folderName: 'Google Drive folder',
  sourceFolder: 'Source Drive folder',
  targetFolder: 'Target Drive folder',
  destinationFolder: 'Destination Drive folder',
  fileTypes: 'File types',
  filenamePattern: 'Filename match',
  filenameTemplate: 'Saved filename rule',
  organizationRules: 'Custom organisation rules',
  organizationInstructions: 'AI organisation instructions',
  fallbackFolderName: 'Fallback folder for unrelated attachments',
  fallbackRule: 'Custom rule for low-priority / unrelated files',
  aiContextRouting: 'Analyse full email context with AI',
  reprocessHandled: 'Reprocess previously handled attachments on manual run',
  namingPattern: 'Filename pattern',
  dateFormat: 'Date format',
  suggestMeaningfulNames: 'Suggest meaningful filenames',
  previewBeforeApply: 'Preview moves & renames before applying',
  respectOwnership: 'Respect file ownership & permissions',
  onlyOwnedByMe: 'Only files owned by me',
  includeSharedDrives: 'Include Shared Drives',
  includeSubfolders: 'Include folders in results',
  modifiedBeforeDays: 'Modified older than (days)',
  inactiveDays: 'Unused / inactive threshold (days)',
  maxFiles: 'Max files per run',
  matchBy: 'Match duplicates by',
  spreadsheetName: 'Spreadsheet name',
  sheetTab: 'Worksheet tab',
  range: 'Cell range',
  calendarId: 'Calendar ID',
  calendarName: 'Google Calendar',
  calendarAccountEmail: 'Calendar account email',
  timeZone: 'Local time zone',
  lookaheadHours: 'Lookahead window (hours)',
  includeAllDay: 'Include all-day events',
  includeDeclined: 'Include declined meetings',
  expandRecurring: 'Expand recurring events',
  windowHours: 'Time window (hours)',
  checkConflicts: 'Check for overlaps',
  workingHoursStart: 'Working hours start',
  workingHoursEnd: 'Working hours end',
  workingDays: 'Working days',
  bufferMinutes: 'Buffer between meetings (mins)',
  durationMinutes: 'Preferred meeting duration (mins)',
  reminderMinutes: 'Reminder lead time (mins)',
  reminderMethod: 'Reminder delivery method',
  useDefaultReminders: 'Use calendar default reminders',
  sendUpdates: 'Attendee email notifications',
  recurringScope: 'Recurring event change scope',
  eventTitle: 'Event title',
  targetEventQuery: 'Target meeting search query',
  proposedStartIso: 'Proposed start date/time',
  attendees: 'Attendee emails',
  location: 'Location or video link',
  maxSlots: 'Max suggested slots',
  maxEvents: 'Max events to read',
  respectWorkingHours: 'Enforce working hours',
  cadence: 'Schedule frequency',
  timeOfDay: 'Preferred time',
  timezoneHint: 'Time zone',
  categories: 'Categories',
  classificationFolders: 'Category-to-folder routing rules',
  askWhenUncertain: 'Ask me if document classification is uncertain',
  confidenceThreshold: 'Minimum AI confidence (0–1)',
  priorityCriteria: 'Priority rules',
  summaryFormat: 'Summary format',
  fieldsToExtract: 'Fields to extract',
  requiredFields: 'Required fields (pause for approval if unclear)',
  sourcePart: 'Where to extract from',
  currencyFormat: 'Currency format',
  detectPdfAttachments: 'Read PDF invoice attachments',
  requireApprovalWhenUnclear: 'Ask for approval when invoice data is unclear',
  skipDuplicates: 'Skip duplicates automatically',
  tone: 'Message tone',
  replyGoal: 'Goal of reply',
  includeSummary: 'Include context summary',
  columns: 'Columns to update',
  duplicateCheckBy: 'Duplicate invoice match rule',
  keyColumns: 'Identifier columns',
  dryRun: 'Preview changes first',
  metrics: 'Metrics to calculate',
  comparisonPeriod: 'Period comparison',
  dateColumn: 'Date column',
  groupBy: 'Group results by',
  reportDestination: 'Report destinations',
  destinationTarget: 'Destination folder / email recipient',
  destinationFolderId: 'Selected Drive folder ID',
  summaryTabName: 'Summary tab name',
  writeSummaryTab: 'Write summary tab in spreadsheet',
  requireConfirmation: 'Ask before creating event',
  includeFollowUps: 'Include follow-up items',
  attachmentOnly: 'Reply only to senders with matching attachments',
};

export function formatConfigKeyLabel(key: string): string {
  if (CONFIG_KEY_HUMAN_LABELS[key]) {
    return CONFIG_KEY_HUMAN_LABELS[key];
  }
  return key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .replace(/^\w/, (c) => c.toUpperCase());
}

const PLACEHOLDER_TARGET_VALUES = new Set([
  'selected during workflow setup',
  'tbd',
  'to be decided',
  'unspecified',
  'none',
  'n/a',
  'placeholder',
  'unknown',
]);

export function isPlaceholderTargetValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return !normalized || PLACEHOLDER_TARGET_VALUES.has(normalized);
}

export function isGmailAutoSendEnabled(
  action: Pick<StructuredOrderedAction, 'actionType' | 'description' | 'config'>,
  instructionText = ''
): boolean {
  if (action.actionType !== 'gmail_send_email') return false;
  if (action.config?.autoSend === true) return true;
  if (action.config?.autoSend === false) return false;
  const combined = `${action.description ?? ''} ${instructionText ?? ''} ${String(
    action.config?.instructionGuidance ?? ''
  )}`.trim();
  return Boolean(extractGmailConstraintsFromText(combined).autoSend);
}

export function getSensitiveCategoriesForAction(
  action: Pick<StructuredOrderedAction, 'actionType' | 'description' | 'config'>,
  instructionText = ''
): SensitiveApprovalCategory[] {
  const categories = new Set<SensitiveApprovalCategory>();
  const combinedText = `${action.description} ${instructionText} ${JSON.stringify(
    action.config ?? {}
  )}`.toLowerCase();

  switch (action.actionType) {
    case 'gmail_create_draft':
    case 'gmail_send_email':
      categories.add('send_emails');
      break;
    case 'drive_search_files':
    case 'drive_read_and_analyze_files':
    case 'drive_classify_documents':
    case 'drive_suggest_filenames':
    case 'drive_identify_old_files':
      break;
    case 'drive_save_attachment':
      categories.add('overwrite_files');
      break;
    case 'drive_organize_or_rename_file':
      categories.add('overwrite_files');
      break;
    case 'drive_detect_duplicates':
      break;
    case 'sheets_read_data':
    case 'sheets_compare_data':
      break;
    case 'sheets_generate_summary_report': {
      const destRaw = String(action.config?.reportDestination ?? '').toLowerCase();
      if (action.config?.writeSummaryTab === true || destRaw.includes('sheets_tab')) {
        categories.add('modify_sensitive_records');
      }
      if (destRaw.includes('drive_doc')) {
        categories.add('overwrite_files');
      }
      if (destRaw.includes('gmail_email')) {
        categories.add('send_emails');
      }
      return Array.from(categories);
    }
    case 'sheets_append_row':
    case 'sheets_update_cells':
    case 'sheets_generate_calculations':
      categories.add('modify_sensitive_records');
      break;
    case 'sheets_clean_or_deduplicate':
      categories.add('modify_sensitive_records');
      categories.add('delete_files');
      break;
    case 'calendar_read_events':
    case 'calendar_check_availability':
    case 'calendar_detect_conflicts':
    case 'calendar_suggest_slots':
    case 'calendar_send_reminder_summary':
      break;
    case 'calendar_create_event_proposal':
    case 'calendar_update_event':
    case 'calendar_set_reminders':
      categories.add('modify_sensitive_records');
      break;
    case 'calendar_cancel_event':
      categories.add('modify_sensitive_records');
      categories.add('delete_files');
      break;
    default:
      break;
  }

  if (/\b(send email|reply|email out|dispatch email)\b/i.test(combinedText)) {
    categories.add('send_emails');
  }
  if (/\b(overwrite|replace existing|rename)\b/i.test(combinedText)) {
    categories.add('overwrite_files');
  }
  if (/\b(delete|remove|trash|purge)\b/i.test(combinedText)) {
    categories.add('delete_files');
  }
  if (
    /\b(invoice|expense|payment|payroll|billing|ledger|financial|crm|customer)\b/i.test(
      combinedText
    ) &&
    ACTION_BY_ID[action.actionType]?.accessMode === 'write'
  ) {
    categories.add('modify_sensitive_records');
  }

  return Array.from(categories);
}

export function getSensitiveRequirementsForSpec(
  spec: Pick<
    StructuredWorkflowSpec,
    'orderedActions' | 'instructionSummary' | 'description'
  >
): SensitiveApprovalRequirement[] {
  const categorySet = new Set<SensitiveApprovalCategory>();
  const fullContext = `${spec.instructionSummary} ${spec.description}`;

  for (const action of spec.orderedActions) {
    for (const cat of getSensitiveCategoriesForAction(action, fullContext)) {
      categorySet.add(cat);
    }
  }

  const hasAutoSend = spec.orderedActions.some((action) =>
    isGmailAutoSendEnabled(action, fullContext)
  );

  return Array.from(categorySet).map((cat) => {
    if (cat === 'send_emails' && hasAutoSend) {
      return {
        category: 'send_emails',
        title: 'Sending outgoing emails automatically',
        warning:
          'Outgoing replies reach real recipients automatically when matching emails arrive. Built-in safeguards block self-replies, bounce loops, and duplicate replies.',
        checkboxLabel:
          'I approve sending outgoing Gmail replies automatically to matching incoming emails when this workflow runs.',
        approvalTaskPolicy:
          'Sends Gmail replies automatically using your instructions instead of pausing for manual approval.',
      };
    }
    return SENSITIVE_CATEGORY_METADATA[cat];
  });
}

export function actionCreatesApprovalTask(
  action: Pick<StructuredOrderedAction, 'actionType' | 'description' | 'config'>,
  instructionText = ''
): boolean {
  if (isGmailAutoSendEnabled(action, instructionText)) {
    return false;
  }
  const def = ACTION_BY_ID[action.actionType];
  if (!def) return true;
  if (def.requiresHumanReview) return true;
  const cats = getSensitiveCategoriesForAction(action, instructionText);
  return cats.length > 0;
}

export function describeActionChangePlainEnglish(
  action: StructuredOrderedAction,
  instructionText = ''
): string {
  const cfg = action.config ?? {};
  switch (action.actionType) {
    case 'gmail_search_messages':
      return 'Read-only Gmail search — finds matching emails using your sender, category, subject, keyword, attachment, and invoice criteria.';
    case 'gmail_classify_and_label':
      return 'Read-only scan — identifies important emails, classifies messages, and prepares a summary without modifying or deleting emails.';
    case 'gmail_extract_fields':
      return 'Read-only extraction — pulls structured fields like vendor, invoice number, dates, or amounts from email bodies and attachments.';
    case 'gmail_detect_followups':
      return 'Read-only thread scan — flags conversations waiting for a reply past your configured wait window.';
    case 'gmail_create_draft':
      return 'Saves a new draft reply in your Gmail Drafts folder. It never sends emails without your approval.';
    case 'gmail_send_email':
      return isGmailAutoSendEnabled(action, instructionText)
        ? 'Generates and sends a Gmail reply automatically for each matching incoming email once activated.'
        : 'Creates an individual Approval Task and sends the email via Gmail only after you explicitly approve it.';
    case 'drive_search_files':
      return 'Read-only search — lists matching files across My Drive and Shared Drives with pagination and identifies file categories.';
    case 'drive_read_and_analyze_files':
      return 'Read-only inspection — reads file metadata, checksums, ownership, and supported document text (Docs, Sheets, Slides, CSV, TXT, PDF).';
    case 'drive_classify_documents':
      return 'AI classification — identifies whether each document is an invoice, receipt, contract, report, or custom category and flags uncertain items for your confirmation.';
    case 'drive_suggest_filenames':
      return 'Read-only suggestions — recommends meaningful filenames based on metadata and readable content without renaming anything yet.';
    case 'drive_save_attachment': {
      const hasStaticDest =
        typeof cfg.destinationFolder === 'string' &&
        !isPlaceholderTargetValue(cfg.destinationFolder);
      if (hasStaticDest && cfg.aiContextRouting !== true) {
        return `Uploads email attachments into Google Drive folder "${String(
          cfg.destinationFolder
        )}" with duplicate checks.`;
      }
      const fallbackLabel =
        typeof cfg.fallbackFolderName === 'string' &&
        cfg.fallbackFolderName.trim()
          ? cfg.fallbackFolderName.trim()
          : 'Other Attachments';
      return `Analyses each email's sender, subject, body, and attachment names with AI, reuses or creates the matching Google Drive folder${
        hasStaticDest ? ` inside "${String(cfg.destinationFolder)}"` : ''
      }, routes unrelated items safely to "${fallbackLabel}", and skips already-filed attachments.`;
    }
    case 'drive_organize_or_rename_file':
      return `Evaluates your Drive organisation rules, checks ownership & permissions, builds an itemized preview, and applies approved moves/renames${
        cfg.targetFolder ? ` into "${String(cfg.targetFolder)}"` : ''
      }.`;
    case 'drive_detect_duplicates':
      return 'Read-only scan — detects potential duplicates via file IDs, checksums, sizes, and copy-pattern filenames without ever deleting files.';
    case 'drive_identify_old_files':
      return `Read-only audit — flags files untouched or unviewed for ${String(
        cfg.inactiveDays || 90
      )}+ days for review without deleting anything.`;
    case 'sheets_read_data':
      return `Read-only scan — inspects paginated rows, formulas, protected ranges, and missing values in "${String(
        cfg.spreadsheetName || 'your chosen spreadsheet'
      )}" without modifying cells.`;
    case 'sheets_append_row':
      return `Appends structured rows to Google Sheet "${String(
        cfg.spreadsheetName || 'your chosen spreadsheet'
      )}" without overwriting existing rows or formulas.`;
    case 'sheets_update_cells':
      return `Previews targeted cell updates for "${String(
        cfg.spreadsheetName || 'your chosen spreadsheet'
      )}" and preserves existing formulas, protected ranges, and unrelated cells.`;
    case 'sheets_clean_or_deduplicate':
      return `Scans for duplicates and missing values, plans data cleaning and date/number standardization in "${String(
        cfg.spreadsheetName || 'your chosen spreadsheet'
      )}", and applies approved changes after preview.`;
    case 'sheets_generate_calculations':
      return `Plans calculation formulas (SUM, AVERAGE, MIN, MAX, or row formulas) on "${String(
        cfg.spreadsheetName || 'your chosen spreadsheet'
      )}" after preview without overwriting existing formulas.`;
    case 'sheets_generate_summary_report': {
      const destRaw = String(cfg.reportDestination ?? 'in_app').toLowerCase();
      const extraTargets: string[] = [];
      if (cfg.writeSummaryTab === true || destRaw.includes('sheets_tab')) {
        extraTargets.push(`a "${String(cfg.summaryTabName || 'Summary Report')}" tab in Google Sheets`);
      }
      if (destRaw.includes('drive_doc')) {
        extraTargets.push(`a Google Doc in "${String(cfg.destinationTarget || 'FlowPilot Reports')}"`);
      }
      if (destRaw.includes('gmail_email')) {
        extraTargets.push('a Gmail summary email');
      }
      const destSentence =
        extraTargets.length > 0
          ? ` Saves the report to ${extraTargets.join(', ')} and sends a notification.`
          : ' Stores the report with full source ranges and calculations inside FlowPilot and notifies you.';
      return `Analyses "${String(
        cfg.spreadsheetName || 'your chosen spreadsheet'
      )}", validates rows without inventing missing values, compares periods, detects unusual changes, and pauses automatically if column structure changes.${destSentence}`;
    }
    case 'sheets_compare_data':
      return 'Read-only comparison — diffs headers, added rows, removed rows, and modified cells across two worksheets.';
    case 'calendar_read_events':
      return `Read-only scan — fetches upcoming meetings (expanding recurring events) on "${String(
        cfg.calendarName || 'Primary calendar'
      )}" in your configured local time zone.`;
    case 'calendar_check_availability':
      return `Read-only FreeBusy check — verifies open calendar windows, working hours, and ${String(
        cfg.bufferMinutes ?? 15
      )}-minute buffers before proposing a time.`;
    case 'calendar_detect_conflicts':
      return `Read-only check — identifies overlapping meetings, recurring clashes, and insufficient ${String(
        cfg.bufferMinutes ?? 15
      )}-minute buffers without modifying invites.`;
    case 'calendar_suggest_slots':
      return `Read-only slot finder — suggests ${String(
        cfg.durationMinutes ?? 30
      )}-minute open slots in your local time zone within working hours and FreeBusy availability.`;
    case 'calendar_create_event_proposal':
      return `Checks FreeBusy availability, working hours, and buffers in your local time zone, then pauses for your explicit approval before creating the event on "${String(
        cfg.calendarName || 'Primary calendar'
      )}".`;
    case 'calendar_update_event':
      return `Verifies new time slot availability and recurring-series impact, then requires your explicit approval before updating or rescheduling on "${String(
        cfg.calendarName || 'Primary calendar'
      )}".`;
    case 'calendar_cancel_event':
      return `Pauses for your explicit approval (showing attendee notification & recurring impact) before cancelling any meeting on "${String(
        cfg.calendarName || 'Primary calendar'
      )}".`;
    case 'calendar_set_reminders':
      return `Pauses for your approval before configuring ${String(
        cfg.reminderMinutes ?? 15
      )}-minute ${String(cfg.reminderMethod || 'popup')} reminders on matching events.`;
    case 'calendar_send_reminder_summary':
      return 'Read-only brief — detects upcoming meetings, attendees, conflicts, and open slots in your local time zone without modifying events.';
  }
}

export function summarizeWhatInformationChanges(
  spec: StructuredWorkflowSpec
): { readsOnly: boolean; items: string[] } {
  const writeChanges: string[] = [];
  for (const step of spec.orderedActions) {
    const def = ACTION_BY_ID[step.actionType];
    if (def?.accessMode === 'write') {
      writeChanges.push(
        describeActionChangePlainEnglish(step, spec.instructionSummary)
      );
    }
  }

  if (writeChanges.length === 0) {
    return {
      readsOnly: true,
      items: [
        'Nothing will be modified or deleted. This workflow only reads matching items and prepares summaries for you.',
      ],
    };
  }

  return {
    readsOnly: false,
    items: writeChanges,
  };
}

export function describeAccessedFilesAndResources(
  spec: StructuredWorkflowSpec
): {
  serviceId: GoogleServiceId;
  serviceName: string;
  resourceType: string;
  targetName: string;
  accessLabel: 'Reads & changes' | 'Reads only';
  detail: string;
  isPlaceholder: boolean;
}[] {
  const items: {
    serviceId: GoogleServiceId;
    serviceName: string;
    resourceType: string;
    targetName: string;
    accessLabel: 'Reads & changes' | 'Reads only';
    detail: string;
    isPlaceholder: boolean;
  }[] = [];

  for (const dest of spec.destinationResources) {
    const hasWrite = spec.orderedActions.some(
      (a) =>
        a.serviceId === dest.serviceId &&
        ACTION_BY_ID[a.actionType]?.accessMode === 'write'
    );
    const rawIsPlaceholder = isPlaceholderTargetValue(dest.targetName);
    const resolvedTargetName =
      rawIsPlaceholder && dest.serviceId === 'gmail'
        ? spec.orderedActions.some((a) => a.actionType === 'gmail_create_draft')
          ? 'Primary Gmail inbox & Drafts'
          : 'Primary Gmail mailbox'
        : rawIsPlaceholder && dest.serviceId === 'calendar'
          ? 'Primary calendar'
          : dest.targetName;

    items.push({
      serviceId: dest.serviceId,
      serviceName: GOOGLE_INTEGRATION_BY_ID[dest.serviceId]?.name ?? dest.serviceId,
      resourceType: dest.resourceType,
      targetName: resolvedTargetName,
      accessLabel: hasWrite ? 'Reads & changes' : 'Reads only',
      detail: dest.detail,
      isPlaceholder: isPlaceholderTargetValue(resolvedTargetName),
    });
  }

  // Ensure any trigger source service (like Gmail inbox or Drive watch folder) is also visible
  const triggerDef = TRIGGER_BY_ID[spec.triggerType];
  if (triggerDef && triggerDef.serviceId !== 'schedule') {
    const svc = triggerDef.serviceId;
    const alreadyListed = items.some((i) => i.serviceId === svc);
    if (!alreadyListed) {
      const folderHint =
        typeof spec.triggerConfig.folderName === 'string'
          ? spec.triggerConfig.folderName
          : typeof spec.triggerConfig.spreadsheetName === 'string'
            ? spec.triggerConfig.spreadsheetName
            : typeof spec.triggerConfig.calendarName === 'string'
              ? spec.triggerConfig.calendarName
              : null;

      items.unshift({
        serviceId: svc,
        serviceName: GOOGLE_INTEGRATION_BY_ID[svc].name,
        resourceType:
          svc === 'gmail'
            ? 'Gmail mailbox'
            : svc === 'drive'
              ? 'Google Drive folder'
              : svc === 'sheets'
                ? 'Google Spreadsheet'
                : 'Google Calendar',
        targetName:
          folderHint ||
          (svc === 'gmail'
            ? 'Matching incoming Gmail threads'
            : svc === 'calendar'
              ? 'Primary calendar'
              : 'Selected workspace items'),
        accessLabel: 'Reads only',
        detail: `Checked when "${triggerDef.label}" triggers.`,
        isPlaceholder: false,
      });
    }
  }

  return items;
}

export function formatPermissionInPlainLanguage(perm: PlannerPermissionItem): {
  serviceName: string;
  plainTitle: string;
  plainExplanation: string;
  technicalScopes: string[];
} {
  const def = GOOGLE_INTEGRATION_BY_ID[perm.serviceId];
  return {
    serviceName: def?.name ?? perm.serviceId,
    plainTitle: perm.action.replace(`${def?.name ?? ''}: `, ''),
    plainExplanation: perm.detail,
    technicalScopes: perm.scopes,
  };
}

export function recomputePermissionsForWorkflow(
  services: GoogleServiceId[],
  orderedActions: StructuredOrderedAction[],
  triggerType: AllowedTriggerId
): PlannerPermissionItem[] {
  const capMap: Record<GoogleServiceId, Set<string>> = {
    gmail: new Set(),
    drive: new Set(),
    sheets: new Set(),
    calendar: new Set(),
  };

  if (triggerType.startsWith('gmail_')) capMap.gmail.add('gmail_triage');
  if (triggerType === 'drive_file_added') capMap.drive.add('drive_browse');
  if (triggerType === 'sheets_row_added_or_updated') {
    capMap.sheets.add('sheets_read');
    capMap.sheets.add('sheets_pick');
  }
  if (triggerType.startsWith('calendar_')) capMap.calendar.add('calendar_read');

  for (const act of orderedActions) {
    switch (act.actionType) {
      case 'gmail_search_messages':
      case 'gmail_classify_and_label':
      case 'gmail_extract_fields':
      case 'gmail_detect_followups':
        capMap.gmail.add('gmail_triage');
        break;
      case 'gmail_create_draft':
        capMap.gmail.add('gmail_triage');
        capMap.gmail.add('gmail_drafts');
        break;
      case 'gmail_send_email':
        capMap.gmail.add('gmail_triage');
        capMap.gmail.add('gmail_send');
        break;
      case 'drive_search_files':
      case 'drive_detect_duplicates':
      case 'drive_identify_old_files':
        capMap.drive.add('drive_browse');
        break;
      case 'drive_read_and_analyze_files':
      case 'drive_classify_documents':
      case 'drive_suggest_filenames':
        capMap.drive.add('drive_browse');
        capMap.drive.add('drive_read_content');
        break;
      case 'drive_save_attachment':
        capMap.drive.add('drive_browse');
        capMap.drive.add('drive_organize');
        break;
      case 'drive_organize_or_rename_file':
        capMap.drive.add('drive_browse');
        capMap.drive.add('drive_read_content');
        capMap.drive.add('drive_manage_all');
        break;
      case 'sheets_read_data':
      case 'sheets_compare_data':
        capMap.sheets.add('sheets_read');
        capMap.sheets.add('sheets_pick');
        break;
      case 'sheets_generate_summary_report': {
        capMap.sheets.add('sheets_read');
        capMap.sheets.add('sheets_pick');
        const destRaw = String(act.config?.reportDestination ?? '').toLowerCase();
        if (act.config?.writeSummaryTab === true || destRaw.includes('sheets_tab')) {
          capMap.sheets.add('sheets_write');
        }
        if (destRaw.includes('drive_doc') && services.includes('drive')) {
          capMap.drive.add('drive_browse');
          capMap.drive.add('drive_organize');
        }
        if (destRaw.includes('gmail_email') && services.includes('gmail')) {
          capMap.gmail.add('gmail_send');
        }
        break;
      }
      case 'sheets_append_row':
      case 'sheets_update_cells':
      case 'sheets_clean_or_deduplicate':
      case 'sheets_generate_calculations':
        capMap.sheets.add('sheets_read');
        capMap.sheets.add('sheets_pick');
        capMap.sheets.add('sheets_write');
        break;
      case 'calendar_read_events':
      case 'calendar_check_availability':
      case 'calendar_detect_conflicts':
      case 'calendar_suggest_slots':
      case 'calendar_send_reminder_summary':
        capMap.calendar.add('calendar_read');
        break;
      case 'calendar_create_event_proposal':
      case 'calendar_update_event':
      case 'calendar_cancel_event':
      case 'calendar_set_reminders':
        capMap.calendar.add('calendar_read');
        capMap.calendar.add('calendar_write');
        break;
    }
  }

  return services.map((serviceId) => {
    const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
    const caps = Array.from(capMap[serviceId]);
    if (caps.length === 0) {
      for (const cap of def.automations) {
        if (cap.defaultEnabled) caps.push(cap.id);
      }
    }
    const resolved = resolveMinimumScopesForService(serviceId, caps);
    return {
      serviceId,
      action: `${def.name}: ${resolved.permissionsSummary
        .map((p) => p.action)
        .join(' + ')}`,
      detail: resolved.permissionsSummary.map((p) => p.detail).join(' '),
      scopes: resolved.scopes.map(formatScopeShortName),
    };
  });
}

export function computeMissingScopesByService(
  services: GoogleServiceId[],
  orderedActions: StructuredOrderedAction[],
  triggerType: AllowedTriggerId,
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>
): Partial<Record<GoogleServiceId, string[]>> {
  const capMap: Record<GoogleServiceId, Set<string>> = {
    gmail: new Set(),
    drive: new Set(),
    sheets: new Set(),
    calendar: new Set(),
  };

  if (triggerType.startsWith('gmail_')) capMap.gmail.add('gmail_triage');
  if (triggerType === 'drive_file_added') capMap.drive.add('drive_browse');
  if (triggerType === 'sheets_row_added_or_updated') {
    capMap.sheets.add('sheets_read');
    capMap.sheets.add('sheets_pick');
  }
  if (triggerType.startsWith('calendar_')) capMap.calendar.add('calendar_read');

  for (const act of orderedActions) {
    switch (act.actionType) {
      case 'gmail_search_messages':
      case 'gmail_classify_and_label':
      case 'gmail_extract_fields':
      case 'gmail_detect_followups':
        capMap.gmail.add('gmail_triage');
        break;
      case 'gmail_create_draft':
        capMap.gmail.add('gmail_triage');
        capMap.gmail.add('gmail_drafts');
        break;
      case 'gmail_send_email':
        capMap.gmail.add('gmail_triage');
        capMap.gmail.add('gmail_send');
        break;
      case 'drive_search_files':
      case 'drive_detect_duplicates':
      case 'drive_identify_old_files':
        capMap.drive.add('drive_browse');
        break;
      case 'drive_read_and_analyze_files':
      case 'drive_classify_documents':
      case 'drive_suggest_filenames':
        capMap.drive.add('drive_browse');
        capMap.drive.add('drive_read_content');
        break;
      case 'drive_save_attachment':
        capMap.drive.add('drive_browse');
        capMap.drive.add('drive_organize');
        break;
      case 'drive_organize_or_rename_file':
        capMap.drive.add('drive_browse');
        capMap.drive.add('drive_read_content');
        capMap.drive.add('drive_manage_all');
        break;
      case 'sheets_read_data':
      case 'sheets_compare_data':
        capMap.sheets.add('sheets_read');
        capMap.sheets.add('sheets_pick');
        break;
      case 'sheets_generate_summary_report': {
        capMap.sheets.add('sheets_read');
        capMap.sheets.add('sheets_pick');
        const destRaw = String(act.config?.reportDestination ?? '').toLowerCase();
        if (act.config?.writeSummaryTab === true || destRaw.includes('sheets_tab')) {
          capMap.sheets.add('sheets_write');
        }
        if (destRaw.includes('drive_doc') && services.includes('drive')) {
          capMap.drive.add('drive_browse');
          capMap.drive.add('drive_organize');
        }
        if (destRaw.includes('gmail_email') && services.includes('gmail')) {
          capMap.gmail.add('gmail_send');
        }
        break;
      }
      case 'sheets_append_row':
      case 'sheets_update_cells':
      case 'sheets_clean_or_deduplicate':
      case 'sheets_generate_calculations':
        capMap.sheets.add('sheets_read');
        capMap.sheets.add('sheets_pick');
        capMap.sheets.add('sheets_write');
        break;
      case 'calendar_read_events':
      case 'calendar_check_availability':
      case 'calendar_detect_conflicts':
      case 'calendar_suggest_slots':
      case 'calendar_send_reminder_summary':
        capMap.calendar.add('calendar_read');
        break;
      case 'calendar_create_event_proposal':
      case 'calendar_update_event':
      case 'calendar_cancel_event':
      case 'calendar_set_reminders':
        capMap.calendar.add('calendar_read');
        capMap.calendar.add('calendar_write');
        break;
    }
  }

  const missing: Partial<Record<GoogleServiceId, string[]>> = {};
  for (const serviceId of services) {
    const conn = connections[serviceId];
    if (!conn || conn.status !== 'connected') {
      missing[serviceId] = [];
      continue;
    }
    const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
    const caps = Array.from(capMap[serviceId]);
    if (caps.length === 0) {
      for (const cap of def.automations) {
        if (cap.defaultEnabled) caps.push(cap.id);
      }
    }
    const resolved = resolveMinimumScopesForService(serviceId, caps);
    const grantedSet = new Set(conn.grantedScopes ?? []);
    missing[serviceId] = resolved.scopes
      .filter((scope) => !hasSatisfiedGoogleScope(grantedSet, scope))
      .map(formatScopeShortName);
  }
  return missing;
}

export function evaluateWorkflowCompleteness(
  spec: StructuredWorkflowSpec,
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>,
  acknowledgedCategories: SensitiveApprovalCategory[],
  missingScopesByService?: Partial<Record<GoogleServiceId, string[]>>
): WorkflowCompletenessReport {
  const blockingIssues: CompletenessIssue[] = [];

  if (spec.workflowName.trim().length < 3) {
    blockingIssues.push({
      id: 'missing_name',
      section: 'name',
      message: 'Give this automation a clear name (at least 3 characters).',
    });
  }

  if (spec.instructionSummary.trim().length < 8) {
    blockingIssues.push({
      id: 'missing_instruction',
      section: 'instruction',
      message:
        'Describe what this automation should do (at least 8 characters).',
    });
  }

  if (!isAllowedTriggerId(spec.triggerType)) {
    blockingIssues.push({
      id: 'missing_trigger',
      section: 'trigger',
      message: 'Select a valid trigger before activating.',
    });
  }

  if (spec.conditions.filter((c) => c.trim().length >= 3).length === 0) {
    blockingIssues.push({
      id: 'missing_conditions',
      section: 'conditions',
      message:
        'Add at least one condition so the automation knows which items to match.',
    });
  }

  if (spec.conditionLogic) {
    const condValidation = validateConditionalLogic(
      spec.conditionLogic,
      spec.orderedActions
    );
    if (!condValidation.valid) {
      for (const iss of condValidation.issues) {
        blockingIssues.push({
          id: `cond_${iss.id}`,
          section: 'conditions',
          message: iss.message,
        });
      }
    }
  }

  if (spec.orderedActions.length === 0) {
    blockingIssues.push({
      id: 'missing_actions',
      section: 'actions',
      message:
        'Add at least one action step in execution order before activating.',
    });
  }

  for (const step of spec.orderedActions) {
    if (!isAllowedActionId(step.actionType) || step.description.trim().length < 4) {
      blockingIssues.push({
        id: `incomplete_step_${step.stepNumber}`,
        section: 'actions',
        message: `Step ${step.stepNumber} needs a clear description of what it does.`,
      });
    }

    if (step.actionType === 'drive_save_attachment') {
      const folder = step.config.destinationFolder;
      const hasRules =
        Array.isArray(step.config.organizationRules) &&
        step.config.organizationRules.length > 0;
      const hasContextualAi =
        step.config.aiContextRouting === true ||
        (typeof step.config.organizationInstructions === 'string' &&
          step.config.organizationInstructions.trim().length > 0) ||
        (typeof step.config.fallbackFolderName === 'string' &&
          !isPlaceholderTargetValue(step.config.fallbackFolderName));
      const hasDest = spec.destinationResources.some(
        (d) => d.serviceId === 'drive' && !isPlaceholderTargetValue(d.targetName)
      );
      if (
        isPlaceholderTargetValue(folder) &&
        !hasDest &&
        !hasRules &&
        !hasContextualAi
      ) {
        blockingIssues.push({
          id: `missing_folder_step_${step.stepNumber}`,
          section: 'actions',
          message: `Step ${step.stepNumber} ("${step.label}") needs a Google Drive destination folder, AI organisation instructions, or a custom rule.`,
        });
      }
    }

    if (step.actionType === 'drive_organize_or_rename_file') {
      const hasTargetFolder = !isPlaceholderTargetValue(step.config.targetFolder);
      const hasRules =
        Array.isArray(step.config.organizationRules) &&
        step.config.organizationRules.length > 0;
      const hasClassificationMapping =
        typeof step.config.classificationFolders === 'string' &&
        step.config.classificationFolders.trim().length > 0;
      const hasPattern =
        typeof step.config.namingPattern === 'string' &&
        step.config.namingPattern.trim().length > 0;
      const hasSuggest = step.config.suggestMeaningfulNames === true;
      const hasDest = spec.destinationResources.some(
        (d) => d.serviceId === 'drive' && !isPlaceholderTargetValue(d.targetName)
      );
      if (
        !hasTargetFolder &&
        !hasRules &&
        !hasClassificationMapping &&
        !hasPattern &&
        !hasSuggest &&
        !hasDest
      ) {
        blockingIssues.push({
          id: `missing_drive_rule_step_${step.stepNumber}`,
          section: 'actions',
          message: `Step ${step.stepNumber} ("${step.label}") needs a target folder, category mapping, naming rule, or custom organisation rule.`,
        });
      }
    }

    if (
      step.actionType === 'sheets_append_row' ||
      step.actionType === 'sheets_update_cells' ||
      step.actionType === 'sheets_clean_or_deduplicate' ||
      step.actionType === 'sheets_generate_calculations'
    ) {
      const sheetName = step.config.spreadsheetName ?? step.config.spreadsheetId;
      const hasDest = spec.destinationResources.some(
        (d) => d.serviceId === 'sheets' && !isPlaceholderTargetValue(d.targetName)
      );
      if (isPlaceholderTargetValue(sheetName) && !hasDest) {
        blockingIssues.push({
          id: `missing_sheet_step_${step.stepNumber}`,
          section: 'actions',
          message: `Step ${step.stepNumber} ("${step.label}") needs the name or ID of your target Google Spreadsheet.`,
        });
      }
    }
  }

  const hasDriveOrSheetsWriteAction = spec.orderedActions.some(
    (step) =>
      (step.serviceId === 'drive' || step.serviceId === 'sheets') &&
      ACTION_BY_ID[step.actionType]?.accessMode === 'write'
  );
  const hasConfiguredDriveRules = spec.orderedActions.some(
    (step) =>
      step.serviceId === 'drive' &&
      ((Array.isArray(step.config.organizationRules) &&
        step.config.organizationRules.length > 0) ||
        (typeof step.config.classificationFolders === 'string' &&
          step.config.classificationFolders.trim().length > 0) ||
        (typeof step.config.targetFolder === 'string' &&
          !isPlaceholderTargetValue(step.config.targetFolder)) ||
        (typeof step.config.destinationFolder === 'string' &&
          !isPlaceholderTargetValue(step.config.destinationFolder)) ||
        step.config.aiContextRouting === true ||
        (typeof step.config.organizationInstructions === 'string' &&
          step.config.organizationInstructions.trim().length > 0) ||
        (typeof step.config.fallbackFolderName === 'string' &&
          !isPlaceholderTargetValue(step.config.fallbackFolderName)) ||
        step.config.suggestMeaningfulNames === true)
  );
  if (
    hasDriveOrSheetsWriteAction &&
    !hasConfiguredDriveRules &&
    (spec.destinationResources.length === 0 ||
      spec.destinationResources.every((d) =>
        isPlaceholderTargetValue(d.targetName)
      ))
  ) {
    blockingIssues.push({
      id: 'missing_destination_resource',
      section: 'destinations',
      message:
        'Specify which file, Drive folder, spreadsheet, or calendar will be modified before activating.',
    });
  }

  if (
    !spec.executionSchedule.frequencySummary.trim() ||
    !spec.executionSchedule.intervalLabel.trim()
  ) {
    blockingIssues.push({
      id: 'missing_schedule',
      section: 'schedule',
      message: 'Specify how often this automation should run.',
    });
  } else if (spec.executionSchedule.mode !== 'event_driven') {
    const extractedSched = extractScheduleConfigFromSpec(spec);
    const schedValidation = validateScheduleConfig(extractedSched, {
      allowPastOnceMs: false,
    });
    if (!schedValidation.ok) {
      blockingIssues.push({
        id: 'invalid_schedule',
        section: 'schedule',
        message: schedValidation.error,
      });
    }
  }

  if (spec.requiredGoogleIntegrations.length === 0) {
    blockingIssues.push({
      id: 'missing_services',
      section: 'connections',
      message: 'At least one Google account must be involved.',
    });
  }

  let areConnectionsReady = true;
  for (const serviceId of spec.requiredGoogleIntegrations) {
    const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
    const conn = connections[serviceId];
    if (!conn || conn.status !== 'connected') {
      areConnectionsReady = false;
      blockingIssues.push({
        id: `unconnected_${serviceId}`,
        section: 'connections',
        message: `Connect your ${def.name} account in the Connection Centre before activating.`,
      });
    } else {
      const missingScopes = missingScopesByService?.[serviceId] ?? [];
      if (missingScopes.length > 0) {
        areConnectionsReady = false;
        blockingIssues.push({
          id: `scopes_${serviceId}`,
          section: 'connections',
          message: `Grant the additional ${def.name} permissions (${missingScopes.join(
            ', '
          )}) in the Connection Centre.`,
        });
      }
    }
  }

  const sensitiveRequirements = getSensitiveRequirementsForSpec(spec);
  const ackSet = new Set(acknowledgedCategories);
  const unacknowledged = sensitiveRequirements.filter(
    (req) => !ackSet.has(req.category)
  );
  const areApprovalsConfirmed = unacknowledged.length === 0;

  if (!areApprovalsConfirmed) {
    blockingIssues.push({
      id: 'pending_explicit_approvals',
      section: 'approvals',
      message: `Confirm explicit approval for ${unacknowledged
        .map((u) => u.title.toLowerCase())
        .join(', ')} below before activating.`,
    });
  }

  const coverageResult = validatePromptWorkflowCoverage(spec);
  for (const issue of coverageResult.blockingIssues) {
    blockingIssues.push(issue);
  }

  const isStructureComplete = blockingIssues.every(
    (issue) =>
      issue.section !== 'name' &&
      issue.section !== 'instruction' &&
      issue.section !== 'trigger' &&
      issue.section !== 'conditions' &&
      issue.section !== 'actions' &&
      issue.section !== 'destinations' &&
      issue.section !== 'schedule' &&
      issue.section !== 'coverage'
  );

  const riskWarnings: string[] = [
    ...sensitiveRequirements.map((r) => r.warning),
    ...spec.riskClassification.factors,
  ];

  return {
    isStructureComplete,
    areConnectionsReady,
    areApprovalsConfirmed,
    canActivate:
      isStructureComplete && areConnectionsReady && areApprovalsConfirmed,
    blockingIssues,
    sensitiveRequirements,
    riskWarnings: Array.from(new Set(riskWarnings)),
    coverageWarnings: coverageResult.warnings,
  };
}

export function validatePromptWorkflowCoverage(spec: StructuredWorkflowSpec): {
  blockingIssues: CompletenessIssue[];
  warnings: string[];
} {
  const blockingIssues: CompletenessIssue[] = [];
  const warnings: string[] = [];

  if (Array.isArray(spec.unsupportedNotes) && spec.unsupportedNotes.length > 0) {
    for (const note of spec.unsupportedNotes) {
      if (note.trim()) warnings.push(note.trim());
    }
  }

  const combinedPrompt = `${spec.instructionSummary ?? ''} ${
    spec.additionalInstructions ?? ''
  }`.toLowerCase();
  const actionIds = new Set(spec.orderedActions.map((a) => a.actionType));

  if (
    /\b(attachment|attachments)\b/.test(combinedPrompt) &&
    /\b(drive|folder|save|file|organis|organiz|sort|store)\b/.test(combinedPrompt) &&
    !actionIds.has('drive_save_attachment') &&
    !actionIds.has('drive_organize_or_rename_file')
  ) {
    blockingIssues.push({
      id: 'coverage_missing_attachment_save',
      section: 'coverage',
      message:
        'Your instruction asks to file or save email attachments into Google Drive, so include a "Save attachment to Drive" step before activating.',
    });
  }

  const mentionsSheetLogging =
    /\b(google sheets?|append\s+row|add\s+(?:a\s+)?row|log\s+(?:to|in|into)\s+(?:my\s+|a\s+)?(?:sheet|spreadsheet|ledger|tracker)|expense\s+(?:sheet|spreadsheet|tracker))\b/.test(
      combinedPrompt
    );
  if (
    mentionsSheetLogging &&
    !actionIds.has('sheets_read_data') &&
    !actionIds.has('sheets_append_row') &&
    !actionIds.has('sheets_update_cells') &&
    !actionIds.has('sheets_clean_or_deduplicate') &&
    !actionIds.has('sheets_generate_calculations') &&
    !actionIds.has('sheets_generate_summary_report') &&
    !actionIds.has('sheets_compare_data')
  ) {
    blockingIssues.push({
      id: 'coverage_missing_sheets_action',
      section: 'coverage',
      message:
        'Your instruction mentions reading or updating Google Sheets, but no Google Sheets step is currently in the workflow.',
    });
  }

  if (
    /\b(auto-?send|send\s+(?:it\s+|them\s+)?automatically|automatically\s+send)\b/.test(
      combinedPrompt
    ) &&
    !/\bdrafts?\b/.test(combinedPrompt) &&
    !actionIds.has('gmail_send_email')
  ) {
    blockingIssues.push({
      id: 'coverage_missing_auto_send',
      section: 'coverage',
      message:
        'Your instruction asks to send email replies automatically, so add a "Send Gmail email" step (or switch back to drafts).',
    });
  }

  if (
    /\b(calendar\s+conflict|overlapping\s+meetings?|double-?book)\b/.test(
      combinedPrompt
    ) &&
    !actionIds.has('calendar_detect_conflicts') &&
    !actionIds.has('calendar_send_reminder_summary')
  ) {
    warnings.push(
      'Your prompt mentions calendar conflicts, yet no Calendar conflict-check step is included.'
    );
  }
  if (
    /\b(availability|freebusy|open\s+slots?|suggest\s+.*slots?)\b/.test(
      combinedPrompt
    ) &&
    !actionIds.has('calendar_check_availability') &&
    !actionIds.has('calendar_suggest_slots') &&
    !actionIds.has('calendar_create_event_proposal') &&
    !actionIds.has('calendar_update_event')
  ) {
    warnings.push(
      'Your prompt asks to check availability or suggest open slots, yet no Calendar availability or slot-suggestion step is included.'
    );
  }

  const externalToolMatches = combinedPrompt.match(
    /\b(slack|whatsapp|discord|notion|trello|jira|hubspot|salesforce|telegram|sms|airtable|zapier|shopify|stripe|dropbox|onedrive|microsoft teams)\b/gi
  );
  if (externalToolMatches && externalToolMatches.length > 0) {
    const names = Array.from(
      new Set(externalToolMatches.map((m) => m.trim()))
    ).join(', ');
    const noteText = `Direct integration with ${names} is not supported; FlowPilot can only run actions across Gmail, Drive, Sheets, and Calendar.`;
    if (!warnings.some((w) => w.toLowerCase().includes(names.toLowerCase()))) {
      warnings.push(noteText);
    }
  }

  return {
    blockingIssues,
    warnings: Array.from(new Set(warnings)),
  };
}

function inferTriggerFromText(
  services: GoogleServiceId[],
  instruction: string,
  triggerTypeHint?: string
): AllowedTriggerId {
  if (isAllowedTriggerId(triggerTypeHint)) return triggerTypeHint;
  const lower = instruction.toLowerCase();
  const hasExplicitSchedule =
    /\b(every\s+(?:hour|day|evening|morning|night|afternoon|weekday|week|month)|each\s+(?:evening|morning|day|week|month)|daily|weekly|monthly|hourly)\b/.test(
      lower
    );
  if (
    hasExplicitSchedule &&
    !services.includes('gmail') &&
    !services.includes('calendar')
  ) {
    return 'scheduled_interval';
  }
  if (services.includes('gmail')) {
    if (lower.includes('attachment') || lower.includes('pdf')) {
      return 'gmail_attachment_received';
    }
    if (lower.includes('unanswered') || lower.includes('follow-up') || lower.includes('waiting')) {
      return 'gmail_thread_unanswered';
    }
    return 'gmail_message_received';
  }
  if (services.includes('drive')) return 'drive_file_added';
  if (services.includes('sheets')) return 'sheets_row_added_or_updated';
  if (services.includes('calendar')) {
    return lower.includes('conflict') || lower.includes('past')
      ? 'calendar_schedule_check'
      : 'calendar_event_upcoming';
  }
  return 'scheduled_interval';
}

function inferActionsFromTemplateIdOrText(
  templateId: string | undefined,
  services: GoogleServiceId[],
  instruction: string
): StructuredOrderedAction[] {
  const mapByTemplate: Record<string, AllowedActionId[]> = {
    'gmail-identify-important-emails': ['gmail_classify_and_label'],
    'gmail-prepare-followup-drafts': ['gmail_classify_and_label', 'gmail_create_draft'],
    'gmail-categorise-incoming-emails': ['gmail_classify_and_label'],
    'gmail-extract-invoice-info': ['gmail_search_messages', 'gmail_extract_fields', 'sheets_append_row'],
    'gmail-drive-sheets-invoice-processing': [
      'gmail_search_messages',
      'gmail_extract_fields',
      'drive_save_attachment',
      'sheets_append_row',
    ],
    'drive-ai-classify-and-organise': [
      'drive_search_files',
      'drive_read_and_analyze_files',
      'drive_classify_documents',
      'drive_detect_duplicates',
      'drive_organize_or_rename_file',
    ],
    'drive-organise-incoming-files': [
      'drive_search_files',
      'drive_read_and_analyze_files',
      'drive_organize_or_rename_file',
    ],
    'drive-detect-duplicate-files': [
      'drive_search_files',
      'drive_detect_duplicates',
      'drive_identify_old_files',
    ],
    'drive-rename-files-rules': [
      'drive_search_files',
      'drive_read_and_analyze_files',
      'drive_suggest_filenames',
      'drive_organize_or_rename_file',
    ],
    'drive-save-email-attachments': ['gmail_search_messages', 'drive_save_attachment'],
    'sheets-clean-spreadsheet-data': ['sheets_clean_or_deduplicate'],
    'sheets-detect-duplicate-rows': ['sheets_clean_or_deduplicate'],
    'sheets-daily-sales-summary': ['sheets_generate_summary_report', 'sheets_append_row'],
    'sheets-create-reports': ['sheets_generate_summary_report'],
    'calendar-ai-gmail-scheduling': [
      'gmail_search_messages',
      'calendar_suggest_slots',
      'gmail_create_draft',
      'calendar_create_event_proposal',
    ],
    'calendar-events-from-email': [
      'gmail_extract_fields',
      'calendar_check_availability',
      'calendar_create_event_proposal',
    ],
    'calendar-check-availability-slots': [
      'calendar_read_events',
      'calendar_check_availability',
      'calendar_suggest_slots',
    ],
    'calendar-detect-conflicts': ['calendar_detect_conflicts', 'calendar_suggest_slots'],
    'calendar-manage-changes-safely': [
      'calendar_read_events',
      'calendar_check_availability',
      'calendar_update_event',
    ],
    'calendar-meeting-reminders': ['calendar_send_reminder_summary'],
    'calendar-followup-tasks': ['calendar_send_reminder_summary'],
  };

  let actionIds: AllowedActionId[] | undefined = templateId
    ? mapByTemplate[templateId]
    : undefined;

  if (!actionIds) {
    const inferred: AllowedActionId[] = [];
    const lower = instruction.toLowerCase();
    const isInvoiceFlow = /\b(invoice|invoices|receipt|receipts|billing)\b/.test(lower);
    const isGmailCalendarSchedulingFlow =
      services.includes('gmail') &&
      services.includes('calendar') &&
      /\b(meeting|meetings|schedule|scheduling|book|appointment|call|availability|available\s+times?|available\s+slots?|working\s+hours)\b/.test(
        lower
      ) &&
      !/\b(cancel\s+(?:the\s+)?(?:meeting|event)|prep\s+brief|reminder\s+summary)\b/.test(
        lower
      );

    if (isGmailCalendarSchedulingFlow) {
      actionIds = [
        'gmail_search_messages',
        'calendar_suggest_slots',
        'gmail_create_draft',
        'calendar_create_event_proposal',
      ];
    }

    if (!actionIds && services.includes('gmail')) {
      if (
        isInvoiceFlow ||
        lower.includes('search') ||
        lower.includes('find email') ||
        lower.includes('detect')
      ) {
        inferred.push('gmail_search_messages');
      }
      if (lower.includes('follow-up') || lower.includes('unanswered') || lower.includes('waiting')) {
        inferred.push('gmail_detect_followups');
      }
      if (lower.includes('invoice') || lower.includes('extract') || lower.includes('meeting')) {
        inferred.push('gmail_extract_fields');
      } else if (!inferred.includes('gmail_search_messages')) {
        inferred.push('gmail_classify_and_label');
      }
      const extractedGmail = extractGmailConstraintsFromText(instruction);
      if (
        extractedGmail.autoSend ||
        (/\b(send email|send reply|dispatch email|send\s+(?:it\s+|them\s+)?automatically|automatically\s+send|auto-?send|send\s+(?:and\s+reply\s+)?instantly)\b/i.test(
          lower
        ) &&
          !/\bdrafts?\b/i.test(lower))
      ) {
        inferred.push('gmail_send_email');
      } else if (lower.includes('draft') || lower.includes('follow-up') || lower.includes('reply')) {
        inferred.push('gmail_create_draft');
      }
    }
    if (services.includes('drive')) {
      const wantsGmailAttachmentSave =
        services.includes('gmail') ||
        /\b(gmail attachment|email attachment|save attachment)\b/.test(lower);
      if (wantsGmailAttachmentSave) {
        inferred.push('drive_save_attachment');
      } else {
        if (/\b(search|find|list|scan|file type|identify type|new pdf|upload)\b/.test(lower)) {
          inferred.push('drive_search_files');
        }
        if (/\b(read|metadata|content|analyze|analyse|identify whether|pdf)\b/.test(lower)) {
          inferred.push('drive_read_and_analyze_files');
        }
        if (/\b(classif|categoris|categoriz|identify whether|invoice|receipt|contract|report)\b/.test(lower)) {
          inferred.push('drive_classify_documents');
        }
        if (/\b(suggest|meaningful filename|meaningful name)\b/.test(lower)) {
          inferred.push('drive_suggest_filenames');
        }
        if (/\b(duplicate|copies|checksum)\b/.test(lower) || /\b(classif|organis|organiz)\b/.test(lower)) {
          inferred.push('drive_detect_duplicates');
        }
        if (/\b(old|unused|stale|inactive)\b/.test(lower)) {
          inferred.push('drive_identify_old_files');
        }
        if (/\b(organis|organiz|move|rename|sort|folder rule|appropriate folder)\b/.test(lower)) {
          inferred.push('drive_organize_or_rename_file');
        }
        if (!inferred.some((id) => id.startsWith('drive_'))) {
          inferred.push('drive_search_files', 'drive_organize_or_rename_file');
        }
      }
    }
    if (services.includes('sheets')) {
      const isTwoSheetComparison =
        /\b(compare|diff|mismatch|reconcil)\b/.test(lower) &&
        /\b(two|sheets?|tabs?|spreadsheets?|worksheets?)\b/.test(lower) &&
        !/\b(yesterday|last week|last month|prior period|prepare a report|prepare report)\b/.test(
          lower
        );
      const isAutomatedReporting =
        /\b(report|summary|digest)\b/.test(lower) ||
        (/\b(analyse|analyze|calculate|metrics?|revenue|orders?|average order value|aov|kpi)\b/.test(
          lower
        ) &&
          /\b(today|yesterday|this week|last week|last month|daily|weekly|monthly|every\s+(?:evening|morning|day|week|month)|compare)\b/.test(
            lower
          ));

      if (isTwoSheetComparison) {
        inferred.push('sheets_compare_data');
      } else if (isAutomatedReporting && !isInvoiceFlow) {
        inferred.push('sheets_generate_summary_report');
      } else if (/\b(calculat|formula|sum|average|margin)\b/.test(lower) && !isInvoiceFlow) {
        inferred.push('sheets_generate_calculations');
      } else if (/\b(update\s+cell|edit\s+cell|selected\s+cell)\b/.test(lower)) {
        inferred.push('sheets_update_cells');
      } else if (
        /\b(clean|deduplicat|duplicate|missing|standardis|standardiz|normalis)\b/.test(
          lower
        ) &&
        !isInvoiceFlow
      ) {
        inferred.push('sheets_clean_or_deduplicate');
      } else if (lower.includes('report') || lower.includes('summary')) {
        inferred.push('sheets_generate_summary_report');
      } else if (/\b(read|inspect|scan)\b/.test(lower) && !lower.includes('append') && !lower.includes('add row')) {
        inferred.push('sheets_read_data');
      } else {
        inferred.push('sheets_append_row');
      }
    }
    if (!actionIds && services.includes('calendar')) {
      if (/\b(read|list|scan|view)\b.*\b(events?|calendar|meetings?|schedule)\b/.test(lower)) {
        inferred.push('calendar_read_events');
      }
      if (/\b(availab|freebusy|free\s+time|working\s+hours)\b/.test(lower)) {
        inferred.push('calendar_check_availability');
      }
      if (lower.includes('conflict') || lower.includes('overlap') || lower.includes('double-book')) {
        inferred.push('calendar_detect_conflicts');
      }
      if (/\b(suggest|open\s+slots?|available\s+slots?|time\s+slots?|free\s+slots?)\b/.test(lower)) {
        inferred.push('calendar_suggest_slots');
      }
      if (/\b(create|schedule|book)\b.*\b(event|meeting|call|invite)\b/.test(lower) || lower.includes('schedule event')) {
        if (!inferred.includes('calendar_check_availability')) {
          inferred.push('calendar_check_availability');
        }
        inferred.push('calendar_create_event_proposal');
      }
      if (/\b(reschedule|move|update|modify|edit)\b.*\b(event|meeting|call|invite)\b/.test(lower)) {
        if (!inferred.includes('calendar_check_availability')) {
          inferred.push('calendar_check_availability');
        }
        inferred.push('calendar_update_event');
      }
      if (/\b(cancel|delete|remove)\b.*\b(event|meeting|call|invite)\b/.test(lower)) {
        inferred.push('calendar_cancel_event');
      }
      if (/\b(set|add|configure|update)\b.*\b(reminders?)\b/.test(lower)) {
        inferred.push('calendar_set_reminders');
      }
      if (!inferred.some((id) => id.startsWith('calendar_')) || /\b(upcoming|brief|prep)\b/.test(lower)) {
        inferred.push('calendar_send_reminder_summary');
      }
    }
    if (!actionIds) {
      actionIds = inferred.length > 0 ? inferred : ['gmail_classify_and_label'];
    }
  }

  return actionIds.map((actionType, idx) => {
    const def = ACTION_BY_ID[actionType];
    return {
      stepNumber: idx + 1,
      actionType,
      serviceId: def.serviceId,
      label: def.label,
      description: def.description,
      config: {},
    };
  });
}

function computeRiskClassificationFromActions(
  actions: StructuredOrderedAction[],
  riskHint?: RiskLevel
): { level: RiskLevel; summary: string; factors: string[] } {
  let maxWeight = riskHint === 'high' ? 2 : riskHint === 'medium' ? 1 : 0;
  for (const act of actions) {
    const def = ACTION_BY_ID[act.actionType];
    const weight =
      def?.baseRisk === 'high' ? 2 : def?.baseRisk === 'medium' ? 1 : 0;
    if (weight > maxWeight) maxWeight = weight;
  }

  const level: RiskLevel =
    maxWeight >= 2 ? 'high' : maxWeight === 1 ? 'medium' : 'low';

  const summary =
    level === 'high'
      ? 'Careful review needed: this workflow modifies or cleans existing workspace records and creates approval tasks.'
      : level === 'medium'
        ? 'Moderate impact: creates drafts, Drive files, spreadsheet rows, or Calendar proposals when approved.'
        : 'Low risk: read-only scanning and summaries with no destructive edits.';

  const factors: string[] = [
    'Matching rules determine which emails, files, or rows are included when the workflow runs.',
  ];
  if (level !== 'low') {
    factors.push(
      'Sensitive actions (such as sending emails, overwriting/deleting files, or editing records) require your explicit approval.'
    );
  }

  return { level, summary, factors };
}

export function buildStructuredSpecFromTemplate(
  template: AutomationTemplate,
  fieldValues: Record<string, string>,
  customName?: string,
  customInstruction?: string
): StructuredWorkflowSpec {
  const triggerType = inferTriggerFromText(
    template.requiredServices,
    template.trigger
  );
  const triggerDef = TRIGGER_BY_ID[triggerType];
  const instruction = (
    customInstruction?.trim() || template.buildInstruction(fieldValues)
  ).slice(0, 500);
  const orderedActions = inferActionsFromTemplateIdOrText(
    template.id,
    template.requiredServices,
    instruction
  );

  // Hydrate key configs from template custom fields
  const firstFolder =
    fieldValues.destinationFolder ||
    fieldValues.folderName ||
    fieldValues.sourceFolder ||
    '';
  const firstSheet =
    fieldValues.targetSheet ||
    fieldValues.workbookName ||
    fieldValues.salesSheet ||
    fieldValues.sourceSheet ||
    '';
  const firstCalendar = fieldValues.targetCalendar || 'Primary calendar';
  const isInvoiceTemplate =
    template.id === 'gmail-drive-sheets-invoice-processing' ||
    template.id === 'gmail-extract-invoice-info';
  const matchKeywords = fieldValues.matchQuery?.trim() || '';
  const senderFilterVal = fieldValues.senderFilter?.trim() || '';
  const attachmentTypesVal =
    fieldValues.attachmentTypes?.trim() ||
    (template.id === 'gmail-drive-sheets-invoice-processing' ? 'pdf' : '');

  for (const step of orderedActions) {
    const cfg: SafeConfigMap = {};
    if (step.actionType === 'gmail_search_messages') {
      if (senderFilterVal) cfg.senderFilter = senderFilterVal;
      if (matchKeywords) {
        cfg.keywords = matchKeywords;
      } else if (template.id === 'calendar-ai-gmail-scheduling') {
        cfg.keywords =
          'meeting, schedule, call, meet, calendar, availability, available, sync, chat, appointment, coffee, demo, book';
      }
      if (attachmentTypesVal) cfg.attachmentTypes = attachmentTypesVal;
      if (isInvoiceTemplate) cfg.invoiceOnly = true;
    }
    if (step.actionType === 'gmail_extract_fields') {
      if (fieldValues.fieldsToExtract?.trim()) {
        cfg.fieldsToExtract = fieldValues.fieldsToExtract.trim();
      } else if (isInvoiceTemplate) {
        cfg.fieldsToExtract =
          'invoiceNumber, vendor, date, dueDate, currency, totalAmount';
      }
      if (fieldValues.requiredFields?.trim()) {
        cfg.requiredFields = fieldValues.requiredFields.trim();
      } else if (isInvoiceTemplate) {
        cfg.requiredFields =
          'invoiceNumber, vendor, date, dueDate, currency, totalAmount';
      }
      if (isInvoiceTemplate) {
        cfg.invoiceOnly = true;
        cfg.detectPdfAttachments = true;
        cfg.requireApprovalWhenUnclear = true;
        cfg.skipDuplicates = true;
      }
    }
    if (step.actionType === 'drive_search_files') {
      const folderScope =
        fieldValues.sourceFolder ||
        fieldValues.folderName ||
        fieldValues.targetScope ||
        '';
      if (folderScope && !/^all$/i.test(folderScope.trim())) {
        cfg.folderName = folderScope.trim();
      }
      if (fieldValues.fileTypes?.trim()) {
        cfg.fileTypes = fieldValues.fileTypes.trim();
      }
      cfg.includeSharedDrives = true;
      cfg.maxFiles = 100;
    }
    if (step.actionType === 'drive_read_and_analyze_files') {
      if (fieldValues.fileTypes?.trim()) {
        cfg.fileTypes = fieldValues.fileTypes.trim();
      }
      cfg.includeSharedDrives = true;
      cfg.maxFiles = 40;
    }
    if (step.actionType === 'drive_classify_documents') {
      const src = fieldValues.sourceFolder?.trim() || fieldValues.folderName?.trim();
      if (src && !/^all$/i.test(src)) cfg.sourceFolder = src;
      if (fieldValues.fileTypes?.trim()) cfg.fileTypes = fieldValues.fileTypes.trim();
      cfg.categories = 'invoice, receipt, contract, report';
      cfg.classificationFolders =
        fieldValues.classificationFolders?.trim() ||
        'invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports';
      cfg.askWhenUncertain = true;
      cfg.confidenceThreshold = 0.72;
      cfg.includeSharedDrives = true;
      cfg.maxFiles = 40;
    }
    if (step.actionType === 'drive_suggest_filenames') {
      if (fieldValues.pattern?.trim()) {
        cfg.namingPattern = fieldValues.pattern.trim();
      }
      cfg.maxFiles = 20;
    }
    if (step.actionType === 'drive_detect_duplicates') {
      cfg.matchBy = 'all';
      cfg.includeSharedDrives = true;
      cfg.maxFiles = 150;
    }
    if (step.actionType === 'drive_identify_old_files') {
      const days = Number.parseInt(fieldValues.inactiveDays || '90', 10);
      cfg.inactiveDays = Number.isFinite(days) && days > 0 ? days : 90;
      cfg.includeSharedDrives = true;
      cfg.maxFiles = 150;
    }
    if (step.actionType === 'drive_save_attachment') {
      if (firstFolder) cfg.destinationFolder = firstFolder;
      if (fieldValues.filenameTemplate?.trim()) {
        cfg.filenameTemplate = fieldValues.filenameTemplate.trim();
      }
      if (attachmentTypesVal) cfg.attachmentTypes = attachmentTypesVal;
      cfg.includeSharedDrives = true;
      cfg.skipDuplicates = true;
      if (isInvoiceTemplate) {
        cfg.invoiceOnly = true;
      }
    }
    if (step.actionType === 'drive_organize_or_rename_file') {
      const src = fieldValues.sourceFolder?.trim() || fieldValues.folderName?.trim();
      if (src && !/^all$/i.test(src)) cfg.sourceFolder = src;
      const dest = fieldValues.targetFolder?.trim() || firstFolder;
      if (dest && !/^all$/i.test(dest)) cfg.targetFolder = dest;
      if (fieldValues.pattern?.trim()) cfg.namingPattern = fieldValues.pattern.trim();
      if (template.id === 'drive-rename-files-rules' && !fieldValues.pattern?.trim()) {
        cfg.suggestMeaningfulNames = true;
      }
      if (template.id === 'drive-ai-classify-and-organise') {
        if (fieldValues.fileTypes?.trim()) cfg.fileTypes = fieldValues.fileTypes.trim();
        cfg.categories = 'invoice, receipt, contract, report';
        cfg.classificationFolders =
          fieldValues.classificationFolders?.trim() ||
          'invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports';
        cfg.askWhenUncertain = true;
        cfg.confidenceThreshold = 0.72;
        cfg.skipDuplicates = true;
      }
      if (template.id === 'drive-organise-incoming-files') {
        cfg.organizationRules = [
          'type=pdf; keywords=invoice,receipt => folder=Finance/Invoices',
          'type=spreadsheet => folder=Finance/Reports',
          'type=document,presentation => folder=Projects',
        ];
      }
      cfg.previewBeforeApply = true;
      cfg.respectOwnership = true;
      cfg.includeSharedDrives = true;
    }
    if (
      step.actionType === 'sheets_read_data' ||
      step.actionType === 'sheets_append_row' ||
      step.actionType === 'sheets_update_cells' ||
      step.actionType === 'sheets_clean_or_deduplicate' ||
      step.actionType === 'sheets_generate_calculations' ||
      step.actionType === 'sheets_generate_summary_report' ||
      step.actionType === 'sheets_compare_data'
    ) {
      if (firstSheet) cfg.spreadsheetName = firstSheet;
      if (fieldValues.sheetTab?.trim()) {
        cfg.sheetTab = fieldValues.sheetTab.trim();
      }
      if (step.actionType === 'sheets_append_row') {
        if (fieldValues.duplicateCheckBy?.trim()) {
          cfg.duplicateCheckBy = fieldValues.duplicateCheckBy.trim();
        }
        if (isInvoiceTemplate) {
          cfg.skipDuplicates = true;
        }
      }
      if (
        step.actionType === 'sheets_update_cells' ||
        step.actionType === 'sheets_clean_or_deduplicate' ||
        step.actionType === 'sheets_generate_calculations'
      ) {
        cfg.previewBeforeApply = true;
      }
      if (step.actionType === 'sheets_generate_summary_report') {
        if (fieldValues.metrics?.trim()) {
          cfg.metrics = fieldValues.metrics.trim();
        }
        if (fieldValues.comparisonPeriod?.trim()) {
          cfg.comparisonPeriod = fieldValues.comparisonPeriod.trim();
        } else if (template.id === 'sheets-daily-sales-summary') {
          cfg.comparisonPeriod = 'today_vs_yesterday';
        }
        if (fieldValues.reportDestination?.trim()) {
          cfg.reportDestination = fieldValues.reportDestination.trim();
          if (fieldValues.reportDestination.toLowerCase().includes('sheets_tab')) {
            cfg.writeSummaryTab = true;
          }
        }
        if (fieldValues.destinationTarget?.trim()) {
          cfg.destinationTarget = fieldValues.destinationTarget.trim();
        }
      }
    }
    if (step.actionType === 'gmail_create_draft' && fieldValues.tone) {
      cfg.tone = fieldValues.tone;
    }
    if (step.serviceId === 'calendar') {
      cfg.calendarName = firstCalendar;
      const durMatch = /\d+/.exec(fieldValues.defaultDuration || fieldValues.duration || '');
      if (durMatch) {
        const d = Number.parseInt(durMatch[0], 10);
        if (Number.isFinite(d) && d >= 5 && d <= 480) cfg.durationMinutes = d;
      }
      const bufMatch =
        /(\d+)\s*(?:min|minute)/i.exec(fieldValues.workingHours || fieldValues.bufferRule || '') ||
        /\d+/.exec(fieldValues.bufferRule || '');
      if (bufMatch) {
        const b = Number.parseInt(bufMatch[1] ?? bufMatch[0], 10);
        if (Number.isFinite(b) && b >= 0 && b <= 180) cfg.bufferMinutes = b;
      }
      const whMatch =
        /\b([01]?\d|2[0-3]):([0-5]\d)\s*(?:-|to|–|—)\s*([01]?\d|2[0-3]):([0-5]\d)\b/.exec(
          fieldValues.workingHours || ''
        );
      if (
        whMatch &&
        (step.actionType === 'calendar_suggest_slots' ||
          step.actionType === 'calendar_check_availability')
      ) {
        cfg.workingHoursStart = `${whMatch[1].padStart(2, '0')}:${whMatch[2]}`;
        cfg.workingHoursEnd = `${whMatch[3].padStart(2, '0')}:${whMatch[4]}`;
      }
      if (step.actionType === 'calendar_suggest_slots') {
        const slotCount = Number.parseInt(fieldValues.defaultSlots || '3', 10);
        cfg.maxSlots =
          Number.isFinite(slotCount) && slotCount >= 1 && slotCount <= 8
            ? slotCount
            : 3;
      }
      if (fieldValues.targetEventQuery?.trim()) {
        cfg.targetEventQuery = fieldValues.targetEventQuery.trim();
      }
    }
    step.config = cfg;
  }

  const destinationResources: DestinationResourceSpec[] = [];
  if (firstFolder && template.requiredServices.includes('drive')) {
    destinationResources.push({
      serviceId: 'drive',
      resourceType: 'Google Drive folder',
      targetName: firstFolder,
      detail: 'Files or attachments handled by this automation go here.',
    });
  }
  if (firstSheet && template.requiredServices.includes('sheets')) {
    destinationResources.push({
      serviceId: 'sheets',
      resourceType: 'Google Spreadsheet',
      targetName: firstSheet,
      detail: 'Rows or summaries are read from or added to this spreadsheet.',
    });
  }
  if (template.requiredServices.includes('calendar')) {
    destinationResources.push({
      serviceId: 'calendar',
      resourceType: 'Google Calendar',
      targetName: firstCalendar,
      detail: 'Events and reminders reference this calendar.',
    });
  }
  if (destinationResources.length === 0) {
    const primary = template.requiredServices[0];
    destinationResources.push({
      serviceId: primary,
      resourceType: `${GOOGLE_INTEGRATION_BY_ID[primary].name} workspace`,
      targetName:
        primary === 'gmail' ? 'Primary Gmail inbox & Drafts' : 'Connected Google Drive',
      detail: template.problemSolved,
    });
  }

  const risk = computeRiskClassificationFromActions(orderedActions);
  const permissions = recomputePermissionsForWorkflow(
    template.requiredServices,
    orderedActions,
    triggerType
  );

  const triggerConfig: SafeConfigMap = Object.fromEntries(
    Object.entries(fieldValues).filter(
      ([k, v]) =>
        v.trim().length > 0 && triggerDef.allowedConfigKeys.includes(k)
    )
  );
  if (matchKeywords && triggerDef.allowedConfigKeys.includes('keywords')) {
    triggerConfig.keywords = matchKeywords;
  }
  if (isInvoiceTemplate && triggerDef.allowedConfigKeys.includes('invoiceOnly')) {
    triggerConfig.invoiceOnly = true;
  }
  if (attachmentTypesVal && triggerDef.allowedConfigKeys.includes('attachmentTypes')) {
    triggerConfig.attachmentTypes = attachmentTypesVal;
  }

  const conditions = isInvoiceTemplate
    ? [
        `Email matches criteria (${matchKeywords || 'invoice, receipt'})${
          senderFilterVal ? ` from "${senderFilterVal}"` : ''
        }.`,
        'Includes PDF invoice attachment; pauses for approval if required fields are unclear.',
        'Prevents duplicate inserts across existing spreadsheet rows and processed invoice IDs.',
      ]
    : [template.trigger];

  return {
    id: template.id,
    workflowName: (customName?.trim() || template.title).slice(0, 120),
    description: template.problemSolved,
    instructionSummary: instruction,
    triggerType,
    triggerLabel: triggerDef.label,
    triggerConfig,
    requiredGoogleIntegrations: template.requiredServices,
    conditions,
    orderedActions,
    inputData: template.customFields.map(
      (f) => `${f.label}: ${fieldValues[f.key] || f.defaultValue}`
    ),
    destinationResources,
    executionSchedule: {
      mode:
        triggerType === 'scheduled_interval' ||
        triggerType === 'calendar_schedule_check' ||
        triggerType === 'gmail_thread_unanswered'
          ? 'daily'
          : 'event_driven',
      intervalLabel:
        triggerType === 'scheduled_interval' ||
        triggerType === 'calendar_schedule_check' ||
        triggerType === 'gmail_thread_unanswered'
          ? 'Daily'
          : 'When triggered',
      frequencySummary: template.trigger,
    },
    approvalRequirements: {
      requiresExplicitActivation: true,
      requiresHumanReviewBeforeExecution: orderedActions.some((a) =>
        actionCreatesApprovalTask(a, instruction)
      ),
      requiredApprovalSteps: [
        'Explicit user review and approval required before activating.',
        'Sensitive actions create an Approval Task for confirmation instead of running silently.',
      ],
      permissions,
    },
    riskClassification: risk,
    duplicateHandling: {
      enabled: true,
      matchBy: orderedActions.some((a) => a.actionType === 'drive_save_attachment')
        ? 'message_and_checksum'
        : orderedActions.some((a) => a.serviceId === 'drive')
          ? 'checksum'
          : 'message_id',
      skipSilent: true,
      summary:
        'Remember previously processed items persistently and skip duplicates silently without re-uploading or repeated reporting.',
    },
    errorHandling: {
      maxRetries: 2,
      fallbackBehavior: orderedActions.some(
        (a) => a.actionType === 'drive_save_attachment'
      )
        ? 'fallback_folder'
        : 'skip_failed_item_continue',
      fallbackFolderName: 'Other Attachments',
      notifyOnFailure: true,
      summary:
        'Retry transient errors automatically, preserve step checkpoints on failure, and route uncertain attachments safely.',
    },
  };
}

function stripEmptyConfigStrings(config: SafeConfigMap | undefined): SafeConfigMap {
  if (!config || typeof config !== 'object') return {};
  const cleaned: SafeConfigMap = {};
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) cleaned[key] = trimmed;
    } else if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

export function buildStructuredSpecFromWorkflowData(input: {
  id: string;
  name: string;
  instruction: string;
  services: GoogleServiceId[];
  triggerType?: string;
  riskLevel?: RiskLevel;
  scheduleLabel?: string;
  workflowPlan?: StructuredWorkflowSpec;
}): StructuredWorkflowSpec {
  if (input.workflowPlan && Array.isArray(input.workflowPlan.orderedActions)) {
    const hasDraftStep = input.workflowPlan.orderedActions.some(
      (a) => a.actionType === 'gmail_create_draft'
    );
    const normalizedDestinations = (
      input.workflowPlan.destinationResources ?? []
    ).map((dest) => {
      if (!isPlaceholderTargetValue(dest.targetName)) return dest;
      if (dest.serviceId === 'gmail') {
        return {
          ...dest,
          targetName: hasDraftStep
            ? 'Primary Gmail inbox & Drafts'
            : 'Primary Gmail mailbox',
        };
      }
      if (dest.serviceId === 'calendar') {
        return {
          ...dest,
          targetName: 'Primary calendar',
        };
      }
      return dest;
    });

    const normalizedActions = input.workflowPlan.orderedActions.map((act) => ({
      ...act,
      config: stripEmptyConfigStrings(act.config),
    }));
    const existingLogic = normalizeConditionalLogic(
      input.workflowPlan.conditionLogic,
      normalizedActions.length
    );

    const existingSpec: StructuredWorkflowSpec = {
      ...input.workflowPlan,
      workflowName: input.name || input.workflowPlan.workflowName,
      instructionSummary:
        input.instruction || input.workflowPlan.instructionSummary,
      triggerConfig: stripEmptyConfigStrings(input.workflowPlan.triggerConfig),
      orderedActions: normalizedActions,
      ...(existingLogic ? { conditionLogic: existingLogic } : {}),
      destinationResources: normalizedDestinations,
      requiredGoogleIntegrations:
        input.services.length > 0
          ? input.services
          : input.workflowPlan.requiredGoogleIntegrations,
    };
    if (!existingSpec.conditionLogic) {
      const inferred = inferConditionLogicFromPrompt(
        existingSpec.instructionSummary,
        existingSpec.orderedActions
      );
      if (inferred.conditionLogic) {
        existingSpec.conditionLogic = inferred.conditionLogic;
        existingSpec.orderedActions = inferred.updatedActions;
        const summaries = buildConditionSummaryList(
          inferred.conditionLogic,
          inferred.updatedActions
        );
        if (summaries.length > 0) {
          existingSpec.conditions = summaries;
        }
      }
    }
    if (
      existingSpec.executionSchedule &&
      !existingSpec.executionSchedule.timezone
    ) {
      const extracted = extractScheduleConfigFromSpec(existingSpec);
      const formatted = buildExecutionScheduleSpecFromConfig(extracted);
      existingSpec.executionSchedule = {
        ...formatted,
        intervalLabel:
          existingSpec.executionSchedule.intervalLabel || formatted.intervalLabel,
        frequencySummary:
          existingSpec.executionSchedule.frequencySummary ||
          formatted.frequencySummary,
      };
    }
    return existingSpec;
  }

  const services: GoogleServiceId[] =
    input.services.length > 0 ? input.services : ['gmail'];
  const triggerType = inferTriggerFromText(
    services,
    input.instruction,
    input.triggerType
  );
  const triggerDef = TRIGGER_BY_ID[triggerType];
  const orderedActions = inferActionsFromTemplateIdOrText(
    undefined,
    services,
    input.instruction
  );

  // Try extracting quoted folder/sheet names from instruction so legacy workflows carry real targets
  const quotedMatch = input.instruction.match(/"([^"]{2,80})"/);
  const extractedTarget = quotedMatch?.[1]?.trim();

  for (const step of orderedActions) {
    if (
      (step.actionType === 'drive_save_attachment' ||
        step.actionType === 'drive_organize_or_rename_file') &&
      extractedTarget &&
      step.serviceId === 'drive'
    ) {
      step.config =
        step.actionType === 'drive_save_attachment'
          ? { destinationFolder: extractedTarget }
          : { targetFolder: extractedTarget };
    }
    if (
      (step.actionType === 'sheets_read_data' ||
        step.actionType === 'sheets_append_row' ||
        step.actionType === 'sheets_update_cells' ||
        step.actionType === 'sheets_clean_or_deduplicate' ||
        step.actionType === 'sheets_generate_calculations' ||
        step.actionType === 'sheets_generate_summary_report' ||
        step.actionType === 'sheets_compare_data') &&
      extractedTarget &&
      step.serviceId === 'sheets'
    ) {
      step.config = { spreadsheetName: extractedTarget };
    }
  }

  const destinationResources: DestinationResourceSpec[] = services.map((svc) => {
    const def = GOOGLE_INTEGRATION_BY_ID[svc];
    return {
      serviceId: svc,
      resourceType:
        svc === 'gmail'
          ? 'Gmail mailbox & Drafts'
          : svc === 'drive'
            ? 'Google Drive folder'
            : svc === 'sheets'
              ? 'Google Spreadsheet'
              : 'Google Calendar',
      targetName:
        extractedTarget && (svc === 'drive' || svc === 'sheets')
          ? extractedTarget
          : svc === 'gmail'
            ? 'Primary Gmail inbox'
            : svc === 'calendar'
              ? 'Primary calendar'
              : 'Selected during workflow setup',
      detail: `Resources accessed inside ${def.name}.`,
    };
  });

  const permissions = recomputePermissionsForWorkflow(
    services,
    orderedActions,
    triggerType
  );
  const risk = computeRiskClassificationFromActions(
    orderedActions,
    input.riskLevel
  );

  const extractedFallback = extractGmailConstraintsFromText(input.instruction);
  const fallbackTriggerConfig: SafeConfigMap = {};
  if (extractedFallback.senderFilter && triggerDef.allowedConfigKeys.includes('senderFilter')) {
    fallbackTriggerConfig.senderFilter = extractedFallback.senderFilter;
  }
  if (extractedFallback.categoryFilter && triggerDef.allowedConfigKeys.includes('categoryFilter')) {
    fallbackTriggerConfig.categoryFilter = extractedFallback.categoryFilter;
  }
  if ((extractedFallback.allMatching || extractedFallback.autoSend) && triggerDef.allowedConfigKeys.includes('allMatching')) {
    fallbackTriggerConfig.allMatching = true;
    fallbackTriggerConfig.maxMessages = 25;
  }

  for (const step of orderedActions) {
    if (step.actionType === 'gmail_send_email') {
      if (extractedFallback.autoSend) step.config.autoSend = true;
      if (extractedFallback.allMatching || extractedFallback.autoSend) {
        step.config.applyToAllMatched = true;
      }
      step.config.instructionGuidance = input.instruction.slice(0, 480);
    } else if (step.actionType === 'gmail_create_draft') {
      if (extractedFallback.draftsPerMessage) {
        step.config.draftsPerMessage = extractedFallback.draftsPerMessage;
      }
      if (extractedFallback.allMatching) {
        step.config.applyToAllMatched = true;
      }
      step.config.instructionGuidance = input.instruction.slice(0, 480);
    } else if (step.actionType === 'gmail_search_messages') {
      if (extractedFallback.senderFilter) step.config.senderFilter = extractedFallback.senderFilter;
      if (extractedFallback.categoryFilter) step.config.categoryFilter = extractedFallback.categoryFilter;
      if (extractedFallback.allMatching || extractedFallback.autoSend) {
        step.config.allMatching = true;
        step.config.maxMessages = 25;
      }
    }
  }

  const inferredCondition = inferConditionLogicFromPrompt(
    input.instruction,
    orderedActions
  );
  const finalOrderedActions = inferredCondition.conditionLogic
    ? inferredCondition.updatedActions
    : orderedActions;
  const inferredSummaries = inferredCondition.conditionLogic
    ? buildConditionSummaryList(
        inferredCondition.conditionLogic,
        finalOrderedActions
      )
    : [];

  return {
    id: input.id,
    workflowName: input.name,
    description: input.instruction,
    instructionSummary: input.instruction,
    triggerType,
    triggerLabel: triggerDef.label,
    triggerConfig: fallbackTriggerConfig,
    requiredGoogleIntegrations: services,
    conditions:
      inferredSummaries.length > 0
        ? inferredSummaries
        : ['Matches the items described in your automation instruction.'],
    ...(inferredCondition.conditionLogic
      ? { conditionLogic: inferredCondition.conditionLogic }
      : {}),
    orderedActions: finalOrderedActions,
    inputData: ['Matching Google Workspace items and fields.'],
    destinationResources,
    executionSchedule: {
      mode:
        triggerType === 'scheduled_interval' ||
        triggerType === 'calendar_schedule_check'
          ? 'daily'
          : 'event_driven',
      intervalLabel: input.scheduleLabel || 'On trigger',
      frequencySummary:
        input.scheduleLabel && input.scheduleLabel !== 'On trigger'
          ? `Runs on ${input.scheduleLabel.toLowerCase()} cadence after activation.`
          : 'Runs when matching activity occurs or when you run it manually.',
    },
    approvalRequirements: {
      requiresExplicitActivation: true,
      requiresHumanReviewBeforeExecution: orderedActions.some((a) =>
        actionCreatesApprovalTask(a, input.instruction)
      ),
      requiredApprovalSteps: [
        'Explicit user review and approval required before activating.',
      ],
      permissions,
    },
    riskClassification: risk,
    duplicateHandling: {
      enabled: true,
      matchBy: orderedActions.some((a) => a.actionType === 'drive_save_attachment')
        ? 'message_and_checksum'
        : orderedActions.some((a) => a.serviceId === 'drive')
          ? 'checksum'
          : 'message_id',
      skipSilent: true,
      summary:
        'Remember previously processed items persistently and skip duplicates silently without re-uploading or repeated reporting.',
    },
    errorHandling: {
      maxRetries: 2,
      fallbackBehavior: orderedActions.some(
        (a) => a.actionType === 'drive_save_attachment'
      )
        ? 'fallback_folder'
        : 'skip_failed_item_continue',
      fallbackFolderName: 'Other Attachments',
      notifyOnFailure: true,
      summary:
        'Retry transient errors automatically and preserve step checkpoints for safe retry.',
    },
  };
}
