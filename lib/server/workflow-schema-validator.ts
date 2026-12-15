import crypto from 'node:crypto';
import { z } from 'zod';
import {
  formatScopeShortName,
  GOOGLE_INTEGRATION_BY_ID,
  GOOGLE_SERVICE_IDS,
  hasSatisfiedGoogleScope,
  isValidGoogleServiceId,
  resolveMinimumScopesForService,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  ACTION_BY_ID,
  ALLOWED_ACTION_IDS,
  ALLOWED_TRIGGER_IDS,
  RISK_LEVELS,
  SCHEDULE_MODES,
  TRIGGER_BY_ID,
  type AllowedActionId,
  type AllowedTriggerId,
  type RiskLevel,
  type ScheduleMode,
} from '@/lib/automations/workflow-catalogue';
import type {
  DuplicateHandlingSpec,
  DuplicateMatchStrategy,
  ErrorFallbackBehavior,
  ErrorHandlingSpec,
  GoogleAccountConnectionCheck,
  GoogleServiceAccountCheckItem,
  PlannerPermissionItem,
  SafeConfigMap,
  SafeConfigValue,
  StructuredOrderedAction,
  StructuredWorkflowSpec,
} from '@/lib/automations/planner-types';
import {
  buildExecutionScheduleSpecFromConfig,
  normalizeScheduleConfig,
} from '@/lib/engine/schedule-calculator';
import type { ConditionalLogicSpec } from '@/lib/engine/condition-types';
import {
  buildConditionSummaryList,
  normalizeConditionalLogic,
  validateConditionalLogic,
} from '@/lib/engine/condition-validator';

const DISALLOWED_CODE_OR_API_PATTERNS: readonly RegExp[] = [
  /<\s*script\b/i,
  /\beval\s*\(/i,
  /\bnew\s+function\b/i,
  /\bfunction\s*\(/i,
  /\brequire\s*\(/i,
  /\bimport\s+[\w*{]/i,
  /\bprocess\.env\b/i,
  /\bchild_process\b/i,
  /\b__proto__\b/i,
  /\bconstructor\s*\[/i,
  /\bfetch\s*\(/i,
  /\bxmlhttprequest\b/i,
  /\baxios\./i,
  /\bcurl\s+-?/i,
  /\bwget\s+/i,
  /\b(bash|sh)\s+-c\b/i,
  /\bpython[23]?\s+/i,
  /\$\{[^}]*\}/,
  /javascript:/i,
  /data:text\/html/i,
  /\b(https?|wss?|ftp):\/\//i,
  /\b127\.0\.0\.1\b/,
  /\b169\.254\.169\.254\b/,
];

export function containsDisallowedCodeOrApiPattern(value: string): boolean {
  return DISALLOWED_CODE_OR_API_PATTERNS.some((pattern) => pattern.test(value));
}

const SafeString = (minLen: number, maxLen: number) =>
  z
    .string()
    .transform((s) => s.trim())
    .refine((s) => s.length >= minLen && s.length <= maxLen, {
      message: `Text length must be between ${minLen} and ${maxLen} characters.`,
    })
    .refine((s) => !containsDisallowedCodeOrApiPattern(s), {
      message:
        'Executable code snippets, scripts, and unrestricted external API URLs are not permitted.',
    });

const SafeConfigPrimitiveSchema: z.ZodType<SafeConfigValue> = z.union([
  SafeString(1, 500),
  z.number().finite().min(-1_000_000).max(1_000_000),
  z.boolean(),
  z.array(SafeString(1, 220)).max(12),
]);

const SafeConfigMapSchema: z.ZodType<SafeConfigMap> = z
  .record(
    z
      .string()
      .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/)
      .refine((key) => !['__proto__', 'constructor', 'prototype'].includes(key)),
    SafeConfigPrimitiveSchema
  )
  .refine((obj) => Object.keys(obj).length <= 12, {
    message: 'Configuration cannot contain more than 12 keys.',
  });

const GoogleServiceIdSchema = z.enum(['gmail', 'drive', 'sheets', 'calendar']);

const PlannerPermissionItemSchema = z
  .object({
    serviceId: GoogleServiceIdSchema,
    action: SafeString(2, 220),
    detail: SafeString(2, 500),
    scopes: z.array(SafeString(3, 120)).min(1).max(8),
  })
  .strict();

const StructuredOrderedActionSchema = z
  .object({
    stepNumber: z.number().int().min(1).max(8),
    actionType: z.enum(ALLOWED_ACTION_IDS),
    serviceId: GoogleServiceIdSchema,
    label: SafeString(2, 120),
    description: SafeString(4, 300),
    config: SafeConfigMapSchema,
    branch: z.enum(['always', 'then', 'else']).optional(),
    conditionRuleId: SafeString(1, 64).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const def = ACTION_BY_ID[val.actionType];
    if (def.serviceId !== val.serviceId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Action "${val.actionType}" belongs to "${def.serviceId}", not "${val.serviceId}".`,
      });
    }
  });

const ConditionClauseSchema = z
  .object({
    id: SafeString(1, 64),
    field: z.enum([
      'email_has_invoice_attachment',
      'email_has_attachment',
      'email_attachment_type',
      'email_sender',
      'email_subject',
      'email_keywords',
      'email_is_important',
      'email_is_unread',
      'invoice_amount',
      'invoice_already_exists',
      'invoice_vendor',
      'invoice_currency',
      'invoice_is_unclear',
      'extraction_failed',
      'drive_duplicate_detected',
      'drive_uncertain_classification',
      'sheets_structure_changed',
      'calendar_conflict_detected',
    ]),
    operator: z.enum([
      'is_true',
      'is_false',
      'equals',
      'not_equals',
      'contains',
      'not_contains',
      'greater_than',
      'greater_or_equal',
      'less_than',
      'less_or_equal',
    ]),
    value: z
      .union([SafeString(0, 160), z.number().finite().min(0).max(1_000_000_000), z.boolean()])
      .optional(),
    currencySymbol: SafeString(1, 8).optional(),
  })
  .strict();

const WorkflowConditionRuleSchema = z
  .object({
    id: SafeString(1, 64),
    name: SafeString(1, 100).optional(),
    enabled: z.boolean(),
    combinator: z.enum(['AND', 'OR']),
    clauses: z.array(ConditionClauseSchema).min(1).max(8),
    thenOutcome: z.enum([
      'run_then_actions',
      'require_approval',
      'skip_action',
      'pause_and_notify',
      'stop_workflow',
    ]),
    thenTargetSteps: z.array(z.number().int().min(1).max(8)).max(8).optional(),
    elseOutcome: z.enum([
      'stop_workflow',
      'run_else_actions',
      'skip_action',
      'continue',
    ]),
    elseTargetSteps: z.array(z.number().int().min(1).max(8)).max(8).optional(),
    stopOnFail: z.boolean(),
    notifyMessage: SafeString(1, 240).optional(),
  })
  .strict();

const ConditionalLogicSchema = z
  .object({
    mode: z.enum(['all_rules', 'any_rule']),
    stopWorkflowOnFailure: z.boolean(),
    rules: z.array(WorkflowConditionRuleSchema).min(1).max(6),
  })
  .strict();

const DestinationResourceSchema = z
  .object({
    serviceId: GoogleServiceIdSchema,
    resourceType: SafeString(2, 80),
    targetName: SafeString(1, 140),
    detail: SafeString(4, 240),
  })
  .strict();

const ExecutionScheduleSchema = z
  .object({
    mode: z.enum(SCHEDULE_MODES),
    intervalLabel: SafeString(2, 80),
    frequencySummary: SafeString(4, 180),
    timezone: SafeString(2, 80).optional(),
    timeOfDay: SafeString(3, 20).optional(),
    runAtIso: SafeString(8, 40).optional(),
    minuteOfHour: z.number().int().min(0).max(59).optional(),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
    dayOfMonth: z.number().int().min(1).max(31).optional(),
    customKind: z.enum(['interval', 'days_of_week', 'cron']).optional(),
    intervalValue: z.number().int().min(1).max(365).optional(),
    intervalUnit: z.enum(['minutes', 'hours', 'days']).optional(),
    cronExpression: SafeString(5, 64).optional(),
  })
  .strict();

const ApprovalRequirementsSchema = z
  .object({
    requiresExplicitActivation: z.literal(true),
    requiresHumanReviewBeforeExecution: z.boolean(),
    requiredApprovalSteps: z.array(SafeString(4, 220)).min(1).max(8),
    permissions: z.array(PlannerPermissionItemSchema).min(1).max(4),
  })
  .strict();

const RiskClassificationSchema = z
  .object({
    level: z.enum(RISK_LEVELS),
    summary: SafeString(6, 260),
    factors: z.array(SafeString(4, 220)).min(1).max(6),
  })
  .strict();

const DuplicateHandlingSchema = z
  .object({
    enabled: z.boolean(),
    matchBy: z.enum([
      'message_and_checksum',
      'checksum',
      'message_id',
      'filename_and_metadata',
    ]),
    skipSilent: z.boolean(),
    summary: SafeString(4, 240),
  })
  .strict();

const ErrorHandlingSchema = z
  .object({
    maxRetries: z.number().int().min(0).max(5),
    fallbackBehavior: z.enum([
      'fallback_folder',
      'pause_for_approval',
      'skip_failed_item_continue',
      'fail_step',
    ]),
    fallbackFolderName: SafeString(1, 140).optional(),
    notifyOnFailure: z.boolean(),
    summary: SafeString(4, 240),
  })
  .strict();

export const StructuredWorkflowZodSchema = z
  .object({
    id: SafeString(1, 128).refine((val) => /^[a-zA-Z0-9_-]+$/.test(val), {
      message:
        'Workflow plan ID must contain only letters, numbers, hyphens, or underscores.',
    }),
    workflowName: SafeString(2, 120),
    description: SafeString(2, 500),
    instructionSummary: SafeString(2, 500),
    triggerType: z.enum(ALLOWED_TRIGGER_IDS),
    triggerLabel: SafeString(2, 140),
    triggerConfig: SafeConfigMapSchema,
    requiredGoogleIntegrations: z
      .array(GoogleServiceIdSchema)
      .min(1)
      .max(4)
      .refine((arr) => new Set(arr).size === arr.length, {
        message: 'Required Google integrations must be unique.',
      }),
    conditions: z.array(SafeString(3, 240)).min(1).max(8),
    conditionLogic: ConditionalLogicSchema.optional(),
    orderedActions: z
      .array(StructuredOrderedActionSchema)
      .min(1)
      .max(8)
      .refine(
        (actions) => actions.every((item, idx) => item.stepNumber === idx + 1),
        { message: 'Ordered actions must be sequentially numbered from 1.' }
      ),
    inputData: z.array(SafeString(2, 180)).min(1).max(10),
    destinationResources: z.array(DestinationResourceSchema).min(1).max(6),
    executionSchedule: ExecutionScheduleSchema,
    approvalRequirements: ApprovalRequirementsSchema,
    riskClassification: RiskClassificationSchema,
    duplicateHandling: DuplicateHandlingSchema.optional(),
    errorHandling: ErrorHandlingSchema.optional(),
    additionalInstructions: SafeString(1, 1000).optional(),
    unsupportedNotes: z.array(SafeString(2, 260)).max(8).optional(),
  })
  .strict();

export interface RawCandidateWorkflowInput {
  workflowName?: unknown;
  description?: unknown;
  instructionSummary?: unknown;
  triggerType?: unknown;
  triggerConfigEntries?: { key?: unknown; value?: unknown }[];
  requiredGoogleIntegrations?: unknown;
  conditions?: unknown;
  conditionLogic?: unknown;
  orderedActions?: {
    actionType?: unknown;
    description?: unknown;
    branch?: unknown;
    conditionRuleId?: unknown;
    configEntries?: { key?: unknown; value?: unknown }[];
  }[];
  inputData?: unknown;
  destinationResources?: {
    serviceId?: unknown;
    resourceType?: unknown;
    targetName?: unknown;
    detail?: unknown;
  }[];
  scheduleMode?: unknown;
  scheduleIntervalLabel?: unknown;
  scheduleFrequencySummary?: unknown;
  scheduleTimezone?: unknown;
  scheduleTimeOfDay?: unknown;
  scheduleRunAtIso?: unknown;
  scheduleMinuteOfHour?: unknown;
  scheduleDaysOfWeek?: unknown;
  scheduleDayOfMonth?: unknown;
  scheduleCustomKind?: unknown;
  scheduleIntervalValue?: unknown;
  scheduleIntervalUnit?: unknown;
  scheduleCronExpression?: unknown;
  riskLevel?: unknown;
  riskSummary?: unknown;
  riskFactors?: unknown;
  duplicateHandling?: {
    enabled?: unknown;
    matchBy?: unknown;
    skipSilent?: unknown;
    summary?: unknown;
  };
  errorHandling?: {
    maxRetries?: unknown;
    fallbackBehavior?: unknown;
    fallbackFolderName?: unknown;
    notifyOnFailure?: unknown;
    summary?: unknown;
  };
  additionalInstructions?: unknown;
  unsupportedNotes?: unknown;
}

const BOOLEAN_CONFIG_KEYS = new Set([
  'invoiceOnly',
  'importantOnly',
  'includeUnreadOnly',
  'allMatching',
  'applyToAllMatched',
  'autoSend',
  'dryRun',
  'requireConfirmation',
  'detectPdfAttachments',
  'requireApprovalWhenUnclear',
  'skipDuplicates',
  'includeAllDay',
  'checkConflicts',
  'includeSummary',
  'includeFollowUps',
  'previewBeforeApply',
  'includeSharedDrives',
  'includeSubfolders',
  'suggestMeaningfulNames',
  'respectOwnership',
  'onlyOwnedByMe',
  'askWhenUncertain',
  'aiContextRouting',
  'reprocessHandled',
  'normalizeEmails',
  'normalizeBooleans',
  'dayFirst',
  'writeSummaryTab',
  'flagDuplicates',
  'useDefaultReminders',
  'expandRecurring',
  'respectWorkingHours',
  'includeDeclined',
]);

const NUMERIC_CONFIG_KEYS = new Set([
  'waitHours',
  'maxMessages',
  'minAttachmentCount',
  'draftsPerMessage',
  'lookaheadHours',
  'windowHours',
  'bufferMinutes',
  'durationMinutes',
  'reminderMinutes',
  'maxSlots',
  'maxEvents',
  'inactiveDays',
  'modifiedBeforeDays',
  'maxFiles',
  'confidenceThreshold',
  'maxRows',
  'startRow',
  'minuteOfHour',
  'dayOfMonth',
  'intervalValue',
]);

function sanitizeConfigEntries(
  entries: { key?: unknown; value?: unknown }[] | undefined,
  allowedKeys: readonly string[]
): SafeConfigMap {
  const result: SafeConfigMap = {};
  if (!Array.isArray(entries)) return result;

  const allowedSet = new Set(allowedKeys);
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const rawKey = typeof item.key === 'string' ? item.key.trim() : '';
    if (!rawKey || !allowedSet.has(rawKey)) continue;

    if (typeof item.value === 'boolean') {
      result[rawKey] = item.value;
    } else if (typeof item.value === 'number' && Number.isFinite(item.value)) {
      result[rawKey] = item.value;
    } else if (Array.isArray(item.value)) {
      const arr = item.value
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim().slice(0, 220))
        .filter((v) => v.length > 0 && !containsDisallowedCodeOrApiPattern(v))
        .slice(0, 12);
      if (arr.length > 0) {
        result[rawKey] = arr;
      }
    } else if (typeof item.value === 'string') {
      const clean = item.value.trim().slice(0, 500);
      if (!clean || containsDisallowedCodeOrApiPattern(clean)) continue;
      if (rawKey === 'organizationRules') {
        const rules = clean
          .split(/\r?\n|\|/)
          .map((r) => r.trim().slice(0, 220))
          .filter(Boolean)
          .slice(0, 12);
        if (rules.length > 0) result[rawKey] = rules;
      } else if (BOOLEAN_CONFIG_KEYS.has(rawKey) && /^(true|false)$/i.test(clean)) {
        result[rawKey] = clean.toLowerCase() === 'true';
      } else if (NUMERIC_CONFIG_KEYS.has(rawKey) && /^-?\d+(\.\d+)?$/.test(clean)) {
        const num = Number.parseFloat(clean);
        if (Number.isFinite(num)) result[rawKey] = num;
      } else {
        result[rawKey] = clean;
      }
    }
  }
  return result;
}

function getAutomationIdsForAction(actionId: AllowedActionId): string[] {
  switch (actionId) {
    case 'gmail_search_messages':
    case 'gmail_classify_and_label':
    case 'gmail_extract_fields':
    case 'gmail_detect_followups':
      return ['gmail_triage'];
    case 'gmail_create_draft':
      return ['gmail_triage', 'gmail_drafts'];
    case 'gmail_send_email':
      return ['gmail_triage', 'gmail_send'];
    case 'drive_search_files':
    case 'drive_detect_duplicates':
    case 'drive_identify_old_files':
      return ['drive_browse'];
    case 'drive_read_and_analyze_files':
    case 'drive_classify_documents':
    case 'drive_suggest_filenames':
      return ['drive_browse', 'drive_read_content'];
    case 'drive_save_attachment':
      return ['drive_browse', 'drive_organize'];
    case 'drive_organize_or_rename_file':
      return ['drive_browse', 'drive_read_content', 'drive_manage_all'];
    case 'sheets_read_data':
    case 'sheets_generate_summary_report':
    case 'sheets_compare_data':
      return ['sheets_read', 'sheets_pick'];
    case 'sheets_append_row':
    case 'sheets_update_cells':
    case 'sheets_clean_or_deduplicate':
    case 'sheets_generate_calculations':
      return ['sheets_read', 'sheets_pick', 'sheets_write'];
    case 'calendar_read_events':
    case 'calendar_check_availability':
    case 'calendar_detect_conflicts':
    case 'calendar_suggest_slots':
    case 'calendar_send_reminder_summary':
      return ['calendar_read'];
    case 'calendar_create_event_proposal':
    case 'calendar_update_event':
    case 'calendar_cancel_event':
    case 'calendar_set_reminders':
      return ['calendar_read', 'calendar_write'];
  }
}

export function getRequiredAutomationIdsForWorkflow(
  services: GoogleServiceId[],
  orderedActions: (Pick<StructuredOrderedAction, 'actionType' | 'serviceId'> & {
    config?: SafeConfigMap;
  })[],
  triggerType: AllowedTriggerId
): Record<GoogleServiceId, string[]> {
  const map: Record<GoogleServiceId, Set<string>> = {
    gmail: new Set(),
    drive: new Set(),
    sheets: new Set(),
    calendar: new Set(),
  };

  if (triggerType.startsWith('gmail_')) map.gmail.add('gmail_triage');
  if (triggerType === 'drive_file_added') map.drive.add('drive_browse');
  if (triggerType === 'sheets_row_added_or_updated') {
    map.sheets.add('sheets_read');
    map.sheets.add('sheets_pick');
  }
  if (triggerType.startsWith('calendar_')) map.calendar.add('calendar_read');

  for (const action of orderedActions) {
    for (const capId of getAutomationIdsForAction(action.actionType)) {
      map[action.serviceId].add(capId);
    }
    if (action.actionType === 'sheets_generate_summary_report' && action.config) {
      const destRaw = String(action.config.reportDestination ?? '').toLowerCase();
      if (action.config.writeSummaryTab === true || destRaw.includes('sheets_tab')) {
        map.sheets.add('sheets_write');
      }
      if (destRaw.includes('drive_doc') && services.includes('drive')) {
        map.drive.add('drive_browse');
        map.drive.add('drive_organize');
      }
      if (destRaw.includes('gmail_email') && services.includes('gmail')) {
        map.gmail.add('gmail_send');
      }
    }
  }

  const isGmailCalendarScheduling =
    services.includes('gmail') &&
    services.includes('calendar') &&
    orderedActions.some((a) => a.actionType === 'gmail_create_draft') &&
    orderedActions.some(
      (a) =>
        a.actionType === 'calendar_suggest_slots' ||
        a.actionType === 'calendar_create_event_proposal'
    );
  if (isGmailCalendarScheduling) {
    map.gmail.add('gmail_send');
  }

  for (const svc of services) {
    if (map[svc].size === 0) {
      const def = GOOGLE_INTEGRATION_BY_ID[svc];
      for (const cap of def.automations) {
        if (cap.defaultEnabled) map[svc].add(cap.id);
      }
    }
  }

  return {
    gmail: Array.from(map.gmail),
    drive: Array.from(map.drive),
    sheets: Array.from(map.sheets),
    calendar: Array.from(map.calendar),
  };
}

function buildPermissions(
  services: GoogleServiceId[],
  orderedActions: StructuredOrderedAction[],
  triggerType: AllowedTriggerId
): PlannerPermissionItem[] {
  const capMap = getRequiredAutomationIdsForWorkflow(
    services,
    orderedActions,
    triggerType
  );

  return services.map((serviceId) => {
    const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
    const resolved = resolveMinimumScopesForService(
      serviceId,
      capMap[serviceId]
    );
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

function computeMinimumRiskLevel(actions: StructuredOrderedAction[]): RiskLevel {
  let rank = 0;
  for (const action of actions) {
    const def = ACTION_BY_ID[action.actionType];
    const weight =
      def.baseRisk === 'high' ? 2 : def.baseRisk === 'medium' ? 1 : 0;
    if (weight > rank) rank = weight;
  }
  if (rank >= 2) return 'high';
  if (rank === 1) return 'medium';
  return 'low';
}

function escalateRiskLevel(
  modelLevel: unknown,
  actions: StructuredOrderedAction[]
): RiskLevel {
  const minRisk = computeMinimumRiskLevel(actions);
  const rankMap: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };
  const candidate: RiskLevel =
    modelLevel === 'high' || modelLevel === 'medium' || modelLevel === 'low'
      ? modelLevel
      : minRisk;
  return rankMap[candidate] >= rankMap[minRisk] ? candidate : minRisk;
}

export class WorkflowValidationError extends Error {
  issues: string[];

  constructor(message: string, issues: string[] = []) {
    super(message);
    this.name = 'WorkflowValidationError';
    this.issues = issues;
  }
}

export function validateAndBuildWorkflowSpec(
  raw: RawCandidateWorkflowInput
): StructuredWorkflowSpec {
  // 1. Scan all text values before constructing object to catch code/API injection early
  const allStringsToScan: string[] = [];
  if (typeof raw.workflowName === 'string') allStringsToScan.push(raw.workflowName);
  if (typeof raw.description === 'string') allStringsToScan.push(raw.description);
  if (typeof raw.instructionSummary === 'string')
    allStringsToScan.push(raw.instructionSummary);
  if (Array.isArray(raw.conditions)) {
    for (const c of raw.conditions) {
      if (typeof c === 'string') allStringsToScan.push(c);
    }
  }
  if (Array.isArray(raw.inputData)) {
    for (const d of raw.inputData) {
      if (typeof d === 'string') allStringsToScan.push(d);
    }
  }
  if (Array.isArray(raw.orderedActions)) {
    for (const a of raw.orderedActions) {
      if (typeof a?.description === 'string') allStringsToScan.push(a.description);
      if (Array.isArray(a?.configEntries)) {
        for (const entry of a.configEntries) {
          if (typeof entry?.value === 'string') allStringsToScan.push(entry.value);
        }
      }
    }
  }
  if (typeof raw.additionalInstructions === 'string') {
    allStringsToScan.push(raw.additionalInstructions);
  }
  if (Array.isArray(raw.unsupportedNotes)) {
    for (const note of raw.unsupportedNotes) {
      if (typeof note === 'string') allStringsToScan.push(note);
    }
  }
  if (typeof raw.duplicateHandling?.summary === 'string') {
    allStringsToScan.push(raw.duplicateHandling.summary);
  }
  if (typeof raw.errorHandling?.summary === 'string') {
    allStringsToScan.push(raw.errorHandling.summary);
  }
  if (typeof raw.errorHandling?.fallbackFolderName === 'string') {
    allStringsToScan.push(raw.errorHandling.fallbackFolderName);
  }
  if (raw.conditionLogic && typeof raw.conditionLogic === 'object') {
    const rawRules = (raw.conditionLogic as { rules?: unknown }).rules;
    if (Array.isArray(rawRules)) {
      for (const r of rawRules) {
        if (!r || typeof r !== 'object') continue;
        const ruleObj = r as {
          name?: unknown;
          notifyMessage?: unknown;
          clauses?: unknown;
        };
        if (typeof ruleObj.name === 'string') allStringsToScan.push(ruleObj.name);
        if (typeof ruleObj.notifyMessage === 'string') {
          allStringsToScan.push(ruleObj.notifyMessage);
        }
        if (Array.isArray(ruleObj.clauses)) {
          for (const c of ruleObj.clauses) {
            if (c && typeof c === 'object' && typeof (c as { value?: unknown }).value === 'string') {
              allStringsToScan.push((c as { value: string }).value);
            }
          }
        }
      }
    }
  }

  for (const s of allStringsToScan) {
    if (containsDisallowedCodeOrApiPattern(s)) {
      throw new WorkflowValidationError(
        'Generated workflow contained disallowed script or unrestricted external URL syntax and was blocked by safety validation.',
        ['disallowed_code_or_api_pattern']
      );
    }
  }

  // 2. Validate Trigger Type against predefined catalogue
  if (
    typeof raw.triggerType !== 'string' ||
    !(ALLOWED_TRIGGER_IDS as readonly string[]).includes(raw.triggerType)
  ) {
    throw new WorkflowValidationError(
      'The requested trigger is not in FlowPilot’s allowed trigger catalogue.',
      [`unsupported_trigger:${String(raw.triggerType ?? 'missing')}`]
    );
  }
  const triggerType = raw.triggerType as AllowedTriggerId;
  const triggerDef = TRIGGER_BY_ID[triggerType];

  // 3. Validate Ordered Actions strictly against predefined catalogue
  if (!Array.isArray(raw.orderedActions) || raw.orderedActions.length === 0) {
    throw new WorkflowValidationError(
      'Workflow must include at least one allowed action from FlowPilot’s catalogue.',
      ['missing_ordered_actions']
    );
  }

  const orderedActions: StructuredOrderedAction[] = [];
  for (let i = 0; i < Math.min(raw.orderedActions.length, 8); i += 1) {
    const candidate = raw.orderedActions[i];
    if (
      !candidate ||
      typeof candidate.actionType !== 'string' ||
      !(ALLOWED_ACTION_IDS as readonly string[]).includes(candidate.actionType)
    ) {
      throw new WorkflowValidationError(
        `Action "${String(candidate?.actionType ?? 'unknown')}" is not in FlowPilot’s allowed action catalogue.`,
        [`unsupported_action:${String(candidate?.actionType ?? 'unknown')}`]
      );
    }
    const actionType = candidate.actionType as AllowedActionId;
    const actionDef = ACTION_BY_ID[actionType];
    const cleanDesc =
      typeof candidate.description === 'string' && candidate.description.trim()
        ? candidate.description.trim().slice(0, 300)
        : actionDef.description;
    const branch =
      candidate.branch === 'then' || candidate.branch === 'else'
        ? candidate.branch
        : undefined;
    const conditionRuleId =
      typeof candidate.conditionRuleId === 'string' &&
      candidate.conditionRuleId.trim().length > 0
        ? candidate.conditionRuleId.trim().slice(0, 64)
        : undefined;

    orderedActions.push({
      stepNumber: i + 1,
      actionType,
      serviceId: actionDef.serviceId,
      label: actionDef.label,
      description: cleanDesc,
      config: sanitizeConfigEntries(
        candidate.configEntries,
        actionDef.allowedConfigKeys
      ),
      ...(branch ? { branch } : {}),
      ...(conditionRuleId ? { conditionRuleId } : {}),
    });
  }

  // 4. Derive required Google integrations accurately from trigger + actions + model hints
  const serviceSet = new Set<GoogleServiceId>();
  if (triggerDef.serviceId !== 'schedule') {
    serviceSet.add(triggerDef.serviceId);
  }
  for (const act of orderedActions) {
    serviceSet.add(act.serviceId);
  }
  if (Array.isArray(raw.requiredGoogleIntegrations)) {
    for (const s of raw.requiredGoogleIntegrations) {
      if (isValidGoogleServiceId(s)) serviceSet.add(s);
    }
  }
  const requiredGoogleIntegrations = Array.from(serviceSet).slice(0, 4);
  if (requiredGoogleIntegrations.length === 0) {
    throw new WorkflowValidationError(
      'At least one Google Workspace integration must be required.',
      ['missing_integrations']
    );
  }

  const normalizedConditionLogic = normalizeConditionalLogic(
    raw.conditionLogic as ConditionalLogicSpec | undefined,
    orderedActions.length
  );
  if (normalizedConditionLogic) {
    const condValidation = validateConditionalLogic(
      normalizedConditionLogic,
      orderedActions
    );
    if (!condValidation.valid) {
      throw new WorkflowValidationError(
        condValidation.issues[0]?.message ||
          'Conditional logic failed pre-activation validation.',
        condValidation.issues.map((i) => i.id)
      );
    }
  }

  // 5. Normalize Conditions, Input Data, Destination Resources, Schedule
  const conditions = Array.isArray(raw.conditions)
    ? raw.conditions
        .map((c) => (typeof c === 'string' ? c.trim().slice(0, 240) : ''))
        .filter(Boolean)
        .slice(0, 8)
    : [];
  if (conditions.length === 0 && normalizedConditionLogic) {
    conditions.push(
      ...buildConditionSummaryList(normalizedConditionLogic, orderedActions)
    );
  }
  if (conditions.length === 0) {
    conditions.push('Run only on items matching the configured trigger rules.');
  }

  const inputData = Array.isArray(raw.inputData)
    ? raw.inputData
        .map((d) => (typeof d === 'string' ? d.trim().slice(0, 180) : ''))
        .filter(Boolean)
        .slice(0, 10)
    : [];
  if (inputData.length === 0) {
    inputData.push('Matching Google Workspace item metadata and fields.');
  }

  const hasGmailDraftAction = orderedActions.some(
    (a) => a.actionType === 'gmail_create_draft'
  );
  const placeholderDestCheck = (val: string) =>
    /^(selected during workflow setup|tbd|to be decided|unspecified|none|n\/a|placeholder|unknown)$/i.test(
      val.trim()
    );

  const destinationResources = Array.isArray(raw.destinationResources)
    ? raw.destinationResources
        .filter(
          (dest) =>
            dest &&
            isValidGoogleServiceId(dest.serviceId) &&
            typeof dest.targetName === 'string' &&
            dest.targetName.trim().length > 0
        )
        .slice(0, 6)
        .map((dest) => {
          const svc = dest.serviceId as GoogleServiceId;
          const rawTarget = String(dest.targetName).trim().slice(0, 140);
          const resolvedTarget =
            svc === 'gmail' && placeholderDestCheck(rawTarget)
              ? hasGmailDraftAction
                ? 'Primary Gmail inbox & Drafts'
                : 'Primary Gmail mailbox'
              : svc === 'calendar' && placeholderDestCheck(rawTarget)
                ? 'Primary calendar'
                : rawTarget;

          return {
            serviceId: svc,
            resourceType:
              typeof dest.resourceType === 'string' && dest.resourceType.trim()
                ? dest.resourceType.trim().slice(0, 80)
                : 'Workspace target',
            targetName: resolvedTarget,
            detail:
              typeof dest.detail === 'string' && dest.detail.trim().length >= 4
                ? dest.detail.trim().slice(0, 240)
                : `Destination in ${GOOGLE_INTEGRATION_BY_ID[svc].name}.`,
          };
        })
    : [];

  if (destinationResources.length === 0) {
    const primaryService =
      orderedActions[orderedActions.length - 1]?.serviceId ??
      requiredGoogleIntegrations[0];
    destinationResources.push({
      serviceId: primaryService,
      resourceType: `${GOOGLE_INTEGRATION_BY_ID[primaryService].name} destination`,
      targetName:
        primaryService === 'gmail'
          ? hasGmailDraftAction
            ? 'Primary Gmail inbox & Drafts'
            : 'Primary Gmail mailbox'
          : primaryService === 'calendar'
            ? 'Primary calendar'
            : 'Selected during workflow setup',
      detail: `Output stored or prepared in ${GOOGLE_INTEGRATION_BY_ID[primaryService].name}.`,
    });
  }

  const scheduleMode: ScheduleMode =
    typeof raw.scheduleMode === 'string' &&
    (SCHEDULE_MODES as readonly string[]).includes(raw.scheduleMode)
      ? (raw.scheduleMode as ScheduleMode)
      : triggerType === 'scheduled_interval' ||
          triggerType === 'gmail_thread_unanswered' ||
          triggerType === 'calendar_schedule_check'
        ? 'daily'
        : 'event_driven';

  const sanitizedTriggerConfig = sanitizeConfigEntries(
    raw.triggerConfigEntries,
    triggerDef.allowedConfigKeys
  );

  const normalizedScheduleConfig = normalizeScheduleConfig(
    {
      mode: scheduleMode,
      timezone:
        typeof raw.scheduleTimezone === 'string'
          ? raw.scheduleTimezone
          : typeof sanitizedTriggerConfig.timeZone === 'string'
            ? sanitizedTriggerConfig.timeZone
            : typeof sanitizedTriggerConfig.timezoneHint === 'string'
              ? sanitizedTriggerConfig.timezoneHint
              : 'UTC',
      timeOfDay:
        typeof raw.scheduleTimeOfDay === 'string'
          ? raw.scheduleTimeOfDay
          : typeof sanitizedTriggerConfig.timeOfDay === 'string'
            ? sanitizedTriggerConfig.timeOfDay
            : undefined,
      runAtIso:
        typeof raw.scheduleRunAtIso === 'string'
          ? raw.scheduleRunAtIso
          : typeof sanitizedTriggerConfig.runAtIso === 'string'
            ? sanitizedTriggerConfig.runAtIso
            : undefined,
      minuteOfHour:
        typeof raw.scheduleMinuteOfHour === 'number'
          ? raw.scheduleMinuteOfHour
          : typeof sanitizedTriggerConfig.minuteOfHour === 'number'
            ? sanitizedTriggerConfig.minuteOfHour
            : undefined,
      daysOfWeek: Array.isArray(raw.scheduleDaysOfWeek)
        ? raw.scheduleDaysOfWeek
            .map((d) => Number(d))
            .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
        : undefined,
      dayOfMonth:
        typeof raw.scheduleDayOfMonth === 'number'
          ? raw.scheduleDayOfMonth
          : typeof sanitizedTriggerConfig.dayOfMonth === 'number'
            ? sanitizedTriggerConfig.dayOfMonth
            : undefined,
      customKind:
        raw.scheduleCustomKind === 'days_of_week' ||
        raw.scheduleCustomKind === 'cron' ||
        raw.scheduleCustomKind === 'interval'
          ? raw.scheduleCustomKind
          : undefined,
      intervalValue:
        typeof raw.scheduleIntervalValue === 'number'
          ? raw.scheduleIntervalValue
          : typeof sanitizedTriggerConfig.intervalValue === 'number'
            ? sanitizedTriggerConfig.intervalValue
            : undefined,
      intervalUnit:
        raw.scheduleIntervalUnit === 'minutes' ||
        raw.scheduleIntervalUnit === 'hours' ||
        raw.scheduleIntervalUnit === 'days'
          ? raw.scheduleIntervalUnit
          : undefined,
      cronExpression:
        typeof raw.scheduleCronExpression === 'string'
          ? raw.scheduleCronExpression
          : typeof sanitizedTriggerConfig.cronExpression === 'string'
            ? sanitizedTriggerConfig.cronExpression
            : undefined,
    },
    'UTC'
  );

  const generatedScheduleSpec =
    buildExecutionScheduleSpecFromConfig(normalizedScheduleConfig);

  const scheduleIntervalLabel =
    typeof raw.scheduleIntervalLabel === 'string' &&
    raw.scheduleIntervalLabel.trim().length >= 2
      ? raw.scheduleIntervalLabel.trim().slice(0, 80)
      : generatedScheduleSpec.intervalLabel;

  const scheduleFrequencySummary =
    typeof raw.scheduleFrequencySummary === 'string' &&
    raw.scheduleFrequencySummary.trim().length >= 4
      ? raw.scheduleFrequencySummary.trim().slice(0, 180)
      : generatedScheduleSpec.frequencySummary;

  // 6. Enforce Approval Requirements & Risk Classification
  const permissions = buildPermissions(
    requiredGoogleIntegrations,
    orderedActions,
    triggerType
  );
  const requiresHumanReview = orderedActions.some(
    (act) => ACTION_BY_ID[act.actionType].requiresHumanReview
  );
  const hasWriteAction = orderedActions.some(
    (act) => ACTION_BY_ID[act.actionType].accessMode === 'write'
  );

  const requiredApprovalSteps: string[] = [
    'Explicit user approval and activation required before any run can start.',
  ];
  if (hasWriteAction) {
    requiredApprovalSteps.push(
      'Confirm target Google Workspace destinations (folder, spreadsheet, or calendar) prior to activation.'
    );
  }
  if (orderedActions.some((a) => a.actionType === 'gmail_create_draft')) {
    requiredApprovalSteps.push(
      'Reply drafts are saved in Gmail Drafts only; human review is required before sending.'
    );
  }
  const sendEmailStep = orderedActions.find(
    (a) => a.actionType === 'gmail_send_email'
  );
  if (sendEmailStep) {
    requiredApprovalSteps.push(
      sendEmailStep.config.autoSend === true
        ? 'Sends outgoing Gmail replies automatically once you approve and activate this workflow.'
        : 'Outgoing emails pause and create a per-message Approval Task before sending unless auto-send is enabled.'
    );
  }
  if (
    orderedActions.some(
      (a) =>
        a.actionType === 'sheets_clean_or_deduplicate' ||
        a.actionType === 'sheets_update_cells' ||
        a.actionType === 'sheets_generate_calculations'
    )
  ) {
    requiredApprovalSteps.push(
      'Shows an itemized cell diff preview (while preserving existing formulas and protected ranges) before committing spreadsheet updates.'
    );
  }
  if (orderedActions.some((a) => a.actionType === 'drive_classify_documents')) {
    requiredApprovalSteps.push(
      'Asks the user to choose the destination folder whenever AI document classification is uncertain.'
    );
  }
  if (orderedActions.some((a) => a.actionType === 'drive_organize_or_rename_file')) {
    requiredApprovalSteps.push(
      'Shows an itemized preview before moving or renaming Drive files, verifies folder write permissions & ownership, skips duplicates, and never permanently deletes files.'
    );
  }
  if (
    orderedActions.some(
      (a) =>
        a.actionType === 'calendar_create_event_proposal' ||
        a.actionType === 'calendar_update_event' ||
        a.actionType === 'calendar_cancel_event' ||
        a.actionType === 'calendar_set_reminders'
    )
  ) {
    requiredApprovalSteps.push(
      'Always checks calendar FreeBusy availability, working hours, buffer times, and local time zone first; never creates, updates, cancels events, or changes reminders without your explicit approval.'
    );
  }

  const riskLevel = escalateRiskLevel(raw.riskLevel, orderedActions);
  const riskFactors = Array.isArray(raw.riskFactors)
    ? raw.riskFactors
        .map((f) => (typeof f === 'string' ? f.trim().slice(0, 220) : ''))
        .filter((f) => f.length >= 4)
        .slice(0, 6)
    : [];

  if (riskFactors.length === 0) {
    riskFactors.push(
      'Broad trigger filters may match unexpected items if conditions are not narrowed.'
    );
    if (hasWriteAction) {
      riskFactors.push(
        'Write operations modify selected Drive folders, Sheets rows, Drafts, or Calendar entries once activated.'
      );
    }
  }

  const defaultRiskSummary =
    riskLevel === 'high'
      ? 'High review priority: modifies or cleans existing workspace records.'
      : riskLevel === 'medium'
        ? 'Medium risk: writes new files, rows, drafts, or calendar entries inside connected Google tools.'
        : 'Low risk: read-only analysis and classification with no destructive modifications.';

  const riskSummary =
    typeof raw.riskSummary === 'string' && raw.riskSummary.trim().length >= 6
      ? raw.riskSummary.trim().slice(0, 260)
      : defaultRiskSummary;

  const workflowName =
    typeof raw.workflowName === 'string' && raw.workflowName.trim().length >= 2
      ? raw.workflowName.trim().slice(0, 120)
      : `${GOOGLE_INTEGRATION_BY_ID[requiredGoogleIntegrations[0]].name} Automation`;

  const description =
    typeof raw.description === 'string' && raw.description.trim().length >= 10
      ? raw.description.trim().slice(0, 500)
      : `${triggerDef.label}: ${orderedActions.map((a) => a.label).join(' → ')}.`;

  const instructionSummary = (
    typeof raw.instructionSummary === 'string' &&
    raw.instructionSummary.trim().length >= 10
      ? raw.instructionSummary.trim()
      : description
  ).slice(0, 500);

  const duplicateStep = orderedActions.find(
    (a) =>
      a.actionType === 'drive_save_attachment' ||
      a.actionType === 'sheets_append_row' ||
      a.actionType === 'drive_organize_or_rename_file'
  );
  const validMatchStrategies = new Set<DuplicateMatchStrategy>([
    'message_and_checksum',
    'checksum',
    'message_id',
    'filename_and_metadata',
  ]);
  const rawMatchBy =
    typeof raw.duplicateHandling?.matchBy === 'string' &&
    validMatchStrategies.has(raw.duplicateHandling.matchBy as DuplicateMatchStrategy)
      ? (raw.duplicateHandling.matchBy as DuplicateMatchStrategy)
      : orderedActions.some((a) => a.actionType === 'drive_save_attachment')
        ? 'message_and_checksum'
        : orderedActions.some((a) => a.serviceId === 'drive')
          ? 'checksum'
          : 'message_id';

  const dupEnabled =
    typeof raw.duplicateHandling?.enabled === 'boolean'
      ? raw.duplicateHandling.enabled
      : duplicateStep?.config.skipDuplicates !== false;
  const dupSkipSilent =
    typeof raw.duplicateHandling?.skipSilent === 'boolean'
      ? raw.duplicateHandling.skipSilent
      : true;
  const duplicateHandling: DuplicateHandlingSpec = {
    enabled: dupEnabled,
    matchBy: rawMatchBy,
    skipSilent: dupSkipSilent,
    summary:
      typeof raw.duplicateHandling?.summary === 'string' &&
      raw.duplicateHandling.summary.trim().length >= 4
        ? raw.duplicateHandling.summary.trim().slice(0, 240)
        : dupEnabled
          ? 'Remember processed items persistently and skip duplicates silently without re-uploading or cluttering history.'
          : 'Duplicate skipping disabled; matching items may be reprocessed.',
  };

  const validFallbacks = new Set<ErrorFallbackBehavior>([
    'fallback_folder',
    'pause_for_approval',
    'skip_failed_item_continue',
    'fail_step',
  ]);
  const driveSaveStep = orderedActions.find(
    (a) => a.actionType === 'drive_save_attachment'
  );
  const rawFallbackFolder =
    typeof raw.errorHandling?.fallbackFolderName === 'string' &&
    raw.errorHandling.fallbackFolderName.trim()
      ? raw.errorHandling.fallbackFolderName.trim().slice(0, 140)
      : typeof driveSaveStep?.config.fallbackFolderName === 'string' &&
          driveSaveStep.config.fallbackFolderName.trim()
        ? driveSaveStep.config.fallbackFolderName.trim().slice(0, 140)
        : undefined;
  const inferredFallbackBehavior: ErrorFallbackBehavior =
    typeof raw.errorHandling?.fallbackBehavior === 'string' &&
    validFallbacks.has(raw.errorHandling.fallbackBehavior as ErrorFallbackBehavior)
      ? (raw.errorHandling.fallbackBehavior as ErrorFallbackBehavior)
      : driveSaveStep
        ? 'fallback_folder'
        : orderedActions.some(
              (a) =>
                a.config.requireApprovalWhenUnclear === true ||
                a.config.askWhenUncertain === true
            )
          ? 'pause_for_approval'
          : 'skip_failed_item_continue';
  const rawMaxRetries =
    typeof raw.errorHandling?.maxRetries === 'number' &&
    Number.isFinite(raw.errorHandling.maxRetries)
      ? Math.max(0, Math.min(5, Math.round(raw.errorHandling.maxRetries)))
      : 2;
  const errorHandling: ErrorHandlingSpec = {
    maxRetries: rawMaxRetries,
    fallbackBehavior: inferredFallbackBehavior,
    ...(rawFallbackFolder
      ? { fallbackFolderName: rawFallbackFolder }
      : inferredFallbackBehavior === 'fallback_folder'
        ? { fallbackFolderName: 'Other Attachments' }
        : {}),
    notifyOnFailure:
      typeof raw.errorHandling?.notifyOnFailure === 'boolean'
        ? raw.errorHandling.notifyOnFailure
        : true,
    summary:
      typeof raw.errorHandling?.summary === 'string' &&
      raw.errorHandling.summary.trim().length >= 4
        ? raw.errorHandling.summary.trim().slice(0, 240)
        : inferredFallbackBehavior === 'fallback_folder'
          ? `Retry transient errors up to ${rawMaxRetries} times; route uncertain/unrelated files to "${
              rawFallbackFolder || 'Other Attachments'
            }" and preserve checkpoints on failure.`
          : `Retry transient errors up to ${rawMaxRetries} times and preserve completed step checkpoints so failed runs can resume safely.`,
  };

  const additionalInstructions =
    typeof raw.additionalInstructions === 'string' &&
    raw.additionalInstructions.trim().length > 0
      ? raw.additionalInstructions.trim().slice(0, 1000)
      : undefined;

  const unsupportedNotes = Array.isArray(raw.unsupportedNotes)
    ? raw.unsupportedNotes
        .map((n) => (typeof n === 'string' ? n.trim().slice(0, 260) : ''))
        .filter((n) => n.length >= 2)
        .slice(0, 8)
    : [];

  const candidateSpec: StructuredWorkflowSpec = {
    id: crypto.randomUUID(),
    workflowName,
    description,
    instructionSummary,
    triggerType,
    triggerLabel: triggerDef.label,
    triggerConfig: sanitizedTriggerConfig,
    requiredGoogleIntegrations,
    conditions,
    ...(normalizedConditionLogic
      ? { conditionLogic: normalizedConditionLogic }
      : {}),
    orderedActions,
    inputData,
    destinationResources,
    executionSchedule: {
      ...generatedScheduleSpec,
      intervalLabel: scheduleIntervalLabel,
      frequencySummary: scheduleFrequencySummary,
    },
    approvalRequirements: {
      requiresExplicitActivation: true,
      requiresHumanReviewBeforeExecution: requiresHumanReview,
      requiredApprovalSteps,
      permissions,
    },
    riskClassification: {
      level: riskLevel,
      summary: riskSummary,
      factors: riskFactors,
    },
    duplicateHandling,
    errorHandling,
    ...(additionalInstructions ? { additionalInstructions } : {}),
    ...(unsupportedNotes.length > 0 ? { unsupportedNotes } : {}),
  };

  // 7. Enforce strict Zod schema validation before returning
  const parsed = StructuredWorkflowZodSchema.safeParse(candidateSpec);
  if (!parsed.success) {
    const issueMessages = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || 'workflow'}: ${issue.message}`
    );
    throw new WorkflowValidationError(
      'The generated workflow failed strict schema validation and was not saved.',
      issueMessages
    );
  }

  return parsed.data;
}

export function evaluateGoogleAccountConnections(
  workflow: StructuredWorkflowSpec,
  statuses: Record<GoogleServiceId, PublicGoogleIntegrationStatus>
): GoogleAccountConnectionCheck {
  const capMap = getRequiredAutomationIdsForWorkflow(
    workflow.requiredGoogleIntegrations,
    workflow.orderedActions,
    workflow.triggerType
  );

  const services = {} as Record<GoogleServiceId, GoogleServiceAccountCheckItem>;
  const missingIntegrations: GoogleServiceId[] = [];
  const servicesWithMissingScopes: GoogleServiceId[] = [];

  for (const serviceId of GOOGLE_SERVICE_IDS) {
    const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
    const conn = statuses[serviceId];
    const isRequired = workflow.requiredGoogleIntegrations.includes(serviceId);
    const connected =
      conn?.status === 'connected' ||
      (conn?.status === 'expired' && Boolean(conn?.hasRefreshToken));
    const grantedSet = new Set(conn?.grantedScopes ?? []);

    let missingScopes: string[] = [];
    if (isRequired) {
      const resolved = resolveMinimumScopesForService(
        serviceId,
        capMap[serviceId]
      );
      missingScopes = resolved.scopes
        .filter((scope) => !hasSatisfiedGoogleScope(grantedSet, scope))
        .map(formatScopeShortName);

      if (!connected) {
        missingIntegrations.push(serviceId);
      } else if (missingScopes.length > 0) {
        servicesWithMissingScopes.push(serviceId);
      }
    }

    services[serviceId] = {
      serviceId,
      name: def.name,
      status: conn?.status ?? 'not_connected',
      connected,
      accountEmail: conn?.accountEmail,
      missingScopes,
    };
  }

  return {
    allConnected:
      missingIntegrations.length === 0 &&
      servicesWithMissingScopes.length === 0,
    missingIntegrations,
    servicesWithMissingScopes,
    services,
  };
}
