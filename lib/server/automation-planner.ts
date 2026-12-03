import crypto from 'node:crypto';
import { GoogleGenAI, Type } from '@google/genai';
import {
  formatScopeShortName,
  GOOGLE_INTEGRATION_BY_ID,
  GOOGLE_SERVICE_IDS,
  isValidGoogleServiceId,
  resolveMinimumScopesForService,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import type {
  PlanAutomationRequestMessage,
  PlanAutomationResponse,
  PlannerPermissionItem,
  WorkflowProposal,
} from '@/lib/automations/planner-types';

const GEMINI_PLANNER_MODEL = 'gemini-4-hydrogen';

export class GeminiPlannerError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 500, code = 'PLANNER_ERROR') {
    super(message);
    this.name = 'GeminiPlannerError';
    this.status = status;
    this.code = code;
  }
}

interface RawGeminiPlanOutput {
  decision?: 'clarify' | 'proposal';
  assistantReply?: string;
  clarificationQuestion?: string;
  workflowName?: string;
  instructionSummary?: string;
  trigger?: string;
  requiredServices?: string[];
  conditions?: string[];
  actions?: string[];
  requiredData?: string[];
  destination?: string;
  executionFrequency?: string;
  accessModes?: {
    serviceId?: string;
    mode?: 'read' | 'write';
    reason?: string;
  }[];
  potentialRisks?: string[];
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new GeminiPlannerError(
      'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets to enable AI automation planning.',
      503,
      'API_KEY_MISSING'
    );
  }

  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function normalizeStringList(
  value: unknown,
  fallback: string[],
  maxItems = 8
): string[] {
  if (!Array.isArray(value)) return fallback;
  const cleaned = value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0)
    .slice(0, maxItems);
  return cleaned.length > 0 ? cleaned : fallback;
}

function inferServiceAccessCapabilities(
  serviceId: GoogleServiceId,
  rawModes: RawGeminiPlanOutput['accessModes'],
  actions: string[],
  destination: string
): { automationIds: string[]; customReason?: string } {
  const matchedModes = (rawModes ?? []).filter(
    (entry) => entry?.serviceId === serviceId
  );
  const customReason = matchedModes
    .map((m) => (typeof m?.reason === 'string' ? m.reason.trim() : ''))
    .find((r) => r.length > 0);
  const wantsWriteFromModel = matchedModes.some(
    (entry) => entry?.mode === 'write'
  );
  const combinedText = `${actions.join(' ')} ${destination}`.toLowerCase();

  switch (serviceId) {
    case 'gmail': {
      const needsDrafts =
        wantsWriteFromModel ||
        /\b(draft|reply|compose|prepare response)\b/.test(combinedText);
      return {
        automationIds: needsDrafts
          ? ['gmail_triage', 'gmail_drafts']
          : ['gmail_triage'],
        customReason,
      };
    }
    case 'drive': {
      const needsWrite =
        wantsWriteFromModel ||
        /\b(save|upload|store|move|rename|organi[sz]e|create folder|copy)\b/.test(
          combinedText
        );
      return {
        automationIds: needsWrite
          ? ['drive_browse', 'drive_organize']
          : ['drive_browse'],
        customReason,
      };
    }
    case 'sheets': {
      const needsWrite =
        wantsWriteFromModel ||
        /\b(add|append|insert|write|update|log|record|clean|deduplicate|create report|row)\b/.test(
          combinedText
        );
      return {
        automationIds: needsWrite
          ? ['sheets_read', 'sheets_pick', 'sheets_write']
          : ['sheets_read', 'sheets_pick'],
        customReason,
      };
    }
    case 'calendar': {
      const needsWrite =
        wantsWriteFromModel ||
        /\b(create event|schedule|book|add event|update event|block time|invite)\b/.test(
          combinedText
        );
      return {
        automationIds: needsWrite
          ? ['calendar_read', 'calendar_write']
          : ['calendar_read'],
        customReason,
      };
    }
  }
}

function buildPermissionsForProposal(
  services: GoogleServiceId[],
  rawModes: RawGeminiPlanOutput['accessModes'],
  actions: string[],
  destination: string
): PlannerPermissionItem[] {
  return services.map((serviceId) => {
    const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
    const { automationIds, customReason } = inferServiceAccessCapabilities(
      serviceId,
      rawModes,
      actions,
      destination
    );
    const resolved = resolveMinimumScopesForService(serviceId, automationIds);
    const actionLabel = resolved.permissionsSummary
      .map((item) => item.action)
      .join(' + ');
    const detailText =
      customReason ||
      resolved.permissionsSummary.map((item) => item.detail).join(' ');

    return {
      serviceId,
      action: `${def.name}: ${actionLabel}`,
      detail: detailText,
      scopes: resolved.scopes.map(formatScopeShortName),
    };
  });
}

function mapGeminiSdkError(error: unknown): GeminiPlannerError {
  if (error instanceof GeminiPlannerError) {
    return error;
  }

  const rawMessage =
    error instanceof Error ? error.message : String(error ?? 'Unknown error');
  const lower = rawMessage.toLowerCase();

  if (
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied') ||
    lower.includes('403')
  ) {
    return new GeminiPlannerError(
      'The configured Gemini API key was rejected or lacks permission. Please verify GEMINI_API_KEY in Settings > Secrets.',
      403,
      'API_KEY_INVALID'
    );
  }

  if (lower.includes('resource_exhausted') || lower.includes('429')) {
    return new GeminiPlannerError(
      'AI planning quota has been temporarily reached. Wait a moment and retry, or check your Gemini API quota in Settings > Secrets.',
      429,
      'RATE_LIMITED'
    );
  }

  if (lower.includes('not_found') || lower.includes('404')) {
    return new GeminiPlannerError(
      'The AI planning model is temporarily unavailable. Please try again shortly.',
      502,
      'MODEL_UNAVAILABLE'
    );
  }

  if (
    lower.includes('fetch failed') ||
    lower.includes('network') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset')
  ) {
    return new GeminiPlannerError(
      'Could not reach the Gemini service due to a temporary network error. Please try again.',
      503,
      'UPSTREAM_NETWORK'
    );
  }

  return new GeminiPlannerError(
    `AI planner could not process this request: ${rawMessage.slice(0, 220)}`,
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
        'Must be "clarify" if the user instruction is ambiguous, incomplete, nonsensical, or missing critical trigger/destination/service details; otherwise "proposal".',
    },
    assistantReply: {
      type: Type.STRING,
      description:
        'Concise, plain-English assistant message summarizing the plan or introducing the clarification question (under 45 words).',
    },
    clarificationQuestion: {
      type: Type.STRING,
      description:
        'Required when decision is "clarify". One short, friendly question asking only for the missing detail without guessing.',
    },
    workflowName: {
      type: Type.STRING,
      description:
        'Short clear workflow title (3 to 7 words), e.g., "Invoice PDF Saver & Expense Logger".',
    },
    instructionSummary: {
      type: Type.STRING,
      description:
        'Single concise plain-language workflow rule under 420 characters summarizing trigger, conditions, actions, and destination.',
    },
    trigger: {
      type: Type.STRING,
      description: 'What starts the automation.',
    },
    requiredServices: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Subset of supported FlowPilot service IDs: "gmail", "drive", "sheets", "calendar".',
    },
    conditions: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Filters or matching rules that must be true before acting.',
    },
    actions: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Ordered plain-English steps the automation will perform.',
    },
    requiredData: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Specific fields, attachments, or metadata extracted or read during the run.',
    },
    destination: {
      type: Type.STRING,
      description:
        'Where extracted data, files, drafts, or events are placed (e.g., Drive folder, Sheet tab, Gmail Drafts, Calendar).',
    },
    executionFrequency: {
      type: Type.STRING,
      description:
        'How often the workflow runs (e.g., "When a matching email arrives", "Daily at 8:00 AM", "Hourly check").',
    },
    accessModes: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          serviceId: { type: Type.STRING },
          mode: { type: Type.STRING },
          reason: { type: Type.STRING },
        },
      },
      description:
        'For each required service, whether it needs "read" or "write" access and why.',
    },
    potentialRisks: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Practical risks, false-positive edge cases, or safeguards the user should review before activating.',
    },
  },
  required: ['decision', 'assistantReply'],
};

const SYSTEM_INSTRUCTION = `You are FlowPilot's Automation Architect.
Your job is to translate a user's plain-language description of repetitive work across Google Workspace into either:
1) "clarify": a short, specific clarification question when intent is unclear, gibberish, unsupported, or missing critical details (for example, the user only says "automate my work", "help with invoices", or leaves out what should trigger or happen). NEVER guess missing intent.
2) "proposal": a complete, structured workflow proposal ready for human review.

Supported Google Workspace services ONLY:
- "gmail" (reading/triaging emails, creating reply drafts — never auto-send without approval)
- "drive" (browsing folders, organizing/saving FlowPilot-managed files)
- "sheets" (reading rows, appending/updating spreadsheet rows)
- "calendar" (reading upcoming events, creating/updating confirmed events)

Critical rules:
- NEVER execute any Google action or pretend an action already ran.
- Keep language clear, calm, and practical for non-technical users.
- If the user asks for something requiring an unsupported third-party app (like Slack, Notion, WhatsApp, or SMS), ask a brief clarification question explaining FlowPilot currently automates Gmail, Google Drive, Google Sheets, and Google Calendar, and ask how they want to adapt it using those Google services.
- If the user answers a previous clarification question in the conversation history, combine all turns in the conversation to produce the complete "proposal".
- When returning "proposal", populate EVERY field thoroughly and accurately:
  - workflowName, instructionSummary (<= 420 chars)
  - trigger, requiredServices (only from: gmail, drive, sheets, calendar)
  - conditions (explicit filters; include sensible guardrails if implied)
  - actions (step-by-step actions in execution order)
  - requiredData (exact fields/files needed)
  - destination (exact target folder/sheet/drafts/calendar)
  - executionFrequency (clear cadence)
  - accessModes (serviceId, mode "read" or "write", reason)
  - potentialRisks (2-4 concrete operational risks such as duplicate entries, misclassified emails, overwriting cells, or missing permissions).`;

export async function planAutomationWithGemini(input: {
  messages: PlanAutomationRequestMessage[];
  connectedServices: GoogleServiceId[];
}): Promise<PlanAutomationResponse> {
  const ai = getGeminiClient();

  const transcript = input.messages
    .map((m) => `${m.role === 'user' ? 'User' : 'FlowPilot'}: ${m.text}`)
    .join('\n\n');

  const connectedLine =
    input.connectedServices.length > 0
      ? input.connectedServices
          .map((id) => GOOGLE_INTEGRATION_BY_ID[id]?.name ?? id)
          .join(', ')
      : 'None connected yet';

  const prompt = [
    `Currently connected Google services for this user: ${connectedLine}`,
    `Available service IDs: ${GOOGLE_SERVICE_IDS.join(', ')}`,
    '',
    'Conversation so far:',
    transcript,
    '',
    'Analyze the latest user intent based on the full conversation and respond strictly in JSON matching the schema.',
  ].join('\n');

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await ai.models.generateContent({
        model: GEMINI_PLANNER_MODEL,
        contents: prompt,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          responseMimeType: 'application/json',
          responseSchema: PLANNER_RESPONSE_SCHEMA,
        },
      });

      const rawText = response.text?.trim();
      if (!rawText) {
        throw new GeminiPlannerError(
          'Gemini returned an empty response. Please try rephrasing your instruction.',
          502,
          'EMPTY_RESPONSE'
        );
      }

      const parsed = JSON.parse(rawText) as RawGeminiPlanOutput;
      const decision = parsed.decision === 'proposal' ? 'proposal' : 'clarify';

      if (decision === 'clarify') {
        const question =
          parsed.clarificationQuestion?.trim() ||
          parsed.assistantReply?.trim() ||
          'Could you share which Google service should trigger this workflow and what outcome you want?';

        return {
          decision: 'clarify',
          assistantReply:
            parsed.assistantReply?.trim() ||
            'I need one quick detail before drafting this workflow.',
          clarificationQuestion: question,
        };
      }

      const validServices = Array.from(
        new Set((parsed.requiredServices ?? []).filter(isValidGoogleServiceId))
      );

      if (validServices.length === 0) {
        return {
          decision: 'clarify',
          assistantReply:
            'I could not determine which Google Workspace services this workflow needs.',
          clarificationQuestion:
            'Which Google tools should this workflow use — Gmail, Google Drive, Google Sheets, or Google Calendar?',
        };
      }

      const trigger = parsed.trigger?.trim();
      const destination = parsed.destination?.trim();
      const executionFrequency = parsed.executionFrequency?.trim();
      const actions = normalizeStringList(parsed.actions, []);

      if (!trigger || !destination || actions.length === 0) {
        return {
          decision: 'clarify',
          assistantReply:
            'I need a little more detail to complete the workflow structure.',
          clarificationQuestion:
            'Could you clarify what triggers this workflow and where the output should be saved?',
        };
      }

      const conditions = normalizeStringList(parsed.conditions, [
        'Run only on items matching your trigger rules.',
      ]);
      const requiredData = normalizeStringList(parsed.requiredData, [
        'Item metadata and matching content from connected services.',
      ]);
      const potentialRisks = normalizeStringList(parsed.potentialRisks, [
        'Broad matching rules could process unintended items if filters are too wide.',
        'Missing Google permissions or disconnected accounts will pause execution until reconnected.',
      ]);

      const workflowName =
        parsed.workflowName?.trim().slice(0, 100) ||
        'Custom Workspace Automation';

      const fallbackSummary = `${trigger} -> ${actions.join('; ')} (${destination}).`;
      const instructionSummary = (
        parsed.instructionSummary?.trim() || fallbackSummary
      ).slice(0, 500);

      const permissions = buildPermissionsForProposal(
        validServices,
        parsed.accessModes,
        actions,
        destination
      );

      const proposal: WorkflowProposal = {
        id: crypto.randomUUID(),
        workflowName,
        instructionSummary,
        trigger,
        requiredServices: validServices,
        conditions,
        actions,
        requiredData,
        destination,
        executionFrequency: executionFrequency || 'Triggered on matching updates',
        permissions,
        potentialRisks,
      };

      return {
        decision: 'proposal',
        assistantReply:
          parsed.assistantReply?.trim() ||
          `I structured "${workflowName}" across ${validServices
            .map((id) => GOOGLE_INTEGRATION_BY_ID[id].name)
            .join(', ')}. Review the proposal before activating.`,
        proposal,
      };
    } catch (error) {
      lastError = error;
      const mapped = mapGeminiSdkError(error);
      const retryable = mapped.status >= 500 && mapped.code !== 'API_KEY_MISSING';
      if (!retryable || attempt === 1) {
        throw mapped;
      }
      await new Promise((resolve) => setTimeout(resolve, 450));
    }
  }

  throw mapGeminiSdkError(lastError);
}
