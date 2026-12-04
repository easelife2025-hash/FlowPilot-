import { GoogleGenAI, Type } from '@google/genai';
import {
  GOOGLE_INTEGRATION_BY_ID,
  GOOGLE_SERVICE_IDS,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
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
} from '@/lib/automations/planner-types';
import {
  containsDisallowedCodeOrApiPattern,
  evaluateGoogleAccountConnections,
  validateAndBuildWorkflowSpec,
  WorkflowValidationError,
  type RawCandidateWorkflowInput,
} from './workflow-schema-validator';

const GEMINI_PLANNER_MODEL = 'gemini-4-hydrogen';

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

function normalizeTextArray(value: unknown, maxItems = 6): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => (typeof v === 'string' ? v.trim().slice(0, 220) : ''))
    .filter((v) => v.length > 0 && !containsDisallowedCodeOrApiPattern(v))
    .slice(0, maxItems);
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
      items: { type: Type.STRING },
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
            description: `Must be EXACTLY one of: ${ALLOWED_ACTION_IDS.join(', ')}`,
          },
          description: { type: Type.STRING },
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
          serviceId: { type: Type.STRING },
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
Your job is to interpret natural-language automation instructions into strictly validated, declarative JSON workflows across Google Workspace.

ALLOWED TRIGGER CATALOGUE (you MUST choose triggerType strictly from these IDs):
${triggerCatalogueText}

ALLOWED ACTION CATALOGUE (every orderedActions[].actionType MUST be strictly from these IDs):
${actionCatalogueText}

STRICT SAFETY & BOUNDARY RULES:
1. NEVER generate executable code, JavaScript, Python, shell commands, SQL, or unrestricted HTTP/webhook/API URLs in any field.
2. NEVER execute Google actions or claim any workflow has been activated or run.
3. Choose "unsupported" when the user requests:
   - Third-party non-Google services (Slack, Notion, WhatsApp, Discord, SMS, Trello, Zapier, custom webhooks, arbitrary REST APIs).
   - Executable scripts or custom code evaluation.
   - Destructive or high-abuse actions outside the catalogue (e.g., auto-sending emails silently without per-task user approval, permanently deleting emails or Drive files, bulk-sharing Drive files publicly).
   When the user asks to send an email with approval or confirmation, you MAY use "gmail_send_email" (which always pauses and creates an Approval Task before sending); when they ask to prepare replies safely, prefer "gmail_create_draft".
   When returning "unsupported", explain the limitation clearly in unsupportedReason/unsupportedItems and suggest supported FlowPilot alternatives (e.g., creating a Gmail Draft or an approval-gated Send Task instead of auto-sending silently, or flagging duplicates instead of deleting).
4. For Gmail condition filtering, map sender, subject, keywords, attachment type (e.g. pdf, csv, docx), and invoice-related criteria directly into triggerConfigEntries / configEntries using allowedConfigKeys (senderFilter, subjectFilter, keywords, attachmentTypes, invoiceOnly, importantOnly, includeUnreadOnly, waitHours).
5. Choose "clarify" when critical information is missing or ambiguous (e.g., vague goals like "automate my emails", missing destination, or unclear trigger). Populate missingInformation and ask one short clarificationQuestion without guessing.
6. Choose "proposal" when the user's intent maps cleanly to the allowed triggers and actions. Combine multi-turn conversation history when the user answers a prior clarification question.
7. Only use declarative Google Workspace resource names (folder names, spreadsheet names, calendar names) in configEntries and destinationResources — NEVER URLs.`;
}

export async function planAutomationWithGemini(input: {
  messages: PlanAutomationRequestMessage[];
  integrationStatuses: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
}): Promise<PlanAutomationResponse> {
  const ai = getGeminiClient();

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

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await ai.models.generateContent({
        model: GEMINI_PLANNER_MODEL,
        contents: prompt,
        config: {
          systemInstruction: buildSystemInstruction(),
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
      const decision =
        parsed.decision === 'proposal' || parsed.decision === 'unsupported'
          ? parsed.decision
          : 'clarify';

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

      // Strict server-side validation against predefined catalogue + Zod schema
      let validatedWorkflow;
      try {
        validatedWorkflow = validateAndBuildWorkflowSpec(parsed);
      } catch (validationErr) {
        if (validationErr instanceof WorkflowValidationError) {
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
        throw validationErr;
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
        assistantReply: parsed.assistantReply?.trim() || defaultReply,
        workflow: validatedWorkflow,
        connectionCheck,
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
