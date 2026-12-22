import { z } from 'zod';
import {
  ACTION_BY_ID,
  ALLOWED_ACTION_CATALOGUE,
  isAllowedActionId,
  type AllowedActionId,
} from '@/lib/automations/workflow-catalogue';
import type { SafeConfigMap, SafeConfigValue } from '@/lib/automations/planner-types';
import {
  GOOGLE_INTEGRATION_BY_ID,
  GOOGLE_SERVICE_IDS,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import { computeMissingScopesByService } from '@/lib/automations/workflow-review';
import type {
  AssistantMissingService,
  AssistantPlannedStep,
  AssistantSheetsEnhancement,
} from '@/lib/assistant/types';
import {
  GeminiAllModelsExhaustedError,
  GeminiKeyMissingError,
  GeminiServiceUnavailableError,
  extractHttpStatusCode,
  generateContentWithFallback,
  isTransientOverloadError,
} from '@/lib/server/gemini-client';

import { DEFAULT_INVOICE_SHEET_COLUMNS } from '@/lib/automations/invoice-config';

const MAX_PLAN_STEPS = 5;

/**
 * Actions that send external messages, cancel/modify existing events, rename/move
 * existing Drive files, or overwrite/deduplicate existing spreadsheet cells ALWAYS
 * require explicit user approval. Non-destructive additive actions (creating a
 * new spreadsheet with headers, saving copies of attachments into a folder,
 * appending deduplicated tracker rows) execute immediately when requested.
 */
const SENSITIVE_ACTION_TYPES = new Set<AllowedActionId>([
  'gmail_send_email',
  'drive_organize_or_rename_file',
  'sheets_update_cells',
  'sheets_clean_or_deduplicate',
  'calendar_create_event_proposal',
  'calendar_update_event',
  'calendar_cancel_event',
  'calendar_send_reminder_summary',
]);

const ADDITIVE_AUTO_RUN_ACTIONS = new Set<AllowedActionId>([
  'sheets_append_row',
  'drive_save_attachment',
]);

const PLACEHOLDER_TARGET_REGEX =
  /^(|tbd|unknown|n\/a|na|none|null|undefined|untitled|your\s+(sheet|spreadsheet|folder|file)|my\s+(sheet|spreadsheet|folder)|<.*>|\[.*\])$/i;

function isPlaceholderName(value: unknown): boolean {
  if (typeof value !== 'string') return true;
  return PLACEHOLDER_TARGET_REGEX.test(value.trim());
}

export function inferDefaultSheetSpec(userMessage: string): {
  spreadsheetName: string;
  sheetTab: string;
  columns: string[];
} {
  const year = new Date().getFullYear();
  const lower = userMessage.toLowerCase();

  if (/\b(invoice|invoices|bill|bills|billing|receipt|receipts)\b/.test(lower)) {
    return {
      spreadsheetName: `Invoices Tracker ${year}`,
      sheetTab: 'Invoices',
      columns: [...DEFAULT_INVOICE_SHEET_COLUMNS],
    };
  }
  if (/\b(expense|expenses|spend|spending|budget|reimburse|reimbursement)\b/.test(lower)) {
    return {
      spreadsheetName: `Expenses Tracker ${year}`,
      sheetTab: 'Expenses',
      columns: [
        'Date',
        'Category',
        'Merchant',
        'Description',
        'Amount',
        'Currency',
        'Payment Method',
        'Receipt Link',
      ],
    };
  }
  if (/\b(lead|leads|client|clients|customer|customers|prospect|crm|contact|contacts)\b/.test(lower)) {
    return {
      spreadsheetName: `Clients & Leads Tracker ${year}`,
      sheetTab: 'Leads',
      columns: ['Name', 'Company', 'Email', 'Phone', 'Status', 'Source', 'Next Step', 'Notes'],
    };
  }
  if (/\b(sales|revenue|order|orders|purchase|purchases)\b/.test(lower)) {
    return {
      spreadsheetName: `Sales Tracker ${year}`,
      sheetTab: 'Sales',
      columns: ['Date', 'Order ID', 'Customer', 'Item', 'Quantity', 'Total', 'Currency', 'Status'],
    };
  }
  if (/\b(task|tasks|todo|to-do|project|projects|action item|action items)\b/.test(lower)) {
    return {
      spreadsheetName: `Tasks Tracker ${year}`,
      sheetTab: 'Tasks',
      columns: ['Date Added', 'Task', 'Owner', 'Priority', 'Due Date', 'Status', 'Notes'],
    };
  }

  return {
    spreadsheetName: `FlowPilot Tracker ${year}`,
    sheetTab: 'Sheet1',
    columns: ['Date', 'Title', 'Source', 'Category', 'Amount / Value', 'Status', 'Link', 'Notes'],
  };
}

export function inferDefaultDriveFolder(userMessage: string): string {
  const year = new Date().getFullYear();
  const lower = userMessage.toLowerCase();

  if (/\b(invoice|invoices|bill|bills|billing)\b/.test(lower)) {
    return `Invoices ${year}`;
  }
  if (/\b(receipt|receipts|expense|expenses)\b/.test(lower)) {
    return `Receipts & Expenses ${year}`;
  }
  if (/\b(contract|contracts|agreement|agreements|nda|legal)\b/.test(lower)) {
    return 'Contracts';
  }
  if (/\b(tax|taxes|statement|statements|bank)\b/.test(lower)) {
    return `Tax & Statements ${year}`;
  }
  if (/\b(resume|resumes|cv|candidate|candidates|hiring)\b/.test(lower)) {
    return 'Recruiting';
  }
  return 'Email Attachments';
}

export function applyIntelligentAssistantDefaults(
  steps: AssistantPlannedStep[],
  userMessage: string
): AssistantPlannedStep[] {
  const lower = userMessage.toLowerCase();
  const sheetDefaults = inferDefaultSheetSpec(userMessage);
  const folderDefault = inferDefaultDriveFolder(userMessage);

  return steps.map((step) => {
    const config: SafeConfigMap = { ...step.config };
    let targetResource = step.targetResource;

    if (step.actionType === 'gmail_search_messages') {
      const existingQuery = typeof config.query === 'string' ? config.query.trim() : '';
      if (!existingQuery || isPlaceholderName(existingQuery)) {
        const parts: string[] = [];
        if (/\b(invoice|invoices|bill|bills|receipt|receipts)\b/.test(lower)) {
          parts.push('(invoice OR receipt OR bill)');
        }
        if (/\b(this month|current month|past month|last 30 days)\b/.test(lower)) {
          parts.push('newer_than:30d');
        } else if (/\b(this week|past week|last 7 days)\b/.test(lower)) {
          parts.push('newer_than:7d');
        } else if (/\b(today)\b/.test(lower)) {
          parts.push('newer_than:1d');
        }
        if (/\b(attachment|attachments|pdf|file|files|organise|organize|save)\b/.test(lower)) {
          parts.push('has:attachment');
        }
        if (parts.length > 0) {
          config.query = parts.join(' ');
        }
      }
      if (config.maxResults === undefined) {
        config.maxResults = 15;
      }
    }

    if (step.actionType === 'drive_save_attachment') {
      if (isPlaceholderName(config.destinationFolder)) {
        config.destinationFolder = folderDefault;
      }
      if (isPlaceholderName(config.fallbackFolderName)) {
        config.fallbackFolderName = 'Other Attachments';
      }
      if (!targetResource || isPlaceholderName(targetResource)) {
        targetResource = String(config.destinationFolder);
      }
    }

    if (step.actionType === 'drive_organize_or_rename_file') {
      if (isPlaceholderName(config.targetFolder)) {
        config.targetFolder = folderDefault;
      }
      if (!targetResource || isPlaceholderName(targetResource)) {
        targetResource = String(config.targetFolder);
      }
    }

    if (step.actionType === 'sheets_append_row') {
      if (isPlaceholderName(config.spreadsheetName) && !config.spreadsheetId) {
        config.spreadsheetName = sheetDefaults.spreadsheetName;
      }
      if (isPlaceholderName(config.sheetTab)) {
        config.sheetTab = sheetDefaults.sheetTab;
      }
      const hasColumns =
        (Array.isArray(config.columns) && config.columns.length > 0) ||
        (typeof config.columns === 'string' && config.columns.trim().length > 0);
      if (!hasColumns) {
        config.columns = sheetDefaults.columns;
      }
      if (config.skipDuplicates === undefined) {
        config.skipDuplicates = true;
      }
      if (!targetResource || isPlaceholderName(targetResource)) {
        targetResource = String(
          config.spreadsheetName || config.spreadsheetId || sheetDefaults.spreadsheetName
        );
      }
    }

    if (step.actionType === 'calendar_suggest_slots' || step.actionType === 'calendar_check_availability') {
      if (config.durationMinutes === undefined) {
        config.durationMinutes = 30;
      }
    }

    return {
      ...step,
      config,
      ...(targetResource ? { targetResource } : {}),
    };
  });
}

const MONTH_PATTERNS: Array<{ month: number; name: string; regex: RegExp }> = [
  { month: 1, name: 'January', regex: /\b(january|jan)\b/i },
  { month: 2, name: 'February', regex: /\b(february|feb)\b/i },
  { month: 3, name: 'March', regex: /\b(march|mar)\b/i },
  { month: 4, name: 'April', regex: /\b(april|apr)\b/i },
  { month: 5, name: 'May', regex: /\bmay\b/i },
  { month: 6, name: 'June', regex: /\b(june|jun)\b/i },
  { month: 7, name: 'July', regex: /\b(july|jul)\b/i },
  { month: 8, name: 'August', regex: /\b(august|aug)\b/i },
  { month: 9, name: 'September', regex: /\b(september|sept|sep)\b/i },
  { month: 10, name: 'October', regex: /\b(october|oct)\b/i },
  { month: 11, name: 'November', regex: /\b(november|nov)\b/i },
  { month: 12, name: 'December', regex: /\b(december|dec)\b/i },
];

export function extractMonthAndYearFromPrompt(userMessage: string): {
  targetMonth?: number;
  targetYear?: number;
  monthLabel?: string;
} {
  const yearMatch = userMessage.match(/\b(20[2-3]\d)\b/);
  const explicitYear = yearMatch ? Number.parseInt(yearMatch[1], 10) : undefined;
  const nowYear = new Date().getFullYear();

  for (const m of MONTH_PATTERNS) {
    if (m.regex.test(userMessage)) {
      const year = explicitYear ?? nowYear;
      return {
        targetMonth: m.month,
        targetYear: year,
        monthLabel: `${m.name} ${year}`,
      };
    }
  }

  return explicitYear ? { targetYear: explicitYear } : {};
}

export function extractCurrencyFromPrompt(userMessage: string): string | undefined {
  const lower = userMessage.toLowerCase();
  if (/(₹|\binr\b|\brupee|\brupees\b|\brs\.?\b)/.test(lower)) return 'INR';
  if (/(€|\beur\b|\beuro|\beuros\b)/.test(lower)) return 'EUR';
  if (/(£|\bgbp\b|\bpound|\bpounds\b)/.test(lower)) return 'GBP';
  if (/\bcad\b/.test(lower)) return 'CAD';
  if (/\baud\b/.test(lower)) return 'AUD';
  if (/(\$|\busd\b|\bdollar|\bdollars\b)/.test(lower)) return 'USD';
  return undefined;
}

export function detectSheetsEnhancementFromPrompt(
  userMessage: string
): AssistantSheetsEnhancement {
  const lower = userMessage.toLowerCase();
  const mentionsSheet =
    /\b(sheet|sheets|spreadsheet|spreadsheets|workbook|table sheet|expense tracker|expense sheet|budget|tracker|report)\b/.test(
      lower
    );
  const includeBarOrColumnChart =
    /\b(graph|graphs|bar\s+graph|bar\s+chart|column\s+chart|column\s+graph|line\s+chart|line\s+graph|chart|charts|visual|visuals|diagram)\b/.test(
      lower
    ) && !/^\s*pie\s+diagram\s*$/i.test(lower);
  const includePieChart =
    /\b(pie|pie\s+chart|pie\s+diagram|donut\s+chart|donut|circle\s+chart|distribution\s+chart|breakdown\s+chart)\b/.test(
      lower
    );
  // If user literally only said "pie diagram" / "pie chart" with no other graph word, don't force bar graph too
  const explicitBasicChart =
    /\b(graph|graphs|bar\s+graph|bar\s+chart|column\s+chart|column\s+graph|line\s+chart|line\s+graph|histogram|trend\s+chart)\b/.test(
      lower
    ) || (/\bcharts\b/.test(lower) && !/\bpie\s+charts\b/.test(lower));
  const finalIncludeBar = includePieChart ? explicitBasicChart : includeBarOrColumnChart;

  const isDonut = /\bdonut\b/i.test(lower);
  let chartTypePreference: AssistantSheetsEnhancement['chartTypePreference'] = 'COLUMN';
  if (/\b(line\s+chart|line\s+graph|trend\s+line|trend\s+chart)\b/i.test(lower)) {
    chartTypePreference = 'LINE';
  } else if (/\b(bar\s+chart|bar\s+graph|horizontal\s+bar)\b/i.test(lower)) {
    chartTypePreference = 'BAR';
  }

  const includeSampleData =
    /\b(sample|mock|example|demo|dummy|realistic|template)\b/.test(lower) ||
    /\b(expense\s+sheet|budget\s+sheet|sales\s+sheet|invoice\s+sheet)\b/.test(lower);

  const asksToCreateNew =
    /\b(create|make|build|generate|new\s+spreadsheet|new\s+sheet)\b/.test(lower) &&
    !/\b(existing|update\s+that|update\s+the\s+existing|same\s+spreadsheet|already\s+created)\b/.test(
      lower
    );

  const requireExisting =
    !asksToCreateNew &&
    /\b(existing\s+spreadsheet|existing\s+sheet|update\s+that\s+existing|just\s+update\s+that|update\s+the\s+existing|same\s+spreadsheet|don'?t\s+create\s+a?\s*new|do\s+not\s+create\s+a?\s*new|already\s+created\s+sheet)\b/.test(
      lower
    );
  const preferExisting =
    requireExisting ||
    (!asksToCreateNew && /\b(existing|current\s+spreadsheet|my\s+spreadsheet)\b/.test(lower));

  const enabled =
    (mentionsSheet || finalIncludeBar || includePieChart) &&
    (finalIncludeBar || includePieChart || includeSampleData);

  let sampleKind: AssistantSheetsEnhancement['sampleKind'] = 'expenses';
  if (/\b(invoice|invoices|billing|bill|bills)\b/.test(lower)) sampleKind = 'invoices';
  else if (/\b(sales|revenue|order|orders)\b/.test(lower)) sampleKind = 'sales';
  else if (/\b(budget|budgets|planned\s+vs\s+actual)\b/.test(lower)) sampleKind = 'budget';
  else if (/\b(expense|expenses|spend|spending|cost|costs|receipt|receipts)\b/.test(lower)) {
    sampleKind = 'expenses';
  } else {
    sampleKind = 'custom';
  }

  const countMatch = userMessage.match(
    /\b(\d{1,2})\s+(?:sample\s+)?(?:expense|expenses|row|rows|record|records|item|items|entry|entries|transaction|transactions)\b/i
  );
  const sampleRowCount = countMatch
    ? Math.max(4, Math.min(30, Number.parseInt(countMatch[1], 10)))
    : 12;

  const quotedMatch = userMessage.match(/["“]([^"”]{2,80})["”]/);
  const targetSpreadsheetName = quotedMatch?.[1]?.trim();

  const { targetMonth, targetYear, monthLabel } = extractMonthAndYearFromPrompt(userMessage);
  const currencyCode = extractCurrencyFromPrompt(userMessage);

  return {
    enabled,
    preferExisting,
    requireExisting,
    ...(targetSpreadsheetName ? { targetSpreadsheetName } : {}),
    ...(targetMonth ? { targetMonth } : {}),
    ...(targetYear ? { targetYear } : {}),
    ...(monthLabel ? { monthLabel } : {}),
    ...(currencyCode ? { currencyCode } : {}),
    includeSampleData: includeSampleData || finalIncludeBar || includePieChart,
    sampleKind,
    sampleRowCount,
    includeBarOrColumnChart: finalIncludeBar,
    chartTypePreference,
    includePieChart,
    ...(isDonut ? { isDonut: true } : {}),
  };
}

export function extractPromptRequirements(
  userMessage: string,
  sheetsEnhancement?: AssistantSheetsEnhancement
): string[] {
  const reqs: string[] = [];
  const lower = userMessage.toLowerCase();

  if (sheetsEnhancement?.enabled) {
    if (sheetsEnhancement.requireExisting || sheetsEnhancement.preferExisting) {
      reqs.push('Locate and update the existing spreadsheet without creating a duplicate');
      reqs.push('Preserve all pre-existing tabs and data');
    } else {
      reqs.push(
        sheetsEnhancement.monthLabel
          ? `Create a formatted spreadsheet specifically for ${sheetsEnhancement.monthLabel}`
          : 'Create a formatted spreadsheet with summary overview as the first tab'
      );
    }
    if (sheetsEnhancement.includeSampleData) {
      const kindLabel =
        sheetsEnhancement.sampleKind === 'custom'
          ? 'requested'
          : sheetsEnhancement.sampleKind || 'expense';
      reqs.push(
        sheetsEnhancement.monthLabel
          ? `Populate realistic ${sheetsEnhancement.monthLabel} ${kindLabel} records in a structured table`
          : `Populate realistic ${kindLabel} records in a structured table`
      );
    }
    if (sheetsEnhancement.includeBarOrColumnChart) {
      const typeWord =
        sheetsEnhancement.chartTypePreference === 'LINE'
          ? 'line'
          : sheetsEnhancement.chartTypePreference === 'BAR'
            ? 'bar'
            : 'column/bar';
      reqs.push(`Create and verify a ${typeWord} graph linked to the data`);
    }
    if (sheetsEnhancement.includePieChart) {
      reqs.push(
        `Create and verify a ${sheetsEnhancement.isDonut ? 'donut' : 'pie'} chart showing category distribution`
      );
    }
    return reqs;
  }

  const sendsExistingSheet =
    /\b(send|email|mail|attach|share|forward)\b/.test(lower) &&
    /\b(sheet|spreadsheet|tracker|workbook)\b/.test(lower) &&
    !/\b(create|make|build|generate|new\s+sheet|new\s+spreadsheet|add\s+sample|populate)\b/.test(
      lower
    );
  const asksThankYouEmail =
    /\b(thank|thanks|thanking|thank[- ]you|appreciation)\b/.test(lower) &&
    /\b(gmail|email|mail|send|message)\b/.test(lower);

  if (sendsExistingSheet) {
    reqs.push('Locate the requested spreadsheet in Google Sheets / Drive');
    reqs.push('Send the spreadsheet as an attachment via Gmail');
    if (asksThankYouEmail) {
      reqs.push('Send the requested thanking message via Gmail');
    }
    return reqs;
  }

  if (/\b(gmail|email|emails|inbox|mail)\b/.test(lower)) {
    reqs.push('Query real Gmail messages matching the request');
  }
  if (/\b(extract|invoice|invoices|receipt|receipts|details)\b/.test(lower)) {
    reqs.push('Extract structured details from matching emails or attachments');
  }
  if (/\b(drive|folder|organise|organize|save)\b/.test(lower)) {
    reqs.push('Save or organise verified files in Google Drive');
  }
  if (/\b(sheet|sheets|spreadsheet|table|tracker)\b/.test(lower)) {
    reqs.push(
      /\b(existing|update)\b/.test(lower)
        ? 'Update the existing Google Sheet while preserving existing data'
        : 'Create or populate the Google Sheet with appropriate columns'
    );
  }
  if (asksThankYouEmail) {
    reqs.push('Send the requested thanking message via Gmail');
  }
  if (/\b(calendar|schedule|availability|meeting|event|slot|slots)\b/.test(lower)) {
    reqs.push('Check live Google Calendar events and availability');
  }
  if (reqs.length === 0) {
    reqs.push('Complete the requested action using verified Google API results');
  }
  return reqs;
}

export interface AssistantPlanOutput {
  intent: 'execute' | 'clarify' | 'answer' | 'unsupported';
  assistantReply: string;
  requiredServices: GoogleServiceId[];
  clarificationQuestions: string[];
  steps: AssistantPlannedStep[];
  missingServices: AssistantMissingService[];
  requirements: string[];
  sheetsEnhancement?: AssistantSheetsEnhancement;
  model?: string;
}

const RawStepSchema = z.object({
  actionType: z.string(),
  label: z.string().max(120).optional(),
  description: z.string().max(240).optional(),
  targetResource: z.string().max(160).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

const RawSpreadsheetSpecSchema = z.object({
  title: z.string().max(120).optional(),
  tableTabName: z.string().max(60).optional(),
  headers: z.array(z.string().max(60)).min(2).max(12),
  rows: z.array(z.array(z.union([z.string().max(160), z.number()]))).min(1).max(30),
  categoryColIndex: z.number().int().min(0).max(11).optional(),
  amountColIndex: z.number().int().min(0).max(11).optional(),
});

const RawPlanSchema = z.object({
  intent: z.enum(['execute', 'clarify', 'answer', 'unsupported']),
  assistantReply: z.string().max(800),
  requiredServices: z.array(z.string()).max(4).optional(),
  requirements: z.array(z.string().max(220)).max(8).optional(),
  clarificationQuestions: z.array(z.string().max(220)).max(3).optional(),
  steps: z.array(RawStepSchema).max(MAX_PLAN_STEPS).optional(),
  spreadsheetSpec: RawSpreadsheetSpecSchema.optional(),
});

const UNSAFE_ASSISTANT_CONFIG_PATTERN =
  /(?:<script\b|javascript:|data:text\/html|eval\s*\(|new\s+function\b|__proto__|constructor\s*\[|process\.env\b)/i;

function sanitizeConfigValue(val: unknown): SafeConfigValue | undefined {
  if (typeof val === 'string') {
    const clean = val.trim().slice(0, 280);
    if (!clean || UNSAFE_ASSISTANT_CONFIG_PATTERN.test(clean)) return undefined;
    return clean;
  }
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'boolean') return val;
  if (Array.isArray(val)) {
    const clean = val
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim().slice(0, 120))
      .filter((x) => Boolean(x) && !UNSAFE_ASSISTANT_CONFIG_PATTERN.test(x))
      .slice(0, 20);
    return clean.length > 0 ? clean : undefined;
  }
  return undefined;
}

/**
 * Strictly validates and sanitizes candidate steps against FlowPilot's predefined
 * action catalogue and per-action allowed config keys. Arbitrary code or unknown
 * tools are always dropped.
 */
export function sanitizeAssistantSteps(
  rawSteps: ReadonlyArray<{
    stepNumber?: number;
    actionType: string;
    label?: string;
    description?: string;
    targetResource?: string;
    config?: Record<string, unknown>;
  }>,
  options?: { preserveStepNumbers?: boolean }
): AssistantPlannedStep[] {
  const sanitized: AssistantPlannedStep[] = [];
  const usedNumbers = new Set<number>();

  for (const raw of rawSteps) {
    if (sanitized.length >= MAX_PLAN_STEPS) break;
    if (!isAllowedActionId(raw.actionType)) continue;
    const entry = ACTION_BY_ID[raw.actionType];
    if (!entry) continue;

    const allowedKeys = new Set<string>(entry.allowedConfigKeys);
    const cleanConfig: SafeConfigMap = {};
    if (raw.config && typeof raw.config === 'object') {
      for (const [k, v] of Object.entries(raw.config)) {
        if (!allowedKeys.has(k)) continue;
        const safeVal = sanitizeConfigValue(v);
        if (safeVal !== undefined) {
          cleanConfig[k] = safeVal;
        }
      }
    }

    const requiresApproval = SENSITIVE_ACTION_TYPES.has(entry.id)
      ? true
      : ADDITIVE_AUTO_RUN_ACTIONS.has(entry.id)
        ? false
        : entry.accessMode === 'write' || entry.requiresHumanReview;

    let stepNumber = sanitized.length + 1;
    if (
      options?.preserveStepNumbers &&
      typeof raw.stepNumber === 'number' &&
      Number.isInteger(raw.stepNumber) &&
      raw.stepNumber >= 1 &&
      raw.stepNumber <= 10 &&
      !usedNumbers.has(raw.stepNumber)
    ) {
      stepNumber = raw.stepNumber;
    } else {
      while (usedNumbers.has(stepNumber)) stepNumber += 1;
    }
    usedNumbers.add(stepNumber);

    sanitized.push({
      stepNumber,
      actionType: entry.id,
      serviceId: entry.serviceId,
      label: (raw.label?.trim() || entry.label).slice(0, 120),
      description: (raw.description?.trim() || entry.description).slice(0, 240),
      accessMode: entry.accessMode,
      requiresApproval,
      riskLevel: entry.baseRisk,
      config: cleanConfig,
      ...(raw.targetResource?.trim()
        ? { targetResource: raw.targetResource.trim().slice(0, 160) }
        : {}),
    });
  }

  return options?.preserveStepNumbers
    ? sanitized.sort((a, b) => a.stepNumber - b.stepNumber)
    : sanitized;
}

/**
 * Determines which required Google Workspace services are disconnected or lack
 * the specific OAuth scopes needed by the planned steps.
 */
export function checkAssistantServiceAuthorization(
  requiredServices: GoogleServiceId[],
  steps: AssistantPlannedStep[],
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>
): AssistantMissingService[] {
  const uniqueServices = Array.from(
    new Set([
      ...requiredServices,
      ...steps.map((s) => s.serviceId),
    ])
  ).filter((s): s is GoogleServiceId => GOOGLE_SERVICE_IDS.includes(s));

  const missing: AssistantMissingService[] = [];
  const orderedActions = steps.map((s) => ({
    stepNumber: s.stepNumber,
    actionType: s.actionType,
    serviceId: s.serviceId,
    label: s.label,
    description: s.description,
    config: s.config,
  }));

  const missingScopesMap = computeMissingScopesByService(
    uniqueServices,
    orderedActions,
    uniqueServices.includes('gmail')
      ? 'gmail_message_received'
      : uniqueServices.includes('drive')
        ? 'drive_file_added'
        : uniqueServices.includes('sheets')
          ? 'sheets_row_added_or_updated'
          : 'calendar_schedule_check',
    connections
  );

  for (const serviceId of uniqueServices) {
    const conn = connections[serviceId];
    const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
    if (!conn || conn.status !== 'connected') {
      missing.push({
        serviceId,
        name: def.name,
        reason: 'not_connected',
        missingScopes: [],
      });
      continue;
    }

    const neededScopes = missingScopesMap[serviceId] ?? [];
    if (neededScopes.length > 0) {
      missing.push({
        serviceId,
        name: def.name,
        reason: 'missing_scopes',
        missingScopes: neededScopes,
      });
    }
  }

  return missing;
}

function buildToolCatalogSummary(): string {
  return ALLOWED_ACTION_CATALOGUE.map(
    (a) =>
      `- ${a.id} [${a.serviceId}, ${a.accessMode}${a.requiresHumanReview ? ', requires_approval' : ''}]: ${a.label}. Keys: ${a.allowedConfigKeys.join(', ') || 'none'}`
  ).join('\n');
}

function extractJsonObject(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

export interface AssistantChatHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

function isTransientPlannerFailure(err: unknown): boolean {
  if (err instanceof GeminiKeyMissingError) return false;
  if (
    err instanceof GeminiServiceUnavailableError ||
    err instanceof GeminiAllModelsExhaustedError
  ) {
    return true;
  }
  const status = extractHttpStatusCode(err);
  if (status === 400 || status === 401 || status === 403) return false;
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    isTransientOverloadError(err)
  );
}

function inferSpreadsheetQueryFromPrompt(message: string): string {
  const lower = message.toLowerCase();
  const quoted = message.match(/["“]([^"”]{2,80})["”]/);
  if (quoted?.[1] && !/\bsubject\b/i.test(message.slice(Math.max(0, (quoted.index ?? 0) - 20), quoted.index ?? 0))) {
    return quoted[1].trim();
  }
  if (/\bexpense\s+tracker\b|\bexpanse\s+tracker\b/.test(lower)) return 'Expense Tracker';
  if (/\bexpense\s+sheet\b|\bexpanse\s+sheet\b/.test(lower)) return 'Expense Sheet';
  if (/\binvoice\s+tracker\b/.test(lower)) return 'Invoices Tracker';
  if (/\bbudget\b/.test(lower)) return 'Budget';
  if (/\bsales\b/.test(lower)) return 'Sales';
  return inferDefaultSheetSpec(message).spreadsheetName;
}

function extractEmailSubjectFromPrompt(message: string, fallback: string): string {
  const subjectMatch = message.match(
    /\bsubject\s*(?:of|is|:)?\s*["“]([^"”]{1,120})["”]/i
  );
  if (subjectMatch?.[1]?.trim()) return subjectMatch[1].trim();
  return fallback;
}

export function buildDeterministicFallbackPlan(params: {
  message: string;
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
}): AssistantPlanOutput | null {
  const message = params.message.trim();
  const lower = message.toLowerCase();
  const emailMatches = message.match(
    /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g
  );
  const recipient = emailMatches?.[0];
  const sheetsEnhancement = detectSheetsEnhancementFromPrompt(message);

  const sendsExistingSheet =
    Boolean(recipient) &&
    /\b(send|email|mail|attach|share|forward)\b/.test(lower) &&
    /\b(sheet|spreadsheet|tracker|workbook)\b/.test(lower) &&
    !/\b(create|make|build|generate|new\s+sheet|new\s+spreadsheet|add\s+sample|populate)\b/.test(
      lower
    );

  if (sendsExistingSheet && recipient) {
    const spreadsheetName = inferSpreadsheetQueryFromPrompt(message);
    const subject = extractEmailSubjectFromPrompt(message, spreadsheetName);
    const asksThankYouEmail =
      /\b(thank|thanks|thanking|thank[- ]you|appreciation)\b/.test(lower) &&
      /\b(gmail|email|mail|send|message)\b/.test(lower);

    const rawSteps: Array<{
      actionType: string;
      label: string;
      description: string;
      targetResource?: string;
      config: Record<string, unknown>;
    }> = [
      {
        actionType: 'sheets_read_data',
        label: `Locate ${spreadsheetName} Spreadsheet`,
        description: `Finds and verifies "${spreadsheetName}" in Google Sheets / Drive.`,
        targetResource: spreadsheetName,
        config: { spreadsheetName },
      },
      {
        actionType: 'gmail_send_email',
        label: `Send ${spreadsheetName} Spreadsheet`,
        description: `Emails "${spreadsheetName}" as an .xlsx attachment to ${recipient}.`,
        targetResource: recipient,
        config: {
          recipient,
          replySubject: subject,
          attachSpreadsheet: true,
          spreadsheetName,
        },
      },
    ];

    if (asksThankYouEmail) {
      rawSteps.push({
        actionType: 'gmail_send_email',
        label: 'Send Thank-You Email',
        description: `Sends a short thank-you follow-up email to ${recipient} after the spreadsheet is sent.`,
        targetResource: recipient,
        config: {
          recipient,
          replySubject: 'Thank You',
          attachSpreadsheet: false,
          instructionGuidance:
            'Write a short, warm thanking message following up after sending the spreadsheet. Do NOT mention an attachment.',
        },
      });
    }

    const steps = applyIntelligentAssistantDefaults(
      sanitizeAssistantSteps(rawSteps),
      message
    );
    const requiredServices: GoogleServiceId[] = ['sheets', 'drive', 'gmail'];
    return {
      intent: 'execute',
      assistantReply: asksThankYouEmail
        ? `I will locate "${spreadsheetName}", prepare it to send to ${recipient} as an Excel attachment (with your approval), and queue a short thank-you follow-up email right after.`
        : `I will locate "${spreadsheetName}" and prepare it to send to ${recipient} as an Excel attachment (with your approval).`,
      requiredServices,
      clarificationQuestions: [],
      steps,
      missingServices: checkAssistantServiceAuthorization(
        requiredServices,
        steps,
        params.connections
      ),
      requirements: extractPromptRequirements(message, sheetsEnhancement),
      model: 'deterministic-fallback',
    };
  }

  if (sheetsEnhancement.enabled) {
    const steps = applyIntelligentAssistantDefaults(
      sanitizeAssistantSteps([
        {
          actionType: 'sheets_append_row',
          label: 'Build spreadsheet with data, summary & charts',
          description:
            'Creates or updates the Google Sheet with structured records, summary formulas, and requested charts.',
          config: sheetsEnhancement.targetSpreadsheetName
            ? { spreadsheetName: sheetsEnhancement.targetSpreadsheetName }
            : {},
        },
      ]),
      message
    );
    const requiredServices: GoogleServiceId[] =
      sheetsEnhancement.preferExisting || sheetsEnhancement.requireExisting
        ? ['sheets', 'drive']
        : ['sheets'];
    return {
      intent: 'execute',
      assistantReply:
        'I will prepare your Google Sheet with the requested table, summary calculations, and charts.',
      requiredServices,
      clarificationQuestions: [],
      steps,
      missingServices: checkAssistantServiceAuthorization(
        requiredServices,
        steps,
        params.connections
      ),
      requirements: extractPromptRequirements(message, sheetsEnhancement),
      sheetsEnhancement,
      model: 'deterministic-fallback',
    };
  }

  if (
    /\b(invoice|invoices|receipt|receipts|bill|bills)\b/.test(lower) &&
    /\b(gmail|email|emails|mail)\b/.test(lower) &&
    /\b(drive|save|organise|organize|pdf|attachment|attachments)\b/.test(lower)
  ) {
    const steps = applyIntelligentAssistantDefaults(
      sanitizeAssistantSteps([
        {
          actionType: 'gmail_search_messages',
          label: 'Search matching invoice emails',
          description: 'Searches Gmail for matching invoice or receipt messages with attachments.',
          config: {},
        },
        {
          actionType: 'gmail_extract_fields',
          label: 'Identify invoice attachments',
          description: 'Extracts vendor, date, amount, and attachment metadata.',
          config: {},
        },
        {
          actionType: 'drive_save_attachment',
          label: 'Save new attachments to Drive',
          description: 'Saves non-duplicate attachments into the destination Drive folder.',
          config: {},
        },
      ]),
      message
    );
    const requiredServices: GoogleServiceId[] = ['gmail', 'drive'];
    return {
      intent: 'execute',
      assistantReply:
        'I will search Gmail for matching invoice emails, skip duplicates already saved, and upload new attachments to Google Drive.',
      requiredServices,
      clarificationQuestions: [],
      steps,
      missingServices: checkAssistantServiceAuthorization(
        requiredServices,
        steps,
        params.connections
      ),
      requirements: extractPromptRequirements(message, sheetsEnhancement),
      model: 'deterministic-fallback',
    };
  }

  if (
    /\b(calendar|schedule|availability|free\s+slot|meeting\s+slot|slots)\b/.test(
      lower
    ) &&
    !/\b(cancel|delete|reschedule|move)\b/.test(lower)
  ) {
    const steps = applyIntelligentAssistantDefaults(
      sanitizeAssistantSteps([
        {
          actionType: 'calendar_read_events',
          label: 'Check Calendar events',
          description: 'Reads upcoming events from Google Calendar.',
          config: {},
        },
        {
          actionType: 'calendar_suggest_slots',
          label: 'Find open time slots',
          description: 'Identifies available slots matching your schedule.',
          config: {},
        },
      ]),
      message
    );
    const requiredServices: GoogleServiceId[] = ['calendar'];
    return {
      intent: 'execute',
      assistantReply: 'I will check your live Google Calendar events and find open time slots.',
      requiredServices,
      clarificationQuestions: [],
      steps,
      missingServices: checkAssistantServiceAuthorization(
        requiredServices,
        steps,
        params.connections
      ),
      requirements: extractPromptRequirements(message, sheetsEnhancement),
      model: 'deterministic-fallback',
    };
  }

  return null;
}

/**
 * Plans a one-off conversational request into safe, predefined FlowPilot backend
 * actions (no recurring automation created). Never pretends execution succeeded.
 */
export async function planAssistantRequest(params: {
  message: string;
  history: AssistantChatHistoryItem[];
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  timeZone: string;
}): Promise<AssistantPlanOutput> {
  const nowIso = new Date().toISOString();
  const connectionSummary = GOOGLE_SERVICE_IDS.map((id) => {
    const c = params.connections[id];
    const name = GOOGLE_INTEGRATION_BY_ID[id].name;
    return `- ${id} (${name}): ${c?.status === 'connected' ? `CONNECTED (${c.accountEmail || 'authorized'})` : 'NOT CONNECTED'}`;
  }).join('\n');

  const systemInstruction = [
    'You are the FlowPilot AI Assistant—an intelligent, ACT-FIRST personal assistant for Google Workspace (Gmail, Drive, Sheets, Calendar).',
    'This is NOT the recurring Automation Builder—do NOT tell the user to create an automation unless they explicitly ask for a recurring workflow.',
    'CORE OPERATING PRINCIPLE: UNDERSTAND EVERY REQUIREMENT, ACT FIRST, VERIFY THE ACTUAL OUTCOME.',
    'Execute the COMPLETE user request using sensible defaults—never execute only part of an instruction while ignoring charts, pie diagrams, sample records, or existing-file requirements.',
    'STRICT RULES:',
    '1. List EVERY distinct requirement from the user prompt in `requirements` (content, format, quantity, destination, existing-vs-new, graphs, pie charts, preserving existing data).',
    '2. When updating an existing resource (e.g. "existing spreadsheet", "update that existing"), inspect it first and NEVER unnecessarily create a duplicate new file.',
    '3. NEVER ask the user for spreadsheet names, folder names, column names, tab names, or filenames when you can choose sensible defaults. Examples:',
    '   - "Add sample expense data with graph, pie diagram and table in existing spreadsheet" -> intent="execute", requiredServices=["sheets","drive"], steps=[{actionType:"sheets_read_data"}, {actionType:"sheets_append_row"}]. FlowPilot\'s Sheets workspace engine automatically inspects the existing sheet, preserves existing tabs, adds realistic sample rows, builds a SUMIF summary table, embeds BOTH a column graph and a pie chart, and independently verifies them!',
    '   - "Create a Google Sheet for my invoices" -> intent="execute", steps=[{actionType:"sheets_append_row", config:{spreadsheetName:"Invoices Tracker 2026", sheetTab:"Invoices", columns:["Invoice Key","Invoice Number","Vendor","Category","Invoice Date","Due Date","Currency","Total Amount","Status","PDF File","Drive Link"]}}].',
    '   - "Send my Expense Tracker spreadsheet to alice@example.com in Gmail and send a thank-you message" -> intent="execute", requiredServices=["sheets","drive","gmail"], steps=[{actionType:"sheets_read_data", label:"Locate Expense Tracker Spreadsheet", config:{spreadsheetName:"Expense Tracker"}}, {actionType:"gmail_send_email", label:"Send Expense Tracker Spreadsheet", config:{recipient:"alice@example.com", replySubject:"Expense Tracker Spreadsheet", attachSpreadsheet:true, spreadsheetName:"Expense Tracker"}}, {actionType:"gmail_send_email", label:"Send Thanking Message", config:{recipient:"alice@example.com", replySubject:"Thank You", attachSpreadsheet:false, instructionGuidance:"Write a short, warm thanking message following up after sending the spreadsheet. Do NOT mention an attachment."}}].',
    '   - "Find invoices from this month and organise them in Drive" -> intent="execute", steps=[gmail_search_messages, gmail_extract_fields, drive_save_attachment with destinationFolder:"Invoices 2026"].',
    '   - "Check my Calendar availability tomorrow" -> intent="execute", steps=[calendar_read_events, calendar_suggest_slots].',
    '   - For ANY custom spreadsheet topic (e.g. student grades, marketing KPIs, inventory, payroll, fitness log, project tracker, or a specific month like November), include `spreadsheetSpec` with `title`, `headers`, `rows` (8-12 realistic rows matching the requested topic/month/currency), `categoryColIndex`, and `amountColIndex` (numeric column to sum/chart). NEVER put formulas inside `spreadsheetSpec.rows`—use plain strings and numbers.',
    '   - "Create a sample spreadsheet of November expenses with graph, pie diagram and table" -> intent="execute", requiredServices=["sheets"], steps=[{actionType:"sheets_append_row"}], plus `spreadsheetSpec` if helpful. FlowPilot builds an `Overview` tab FIRST with KPIs, category summary table, BOTH native Google Sheets charts (Column/Bar/Line + Pie Chart) stacked cleanly at Column A, and a styled `Expenses Data` tab with November dates, column widths, currency formatting, totals, and filters!',
    '4. NEVER pretend an action has already executed during planning. Describe what you are about to do concisely.',
    '5. NEVER emit code, shell commands, URLs, or actionType values outside the approved catalogue.',
    '6. Ask a clarification question (intent="clarify") ONLY when genuinely missing information prevents safe or correct execution—e.g. sending an email with no recipient address, or deleting/sharing a file with no target. At most ONE concise question.',
    '7. Supported services are strictly: gmail, drive, sheets, calendar.',
    '8. Keep steps minimal (1–5 steps max) in logical order (inspect/read/search/extract before save/append/modify).',
    `Current UTC time: ${nowIso}. User timezone: ${params.timeZone || 'UTC'}.`,
    'Connected Google accounts:\n' + connectionSummary,
    'Approved backend action catalogue:\n' + buildToolCatalogSummary(),
    'Respond with ONLY a valid JSON object matching:',
    '{"intent":"execute|clarify|answer|unsupported","assistantReply":"string","requiredServices":["gmail|drive|sheets|calendar"],"requirements":["every requirement from the user prompt"],"clarificationQuestions":["at most 1 concise question if essential"],"steps":[{"actionType":"allowed_id","label":"short human label","description":"short description","targetResource":"sensible folder/sheet/email/calendar","config":{}}],"spreadsheetSpec":{"title":"optional","headers":["Category","Amount"],"rows":[["Travel",450]],"categoryColIndex":0,"amountColIndex":1}}',
  ].join('\n\n');

  const recentHistory = params.history
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text.slice(0, 600)}`)
    .join('\n');

  const userPrompt = recentHistory
    ? `Conversation so far:\n${recentHistory}\n\nLatest user request:\n${params.message}`
    : params.message;

  let response: Awaited<ReturnType<typeof generateContentWithFallback>>['response'];
  let model: string;
  try {
    const generated = await generateContentWithFallback(
      {
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          maxOutputTokens: 1600,
        },
      },
      {
        callerContext: 'planner',
        totalBudgetMs: 14_000,
        attemptTimeoutMs: 7_000,
        maxRetriesPerModel: 1,
      }
    );
    response = generated.response;
    model = generated.model;
  } catch (err) {
    if (err instanceof GeminiKeyMissingError) {
      throw new Error(
        'Gemini AI is not configured on this server yet. Please contact the workspace administrator.'
      );
    }
    if (isTransientPlannerFailure(err)) {
      const fallbackPlan = buildDeterministicFallbackPlan({
        message: params.message,
        connections: params.connections,
      });
      if (fallbackPlan) {
        return fallbackPlan;
      }
    }
    throw err;
  }

  const rawText = response.text?.trim() || '';
  if (!rawText) {
    throw new Error('Gemini returned an empty plan. Please try rephrasing your request.');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(extractJsonObject(rawText));
  } catch {
    throw new Error('Could not parse the assistant action plan. Please try rephrasing your request.');
  }

  const parsed = RawPlanSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new Error('The generated assistant plan failed validation. Please try rephrasing your request.');
  }

  const sanitizedSteps = sanitizeAssistantSteps(parsed.data.steps ?? []);
  const steps = applyIntelligentAssistantDefaults(sanitizedSteps, params.message);
  const sheetsEnhancement = detectSheetsEnhancementFromPrompt(params.message);

  // Merge strictly validated Gemini-generated custom spreadsheet rows/headers so
  // ANY arbitrary topic or requested month gets tailored real data + charts.
  if (parsed.data.spreadsheetSpec) {
    const spec = parsed.data.spreadsheetSpec;
    const cleanHeaders = spec.headers
      .map((h) => h.replace(/^[=+\-@]+/, '').trim())
      .filter(Boolean)
      .slice(0, 12);
    const cleanRows = spec.rows
      .map((row) =>
        row.slice(0, cleanHeaders.length).map((cell) => {
          if (typeof cell === 'number' && Number.isFinite(cell)) return cell;
          return String(cell).replace(/^[=+\-@]+/, '').trim().slice(0, 160);
        })
      )
      .filter((row) => row.length >= 2);
    const amountCol =
      typeof spec.amountColIndex === 'number' &&
      spec.amountColIndex >= 0 &&
      spec.amountColIndex < cleanHeaders.length &&
      cleanRows.some((r) => typeof r[spec.amountColIndex!] === 'number')
        ? spec.amountColIndex
        : undefined;
    const catCol =
      typeof spec.categoryColIndex === 'number' &&
      spec.categoryColIndex >= 0 &&
      spec.categoryColIndex < cleanHeaders.length
        ? spec.categoryColIndex
        : 0;

    if (
      cleanHeaders.length >= 2 &&
      cleanRows.length >= 2 &&
      sheetsEnhancement.sampleKind === 'custom' &&
      amountCol !== undefined
    ) {
      sheetsEnhancement.enabled = true;
      sheetsEnhancement.customHeaders = cleanHeaders;
      sheetsEnhancement.sampleRows = cleanRows;
      sheetsEnhancement.categoryColIndex = catCol;
      sheetsEnhancement.amountColIndex = amountCol;
      if (spec.title?.trim()) sheetsEnhancement.customTitle = spec.title.trim();
      if (spec.tableTabName?.trim()) {
        sheetsEnhancement.tableTabName = spec.tableTabName.trim();
      }
    } else if (spec.title?.trim() && !sheetsEnhancement.customTitle && sheetsEnhancement.enabled) {
      sheetsEnhancement.customTitle = spec.title.trim();
    }
  }

  // If the user explicitly asked for sample data/graphs/pie charts in Sheets,
  // guarantee Sheets is targeted even if the model omitted a step.
  if (sheetsEnhancement.enabled && !steps.some((s) => s.serviceId === 'sheets')) {
    const inferredSteps = applyIntelligentAssistantDefaults(
      sanitizeAssistantSteps([
        {
          actionType: 'sheets_append_row',
          label: 'Update spreadsheet with data, summary & charts',
          description: 'Inspects existing spreadsheet, adds sample records, summary formulas, and requested charts.',
          config: sheetsEnhancement.targetSpreadsheetName
            ? { spreadsheetName: sheetsEnhancement.targetSpreadsheetName }
            : {},
        },
      ]),
      params.message
    );
    steps.push(...inferredSteps);
  }

  const requiredServices = Array.from(
    new Set([
      ...(parsed.data.requiredServices ?? []).filter((s): s is GoogleServiceId =>
        GOOGLE_SERVICE_IDS.includes(s as GoogleServiceId)
      ),
      ...steps.map((s) => s.serviceId),
      ...(sheetsEnhancement.enabled ? (['sheets'] as GoogleServiceId[]) : []),
    ])
  );

  const missingServices = checkAssistantServiceAuthorization(
    requiredServices,
    steps,
    params.connections
  );

  const llmReqs = (parsed.data.requirements ?? [])
    .map((r) => r.trim())
    .filter(Boolean);
  const deterministicReqs = extractPromptRequirements(params.message, sheetsEnhancement);
  const requirements = Array.from(
    new Set(
      sheetsEnhancement.enabled
        ? deterministicReqs
        : llmReqs.length > 0
          ? llmReqs
          : deterministicReqs
    )
  ).slice(0, 6);

  return {
    intent:
      sheetsEnhancement.enabled && steps.length > 0
        ? 'execute'
        : parsed.data.intent === 'execute' && steps.length === 0
          ? 'clarify'
          : parsed.data.intent,
    assistantReply: parsed.data.assistantReply.trim(),
    requiredServices,
    // Never bombard users with multiple repetitive follow-up questions
    clarificationQuestions: (parsed.data.clarificationQuestions ?? [])
      .map((q) => q.trim())
      .filter(Boolean)
      .slice(0, 1),
    steps,
    missingServices,
    requirements,
    ...(sheetsEnhancement.enabled ? { sheetsEnhancement } : {}),
    model,
  };
}
