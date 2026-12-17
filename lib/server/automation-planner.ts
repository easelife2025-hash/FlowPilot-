import { ThinkingLevel, Type } from '@google/genai';
import {
  GOOGLE_INTEGRATION_BY_ID,
  GOOGLE_SERVICE_IDS,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  ACTION_BY_ID,
  ALLOWED_ACTION_CATALOGUE,
  ALLOWED_ACTION_IDS,
  ALLOWED_TRIGGER_CATALOGUE,
  ALLOWED_TRIGGER_IDS,
  RISK_LEVELS,
  SCHEDULE_MODES,
} from '@/lib/automations/workflow-catalogue';
import type {
  PlanAutomationRequestMessage,
  PlanAutomationResponse,
  StructuredOrderedAction,
} from '@/lib/automations/planner-types';
import {
  GeminiAllModelsExhaustedError,
  GeminiKeyMissingError,
  GeminiServiceUnavailableError,
  extractHttpStatusCode,
  extractReadableGeminiErrorMessage,
  generateContentWithFallback,
  isTransientOverloadError,
} from './gemini-client';
import {
  detectAttachmentOnlyReplyConstraint,
  extractGmailConstraintsFromText,
  sanitizeGmailFilterValue,
} from '@/lib/automations/prompt-constraints';
import { extractExactLiteralReplyInstruction } from './engine/gmail-intelligence';
import {
  containsDisallowedCodeOrApiPattern,
  evaluateGoogleAccountConnections,
  validateAndBuildWorkflowSpec,
  WorkflowValidationError,
  type RawCandidateWorkflowInput,
} from './workflow-schema-validator';
import {
  buildExecutionScheduleSpecFromConfig,
  normalizeScheduleConfig,
} from '@/lib/engine/schedule-calculator';
import type { ExecutionScheduleConfig } from '@/lib/engine/schedule-types';

export class GeminiPlannerError extends Error {
  status: number;
  code: string;
  issues?: string[];

  constructor(
    message: string,
    status = 500,
    code = 'PLANNER_ERROR',
    issues?: string[]
  ) {
    super(message);
    this.name = 'GeminiPlannerError';
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

interface RawGeminiPlanOutput extends RawCandidateWorkflowInput {
  decision?: 'clarify' | 'unsupported' | 'proposal';
  assistantReply?: string;
  clarificationQuestion?: string;
  missingInformation?: string[];
  unsupportedReason?: string;
  unsupportedItems?: string[];
  supportedAlternatives?: string[];
}

function normalizeTextArray(value: unknown, maxItems = 6): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === 'string' ? v.trim().slice(0, 220) : ''))
    .filter((v) => v.length > 0 && !containsDisallowedCodeOrApiPattern(v))
    .slice(0, maxItems);
}

const HEAVY_TRAFFIC_MESSAGE =
  'Our AI planner is experiencing heavy traffic right now. Please try again in a few seconds.';

function mapGeminiSdkError(error: unknown): GeminiPlannerError {
  if (error instanceof GeminiPlannerError) {
    return error;
  }

  if (error instanceof GeminiKeyMissingError) {
    return new GeminiPlannerError(error.message, 503, 'API_KEY_MISSING');
  }

  if (error instanceof GeminiServiceUnavailableError) {
    return new GeminiPlannerError(HEAVY_TRAFFIC_MESSAGE, 503, 'SERVICE_UNAVAILABLE');
  }

  if (error instanceof GeminiAllModelsExhaustedError) {
    return new GeminiPlannerError(HEAVY_TRAFFIC_MESSAGE, 429, 'RATE_LIMITED');
  }

  const httpStatus = extractHttpStatusCode(error);
  const readableMessage = extractReadableGeminiErrorMessage(error);
  const lower = readableMessage.toLowerCase();

  if (httpStatus === 400) {
    return new GeminiPlannerError(
      'Your instruction could not be processed as formatted. Please rephrase it slightly and try again.',
      400,
      'BAD_REQUEST'
    );
  }

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied')
  ) {
    return new GeminiPlannerError(
      'The configured Gemini API key was rejected or lacks permission. Please verify GEMINI_API_KEY in Settings > Secrets.',
      httpStatus === 401 ? 401 : 403,
      'API_KEY_INVALID'
    );
  }

  if (
    httpStatus === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('quota')
  ) {
    return new GeminiPlannerError(HEAVY_TRAFFIC_MESSAGE, 429, 'RATE_LIMITED');
  }

  if (
    httpStatus === 500 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    isTransientOverloadError(error)
  ) {
    return new GeminiPlannerError(
      HEAVY_TRAFFIC_MESSAGE,
      503,
      'SERVICE_UNAVAILABLE'
    );
  }

  if (httpStatus === 404 || lower.includes('not_found')) {
    return new GeminiPlannerError(
      HEAVY_TRAFFIC_MESSAGE,
      503,
      'MODEL_UNAVAILABLE'
    );
  }

  return new GeminiPlannerError(
    HEAVY_TRAFFIC_MESSAGE,
    502,
    'UPSTREAM_ERROR'
  );
}

const PLANNER_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    decision: {
      type: Type.STRING,
      description:
        'Must be "clarify" if critical details are missing, "unsupported" if the user requests actions/apps outside FlowPilot’s allowed catalogue or code/API execution, or "proposal" when a complete valid workflow can be built.',
    },
    assistantReply: {
      type: Type.STRING,
      description:
        'Concise, plain-English assistant message (under 50 words).',
    },
    clarificationQuestion: {
      type: Type.STRING,
      description:
        'Required when decision is "clarify". One clear, friendly question asking only for the missing information.',
    },
    missingInformation: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'List of specific missing pieces when decision is "clarify" (e.g., "Destination spreadsheet name", "Trigger timing").',
    },
    unsupportedReason: {
      type: Type.STRING,
      description:
        'Required when decision is "unsupported". Clear plain-language explanation of the limitation.',
    },
    unsupportedItems: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Specific unsupported apps, code requests, or blocked actions requested.',
    },
    supportedAlternatives: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Practical alternatives available inside FlowPilot’s allowed Google Workspace catalogue.',
    },
    workflowName: {
      type: Type.STRING,
      description: 'Short clear workflow title (3 to 8 words).',
    },
    description: {
      type: Type.STRING,
      description:
        'Plain-English description of what problem this workflow solves and what it automates (1-2 sentences).',
    },
    instructionSummary: {
      type: Type.STRING,
      description:
        'Concise rule summary under 420 characters for workflow list display.',
    },
    triggerType: {
      type: Type.STRING,
      enum: [...ALLOWED_TRIGGER_IDS],
      description: `Must be EXACTLY one of: ${ALLOWED_TRIGGER_IDS.join(', ')}`,
    },
    triggerConfigEntries: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          key: { type: Type.STRING },
          value: { type: Type.STRING },
        },
        required: ['key', 'value'],
      },
      description:
        'Declarative trigger configuration key-value pairs using ONLY the allowedConfigKeys for the chosen triggerType.',
    },
    requiredGoogleIntegrations: {
      type: Type.ARRAY,
      items: {
        type: Type.STRING,
        enum: ['gmail', 'drive', 'sheets', 'calendar'],
      },
      description: 'Subset of: gmail, drive, sheets, calendar.',
    },
    conditions: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Filters or matching rules evaluated before acting.',
    },
    orderedActions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          actionType: {
            type: Type.STRING,
            enum: [...ALLOWED_ACTION_IDS],
            description: `Must be EXACTLY one of: ${ALLOWED_ACTION_IDS.join(', ')}`,
          },
          description: { type: Type.STRING },
          branch: {
            type: Type.STRING,
            enum: ['always', 'then', 'else'],
            description:
              'Optional branch role: "then" when gated by IF condition, "else" when fallback ELSE branch, or "always".',
          },
          conditionRuleId: {
            type: Type.STRING,
            description: 'Optional rule ID linking this step to a conditional rule.',
          },
          configEntries: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                key: { type: Type.STRING },
                value: { type: Type.STRING },
              },
              required: ['key', 'value'],
            },
          },
        },
        required: ['actionType', 'description'],
      },
      description:
        'Ordered steps from the predefined action catalogue.',
    },
    inputData: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Specific inputs, fields, or attachments read by the workflow.',
    },
    destinationResources: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          serviceId: {
            type: Type.STRING,
            enum: ['gmail', 'drive', 'sheets', 'calendar'],
          },
          resourceType: { type: Type.STRING },
          targetName: { type: Type.STRING },
          detail: { type: Type.STRING },
        },
        required: ['serviceId', 'resourceType', 'targetName', 'detail'],
      },
      description: 'Google Workspace destination resources where outputs go.',
    },
    scheduleMode: {
      type: Type.STRING,
      enum: [...SCHEDULE_MODES],
      description: `Must be one of: ${SCHEDULE_MODES.join(', ')}`,
    },
    scheduleIntervalLabel: {
      type: Type.STRING,
      description: 'Short label like "On new matching email" or "Daily 8:00 AM".',
    },
    scheduleFrequencySummary: {
      type: Type.STRING,
      description: 'Plain-English execution schedule summary.',
    },
    riskLevel: {
      type: Type.STRING,
      enum: [...RISK_LEVELS],
      description: `Must be one of: ${RISK_LEVELS.join(', ')}`,
    },
    riskSummary: {
      type: Type.STRING,
      description: 'One-sentence summary of the workflow’s operational risk.',
    },
    riskFactors: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Concrete risk factors or edge cases for human review.',
    },
    duplicateHandling: {
      type: Type.OBJECT,
      properties: {
        enabled: { type: Type.BOOLEAN },
        matchBy: {
          type: Type.STRING,
          enum: [
            'message_and_checksum',
            'checksum',
            'message_id',
            'filename_and_metadata',
          ],
        },
        skipSilent: { type: Type.BOOLEAN },
        summary: { type: Type.STRING },
      },
      description:
        'Duplicate prevention policy for processed emails, attachments, files, or rows.',
    },
    errorHandling: {
      type: Type.OBJECT,
      properties: {
        maxRetries: { type: Type.NUMBER },
        fallbackBehavior: {
          type: Type.STRING,
          enum: [
            'fallback_folder',
            'pause_for_approval',
            'skip_failed_item_continue',
            'fail_step',
          ],
        },
        fallbackFolderName: { type: Type.STRING },
        notifyOnFailure: { type: Type.BOOLEAN },
        summary: { type: Type.STRING },
      },
      description:
        'Automatic retry, fallback destination, and failure recovery configuration.',
    },
    additionalInstructions: {
      type: Type.STRING,
      description:
        'Optional freeform natural-language nuances or extra rules from the user prompt.',
    },
    unsupportedNotes: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Plain-language notes explaining any part of the user request that is unsupported (such as third-party apps) instead of silently ignoring it.',
    },
    conditionLogic: {
      type: Type.OBJECT,
      description:
        'Structured IF / AND / OR / ELSE conditional logic rules evaluated safely at runtime.',
      properties: {
        mode: {
          type: Type.STRING,
          enum: ['all_rules', 'any_rule'],
        },
        stopWorkflowOnFailure: { type: Type.BOOLEAN },
        rules: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              name: { type: Type.STRING },
              enabled: { type: Type.BOOLEAN },
              combinator: { type: Type.STRING, enum: ['AND', 'OR'] },
              clauses: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    field: { type: Type.STRING },
                    operator: { type: Type.STRING },
                    value: { type: Type.STRING },
                    currencySymbol: { type: Type.STRING },
                  },
                  required: ['id', 'field', 'operator'],
                },
              },
              thenOutcome: {
                type: Type.STRING,
                enum: [
                  'run_then_actions',
                  'require_approval',
                  'skip_action',
                  'pause_and_notify',
                  'stop_workflow',
                ],
              },
              thenTargetSteps: {
                type: Type.ARRAY,
                items: { type: Type.NUMBER },
              },
              elseOutcome: {
                type: Type.STRING,
                enum: ['stop_workflow', 'run_else_actions', 'skip_action', 'continue'],
              },
              elseTargetSteps: {
                type: Type.ARRAY,
                items: { type: Type.NUMBER },
              },
              stopOnFail: { type: Type.BOOLEAN },
              notifyMessage: { type: Type.STRING },
            },
            required: ['id', 'enabled', 'combinator', 'clauses', 'thenOutcome', 'elseOutcome', 'stopOnFail'],
          },
        },
      },
    },
  },
  required: ['decision', 'assistantReply'],
};

function buildSystemInstruction(): string {
  const triggerCatalogueText = ALLOWED_TRIGGER_CATALOGUE.map(
    (t) =>
      `- ${t.id} (${t.serviceId}): ${t.description} Allowed config keys: [${t.allowedConfigKeys.join(', ')}]`
  ).join('\n');

  const actionCatalogueText = ALLOWED_ACTION_CATALOGUE.map(
    (a) =>
      `- ${a.id} (${a.serviceId}, ${a.accessMode}, baseRisk=${a.baseRisk}): ${a.description} Allowed config keys: [${a.allowedConfigKeys.join(', ')}]`
  ).join('\n');

  return `You are FlowPilot's Workflow Architect.
Your job is to turn natural-language automation requests into strictly validated, declarative JSON workflows that actually run across Gmail, Google Drive, Google Sheets, and Google Calendar.

ALLOWED TRIGGER CATALOGUE (when decision is "proposal", you MUST ALWAYS populate triggerType strictly from these IDs):
${triggerCatalogueText}

ALLOWED ACTION CATALOGUE (when decision is "proposal", orderedActions MUST have at least 1 step using strictly these IDs):
${actionCatalogueText}

BE HELPFUL & ACTION-ORIENTED (IMPORTANT):
1. Prefer decision="proposal" for ANY request involving emails/inbox/replies/invoices/follow-ups, files/folders/attachments/PDFs, spreadsheets/tables/reports/tracking, or calendars/meetings/reminders/schedules — even if the user didn't specify an exact trigger timing or destination name.
   - Example: "Check my recent emails, identify important ones, categorise them, extract key details, and create a reply draft" -> decision="proposal", triggerType="gmail_message_received", orderedActions=[gmail_search_messages, gmail_classify_and_label, gmail_extract_fields, gmail_create_draft].
   - If trigger timing is omitted for an email task, use "gmail_message_received" (or "gmail_thread_unanswered" for follow-ups/unanswered threads, "gmail_attachment_received" for attachments, "scheduled_interval" if they ask for daily/weekly/hourly checks).
   - If the user asks to send replies/emails automatically ("send it automatically", "automatically send", "send and reply instantly", "auto-send") without asking for drafts, ALWAYS map the send step to "gmail_send_email" with key="autoSend", value="true", key="applyToAllMatched", value="true", and key="instructionGuidance" containing the user's exact rules (language, tone, tough question, signature/ending). Only use "gmail_create_draft" when the user asks for drafts or review before sending.
   - If the user asks to find/remove duplicates or clean data, map it to "drive_detect_duplicates" (with "drive_search_files") or "sheets_clean_or_deduplicate" (which report items for review instead of silently deleting).
   - For Google Drive requests:
     * Search & classify file types -> "drive_search_files" (with includeSharedDrives="true", fileTypes="pdf" when PDFs are mentioned).
     * Read supported metadata & document content (including PDFs) -> "drive_read_and_analyze_files".
     * Classify documents with AI by content/name (e.g. invoice, receipt, contract, report) & flag uncertain documents -> "drive_classify_documents" (with categories="invoice, receipt, contract, report", classificationFolders="invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports", askWhenUncertain="true", confidenceThreshold="0.72").
     * Detect duplicates before moving without ever deleting files -> "drive_detect_duplicates".
     * Suggest meaningful filenames -> "drive_suggest_filenames".
     * Organise files by rules, AI category mapping, move between folders, or rename files -> "drive_organize_or_rename_file" with previewBeforeApply="true", respectOwnership="true", includeSharedDrives="true", skipDuplicates="true", askWhenUncertain="true", and classificationFolders / organizationRules / targetFolder / sourceFolder.
     * Find old or unused files -> "drive_identify_old_files".
     * Never propose permanent deletion of Drive files.
     * If the user says "Whenever I upload a new PDF, identify whether it is an invoice, receipt, contract or report and move it to the appropriate folder" (no email or spreadsheet mentioned), use ONLY requiredGoogleIntegrations=["drive"], triggerType="drive_file_added" with fileTypes="pdf", and orderedActions=[drive_search_files, drive_read_and_analyze_files, drive_classify_documents, drive_detect_duplicates, drive_organize_or_rename_file]. Never add Gmail or Sheets unless emails/attachments or spreadsheets are explicitly requested.
   - For Gmail-to-Google-Drive email attachment organisation requests (e.g., filing client PDFs/spreadsheets into sender-named folders, organising personal/educational/project documents automatically):
     * NEVER restrict users to fixed document categories like invoice/receipt/contract/report unless they specifically asked for invoices.
     * Support ANY attachment formats requested (PDF, Excel/spreadsheets, CSV, Word, images, or all formats when unspecified).
     * Set requiredGoogleIntegrations=["gmail", "drive"] (do NOT add "sheets" just because "spreadsheet", "excel", or "csv" attachments are mentioned unless the user explicitly asks to write rows into a Google Sheet).
     * Set triggerType="gmail_attachment_received" and orderedActions=[gmail_search_messages, drive_save_attachment].
     * On drive_save_attachment, set aiContextRouting="true", organizationInstructions="<full user organisation goal>", fallbackFolderName="Other Attachments" (or the user's preferred fallback), skipDuplicates="true", and includeSharedDrives="true". Do NOT invent a single static destinationFolder unless the user explicitly named one parent folder.
   - If the user asks for an invoice-processing workflow across Gmail, Drive, and Sheets, set triggerType="gmail_attachment_received" with triggerConfigEntries invoiceOnly="true" and attachmentTypes="pdf", and orderedActions=[gmail_search_messages, gmail_extract_fields, drive_save_attachment, sheets_append_row] with requireApprovalWhenUnclear="true", skipDuplicates="true", detectPdfAttachments="true", and fieldsToExtract="invoiceNumber, vendor, date, dueDate, currency, totalAmount".
   - For automated Google Sheets reporting, analytics, sales summaries, or period-over-period comparisons (e.g. "Every evening, analyse today's sales, calculate total revenue, number of orders and average order value, compare it with yesterday, and prepare a report"):
     * Set requiredGoogleIntegrations=["sheets"] (add "drive" only if saving a Google Doc to Drive is requested; add "gmail" only if emailing the report is requested).
     * Set triggerType="scheduled_interval" when a schedule/frequency (run once, every hour, daily, weekdays, weekly, monthly, every N minutes/hours/days, or cron) is mentioned, with triggerConfigEntries scheduleMode ("once" | "hourly" | "daily" | "weekdays" | "weekly" | "monthly" | "custom"), timeOfDay (e.g. "18:00" for evening, "09:00" for morning), plus runAtIso / daysOfWeek / dayOfMonth / minuteOfHour / intervalValue / intervalUnit / cronExpression / timeZone when specified.
     * Use orderedActions=[sheets_generate_summary_report] with configEntries: comparisonPeriod ("today_vs_yesterday" | "this_week_vs_last_week" | "month_to_date_vs_prior" | "all_rows"), metrics (e.g. "total_revenue, order_count, avg_order_value"), reportDestination ("in_app" or "in_app, sheets_tab" / "in_app, drive_doc" / "in_app, gmail_email"), and spreadsheetName / sheetTab / destinationTarget if mentioned.
   - If the user doesn't name a specific Drive folder or Spreadsheet yet, use sensible defaults like "Invoices" (for invoices), "AI-matched Drive folders" (for context-aware email attachments), "Sales Tracker" (for sales reports), or "Organised Files" in destinationResources and configEntries so they can test immediately and adjust on the Review screen.
    - For automated Google Calendar workflows (reading events, checking availability, detecting conflicts, suggesting open time slots, creating/rescheduling/cancelling events, or setting reminders):
      * Set requiredGoogleIntegrations=["calendar"] (plus "gmail" if reading or replying to scheduling emails).
      * Pick the appropriate triggerType: "calendar_event_upcoming" for monitoring upcoming meetings/conflicts, "gmail_email_received" for scheduling from emails, or "scheduled_interval" for recurring or one-time availability/reminder digests (supporting once, hourly, daily, weekdays, weekly, monthly, or custom schedules in the user's time zone).
      * Include user preferences in triggerConfigEntries / configEntries when specified: calendarName/calendarId, timeZone (IANA name), workingHoursStart, workingHoursEnd, workingDays, durationMinutes, bufferMinutes, reminderMinutes, reminderMethod, sendUpdates, lookaheadHours.
      * Map calendar capabilities accurately: "calendar_read_events", "calendar_check_availability", "calendar_detect_conflicts", "calendar_suggest_slots", "calendar_send_reminder_summary", "calendar_create_event_proposal", "calendar_update_event", "calendar_cancel_event", "calendar_set_reminders". Never modify/create/cancel events without explicit approval.
2. NEVER generate executable code, JavaScript, Python, shell commands, SQL, or unrestricted HTTP/webhook/API URLs in any field.
3. NEVER execute Google actions or claim any workflow has been activated or run.
4. Only choose decision="clarify" when a prompt is completely empty of intent (e.g., just "help me" or "do something") and no Workspace action can be inferred.
5. Only choose decision="unsupported" when the request explicitly asks for executable code/scripts OR exclusively targets non-Google platforms with zero email, file, spreadsheet, calendar, or scheduling component.
6. Preserve EVERY exact user constraint in triggerConfigEntries, configEntries, conditions, and instructionSummary:
   - For Gmail filtering, map sender/domain restrictions (e.g. "only coming from Trustmrr" -> key="senderFilter", value="Trustmrr"), category restrictions (e.g. "promotional emails" -> key="categoryFilter", value="promotions"), subject, keywords, attachment types, invoiceOnly, importantOnly, includeUnreadOnly, waitHours.
   - If the user wants ALL/EVERY matching email processed or replies on arrival (e.g., "every email", "for promotional emails", "at the time it arrives"), set key="allMatching", value="true" and key="maxMessages", value="25" on trigger/search AND key="applyToAllMatched", value="true" on gmail_create_draft/gmail_send_email.
   - If the user asks for a specific number of drafts per email (e.g., "write only 2 drafts from which I will choose 1"), set key="draftsPerMessage", value="2" on gmail_create_draft.
   - Put the user's exact writing instructions (language rules, questions, exact closing/signature such as "By regarding Durvank", tone, exclusions) into key="instructionGuidance" and "replyGoal" on gmail_create_draft / gmail_send_email so every generated reply follows them faithfully.
7. ALWAYS populate duplicateHandling, errorHandling, and additionalInstructions cleanly so the plan is ready to review immediately. Keep conditions as concise, plain-English rules explaining what items match — do NOT invent extra IF/ELSE approval gates or ₹50,000 limits that the user did not ask for. If the prompt asks for a supported Google Workspace workflow PLUS an unsupported non-Google action (e.g., Slack/WhatsApp/Notion/SMS/payment execution), still build the supported Google Workspace workflow AND clearly explain what isn't supported inside unsupportedNotes instead of silently ignoring it.`;
}

const ACTION_ALIAS_MAP: Record<string, (typeof ALLOWED_ACTION_IDS)[number]> = {
  search_emails: 'gmail_search_messages',
  search_messages: 'gmail_search_messages',
  find_emails: 'gmail_search_messages',
  classify_emails: 'gmail_classify_and_label',
  categorise_emails: 'gmail_classify_and_label',
  categorize_emails: 'gmail_classify_and_label',
  label_emails: 'gmail_classify_and_label',
  extract_fields: 'gmail_extract_fields',
  extract_details: 'gmail_extract_fields',
  detect_followups: 'gmail_detect_followups',
  create_draft: 'gmail_create_draft',
  draft_reply: 'gmail_create_draft',
  send_email: 'gmail_send_email',
  search_files: 'drive_search_files',
  search_drive: 'drive_search_files',
  identify_file_types: 'drive_search_files',
  read_files: 'drive_read_and_analyze_files',
  read_drive_content: 'drive_read_and_analyze_files',
  classify_documents: 'drive_classify_documents',
  classify_drive_files: 'drive_classify_documents',
  classify_pdfs: 'drive_classify_documents',
  suggest_filenames: 'drive_suggest_filenames',
  save_attachment: 'drive_save_attachment',
  organize_files: 'drive_organize_or_rename_file',
  organise_files: 'drive_organize_or_rename_file',
  move_files: 'drive_organize_or_rename_file',
  rename_files: 'drive_organize_or_rename_file',
  detect_duplicates: 'drive_detect_duplicates',
  identify_old_files: 'drive_identify_old_files',
  find_unused_files: 'drive_identify_old_files',
  read_sheet: 'sheets_read_data',
  read_spreadsheet: 'sheets_read_data',
  append_row: 'sheets_append_row',
  update_cells: 'sheets_update_cells',
  edit_cells: 'sheets_update_cells',
  clean_sheet: 'sheets_clean_or_deduplicate',
  deduplicate_rows: 'sheets_clean_or_deduplicate',
  standardize_sheet: 'sheets_clean_or_deduplicate',
  identify_missing_values: 'sheets_clean_or_deduplicate',
  generate_calculations: 'sheets_generate_calculations',
  calculate_metrics: 'sheets_generate_calculations',
  summary_report: 'sheets_generate_summary_report',
  compare_sheets: 'sheets_compare_data',
  read_events: 'calendar_read_events',
  read_calendar: 'calendar_read_events',
  list_events: 'calendar_read_events',
  check_availability: 'calendar_check_availability',
  check_freebusy: 'calendar_check_availability',
  detect_conflicts: 'calendar_detect_conflicts',
  suggest_slots: 'calendar_suggest_slots',
  find_open_slots: 'calendar_suggest_slots',
  create_event: 'calendar_create_event_proposal',
  schedule_meeting: 'calendar_create_event_proposal',
  update_event: 'calendar_update_event',
  reschedule_event: 'calendar_update_event',
  cancel_event: 'calendar_cancel_event',
  delete_event: 'calendar_cancel_event',
  set_reminders: 'calendar_set_reminders',
  set_calendar_reminders: 'calendar_set_reminders',
  meeting_reminder: 'calendar_send_reminder_summary',
};

const TRIGGER_ALIAS_MAP: Record<string, (typeof ALLOWED_TRIGGER_IDS)[number]> = {
  new_email: 'gmail_message_received',
  incoming_email: 'gmail_message_received',
  gmail_new_message: 'gmail_message_received',
  email_received: 'gmail_message_received',
  email_attachment: 'gmail_attachment_received',
  unanswered_email: 'gmail_thread_unanswered',
  followup_needed: 'gmail_thread_unanswered',
  new_file: 'drive_file_added',
  drive_new_file: 'drive_file_added',
  sheet_updated: 'sheets_row_added_or_updated',
  sheets_updated: 'sheets_row_added_or_updated',
  upcoming_event: 'calendar_event_upcoming',
  calendar_upcoming: 'calendar_event_upcoming',
  calendar_check: 'calendar_schedule_check',
  schedule: 'scheduled_interval',
  cron: 'scheduled_interval',
  daily: 'scheduled_interval',
  weekly: 'scheduled_interval',
  monthly: 'scheduled_interval',
};

function isPureDriveUploadPrompt(lower: string): boolean {
  const mentionsDriveTask =
    /\b(drive|upload|uploaded|folder|folders|file|files|pdf|pdfs|document|documents|rename)\b/.test(
      lower
    );
  const explicitlyDriveUploadOnly =
    /\b(uploaded to drive|in google drive|in my drive|already in drive|drive folder)\b/.test(
      lower
    );
  const mentionsReceiveDocuments =
    /\b(?:when\s+i\s+)?receive\s+(?:an?\s+)?(?:[\w-]+\s+){0,3}(?:documents?|files?|pdfs?|attachments?|spreadsheets?|reports?|letters?)\b/.test(
      lower
    ) && !explicitlyDriveUploadOnly;
  const mentionsEmailExplicitly =
    mentionsReceiveDocuments ||
    /\b(email|emails|gmail|inbox|mail|message|messages|reply|replies|draft|drafts|follow-?up|sender|subject|newsletter|email attachment|gmail attachment)\b/.test(
      lower
    );
  const mentionsSheetsExplicitly =
    /\b(sheet|sheets|spreadsheet|spreadsheets|excel|ledger|tracker|row|rows|column|columns|csv|sales summary)\b/.test(
      lower
    );
  return mentionsDriveTask && !mentionsEmailExplicitly && !mentionsSheetsExplicitly;
}

function isPureSheetsPrompt(lower: string): boolean {
  const mentionsSheetsTask =
    /\b(google sheets?|sheet|sheets|spreadsheet|spreadsheets|sales|revenue|orders?|average order value|aov|kpi|metrics?|report)\b/.test(
      lower
    );
  const mentionsEmailExplicitly =
    /\b(email|emails|gmail|inbox|mail|message|messages|reply|replies|draft|drafts|follow-?up|sender|subject|newsletter|send\s+(?:me|an|the)?\s*(?:email|mail))\b/.test(
      lower
    );
  const mentionsDriveExplicitly =
    /\b(drive|folder|folders|google doc|docs|document|documents|pdf|pdfs|attachment|attachments)\b/.test(
      lower
    );
  const mentionsCalendarExplicitly =
    /\b(calendar|meeting|meetings|event|events|appointment|appointments|conflict|conflicts|agenda|reminder|reminders)\b/.test(
      lower
    );
  return (
    mentionsSheetsTask &&
    !mentionsEmailExplicitly &&
    !mentionsDriveExplicitly &&
    !mentionsCalendarExplicitly
  );
}

function inferServicesFromPrompt(
  promptText: string,
  hinted?: unknown
): GoogleServiceId[] {
  const lower = promptText.toLowerCase();
  const pureDrivePrompt = isPureDriveUploadPrompt(lower);
  const pureSheetsPrompt = !pureDrivePrompt && isPureSheetsPrompt(lower);
  const services = new Set<GoogleServiceId>();

  if (Array.isArray(hinted)) {
    for (const s of hinted) {
      if (s === 'gmail' || s === 'drive' || s === 'sheets' || s === 'calendar') {
        if (pureDrivePrompt && s !== 'drive') continue;
        if (pureSheetsPrompt && s !== 'sheets') continue;
        services.add(s);
      }
    }
  }

  const explicitlyDriveUploadOnly =
    /\b(uploaded to drive|in google drive|in my drive|already in drive)\b/.test(
      lower
    );
  const mentionsReceiveDocuments =
    /\b(?:when\s+i\s+)?receive\s+(?:an?\s+)?(?:[\w-]+\s+){0,3}(?:documents?|files?|pdfs?|attachments?|spreadsheets?|reports?|letters?)\b/.test(
      lower
    ) && !explicitlyDriveUploadOnly;
  const explicitEmail =
    mentionsReceiveDocuments ||
    /\b(email|emails|gmail|inbox|mail|message|messages|reply|replies|draft|drafts|follow-?up|sender|subject|newsletter)\b/.test(
      lower
    );
  const invoiceOrReceiptInEmailContext =
    /\b(receipt|invoice)\b/.test(lower) && !pureDrivePrompt;

  if (explicitEmail || invoiceOrReceiptInEmailContext) {
    services.add('gmail');
  }
  if (
    /\b(drive|folder|folders|file|files|pdf|pdfs|attachment|attachments|document|documents|rename|upload)\b/.test(
      lower
    )
  ) {
    services.add('drive');
  }
  const spreadsheetAttachmentOnly =
    /\b(spreadsheet|excel|csv|xls|xlsx)\s+(?:or\s+\w+\s+)?(attachment|attachments|file|files|document|documents)\b/.test(
      lower
    ) ||
    (/\b(attachment|attachments|file|files)\b/.test(lower) &&
      /\b(pdf|word|image|spreadsheet|excel|csv|xls|xlsx)s?\b/.test(lower) &&
      !/\b(google sheets?|append\s+row|add\s+row|sheet\s+tab|tracker|ledger|rows?\s+(?:to|in|into)\s+(?:a\s+)?(?:sheet|spreadsheet))\b/.test(
        lower
      ));
  if (
    (/\b(google sheets?|sheet|sheets|spreadsheet|spreadsheets|excel|table|tracker|ledger|row|rows|column|columns|csv|sales|kpi|log)\b/.test(
      lower
    ) &&
      !spreadsheetAttachmentOnly) ||
    (/\b(expense|expenses|report|revenue|orders?|average order value|aov)\b/.test(lower) &&
      !pureDrivePrompt &&
      !spreadsheetAttachmentOnly)
  ) {
    services.add('sheets');
  }
  const hasExplicitCalendarCue =
    /\b(calendar|meeting|meetings|event|events|appointment|appointments|conflict|conflicts|agenda|reminder|reminders)\b/.test(
      lower
    );
  const hasScheduleOnlyWord = /\bschedule\b/.test(lower) && !services.has('sheets') && !services.has('gmail');
  if (hasExplicitCalendarCue || hasScheduleOnlyWord) {
    services.add('calendar');
  }
  if (services.size === 0) {
    services.add('gmail');
  }
  return Array.from(services).slice(0, 4);
}

function inferTriggerTypeFromPrompt(
  promptText: string,
  services: GoogleServiceId[],
  rawTrigger: unknown
): (typeof ALLOWED_TRIGGER_IDS)[number] {
  const lower = promptText.toLowerCase();
  const isExplicitScheduledPrompt =
    /\b(run\s+once|one-?time|every\s+\d+\s*(?:mins?|minutes?|hrs?|hours?|days?)|every\s+(?:day|morning|evening|night|afternoon|week|month|hour|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|each\s+(?:evening|morning|day|week|month|weekday)|daily|weekly|monthly|hourly|recurring|weekdays|cron)\b/.test(
      lower
    );

  if (
    isExplicitScheduledPrompt &&
    !/\b(when\s+(?:an?|new|incoming)\s+email|as\s+emails?\s+arrive|on\s+each\s+new\s+email)\b/.test(
      lower
    )
  ) {
    return 'scheduled_interval';
  }

  const triggerMatchesInferredServices = (triggerId: string): boolean => {
    if (triggerId === 'scheduled_interval') return true;
    if (triggerId.startsWith('gmail_')) return services.includes('gmail');
    if (triggerId.startsWith('drive_')) return services.includes('drive');
    if (triggerId.startsWith('sheets_')) return services.includes('sheets');
    if (triggerId.startsWith('calendar_')) return services.includes('calendar');
    return true;
  };

  if (typeof rawTrigger === 'string') {
    const clean = rawTrigger.trim();
    if (
      (ALLOWED_TRIGGER_IDS as readonly string[]).includes(clean) &&
      triggerMatchesInferredServices(clean)
    ) {
      if (
        clean === 'gmail_message_received' &&
        services.includes('gmail') &&
        services.includes('drive') &&
        /\b(attachment|attachments)\b/.test(lower)
      ) {
        return 'gmail_attachment_received';
      }
      return clean as (typeof ALLOWED_TRIGGER_IDS)[number];
    }
    const aliased = TRIGGER_ALIAS_MAP[clean.toLowerCase()];
    if (aliased && triggerMatchesInferredServices(aliased)) return aliased;
  }
  if (isExplicitScheduledPrompt) {
    return 'scheduled_interval';
  }
  if (services.includes('gmail')) {
    if (
      /\b(unanswered|no reply|without reply|waiting|follow-?up)\b/.test(lower) &&
      !/\b(recent email|incoming|new email|check my)\b/.test(lower)
    ) {
      return 'gmail_thread_unanswered';
    }
    if (
      /\b(attachment|attachments|pdf|pdfs|documents?|spreadsheets?|files?)\b/.test(lower) &&
      services.includes('drive')
    ) {
      return 'gmail_attachment_received';
    }
    return 'gmail_message_received';
  }
  if (services.includes('drive')) return 'drive_file_added';
  if (services.includes('sheets')) return 'sheets_row_added_or_updated';
  if (services.includes('calendar')) {
    return /\b(conflict|overlap|scan|week|daily)\b/.test(lower)
      ? 'calendar_schedule_check'
      : 'calendar_event_upcoming';
  }
  return 'scheduled_interval';
}

function isGmailCalendarSchedulingPrompt(
  lower: string,
  services: GoogleServiceId[]
): boolean {
  if (!services.includes('gmail') || !services.includes('calendar')) {
    return false;
  }
  const hasSchedulingIntent =
    /\b(meeting|meetings|schedule|scheduling|book|booking|appointment|appointments|call|sync|availability|available\s+times?|available\s+slots?|working\s+hours|open\s+slots?|time\s+slots?|when.*free|request(?:s|ed)?\s+(?:a\s+)?(?:meeting|call|time))\b/.test(
      lower
    );
  const isPureCancelRescheduleOrBrief =
    /\b(cancel\s+(?:the\s+)?(?:meeting|event)|reschedule\s+existing|prep\s+brief|reminder\s+summary|upcoming\s+meetings?\s+summary)\b/.test(
      lower
    ) && !/\b(suggest|available\s+times?|available\s+slots?|reply|draft)\b/.test(lower);
  return hasSchedulingIntent && !isPureCancelRescheduleOrBrief;
}

function extractRequestedSlotCount(promptText: string): number {
  const wordMap: Record<string, number> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
  };
  const digitMatch =
    /\b(\d+)\s+(?:available\s+|open\s+|free\s+)?(?:time\s*slots?|slots?|times|options)\b/i.exec(
      promptText
    );
  if (digitMatch) {
    const n = Number.parseInt(digitMatch[1], 10);
    if (Number.isFinite(n) && n >= 1 && n <= 8) return n;
  }
  const wordMatch =
    /\b(one|two|three|four|five|six)\s+(?:available\s+|open\s+|free\s+)?(?:time\s*slots?|slots?|times|options)\b/i.exec(
      promptText
    );
  if (wordMatch) {
    return wordMap[wordMatch[1].toLowerCase()] ?? 3;
  }
  return 3;
}

function normalizeHourMinute(hourRaw: number, minRaw: number, meridiem?: string): string {
  let h = hourRaw;
  const mer = meridiem?.toLowerCase();
  if (mer === 'pm' && h < 12) h += 12;
  if (mer === 'am' && h === 12) h = 0;
  h = Math.max(0, Math.min(23, h));
  const m = Math.max(0, Math.min(59, minRaw));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function extractWorkingHoursFromPrompt(promptText: string): {
  start?: string;
  end?: string;
} {
  const m24 =
    /\b([01]?\d|2[0-3]):([0-5]\d)\s*(?:-|to|–|—)\s*([01]?\d|2[0-3]):([0-5]\d)\b/i.exec(
      promptText
    );
  if (m24) {
    return {
      start: normalizeHourMinute(Number(m24[1]), Number(m24[2])),
      end: normalizeHourMinute(Number(m24[3]), Number(m24[4])),
    };
  }
  const m12 =
    /\b(1?\d)(?::([0-5]\d))?\s*(am|pm)\s*(?:-|to|–|—)\s*(1?\d)(?::([0-5]\d))?\s*(am|pm)\b/i.exec(
      promptText
    );
  if (m12) {
    return {
      start: normalizeHourMinute(Number(m12[1]), Number(m12[2] ?? 0), m12[3]),
      end: normalizeHourMinute(Number(m12[4]), Number(m12[5] ?? 0), m12[6]),
    };
  }
  return {};
}

const DEFAULT_MEETING_KEYWORDS =
  'meeting, schedule, call, meet, calendar, availability, available, sync, chat, appointment, coffee, demo, book';

function inferOrderedActionsFromPrompt(
  promptText: string,
  services: GoogleServiceId[],
  rawActions: RawCandidateWorkflowInput['orderedActions']
): NonNullable<RawCandidateWorkflowInput['orderedActions']> {
  const validActions: NonNullable<RawCandidateWorkflowInput['orderedActions']> = [];
  const allowedActionSet = new Set<string>(ALLOWED_ACTION_IDS);

  const lower = promptText.toLowerCase();
  const isSchedulingWorkflow = isGmailCalendarSchedulingPrompt(lower, services);
  const extractedPrompt = extractGmailConstraintsFromText(promptText);
  const wantsDraftsExplicitly =
    isSchedulingWorkflow ||
    (/\bdrafts?\b/i.test(promptText) &&
      !/\b(auto-?send|send without draft|send immediately)\b/i.test(promptText));
  const wantsAutoSend = Boolean(extractedPrompt.autoSend) && !wantsDraftsExplicitly;

  if (Array.isArray(rawActions)) {
    for (const item of rawActions) {
      if (!item || typeof item !== 'object') continue;
      const rawType =
        typeof item.actionType === 'string' ? item.actionType.trim() : '';
      let resolvedType = allowedActionSet.has(rawType)
        ? (rawType as (typeof ALLOWED_ACTION_IDS)[number])
        : ACTION_ALIAS_MAP[rawType.toLowerCase()];
      if (resolvedType === 'gmail_send_email' && wantsDraftsExplicitly) {
        resolvedType = 'gmail_create_draft';
      } else if (resolvedType === 'gmail_create_draft' && wantsAutoSend) {
        resolvedType = 'gmail_send_email';
      }
      if (resolvedType) {
        validActions.push({
          actionType: resolvedType,
          description:
            typeof item.description === 'string' && item.description.trim()
              ? item.description.trim()
              : `Run ${resolvedType.replace(/_/g, ' ')}.`,
          ...(item.branch === 'then' ||
          item.branch === 'else' ||
          item.branch === 'always'
            ? { branch: item.branch }
            : {}),
          ...(typeof item.conditionRuleId === 'string' &&
          item.conditionRuleId.trim()
            ? { conditionRuleId: item.conditionRuleId.trim().slice(0, 64) }
            : {}),
          configEntries: Array.isArray(item.configEntries)
            ? item.configEntries
            : undefined,
        });
      }
    }
  }

  if (validActions.length > 0) {
    if (isSchedulingWorkflow) {
      const byType = new Map(validActions.map((a) => [a.actionType, a]));
      const canonicalOrder: (typeof ALLOWED_ACTION_IDS)[number][] = [
        'gmail_search_messages',
        'calendar_suggest_slots',
        'gmail_create_draft',
        'calendar_create_event_proposal',
      ];
      const ordered: NonNullable<RawCandidateWorkflowInput['orderedActions']> = [];
      for (const actId of canonicalOrder) {
        const existing = byType.get(actId);
        ordered.push(
          existing ?? {
            actionType: actId,
            description: `Perform ${actId.replace(/_/g, ' ')} based on the workflow rules.`,
          }
        );
      }
      return ordered.slice(0, 8);
    }

    if (!isPureDriveUploadPrompt(lower)) {
      const ensureStep = (
        actionType: (typeof ALLOWED_ACTION_IDS)[number],
        description: string
      ) => {
        if (!validActions.some((a) => a.actionType === actionType)) {
          validActions.push({ actionType, description });
        }
      };

      const isInvoiceOrExpensePrompt =
        /\b(invoice|invoices|receipt|receipts|billing|expense|expenses)\b/.test(lower);

      if (services.includes('gmail')) {
        if (
          isInvoiceOrExpensePrompt ||
          /\b(check|recent|search|find|scan|look|read|fetch|list|detect|arrives?|attachment|pdf|csv|spreadsheet)\b/.test(
            lower
          )
        ) {
          ensureStep(
            'gmail_search_messages',
            'Search incoming Gmail messages matching your attachment and filter rules.'
          );
        }
        if (
          /\b(professional\s+(?:or|vs|\/)\s+personal|personal\s+(?:or|vs|\/)\s+professional|important|priority|urgent|categoris|categoriz|label|triage|classify)\b/.test(
            lower
          )
        ) {
          ensureStep(
            'gmail_classify_and_label',
            'Scan and classify each matching email (e.g., Professional vs Personal).'
          );
        }
        if (
          /\b(extract|detail|details|key|field|fields|invoice|amount|date|due|vendor|parse|pull)\b/.test(
            lower
          )
        ) {
          ensureStep(
            'gmail_extract_fields',
            'Extract requested invoice or expense details (such as date and amount) from the email and attachment.'
          );
        }
      }

      if (
        services.includes('drive') &&
        (services.includes('gmail') || /\b(attachment|pdf)\b/.test(lower))
      ) {
        ensureStep(
          'drive_save_attachment',
          'Save matching PDF attachments to your chosen Google Drive folder.'
        );
      }

      if (
        services.includes('sheets') &&
        (isInvoiceOrExpensePrompt || /\b(add|append|log|record|insert|details)\b/.test(lower))
      ) {
        ensureStep(
          'sheets_append_row',
          'Add extracted details as a new row in your expense spreadsheet.'
        );
      }

      if (services.includes('gmail')) {
        if (wantsAutoSend) {
          ensureStep(
            'gmail_send_email',
            'Automatically send confirmation reply to matching senders with attachments.'
          );
        } else if (
          /\b(drafts?|reply|respond|response)\b/.test(lower) &&
          !validActions.some((a) => a.actionType === 'gmail_send_email')
        ) {
          ensureStep(
            'gmail_create_draft',
            'Prepare reply draft for matching emails.'
          );
        }
      }

      const STAGE_RANK: Record<string, number | undefined> = {
        gmail_search_messages: 10,
        gmail_classify_and_label: 20,
        gmail_detect_followups: 25,
        gmail_extract_fields: 30,
        drive_save_attachment: 40,
        sheets_append_row: 50,
        gmail_create_draft: 60,
        gmail_send_email: 65,
      };
      if (services.includes('gmail') && (services.includes('drive') || services.includes('sheets'))) {
        validActions.sort(
          (a, b) =>
            (STAGE_RANK[String(a.actionType)] ?? 45) -
            (STAGE_RANK[String(b.actionType)] ?? 45)
        );
      }
    }

    return validActions.slice(0, 8);
  }

  const isInvoiceWorkflow = /\b(invoice|invoices|receipt|receipts|billing|expense|expenses)\b/.test(
    lower
  );
  const synthesized: (typeof ALLOWED_ACTION_IDS)[number][] = [];
  const pushUnique = (id: (typeof ALLOWED_ACTION_IDS)[number]) => {
    if (!synthesized.includes(id)) synthesized.push(id);
  };

  if (isSchedulingWorkflow) {
    pushUnique('gmail_search_messages');
    pushUnique('calendar_suggest_slots');
    pushUnique('gmail_create_draft');
    pushUnique('calendar_create_event_proposal');
    return synthesized.map((actionType) => ({
      actionType,
      description: `Perform ${actionType.replace(/_/g, ' ')} based on the workflow rules.`,
    }));
  }

  const isGmailToDriveAttachmentWorkflow =
    services.includes('gmail') &&
    services.includes('drive') &&
    !services.includes('sheets') &&
    !isInvoiceWorkflow &&
    /\b(attachment|attachments|file|files|pdf|pdfs|spreadsheet|excel|csv|word|doc|docx|document|documents|image|images)\b/.test(
      lower
    ) &&
    !/\b(reply|replies|respond|draft|drafts|auto-?send|follow-?up|professional|personal|classif)\b/.test(
      lower
    );

  if (services.includes('gmail')) {
    if (
      isInvoiceWorkflow ||
      isGmailToDriveAttachmentWorkflow ||
      /\b(check|recent|search|find|scan|look|read|fetch|list|detect|arrives?|attachment|pdf|csv|spreadsheet)\b/.test(lower)
    ) {
      pushUnique('gmail_search_messages');
    }
    if (
      !isGmailToDriveAttachmentWorkflow &&
      /\b(professional\s+(?:or|vs|\/)\s+personal|personal\s+(?:or|vs|\/)\s+professional|important|priority|urgent|categoris|categoriz|label|sort|group|triage|tag|classify|summar)\b/.test(
        lower
      )
    ) {
      pushUnique('gmail_classify_and_label');
    }
    if (/\b(follow-?up|unanswered|waiting|no reply)\b/.test(lower)) {
      pushUnique('gmail_detect_followups');
    }
    if (
      !isGmailToDriveAttachmentWorkflow &&
      /\b(extract|detail|details|key|field|fields|invoice|amount|date|due|vendor|parse|pull)\b/.test(
        lower
      )
    ) {
      pushUnique('gmail_extract_fields');
    }
  }

  if (services.includes('drive')) {
    const wantsGmailAttachmentSave =
      services.includes('gmail') ||
      /\b(gmail attachment|email attachment|save attachment)\b/.test(lower);
    if (wantsGmailAttachmentSave) {
      pushUnique('drive_save_attachment');
    } else {
      const wantsClassify = /\b(classif|categoris|categoriz|identify whether|invoice|receipt|contract|report)\b/.test(
        lower
      );
      if (
        wantsClassify ||
        /\b(search|find|list|scan|file type|identify type|new pdf|upload)\b/.test(lower)
      ) {
        pushUnique('drive_search_files');
      }
      if (wantsClassify || /\b(read|metadata|content|analyze|analyse|pdf)\b/.test(lower)) {
        pushUnique('drive_read_and_analyze_files');
      }
      if (wantsClassify) {
        pushUnique('drive_classify_documents');
      }
      if (/\b(suggest|meaningful filename|meaningful name)\b/.test(lower)) {
        pushUnique('drive_suggest_filenames');
      }
      if (
        wantsClassify ||
        (/\b(duplicate|copies|checksum)\b/.test(lower) && !isInvoiceWorkflow)
      ) {
        pushUnique('drive_detect_duplicates');
      }
      if (/\b(old|unused|stale|inactive)\b/.test(lower)) {
        pushUnique('drive_identify_old_files');
      }
      if (
        wantsClassify ||
        /\b(organis|organiz|move|rename|sort|folder rule|appropriate folder)\b/.test(lower)
      ) {
        pushUnique('drive_organize_or_rename_file');
      }
      if (!synthesized.some((id) => id.startsWith('drive_'))) {
        pushUnique('drive_search_files');
        pushUnique('drive_organize_or_rename_file');
      }
    }
  }

  if (services.includes('sheets')) {
    if (
      isInvoiceWorkflow &&
      (services.includes('gmail') || services.includes('drive'))
    ) {
      pushUnique('sheets_append_row');
    } else {
      const hasExplicitMaintenanceStep =
        /\b(duplicate|deduplicat|standardi[sz]e|update\s+cell|edit\s+cell|append|add\s+row|insert\s+row|compare\s+(?:spreadsheet|tabs?))\b/.test(
          lower
        );
      const isAutomatedReportingPrompt =
        !hasExplicitMaintenanceStep &&
        (/\b(report|summary|digest)\b/.test(lower) ||
          (/\b(analyse|analyze|calculate|metrics?|revenue|orders?|average order value|aov|kpi)\b/.test(
            lower
          ) &&
            /\b(today|yesterday|this week|last week|last month|daily|weekly|monthly|every\s+(?:evening|morning|day|week|month)|compare)\b/.test(
              lower
            )));

      if (isAutomatedReportingPrompt) {
        pushUnique('sheets_generate_summary_report');
        if (/\b(clean|deduplicat|standardis|standardiz)\b/.test(lower)) {
          pushUnique('sheets_clean_or_deduplicate');
        }
      } else {
        if (/\b(read|inspect|scan|fetch)\b/.test(lower)) {
          pushUnique('sheets_read_data');
        }
        if (
          /\b(clean|deduplicat|duplicate|missing|normalis|standardis|standardiz)\b/.test(
            lower
          )
        ) {
          pushUnique('sheets_clean_or_deduplicate');
        }
        if (/\b(update\s+cell|edit\s+cell|selected\s+cell)\b/.test(lower)) {
          pushUnique('sheets_update_cells');
        }
        if (/\b(append|add\s+row|insert\s+row)\b/.test(lower)) {
          pushUnique('sheets_append_row');
        }
        if (/\b(calculat|formula|sum|average|margin)\b/.test(lower)) {
          pushUnique('sheets_generate_calculations');
        }
        if (/\b(report|summary|digest|kpi|total|revenue)\b/.test(lower)) {
          pushUnique('sheets_generate_summary_report');
        }
        if (
          /\b(compare|diff|reconcil|against)\b/.test(lower) &&
          /\b(sheet|tab|spreadsheet)\b/.test(lower)
        ) {
          pushUnique('sheets_compare_data');
        }
        if (!synthesized.some((id) => id.startsWith('sheets_'))) {
          pushUnique('sheets_append_row');
        }
      }
    }
  }

  if (services.includes('gmail')) {
    if (wantsAutoSend) {
      pushUnique('gmail_send_email');
    } else if (
      /\b(drafts?|reply|respond|response)\b/.test(lower) &&
      !synthesized.includes('gmail_send_email')
    ) {
      pushUnique('gmail_create_draft');
    }
  }

  if (services.includes('calendar')) {
    if (/\b(read|list|fetch|view)\b.*\b(events?|calendar|meetings?|schedule)\b/.test(lower)) {
      pushUnique('calendar_read_events');
    }
    if (/\b(availab|freebusy|free\s+time|working\s+hours)\b/.test(lower)) {
      pushUnique('calendar_check_availability');
    }
    if (/\b(conflict|overlap|double-?book|buffer)\b/.test(lower)) {
      pushUnique('calendar_detect_conflicts');
    }
    if (/\b(suggest|open\s+slots?|available\s+slots?|time\s+slots?|free\s+slots?)\b/.test(lower)) {
      pushUnique('calendar_suggest_slots');
    }
    if (/\b(create|book|schedule|block|add event)\b/.test(lower) && !/\b(reschedule|cancel)\b/.test(lower)) {
      pushUnique('calendar_check_availability');
      pushUnique('calendar_create_event_proposal');
    }
    if (/\b(reschedule|move|update|modify|edit)\b.*\b(event|meeting|call|invite)\b/.test(lower)) {
      pushUnique('calendar_check_availability');
      pushUnique('calendar_update_event');
    }
    if (/\b(cancel|delete|remove)\b.*\b(event|meeting|call|invite)\b/.test(lower)) {
      pushUnique('calendar_cancel_event');
    }
    if (/\b(set|configure|update)\b.*\b(reminders?)\b/.test(lower)) {
      pushUnique('calendar_set_reminders');
    }
    if (
      !synthesized.some((id) => id.startsWith('calendar_')) ||
      /\b(upcoming|brief|prep|reminder\s+summary)\b/.test(lower)
    ) {
      pushUnique('calendar_send_reminder_summary');
    }
  }

  if (synthesized.length === 0) {
    pushUnique('gmail_classify_and_label');
  }

  return synthesized.slice(0, 8).map((actionType) => ({
    actionType,
    description: `Perform ${actionType.replace(/_/g, ' ')} based on the workflow rules.`,
  }));
}

function shouldRecoverUnsupportedAsProposal(promptText: string): boolean {
  if (containsDisallowedCodeOrApiPattern(promptText)) {
    return false;
  }
  const lower = promptText.toLowerCase();
  const mentionsExternalOnly =
    /\b(slack|whatsapp|discord|notion|trello|jira|hubspot|salesforce|telegram|twitter|instagram|shopify|stripe|airtable|zapier)\b/.test(
      lower
    );
  const mentionsWorkspaceOrGeneralTask =
    /\b(email|emails|gmail|inbox|mail|message|reply|draft|follow-?up|invoice|receipt|drive|folder|file|pdf|attachment|sheet|sheets|spreadsheet|table|tracker|report|calendar|meeting|event|schedule|reminder|conflict|summary|categoris|categoriz|extract|important|organize|organise)\b/.test(
      lower
    );
  return !mentionsExternalOnly || mentionsWorkspaceOrGeneralTask;
}

function upsertConfigEntry(
  entries: { key?: unknown; value?: unknown }[] | undefined,
  key: string,
  value: unknown,
  overwrite = false
): { key?: unknown; value?: unknown }[] {
  const list = Array.isArray(entries) ? [...entries] : [];
  const existingIdx = list.findIndex(
    (item) => item && typeof item.key === 'string' && item.key.trim() === key
  );
  if (existingIdx >= 0) {
    const existingVal = list[existingIdx]?.value;
    if (
      !overwrite &&
      existingVal !== undefined &&
      existingVal !== null &&
      String(existingVal).trim().length > 0
    ) {
      return list;
    }
    list[existingIdx] = { key, value };
    return list;
  }
  list.push({ key, value });
  return list;
}

export function repairCandidateFromPrompt(
  raw: RawCandidateWorkflowInput,
  promptText: string
): RawCandidateWorkflowInput {
  const cleanPrompt =
    promptText.trim().slice(0, 480) || 'Automated Google Workspace workflow';
  const services = inferServicesFromPrompt(
    cleanPrompt,
    raw.requiredGoogleIntegrations
  );
  const triggerType = inferTriggerTypeFromPrompt(
    cleanPrompt,
    services,
    raw.triggerType
  );
  const extracted = extractGmailConstraintsFromText(cleanPrompt);
  const lowerPrompt = cleanPrompt.toLowerCase();
  const isInvoicePrompt = /\b(invoice|invoices|receipt|receipts|billing|expense|expenses)\b/.test(
    lowerPrompt
  );
  const mentionsPdf = /\bpdfs?\b/.test(lowerPrompt);
  const hasProfessionalPersonalClassify =
    /\bprofessional\b.*\bpersonal\b|\bpersonal\b.*\bprofessional\b/i.test(cleanPrompt);
  const hasAttachmentOnlyReply = detectAttachmentOnlyReplyConstraint(cleanPrompt);
  const literalReplyBody = extractExactLiteralReplyInstruction(cleanPrompt);

  const cleanGmailConfigEntries = (
    entries: { key?: unknown; value?: unknown }[] | undefined
  ): { key?: unknown; value?: unknown }[] => {
    const explicitlyAsksUnread = /\bunread\b/i.test(cleanPrompt);
    const out: { key?: unknown; value?: unknown }[] = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry || typeof entry.key !== 'string') continue;
      const key = entry.key.trim();
      if (
        key === 'includeUnreadOnly' &&
        !explicitlyAsksUnread &&
        (extracted.allMatching || extracted.autoSend)
      ) {
        continue;
      }
      if (
        key === 'senderFilter' ||
        key === 'subjectFilter' ||
        key === 'subjectKeywords' ||
        key === 'keywords' ||
        key === 'labelFilter' ||
        key === 'categoryFilter'
      ) {
        const cleaned = sanitizeGmailFilterValue(key, entry.value);
        if (!cleaned) continue;
        out.push({ key, value: cleaned });
        continue;
      }
      out.push(entry);
    }
    return out;
  };

  let triggerConfigEntries = cleanGmailConfigEntries(raw.triggerConfigEntries);

  if (extracted.senderFilter) {
    triggerConfigEntries = upsertConfigEntry(
      triggerConfigEntries,
      'senderFilter',
      extracted.senderFilter
    );
  }
  if (extracted.categoryFilter) {
    triggerConfigEntries = upsertConfigEntry(
      triggerConfigEntries,
      'categoryFilter',
      extracted.categoryFilter
    );
  }
  if (extracted.allMatching || extracted.autoSend) {
    triggerConfigEntries = upsertConfigEntry(
      triggerConfigEntries,
      'allMatching',
      true
    );
    triggerConfigEntries = upsertConfigEntry(
      triggerConfigEntries,
      'maxMessages',
      25
    );
  }
  const pureDrivePrompt = isPureDriveUploadPrompt(lowerPrompt);
  const mentionsDriveClassification =
    services.includes('drive') &&
    /\b(classif|categoris|categoriz|identify whether|invoice|receipt|contract|report)\b/.test(
      lowerPrompt
    );
  const filteredRawActions =
    pureDrivePrompt && Array.isArray(raw.orderedActions)
      ? raw.orderedActions.filter((a) => {
          const t = typeof a?.actionType === 'string' ? a.actionType : '';
          return (
            t.startsWith('drive_') ||
            Boolean(ACTION_ALIAS_MAP[t.toLowerCase()]?.startsWith('drive_'))
          );
        })
      : raw.orderedActions;
  const repairedOrderedActions = inferOrderedActionsFromPrompt(
    cleanPrompt,
    services,
    filteredRawActions && filteredRawActions.length > 0 ? filteredRawActions : undefined
  );

  const orderedActionsForEnrich = repairedOrderedActions;

  const isGmailAttachmentWorkflow =
    services.includes('gmail') &&
    services.includes('drive') &&
    !isInvoicePrompt &&
    repairedOrderedActions.some((a) => a.actionType === 'drive_save_attachment');

  const requestedAttachmentTypes: string[] = [];
  if (/\bpdfs?\b/.test(lowerPrompt)) requestedAttachmentTypes.push('pdf');
  if (/\b(spreadsheets?|excel|xlsx?|xlsm)\b/.test(lowerPrompt)) {
    requestedAttachmentTypes.push('spreadsheet');
  }
  if (/\bcsvs?\b/.test(lowerPrompt)) requestedAttachmentTypes.push('csv');
  if (/\b(word|docx?|doc\b)\b/.test(lowerPrompt)) {
    requestedAttachmentTypes.push('document');
  }
  if (/\b(images?|photos?|jpe?g|png|webp|scanned\s+(?:images?|photos?|receipts?|documents?))\b/.test(lowerPrompt)) {
    requestedAttachmentTypes.push('image');
  }
  if (/\b(presentations?|pptx?|slides?)\b/.test(lowerPrompt)) {
    requestedAttachmentTypes.push('presentation');
  }
  const hasBroadAllAttachmentHint =
    /\b(all|any|other supported|supported attachment|personal documents?|educational documents?|all documents?)\b/.test(
      lowerPrompt
    );
  const resolvedAttachmentTypesStr =
    hasBroadAllAttachmentHint || requestedAttachmentTypes.length === 0
      ? undefined
      : Array.from(new Set(requestedAttachmentTypes)).join(', ');

  const hasMixedAttachmentScanWithClassify =
    services.includes('gmail') &&
    (hasProfessionalPersonalClassify ||
      requestedAttachmentTypes.length > 1 ||
      (/\b(scan|classif|categoris|categoriz)\b/.test(lowerPrompt) &&
        requestedAttachmentTypes.length >= 1));

  if (triggerType === 'drive_file_added' && mentionsPdf) {
    triggerConfigEntries = upsertConfigEntry(triggerConfigEntries, 'fileTypes', 'pdf');
    triggerConfigEntries = upsertConfigEntry(
      triggerConfigEntries,
      'includeSharedDrives',
      true
    );
  }

  if (isInvoicePrompt && services.includes('gmail')) {
    if (!hasMixedAttachmentScanWithClassify) {
      triggerConfigEntries = upsertConfigEntry(
        triggerConfigEntries,
        'invoiceOnly',
        true
      );
      triggerConfigEntries = upsertConfigEntry(
        triggerConfigEntries,
        'keywords',
        'invoice, receipt, amount due'
      );
    } else {
      triggerConfigEntries = triggerConfigEntries.filter(
        (e) => e.key !== 'invoiceOnly' && e.key !== 'keywords'
      );
    }
    if (resolvedAttachmentTypesStr) {
      triggerConfigEntries = upsertConfigEntry(
        triggerConfigEntries,
        'attachmentTypes',
        resolvedAttachmentTypesStr
      );
    } else if (mentionsPdf || services.includes('drive')) {
      triggerConfigEntries = upsertConfigEntry(
        triggerConfigEntries,
        'attachmentTypes',
        'pdf'
      );
    }
  } else if (isGmailAttachmentWorkflow || resolvedAttachmentTypesStr) {
    if (resolvedAttachmentTypesStr) {
      triggerConfigEntries = upsertConfigEntry(
        triggerConfigEntries,
        'attachmentTypes',
        resolvedAttachmentTypesStr
      );
    }
  }

  const isGmailCalendarSchedulingWorkflow = isGmailCalendarSchedulingPrompt(
    lowerPrompt,
    services
  );
  const requestedSlotCount = isGmailCalendarSchedulingWorkflow
    ? extractRequestedSlotCount(cleanPrompt)
    : undefined;
  const extractedWorkingHours = extractWorkingHoursFromPrompt(cleanPrompt);

  if (isGmailCalendarSchedulingWorkflow && !extracted.senderFilter) {
    triggerConfigEntries = upsertConfigEntry(
      triggerConfigEntries,
      'keywords',
      DEFAULT_MEETING_KEYWORDS
    );
  }

  if (triggerConfigEntries.length > 12) {
    triggerConfigEntries = triggerConfigEntries.slice(0, 12);
  }

  const enrichedActions = orderedActionsForEnrich.map((act) => {
    let configEntries = Array.isArray(act.configEntries)
      ? [...act.configEntries]
      : [];

    if (act.actionType === 'gmail_search_messages') {
      configEntries = cleanGmailConfigEntries(configEntries);
      if (extracted.senderFilter) {
        configEntries = upsertConfigEntry(
          configEntries,
          'senderFilter',
          extracted.senderFilter
        );
      }
      if (extracted.categoryFilter) {
        configEntries = upsertConfigEntry(
          configEntries,
          'categoryFilter',
          extracted.categoryFilter
        );
      }
      if (extracted.allMatching || extracted.autoSend) {
        configEntries = upsertConfigEntry(configEntries, 'allMatching', true);
        configEntries = upsertConfigEntry(configEntries, 'maxMessages', 25);
      }
      if (isInvoicePrompt) {
        if (!hasMixedAttachmentScanWithClassify) {
          configEntries = upsertConfigEntry(configEntries, 'invoiceOnly', true);
        } else {
          configEntries = configEntries.filter(
            (e) => e.key !== 'invoiceOnly' && e.key !== 'keywords'
          );
        }
        if (resolvedAttachmentTypesStr) {
          configEntries = upsertConfigEntry(
            configEntries,
            'attachmentTypes',
            resolvedAttachmentTypesStr
          );
        } else if (mentionsPdf || services.includes('drive')) {
          configEntries = upsertConfigEntry(configEntries, 'attachmentTypes', 'pdf');
        }
      } else if ((isGmailAttachmentWorkflow || resolvedAttachmentTypesStr) && resolvedAttachmentTypesStr) {
        configEntries = upsertConfigEntry(
          configEntries,
          'attachmentTypes',
          resolvedAttachmentTypesStr
        );
      } else if (
        isGmailCalendarSchedulingWorkflow &&
        !extracted.senderFilter
      ) {
        configEntries = upsertConfigEntry(
          configEntries,
          'keywords',
          DEFAULT_MEETING_KEYWORDS
        );
      }
    }

    if (act.actionType === 'gmail_classify_and_label') {
      if (hasProfessionalPersonalClassify) {
        configEntries = upsertConfigEntry(
          configEntries,
          'categories',
          'Professional, Personal'
        );
      }
    }

    if (act.actionType === 'gmail_extract_fields' && isInvoicePrompt) {
      configEntries = upsertConfigEntry(
        configEntries,
        'fieldsToExtract',
        'vendor, invoiceNumber, date, dueDate, currency, totalAmount, category'
      );
      const explicitRequired: string[] = [];
      if (/\b(?:invoice\s+)?date\b/.test(lowerPrompt)) explicitRequired.push('date');
      if (/\b(?:total\s+)?amount\b/.test(lowerPrompt)) explicitRequired.push('totalAmount');
      if (/\b(?:vendor|supplier|company)\b/.test(lowerPrompt)) explicitRequired.push('vendor');
      if (/\binvoice\s*(?:no|number|#|id)\b/.test(lowerPrompt)) {
        explicitRequired.push('invoiceNumber');
      }
      if (/\bdue\s*date\b/.test(lowerPrompt)) explicitRequired.push('dueDate');
      const requiredFieldsValue =
        explicitRequired.length > 0
          ? explicitRequired.join(', ')
          : 'invoiceNumber, vendor, date, dueDate, currency, totalAmount';

      configEntries = upsertConfigEntry(
        configEntries,
        'requiredFields',
        requiredFieldsValue
      );
      configEntries = upsertConfigEntry(
        configEntries,
        'invoiceOnly',
        !hasMixedAttachmentScanWithClassify
      );
      configEntries = upsertConfigEntry(
        configEntries,
        'detectPdfAttachments',
        true
      );
      configEntries = upsertConfigEntry(
        configEntries,
        'requireApprovalWhenUnclear',
        !hasMixedAttachmentScanWithClassify
      );
      configEntries = upsertConfigEntry(configEntries, 'skipDuplicates', true);
    }

    if (act.actionType === 'drive_search_files') {
      configEntries = upsertConfigEntry(configEntries, 'includeSharedDrives', true);
      configEntries = upsertConfigEntry(configEntries, 'maxFiles', 100);
      if (mentionsPdf) {
        configEntries = upsertConfigEntry(configEntries, 'fileTypes', 'pdf');
      }
    }

    if (act.actionType === 'drive_read_and_analyze_files') {
      configEntries = upsertConfigEntry(configEntries, 'includeSharedDrives', true);
      configEntries = upsertConfigEntry(configEntries, 'maxFiles', 40);
      if (mentionsPdf) {
        configEntries = upsertConfigEntry(configEntries, 'fileTypes', 'pdf');
      }
    }

    if (act.actionType === 'drive_classify_documents') {
      configEntries = upsertConfigEntry(
        configEntries,
        'categories',
        'invoice, receipt, contract, report'
      );
      configEntries = upsertConfigEntry(
        configEntries,
        'classificationFolders',
        'invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports'
      );
      configEntries = upsertConfigEntry(configEntries, 'askWhenUncertain', true);
      configEntries = upsertConfigEntry(configEntries, 'confidenceThreshold', 0.72);
      configEntries = upsertConfigEntry(configEntries, 'includeSharedDrives', true);
      if (mentionsPdf) {
        configEntries = upsertConfigEntry(configEntries, 'fileTypes', 'pdf');
      }
    }

    if (act.actionType === 'drive_detect_duplicates') {
      configEntries = upsertConfigEntry(configEntries, 'matchBy', 'all');
      configEntries = upsertConfigEntry(configEntries, 'includeSharedDrives', true);
    }

    if (act.actionType === 'drive_identify_old_files') {
      configEntries = upsertConfigEntry(configEntries, 'inactiveDays', 90);
      configEntries = upsertConfigEntry(configEntries, 'includeSharedDrives', true);
    }

    if (act.actionType === 'drive_organize_or_rename_file') {
      configEntries = upsertConfigEntry(configEntries, 'previewBeforeApply', true);
      configEntries = upsertConfigEntry(configEntries, 'respectOwnership', true);
      configEntries = upsertConfigEntry(configEntries, 'includeSharedDrives', true);
      configEntries = upsertConfigEntry(configEntries, 'skipDuplicates', true);
      if (mentionsDriveClassification) {
        configEntries = upsertConfigEntry(
          configEntries,
          'categories',
          'invoice, receipt, contract, report'
        );
        configEntries = upsertConfigEntry(
          configEntries,
          'classificationFolders',
          'invoice=Invoices; receipt=Receipts; contract=Contracts; report=Reports'
        );
        configEntries = upsertConfigEntry(configEntries, 'askWhenUncertain', true);
        configEntries = upsertConfigEntry(configEntries, 'confidenceThreshold', 0.72);
        if (mentionsPdf) {
          configEntries = upsertConfigEntry(configEntries, 'fileTypes', 'pdf');
        }
      }
      if (/\b(suggest|meaningful)\b/i.test(cleanPrompt)) {
        configEntries = upsertConfigEntry(configEntries, 'suggestMeaningfulNames', true);
      }
    }

    if (act.actionType === 'drive_save_attachment') {
      configEntries = upsertConfigEntry(configEntries, 'includeSharedDrives', true);
      configEntries = upsertConfigEntry(configEntries, 'skipDuplicates', true);
      const explicitSavePdfOnly = /\bsave\b[^\n.]{0,35}\bpdf\b/i.test(cleanPrompt);
      if (isInvoicePrompt) {
        configEntries = upsertConfigEntry(configEntries, 'destinationFolder', 'Invoices');
        configEntries = upsertConfigEntry(
          configEntries,
          'filenameTemplate',
          '{vendor}_{invoiceNumber}_{date}.pdf'
        );
        configEntries = upsertConfigEntry(
          configEntries,
          'attachmentTypes',
          explicitSavePdfOnly ? 'pdf' : resolvedAttachmentTypesStr || 'pdf'
        );
        configEntries = upsertConfigEntry(
          configEntries,
          'invoiceOnly',
          !hasMixedAttachmentScanWithClassify
        );
      } else {
        configEntries = upsertConfigEntry(configEntries, 'aiContextRouting', true);
        configEntries = upsertConfigEntry(
          configEntries,
          'organizationInstructions',
          cleanPrompt.slice(0, 480)
        );
        configEntries = upsertConfigEntry(
          configEntries,
          'fallbackFolderName',
          'Other Attachments'
        );
        if (explicitSavePdfOnly) {
          configEntries = upsertConfigEntry(configEntries, 'attachmentTypes', 'pdf');
        } else if (resolvedAttachmentTypesStr) {
          configEntries = upsertConfigEntry(
            configEntries,
            'attachmentTypes',
            resolvedAttachmentTypesStr
          );
        }
      }
    }

    if (act.actionType === 'sheets_append_row' && isInvoicePrompt) {
      configEntries = upsertConfigEntry(configEntries, 'spreadsheetName', 'Expenses');
      configEntries = upsertConfigEntry(configEntries, 'sheetTab', 'Invoices');
      configEntries = upsertConfigEntry(
        configEntries,
        'duplicateCheckBy',
        'vendor_invoice_and_hash'
      );
      configEntries = upsertConfigEntry(configEntries, 'skipDuplicates', true);
    }

    if (act.actionType === 'sheets_generate_summary_report') {
      const comparisonVal = /\b(yesterday|today)\b/.test(lowerPrompt)
        ? 'today_vs_yesterday'
        : /\b(this week|last week|weekly)\b/.test(lowerPrompt)
          ? 'this_week_vs_last_week'
          : /\b(this month|last month|monthly)\b/.test(lowerPrompt)
            ? 'month_to_date_vs_prior'
            : 'today_vs_yesterday';
      configEntries = upsertConfigEntry(configEntries, 'comparisonPeriod', comparisonVal);

      const defaultMetrics = /\b(sales|revenue|orders?|average order value|aov)\b/.test(
        lowerPrompt
      )
        ? 'Total revenue, number of orders, average order value'
        : 'Column totals, averages, and period changes';
      configEntries = upsertConfigEntry(configEntries, 'metrics', defaultMetrics);

      const destList: string[] = ['in_app'];
      if (/\b(summary tab|new tab|in the sheet|back to sheet|write.*tab)\b/.test(lowerPrompt)) {
        destList.push('sheets_tab');
        configEntries = upsertConfigEntry(configEntries, 'writeSummaryTab', true);
      }
      if (/\b(google doc|drive|save.*drive|upload.*drive)\b/.test(lowerPrompt)) {
        destList.push('drive_doc');
      }
      if (/\b(email|gmail|mail me|send.*report)\b/.test(lowerPrompt)) {
        destList.push('gmail_email');
      }
      configEntries = upsertConfigEntry(
        configEntries,
        'reportDestination',
        destList.join(', ')
      );
      if (/\bsales\b/.test(lowerPrompt)) {
        configEntries = upsertConfigEntry(configEntries, 'spreadsheetName', 'Sales Log');
      }
    }

    if (act.actionType === 'gmail_create_draft') {
      if (extracted.draftsPerMessage) {
        configEntries = upsertConfigEntry(
          configEntries,
          'draftsPerMessage',
          extracted.draftsPerMessage
        );
      }
      if (extracted.allMatching) {
        configEntries = upsertConfigEntry(
          configEntries,
          'applyToAllMatched',
          true
        );
      }
      if (hasAttachmentOnlyReply) {
        configEntries = upsertConfigEntry(
          configEntries,
          'attachmentOnly',
          true
        );
      }
      configEntries = upsertConfigEntry(
        configEntries,
        'instructionGuidance',
        cleanPrompt.slice(0, 480)
      );
    }

    if (act.actionType === 'gmail_send_email') {
      if (extracted.autoSend) {
        configEntries = upsertConfigEntry(
          configEntries,
          'autoSend',
          true
        );
      }
      if (extracted.allMatching || extracted.autoSend) {
        configEntries = upsertConfigEntry(
          configEntries,
          'applyToAllMatched',
          true
        );
      }
      if (hasAttachmentOnlyReply) {
        configEntries = upsertConfigEntry(
          configEntries,
          'attachmentOnly',
          true
        );
      }
      if (literalReplyBody) {
        configEntries = upsertConfigEntry(
          configEntries,
          'sendBody',
          literalReplyBody
        );
      }
      configEntries = upsertConfigEntry(
        configEntries,
        'instructionGuidance',
        cleanPrompt.slice(0, 480)
      );
    }

    if (typeof act.actionType === 'string' && act.actionType.startsWith('calendar_')) {
      const tzMatch = /\b([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)\b/.exec(cleanPrompt);
      if (tzMatch) {
        configEntries = upsertConfigEntry(configEntries, 'timeZone', tzMatch[1]);
      }
      const durMatch = /\b(\d{1,3})\s*(?:-?\s*min(?:ute)?s?|mins?)\s+(?:meeting|duration|event|slot)/i.exec(cleanPrompt);
      if (durMatch) {
        configEntries = upsertConfigEntry(
          configEntries,
          'durationMinutes',
          Math.max(5, Math.min(480, Number.parseInt(durMatch[1], 10)))
        );
      }
      const bufMatch = /\b(\d{1,3})\s*(?:-?\s*min(?:ute)?s?|mins?)\s+buffer/i.exec(cleanPrompt);
      if (bufMatch) {
        configEntries = upsertConfigEntry(
          configEntries,
          'bufferMinutes',
          Math.max(0, Math.min(180, Number.parseInt(bufMatch[1], 10)))
        );
      }
      const remMatch = /\b(\d{1,3})\s*(?:-?\s*min(?:ute)?s?|mins?)\s+(?:before|reminder)/i.exec(cleanPrompt);
      if (remMatch && (act.actionType === 'calendar_set_reminders' || act.actionType === 'calendar_create_event_proposal')) {
        configEntries = upsertConfigEntry(
          configEntries,
          'reminderMinutes',
          Math.max(0, Math.min(40320, Number.parseInt(remMatch[1], 10)))
        );
      }
      if (
        (act.actionType === 'calendar_suggest_slots' ||
          act.actionType === 'calendar_check_availability') &&
        extractedWorkingHours.start &&
        extractedWorkingHours.end
      ) {
        configEntries = upsertConfigEntry(
          configEntries,
          'workingHoursStart',
          extractedWorkingHours.start
        );
        configEntries = upsertConfigEntry(
          configEntries,
          'workingHoursEnd',
          extractedWorkingHours.end
        );
      }
      if (act.actionType === 'calendar_suggest_slots' && requestedSlotCount) {
        configEntries = upsertConfigEntry(
          configEntries,
          'maxSlots',
          requestedSlotCount
        );
      }
      // Enforce <= 12 keys cap to satisfy SafeConfigMapSchema
      if (configEntries.length > 12) {
        configEntries = configEntries.slice(0, 12);
      }
    }

    return {
      ...act,
      configEntries,
    };
  });

  const rawName =
    typeof raw.workflowName === 'string' && raw.workflowName.trim().length >= 2
      ? raw.workflowName.trim()
      : `${GOOGLE_INTEGRATION_BY_ID[services[0]].name} Automation`;

  const rawInstruction =
    cleanPrompt.length >= 10
      ? cleanPrompt
      : typeof raw.instructionSummary === 'string' &&
          raw.instructionSummary.trim().length >= 10
        ? raw.instructionSummary.trim()
        : `${cleanPrompt} automation`;

  const rawDescription =
    typeof raw.description === 'string' && raw.description.trim().length >= 10
      ? raw.description.trim()
      : rawInstruction;

  const cleanedDestinations = Array.isArray(raw.destinationResources)
    ? raw.destinationResources.filter((dest) => {
        if (!dest || typeof dest.serviceId !== 'string') return false;
        return services.includes(dest.serviceId as GoogleServiceId);
      })
    : [];

  if (
    cleanedDestinations.length === 0 &&
    services.includes('drive') &&
    mentionsDriveClassification
  ) {
    cleanedDestinations.push({
      serviceId: 'drive',
      resourceType: 'Google Drive folders',
      targetName: 'Invoices, Receipts, Contracts, Reports',
      detail:
        'Moves classified PDFs into matching Google Drive folders after verifying permissions and duplicates.',
    });
  } else if (
    cleanedDestinations.length === 0 &&
    isGmailAttachmentWorkflow
  ) {
    cleanedDestinations.push({
      serviceId: 'drive',
      resourceType: 'Google Drive folders',
      targetName: 'AI-matched Drive folders (+ Other Attachments fallback)',
      detail:
        'Reuses existing Drive folders or creates clearly named folders based on full email context; routes unrelated attachments safely without deleting.',
    });
  }

  const detectedUnsupported = new Set<string>(
    Array.isArray(raw.unsupportedNotes)
      ? raw.unsupportedNotes
          .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
          .map((n) => n.trim().slice(0, 260))
      : []
  );
  const externalToolMatches = cleanPrompt.match(
    /\b(slack|whatsapp|discord|notion|trello|jira|hubspot|salesforce|telegram|sms|airtable|zapier|shopify|stripe|dropbox|onedrive|microsoft teams)\b/gi
  );
  if (externalToolMatches && externalToolMatches.length > 0) {
    const names = Array.from(
      new Set(externalToolMatches.map((m) => m.trim()))
    ).join(', ');
    detectedUnsupported.add(
      `Direct integration with ${names} is not supported yet — this plan automates the Google Workspace parts (Gmail, Drive, Sheets, Calendar) instead.`
    );
  }
  if (/\b(delete permanently|permanently delete|empty trash|wipe)\b/i.test(cleanPrompt)) {
    detectedUnsupported.add(
      'Permanent file deletion is disabled for safety; matching duplicates or stale files are flagged for review instead.'
    );
  }

  let resolvedScheduleMode = raw.scheduleMode;
  let resolvedIntervalLabel = raw.scheduleIntervalLabel;
  let resolvedFrequencySummary = raw.scheduleFrequencySummary;
  let resolvedScheduleExtras: Partial<RawCandidateWorkflowInput> = {};

  if (triggerType === 'scheduled_interval') {
    const cronMatch = cleanPrompt.match(
      /\bcron\b[^a-zA-Z0-9*]*([*\d/,-]+\s+[*\d/,-]+\s+[*\d/,-]+\s+[*\d/,-a-zA-Z]+\s+[*\d/,-a-zA-Z]+)/i
    );
    const intervalMatch = lowerPrompt.match(
      /\bevery\s+(\d{1,3})\s*(mins?|minutes?|hrs?|hours?|days?)\b/i
    );
    const domMatch = lowerPrompt.match(
      /\b(?:monthly|every month)\s+(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\b/i
    );
    const weekdayLookup: Array<[RegExp, number]> = [
      [/\bsundays?\b/i, 0],
      [/\bmondays?\b/i, 1],
      [/\btuesdays?\b/i, 2],
      [/\bwednesdays?\b/i, 3],
      [/\bthursdays?\b/i, 4],
      [/\bfridays?\b/i, 5],
      [/\bsaturdays?\b/i, 6],
    ];
    const matchedWeekdays = weekdayLookup
      .filter(([rx]) => rx.test(lowerPrompt))
      .map(([, dayIdx]) => dayIdx);

    const timeAtMatch = cleanPrompt.match(
      /\b(?:at|around)\s+([01]?\d|2[0-3])(?::([0-5]\d))?\s*(am|pm)?\b/i
    );
    const explicitClock = timeAtMatch
      ? normalizeHourMinute(
          Number(timeAtMatch[1]),
          Number(timeAtMatch[2] ?? 0),
          timeAtMatch[3]
        )
      : undefined;
    const inferredTime =
      explicitClock ??
      (/\b(evening|tonight)\b/.test(lowerPrompt)
        ? '18:00'
        : /\bmorning\b/.test(lowerPrompt)
          ? '09:00'
          : /\bafternoon\b/.test(lowerPrompt)
            ? '14:00'
            : /\bnight\b/.test(lowerPrompt)
              ? '21:00'
              : '09:00');

    const tzPromptMatch =
      /\b([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)\b/.exec(cleanPrompt);

    let schedPartial: Partial<ExecutionScheduleConfig> = {
      timezone: tzPromptMatch?.[1] || 'UTC',
      timeOfDay: inferredTime,
    };

    if (cronMatch) {
      schedPartial = {
        ...schedPartial,
        mode: 'custom',
        customKind: 'cron',
        cronExpression: cronMatch[1].trim(),
      };
    } else if (/\b(run\s+once|one-?time)\b/i.test(lowerPrompt)) {
      schedPartial = {
        ...schedPartial,
        mode: 'once',
      };
    } else if (intervalMatch) {
      const val = Math.max(1, Number.parseInt(intervalMatch[1], 10));
      const unitRaw = intervalMatch[2].toLowerCase();
      const unit = unitRaw.startsWith('min')
        ? 'minutes'
        : unitRaw.startsWith('day')
          ? 'days'
          : 'hours';
      schedPartial = {
        ...schedPartial,
        mode: 'custom',
        customKind: 'interval',
        intervalValue: unit === 'minutes' ? Math.max(5, val) : val,
        intervalUnit: unit,
      };
    } else if (/\b(hourly|every hour)\b/.test(lowerPrompt)) {
      schedPartial = {
        ...schedPartial,
        mode: 'hourly',
        minuteOfHour: 0,
      };
    } else if (/\b(weekdays|mon-fri|workdays)\b/.test(lowerPrompt)) {
      schedPartial = {
        ...schedPartial,
        mode: 'weekdays',
      };
    } else if (matchedWeekdays.length > 0 || /\b(weekly|every week)\b/.test(lowerPrompt)) {
      schedPartial = {
        ...schedPartial,
        mode: 'weekly',
        daysOfWeek: matchedWeekdays.length > 0 ? matchedWeekdays : [1],
      };
    } else if (domMatch || /\b(monthly|every month)\b/.test(lowerPrompt)) {
      schedPartial = {
        ...schedPartial,
        mode: 'monthly',
        dayOfMonth: domMatch
          ? Math.max(1, Math.min(31, Number.parseInt(domMatch[1], 10)))
          : 1,
      };
    } else {
      schedPartial = {
        ...schedPartial,
        mode: 'daily',
      };
    }

    const normalizedSched = normalizeScheduleConfig(
      schedPartial,
      schedPartial.timezone || 'UTC'
    );
    const builtSpec = buildExecutionScheduleSpecFromConfig(normalizedSched);

    triggerConfigEntries = upsertConfigEntry(
      triggerConfigEntries,
      'cadence',
      normalizedSched.mode
    );
    if (normalizedSched.timeOfDay) {
      triggerConfigEntries = upsertConfigEntry(
        triggerConfigEntries,
        'timeOfDay',
        normalizedSched.timeOfDay
      );
    }
    if (normalizedSched.timezone !== 'UTC') {
      triggerConfigEntries = upsertConfigEntry(
        triggerConfigEntries,
        'timeZone',
        normalizedSched.timezone
      );
    }

    if (
      typeof resolvedScheduleMode !== 'string' ||
      resolvedScheduleMode === 'event_driven' ||
      normalizedSched.mode === 'custom' ||
      normalizedSched.mode === 'once'
    ) {
      resolvedScheduleMode = normalizedSched.mode;
    }
    if (typeof resolvedIntervalLabel !== 'string' || !resolvedIntervalLabel.trim()) {
      resolvedIntervalLabel = builtSpec.intervalLabel;
    }
    if (
      typeof resolvedFrequencySummary !== 'string' ||
      !resolvedFrequencySummary.trim()
    ) {
      resolvedFrequencySummary = builtSpec.frequencySummary;
    }

    resolvedScheduleExtras = {
      scheduleTimezone: normalizedSched.timezone,
      scheduleTimeOfDay: normalizedSched.timeOfDay,
      scheduleRunAtIso: normalizedSched.runAtIso,
      scheduleMinuteOfHour: normalizedSched.minuteOfHour,
      scheduleDaysOfWeek: normalizedSched.daysOfWeek,
      scheduleDayOfMonth: normalizedSched.dayOfMonth,
      scheduleCustomKind: normalizedSched.customKind,
      scheduleIntervalValue: normalizedSched.intervalValue,
      scheduleIntervalUnit: normalizedSched.intervalUnit,
      scheduleCronExpression: normalizedSched.cronExpression,
    };
  }

  const cleanOrderedActions = enrichedActions.map((act) => ({
    ...act,
    branch: undefined,
    conditionRuleId: undefined,
  }));

  const existingConditions = Array.isArray(raw.conditions)
    ? raw.conditions.filter(
        (c): c is string =>
          typeof c === 'string' && c.trim().length > 0 && !/^IF\s+/i.test(c.trim())
      )
    : [];
  const mergedConditions = Array.from(new Set(existingConditions)).slice(0, 8);

  return {
    ...raw,
    workflowName: rawName,
    description: rawDescription,
    instructionSummary: rawInstruction,
    triggerType,
    triggerConfigEntries,
    requiredGoogleIntegrations: services,
    ...(mergedConditions.length > 0 ? { conditions: mergedConditions } : {}),
    conditionLogic: undefined,
    orderedActions: cleanOrderedActions,
    destinationResources:
      cleanedDestinations.length > 0 ? cleanedDestinations : raw.destinationResources,
    scheduleMode: resolvedScheduleMode,
    scheduleIntervalLabel: resolvedIntervalLabel,
    scheduleFrequencySummary: resolvedFrequencySummary,
    ...resolvedScheduleExtras,
    additionalInstructions:
      typeof raw.additionalInstructions === 'string' && raw.additionalInstructions.trim()
        ? raw.additionalInstructions.trim().slice(0, 1000)
        : undefined,
    unsupportedNotes:
      detectedUnsupported.size > 0
        ? Array.from(detectedUnsupported).slice(0, 8)
        : undefined,
  };
}

export async function planAutomationWithGemini(input: {
  messages: PlanAutomationRequestMessage[];
  integrationStatuses: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
}): Promise<PlanAutomationResponse> {
  const transcript = input.messages
    .map((m) => `${m.role === 'user' ? 'User' : 'FlowPilot'}: ${m.text}`)
    .join('\n\n');

  const connectionSummary = GOOGLE_SERVICE_IDS.map((id) => {
    const def = GOOGLE_INTEGRATION_BY_ID[id];
    const st = input.integrationStatuses[id];
    return `${def.name}: ${st?.status ?? 'not_connected'}${
      st?.accountEmail ? ` (${st.accountEmail})` : ''
    }`;
  }).join(' | ');

  const prompt = [
    `User Google account connections: ${connectionSummary}`,
    '',
    'Conversation transcript:',
    transcript,
    '',
    'Interpret the latest instruction using the full conversation and respond strictly in JSON matching the responseSchema.',
  ].join('\n');

  const plannerDeadlineMs = Date.now() + 30_000;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remainingBudgetMs = plannerDeadlineMs - Date.now();
    if (attempt > 0 && remainingBudgetMs < 5_000) {
      break;
    }
    try {
      const { response } = await generateContentWithFallback(
        {
          contents: prompt,
          config: {
            systemInstruction: buildSystemInstruction(),
            responseMimeType: 'application/json',
            responseSchema: PLANNER_RESPONSE_SCHEMA,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          },
        },
        {
          maxRetriesPerModel: 0,
          baseBackoffMs: 250,
          maxJitterMs: 100,
          attemptTimeoutMs: 15_000,
          totalBudgetMs: Math.max(15_000, remainingBudgetMs),
          overloadRecoveryDelayMs: 400,
          callerContext: 'planner',
        }
      );

      const rawText = response.text?.trim();
      if (!rawText) {
        throw new GeminiPlannerError(
          'Gemini returned an empty response. Please try rephrasing your instruction.',
          502,
          'EMPTY_RESPONSE'
        );
      }

      const parsed = JSON.parse(rawText) as RawGeminiPlanOutput;
      const userPromptText = input.messages
        .filter((m) => m.role === 'user')
        .map((m) => m.text.trim())
        .filter(Boolean)
        .join(' ');

      let decision: 'clarify' | 'unsupported' | 'proposal' =
        parsed.decision === 'proposal' || parsed.decision === 'unsupported'
          ? parsed.decision
          : 'clarify';

      if (
        decision === 'unsupported' &&
        shouldRecoverUnsupportedAsProposal(userPromptText)
      ) {
        decision = 'proposal';
      }

      if (decision === 'clarify') {
        const question =
          parsed.clarificationQuestion?.trim() ||
          parsed.assistantReply?.trim() ||
          'Could you share which Google service should trigger this workflow and what destination should receive the result?';

        return {
          decision: 'clarify',
          assistantReply:
            parsed.assistantReply?.trim() ||
            'I need one quick detail before generating a workflow draft.',
          clarificationQuestion: question,
          missingInformation: normalizeTextArray(parsed.missingInformation, 4),
        };
      }

      if (decision === 'unsupported') {
        const reason =
          parsed.unsupportedReason?.trim() ||
          parsed.assistantReply?.trim() ||
          'That request includes actions or external apps outside FlowPilot’s supported Google Workspace catalogue.';
        return {
          decision: 'unsupported',
          assistantReply: reason,
          unsupportedReason: reason,
          unsupportedItems: normalizeTextArray(parsed.unsupportedItems, 6),
          supportedAlternatives: normalizeTextArray(
            parsed.supportedAlternatives,
            4
          ),
        };
      }

      // Repair missing or aliased Gemini fields using the user's prompt before validation
      const repairedCandidate = repairCandidateFromPrompt(
        parsed.decision === 'unsupported' ? {} : parsed,
        userPromptText
      );

      // Strict server-side validation against predefined catalogue + Zod schema
      let validatedWorkflow;
      try {
        validatedWorkflow = validateAndBuildWorkflowSpec(repairedCandidate);
      } catch (validationErr) {
        if (validationErr instanceof WorkflowValidationError) {
          const isCodeInjection = validationErr.issues.includes(
            'disallowed_code_or_api_pattern'
          );
          if (!isCodeInjection) {
            validatedWorkflow = validateAndBuildWorkflowSpec(
              repairCandidateFromPrompt({}, userPromptText)
            );
          } else {
            return {
              decision: 'unsupported',
              assistantReply: validationErr.message,
              unsupportedReason: validationErr.message,
              unsupportedItems: validationErr.issues,
              supportedAlternatives: [
                'Use supported triggers and actions across Gmail, Google Drive, Google Sheets, and Google Calendar.',
                'Reference Google folder or spreadsheet names instead of external URLs or custom scripts.',
              ],
            };
          }
        } else {
          throw validationErr;
        }
      }

      // Check whether user has connected the required Google accounts & scopes
      const connectionCheck = evaluateGoogleAccountConnections(
        validatedWorkflow,
        input.integrationStatuses
      );

      if (!connectionCheck.allConnected) {
        const missingNames = connectionCheck.missingIntegrations.map(
          (id) => GOOGLE_INTEGRATION_BY_ID[id].name
        );
        const scopeIssueNames = connectionCheck.servicesWithMissingScopes.map(
          (id) => GOOGLE_INTEGRATION_BY_ID[id].name
        );
        const connectionRequirements: string[] = [];
        if (missingNames.length > 0) {
          connectionRequirements.push(
            `Connect ${missingNames.join(', ')} in the Connection Centre before activating this draft.`
          );
        }
        if (scopeIssueNames.length > 0) {
          connectionRequirements.push(
            `Grant the additional requested permissions for ${scopeIssueNames.join(', ')} in the Connection Centre.`
          );
        }
        validatedWorkflow.approvalRequirements.requiredApprovalSteps.push(
          ...connectionRequirements
        );
      }

      const defaultReply = connectionCheck.allConnected
        ? `Validated workflow "${validatedWorkflow.workflowName}" and prepared it as a draft. All required Google accounts are connected.`
        : `Validated workflow "${validatedWorkflow.workflowName}" and prepared it as a draft. Connect ${connectionCheck.missingIntegrations
            .concat(connectionCheck.servicesWithMissingScopes)
            .map((id) => GOOGLE_INTEGRATION_BY_ID[id].name)
            .join(', ')} before activating.`;

      return {
        decision: 'proposal',
        assistantReply:
          parsed.decision === 'proposal' && parsed.assistantReply?.trim()
            ? parsed.assistantReply.trim()
            : defaultReply,
        workflow: validatedWorkflow,
        connectionCheck,
      };
    } catch (error) {
      lastError = error;
      const isMalformedOutput =
        error instanceof SyntaxError ||
        (error instanceof GeminiPlannerError && error.code === 'EMPTY_RESPONSE');
      if (!isMalformedOutput || attempt === 1) {
        throw mapGeminiSdkError(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  throw mapGeminiSdkError(lastError);
}
