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

const MAX_PLAN_STEPS = 5;

const SENSITIVE_ACTION_TYPES = new Set<AllowedActionId>([
  'gmail_send_email',
  'drive_organize_or_rename_file',
  'drive_save_attachment',
  'sheets_append_row',
  'sheets_update_cells',
  'sheets_clean_or_deduplicate',
  'calendar_create_event_proposal',
  'calendar_update_event',
  'calendar_cancel_event',
  'calendar_send_reminder_summary',
]);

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
    actionType: string;
    label?: string;
    description?: string;
    targetResource?: string;
    config?: Record<string, unknown>;
  }>
): AssistantPlannedStep[] {
  const sanitized: AssistantPlannedStep[] = [];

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

    const requiresApproval =
      entry.accessMode === 'write' ||
      entry.requiresHumanReview ||
      SENSITIVE_ACTION_TYPES.has(entry.id);

    sanitized.push({
      stepNumber: sanitized.length + 1,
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

  return sanitized;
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
    'You are the FlowPilot AI Assistant for one-off Google Workspace requests.',
    'This is NOT the recurring Automation Builder—do NOT tell the user to create an automation unless they explicitly ask for a recurring workflow.',
    'Your ONLY job right now is to understand the request and produce a JSON plan using ONLY the approved backend action catalogue below.',
    'STRICT RULES:',
    '1. Never invent, pretend, or claim that any action has already executed. Use future/planning phrasing like "I will search..." or "Before modifying files, I need...".',
    '2. Never emit code, shell commands, URLs, or actionType values outside the approved catalogue.',
    '3. If the user wants to DELETE files, send emails, or perform irreversible/missing-info actions without enough details (e.g., missing recipient, missing spreadsheet name, ambiguous date), set intent="clarify" and ask 1–3 concise clarificationQuestions.',
    '4. Never access services that are unrelated to the request.',
    '5. Supported services are strictly: gmail, drive, sheets, calendar. For unsupported apps (Slack, Notion, WhatsApp, bank login, deleting permanent data without tool support), set intent="unsupported" and explain honestly.',
    '6. Keep steps minimal (1–5 steps max) in logical execution order (read/search/extract before write/organize/append).',
    `Current UTC time: ${nowIso}. User timezone: ${params.timeZone || 'UTC'}.`,
    'Connected Google accounts:\n' + connectionSummary,
    'Approved backend action catalogue:\n' + buildToolCatalogSummary(),
    'Respond with ONLY a valid JSON object matching:',
    '{"intent":"execute|clarify|answer|unsupported","assistantReply":"string","requiredServices":["gmail|drive|sheets|calendar"],"clarificationQuestions":["optional"],"steps":[{"actionType":"allowed_id","label":"short human label","description":"short description","targetResource":"optional folder/sheet/email/calendar","config":{}}]}',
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

  const steps = sanitizeAssistantSteps(parsed.data.steps ?? []);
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
    clarificationQuestions: (parsed.data.clarificationQuestions ?? [])
      .map((q) => q.trim())
      .filter(Boolean)
      .slice(0, 3),
    steps,
    missingServices,
    model,
  };
}
