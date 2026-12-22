import type { AllowedActionId, RiskLevel } from '@/lib/automations/workflow-catalogue';
import type { SafeConfigMap } from '@/lib/automations/planner-types';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';

export type AssistantStepStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'awaiting_approval'
  | 'blocked'
  | 'failed'
  | 'skipped';

export interface AssistantPlannedStep {
  stepNumber: number;
  actionType: AllowedActionId;
  serviceId: GoogleServiceId;
  label: string;
  description: string;
  accessMode: 'read' | 'write';
  requiresApproval: boolean;
  riskLevel: RiskLevel;
  config: SafeConfigMap;
  targetResource?: string;
}

export type AssistantErrorSource =
  | 'gemini_ai'
  | 'gmail_api'
  | 'drive_api'
  | 'sheets_api'
  | 'calendar_api'
  | 'oauth'
  | 'network'
  | 'validation';

export interface AssistantStepProgress {
  stepNumber: number;
  actionType: AllowedActionId;
  serviceId: GoogleServiceId;
  label: string;
  accessMode: 'read' | 'write';
  status: AssistantStepStatus;
  detail?: string;
  recoveryHint?: string;
  retryable?: boolean;
  itemsProcessed?: number;
  errorSource?: AssistantErrorSource;
  errorStatus?: number;
}

export type AssistantResultKind =
  | 'email'
  | 'invoice'
  | 'file'
  | 'folder'
  | 'sheet_summary'
  | 'chart'
  | 'calendar_event'
  | 'calendar_slot'
  | 'duplicate_group'
  | 'note';

export interface AssistantResultItem {
  id: string;
  kind: AssistantResultKind;
  serviceId: GoogleServiceId;
  title: string;
  subtitle?: string;
  meta?: string;
  href?: string;
}

export interface AssistantApprovalRequest {
  id: string;
  stepNumber: number;
  actionType: AllowedActionId;
  serviceId: GoogleServiceId;
  label: string;
  summary: string;
  targetResource: string;
  riskLevel: RiskLevel;
  status: 'pending' | 'approved' | 'declined' | 'completed' | 'failed';
}

export interface AssistantMissingService {
  serviceId: GoogleServiceId;
  name: string;
  reason: 'not_connected' | 'missing_scopes';
  missingScopes: string[];
}

export interface AssistantRequirementCheck {
  id: string;
  requirement: string;
  status: 'verified' | 'incomplete' | 'awaiting_approval' | 'blocked';
  evidence?: string;
}

export interface AssistantOutcomeSummary {
  requested: string;
  completed: string[];
  savedLocation?: string;
  links: { label: string; href: string }[];
  incomplete: string[];
  allRequirementsVerified: boolean;
}

export interface AssistantSheetsEnhancement {
  enabled: boolean;
  preferExisting: boolean;
  requireExisting: boolean;
  targetSpreadsheetName?: string;
  customTitle?: string;
  tableTabName?: string;
  summaryTabName?: string;
  targetMonth?: number; // 1..12
  targetYear?: number;
  monthLabel?: string; // e.g. "November 2026"
  currencyCode?: string; // e.g. "USD", "INR", "EUR", "GBP"
  includeSampleData: boolean;
  sampleKind?: 'expenses' | 'invoices' | 'sales' | 'budget' | 'custom';
  sampleRowCount: number;
  includeBarOrColumnChart: boolean;
  chartTypePreference?: 'COLUMN' | 'BAR' | 'LINE';
  includePieChart: boolean;
  isDonut?: boolean;
  customHeaders?: string[];
  categoryColIndex?: number;
  amountColIndex?: number;
  sampleRows?: (string | number)[][];
}

export interface AssistantExecutionStage {
  id: string;
  stageKey: string;
  label: string;
  detail?: string;
  status: 'in_progress' | 'completed' | 'failed' | 'skipped';
  serviceId?: GoogleServiceId;
  timestampMs: number;
}

export interface AssistantExecutionBreakdown {
  completedActions: Array<{
    label: string;
    detail?: string;
    count?: number;
    serviceId: GoogleServiceId;
  }>;
  skippedDuplicates: Array<{
    title: string;
    reason: string;
    serviceId: GoogleServiceId;
  }>;
  failedActions: Array<{
    label: string;
    detail: string;
    recoveryHint?: string;
    serviceId: GoogleServiceId;
    errorSource?: AssistantErrorSource;
    errorStatus?: number;
  }>;
  pendingApprovals: Array<{
    label: string;
    targetResource: string;
    riskLevel: RiskLevel;
    serviceId: GoogleServiceId;
  }>;
  destinationFolders: Array<{
    name: string;
    path: string;
    count: number;
    href?: string;
  }>;
  resourceLinks: Array<{
    label: string;
    href: string;
    serviceId: GoogleServiceId;
  }>;
}

export interface AssistantConversationSummary {
  id: string;
  title: string;
  messageCount: number;
  lastTurnId?: string;
  lastPreview: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AssistantConversationRecord extends AssistantConversationSummary {
  uid: string;
  messages: AssistantMessage[];
}

export interface AssistantExecutionRecord {
  id: string;
  uid: string;
  conversationId: string;
  turnId: string;
  requestFingerprint: string;
  requestedPrompt: string;
  status: 'completed' | 'awaiting_approval' | 'blocked' | 'error';
  summary: string;
  stages: AssistantExecutionStage[];
  breakdown: AssistantExecutionBreakdown;
  requirements: AssistantRequirementCheck[];
  outcome: AssistantOutcomeSummary;
  occurrenceCount: number;
  createdAtMs: number;
  updatedAtMs: number;
  lastCheckedAtMs: number;
}

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAtMs: number;
  conversationId?: string;
  turnId?: string;
  executionId?: string;
  status?: 'streaming' | 'completed' | 'awaiting_approval' | 'blocked' | 'error';
  requiredServices?: GoogleServiceId[];
  missingServices?: AssistantMissingService[];
  clarificationQuestions?: string[];
  plannedSteps?: AssistantPlannedStep[];
  steps?: AssistantStepProgress[];
  stages?: AssistantExecutionStage[];
  breakdown?: AssistantExecutionBreakdown;
  results?: AssistantResultItem[];
  approvals?: AssistantApprovalRequest[];
  requirements?: AssistantRequirementCheck[];
  outcome?: AssistantOutcomeSummary;
  sheetsEnhancement?: AssistantSheetsEnhancement;
  originalPrompt?: string;
  deduplicatedFromExisting?: boolean;
  occurrenceCount?: number;
}

export type AssistantStreamEvent =
  | { type: 'status'; message: string }
  | { type: 'conversation'; conversationId: string; title: string }
  | {
      type: 'plan';
      turnId: string;
      text: string;
      requiredServices: GoogleServiceId[];
      missingServices: AssistantMissingService[];
      clarificationQuestions: string[];
      plannedSteps: AssistantPlannedStep[];
      steps: AssistantStepProgress[];
      sheetsEnhancement?: AssistantSheetsEnhancement;
    }
  | { type: 'stage'; stage: AssistantExecutionStage }
  | { type: 'step'; step: AssistantStepProgress }
  | { type: 'approval'; approvals: AssistantApprovalRequest[] }
  | { type: 'results'; results: AssistantResultItem[] }
  | { type: 'breakdown'; breakdown: AssistantExecutionBreakdown }
  | {
      type: 'verification';
      requirements: AssistantRequirementCheck[];
      outcome: AssistantOutcomeSummary;
    }
  | {
      type: 'done';
      status: 'completed' | 'awaiting_approval' | 'blocked' | 'error';
      summary: string;
      executionId?: string;
      conversationId?: string;
      deduplicatedFromExisting?: boolean;
      occurrenceCount?: number;
    }
  | { type: 'error'; message: string };

export const ASSISTANT_EXAMPLE_PROMPTS = [
  'Find today\'s invoice emails and save their PDF attachments in Drive.',
  'Create a sample spreadsheet of November expenses with graph, pie diagram, and table.',
  'Add sample expense data with a graph, pie chart, and table to my existing spreadsheet.',
  'Check my Calendar availability tomorrow.',
  'Extract invoice details from recent emails and add them to a spreadsheet.',
] as const;

export function sanitizeExternalHttpsUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}
