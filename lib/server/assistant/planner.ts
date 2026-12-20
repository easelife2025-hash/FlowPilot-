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
} from '@/lib/assistant/types';
import {
  GeminiKeyMissingError,
  generateContentWithFallback,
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

export interface AssistantPlanOutput {
  intent: 'execute' | 'clarify' | 'answer' | 'unsupported';
  assistantReply: string;
  requiredServices: GoogleServiceId[];
  clarificationQuestions: string[];
  steps: AssistantPlannedStep[];
  missingServices: AssistantMissingService[];
  model?: string;
}

const RawStepSchema = z.object({
  actionType: z.string(),
  label: z.string().max(120).optional(),
  description: z.string().max(240).optional(),
  targetResource: z.string().max(160).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

const RawPlanSchema = z.object({
  intent: z.enum(['execute', 'clarify', 'answer', 'unsupported']),
  assistantReply: z.string().max(800),
  requiredServices: z.array(z.string()).max(4).optional(),
  clarificationQuestions: z.array(z.string().max(220)).max(3).optional(),
  steps: z.array(RawStepSchema).max(MAX_PLAN_STEPS).optional(),
});

function sanitizeConfigValue(val: unknown): SafeConfigValue | undefined {
  if (typeof val === 'string') return val.trim().slice(0, 280);
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'boolean') return val;
  if (Array.isArray(val)) {
    const clean = val
      .filter((x): x is string => typeof x === 'string')
      .map((x) => x.trim().slice(0, 120))
      .filter(Boolean)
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
    'CORE OPERATING PRINCIPLE: ACT FIRST, ASK ONLY WHEN NECESSARY.',
    'Execute the user’s request immediately using sensible defaults whenever the intent is clear. Do NOT behave like a form-filling chatbot.',
    'STRICT RULES:',
    '1. NEVER ask the user for spreadsheet names, folder names, column names, tab names, or filenames when you can choose sensible defaults. Examples:',
    '   - "Create a Google Sheet for my invoices" -> intent="execute", steps=[{actionType:"sheets_append_row", config:{spreadsheetName:"Invoices Tracker 2026", sheetTab:"Invoices", columns:["Invoice Key","Invoice Number","Vendor","Category","Invoice Date","Due Date","Currency","Total Amount","Status","PDF File","Drive Link"]}}].',
    '   - "Find invoices from this month and organise them in Drive" -> intent="execute", steps=[gmail_search_messages, gmail_extract_fields, drive_save_attachment with destinationFolder:"Invoices 2026"].',
    '   - "Extract invoice details from recent emails and add them to a spreadsheet" -> intent="execute", steps=[gmail_search_messages, gmail_extract_fields, sheets_append_row with sensible spreadsheetName & columns].',
    '   - "Check my Calendar availability tomorrow" -> intent="execute", steps=[calendar_read_events, calendar_suggest_slots].',
    '2. NEVER pretend an action has already executed during planning. Write a concise future/action statement like "I\'ll create an Invoices Tracker sheet with standard invoice columns now."',
    '3. NEVER emit code, shell commands, URLs, or actionType values outside the approved catalogue.',
    '4. Ask a clarification question (intent="clarify") ONLY when genuinely missing information prevents safe or correct execution—for example, "Send an email to the client" with no recipient email address, or "Delete/share a file" with no target file or recipient. Never ask for info the user already provided or that you can look up via authorized Google APIs.',
    '5. When clarification IS essential, ask AT MOST ONE concise question in clarificationQuestions (never bombard the user with multiple questions).',
    '6. Supported services are strictly: gmail, drive, sheets, calendar. For unsupported apps (Slack, Notion, WhatsApp, bank login, permanent deletion without tool support), set intent="unsupported" and explain honestly.',
    '7. Keep steps minimal (1–5 steps max) in logical order (read/search/extract before save/append/modify).',
    `Current UTC time: ${nowIso}. User timezone: ${params.timeZone || 'UTC'}.`,
    'Connected Google accounts:\n' + connectionSummary,
    'Approved backend action catalogue:\n' + buildToolCatalogSummary(),
    'Respond with ONLY a valid JSON object matching:',
    '{"intent":"execute|clarify|answer|unsupported","assistantReply":"string","requiredServices":["gmail|drive|sheets|calendar"],"clarificationQuestions":["at most 1 concise question if essential"],"steps":[{"actionType":"allowed_id","label":"short human label","description":"short description","targetResource":"sensible folder/sheet/email/calendar","config":{}}]}',
  ].join('\n\n');

  const recentHistory = params.history
    .slice(-8)
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text.slice(0, 600)}`)
    .join('\n');

  const userPrompt = recentHistory
    ? `Conversation so far:\n${recentHistory}\n\nLatest user request:\n${params.message}`
    : params.message;

  const { response, model } = await generateContentWithFallback(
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
      totalBudgetMs: 25_000,
      attemptTimeoutMs: 12_000,
    }
  ).catch((err) => {
    if (err instanceof GeminiKeyMissingError) {
      throw new Error(
        'Gemini AI is not configured on this server yet. Please contact the workspace administrator.'
      );
    }
    throw err;
  });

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
  const requiredServices = Array.from(
    new Set([
      ...(parsed.data.requiredServices ?? []).filter((s): s is GoogleServiceId =>
        GOOGLE_SERVICE_IDS.includes(s as GoogleServiceId)
      ),
      ...steps.map((s) => s.serviceId),
    ])
  );

  const missingServices = checkAssistantServiceAuthorization(
    requiredServices,
    steps,
    params.connections
  );

  return {
    intent:
      parsed.data.intent === 'execute' && steps.length === 0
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
    model,
  };
}
