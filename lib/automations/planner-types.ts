import type {
  GoogleConnectionStatus,
  GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import type {
  AllowedActionId,
  AllowedTriggerId,
  RiskLevel,
  ScheduleMode,
} from './workflow-catalogue';
import type {
  ActionBranchRole,
  ConditionalLogicSpec,
} from '@/lib/engine/condition-types';

export interface PlannerPermissionItem {
  serviceId: GoogleServiceId;
  action: string;
  detail: string;
  scopes: string[];
}

export type SafeConfigValue = string | number | boolean | string[];
export type SafeConfigMap = Record<string, SafeConfigValue>;

export interface StructuredOrderedAction {
  stepNumber: number;
  actionType: AllowedActionId;
  serviceId: GoogleServiceId;
  label: string;
  description: string;
  config: SafeConfigMap;
  branch?: ActionBranchRole;
  conditionRuleId?: string;
}

export interface DestinationResourceSpec {
  serviceId: GoogleServiceId;
  resourceType: string;
  targetName: string;
  detail: string;
}

export interface ExecutionScheduleSpec {
  mode: ScheduleMode;
  intervalLabel: string;
  frequencySummary: string;
  timezone?: string;
  timeOfDay?: string;
  runAtIso?: string;
  minuteOfHour?: number;
  daysOfWeek?: number[];
  dayOfMonth?: number;
  customKind?: 'interval' | 'days_of_week' | 'cron';
  intervalValue?: number;
  intervalUnit?: 'minutes' | 'hours' | 'days';
  cronExpression?: string;
}

export interface ApprovalRequirementsSpec {
  requiresExplicitActivation: true;
  requiresHumanReviewBeforeExecution: boolean;
  requiredApprovalSteps: string[];
  permissions: PlannerPermissionItem[];
}

export interface RiskClassificationSpec {
  level: RiskLevel;
  summary: string;
  factors: string[];
}

export type DuplicateMatchStrategy =
  | 'message_and_checksum'
  | 'checksum'
  | 'message_id'
  | 'filename_and_metadata';

export interface DuplicateHandlingSpec {
  enabled: boolean;
  matchBy: DuplicateMatchStrategy;
  skipSilent: boolean;
  summary: string;
}

export type ErrorFallbackBehavior =
  | 'fallback_folder'
  | 'pause_for_approval'
  | 'skip_failed_item_continue'
  | 'fail_step';

export interface ErrorHandlingSpec {
  maxRetries: number;
  fallbackBehavior: ErrorFallbackBehavior;
  fallbackFolderName?: string;
  notifyOnFailure: boolean;
  summary: string;
}

export interface StructuredWorkflowSpec {
  id: string;
  workflowName: string;
  description: string;
  instructionSummary: string;
  triggerType: AllowedTriggerId;
  triggerLabel: string;
  triggerConfig: SafeConfigMap;
  requiredGoogleIntegrations: GoogleServiceId[];
  conditions: string[];
  conditionLogic?: ConditionalLogicSpec;
  orderedActions: StructuredOrderedAction[];
  inputData: string[];
  destinationResources: DestinationResourceSpec[];
  executionSchedule: ExecutionScheduleSpec;
  approvalRequirements: ApprovalRequirementsSpec;
  riskClassification: RiskClassificationSpec;
  duplicateHandling?: DuplicateHandlingSpec;
  errorHandling?: ErrorHandlingSpec;
  additionalInstructions?: string;
  unsupportedNotes?: string[];
}

export interface GoogleServiceAccountCheckItem {
  serviceId: GoogleServiceId;
  name: string;
  status: GoogleConnectionStatus;
  connected: boolean;
  accountEmail?: string;
  missingScopes: string[];
}

export interface GoogleAccountConnectionCheck {
  allConnected: boolean;
  missingIntegrations: GoogleServiceId[];
  servicesWithMissingScopes: GoogleServiceId[];
  services: Record<GoogleServiceId, GoogleServiceAccountCheckItem>;
}

export interface PlannerChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAtMs: number;
  isClarification?: boolean;
  missingInformation?: string[];
  isUnsupported?: boolean;
  unsupportedItems?: string[];
  supportedAlternatives?: string[];
  proposal?: StructuredWorkflowSpec;
  connectionCheck?: GoogleAccountConnectionCheck;
  savedDraftId?: string;
  savedDraftNote?: string;
}

export interface PlanAutomationRequestMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface PlanAutomationResponse {
  decision: 'clarify' | 'unsupported' | 'proposal';
  assistantReply: string;
  clarificationQuestion?: string;
  missingInformation?: string[];
  unsupportedReason?: string;
  unsupportedItems?: string[];
  supportedAlternatives?: string[];
  workflow?: StructuredWorkflowSpec;
  connectionCheck?: GoogleAccountConnectionCheck;
}

export interface SuggestedAutomationPrompt {
  id: string;
  title: string;
  services: GoogleServiceId[];
  prompt: string;
}

export const SUGGESTED_AUTOMATION_PROMPTS: SuggestedAutomationPrompt[] = [
  {
    id: 'invoice-to-drive-and-sheets',
    title: 'Save Gmail invoices to Drive & log expenses',
    services: ['gmail', 'drive', 'sheets'],
    prompt:
      'Whenever I receive an invoice in Gmail, save its PDF attachment to my Drive, extract the invoice date and amount, and add the details to my expense spreadsheet.',
  },
  {
    id: 'client-follow-up-drafts',
    title: 'Prepare reply drafts for unanswered client emails',
    services: ['gmail'],
    prompt:
      'Every morning, check my Gmail inbox for client emails waiting over 48 hours without a reply and prepare a polite follow-up draft for my review.',
  },
  {
    id: 'attachments-by-sender',
    title: 'Sort project attachments into Drive folders',
    services: ['gmail', 'drive'],
    prompt:
      'When an email arrives with PDF or spreadsheet attachments from a project client, file them into the matching Drive folder named after the sender.',
  },
  {
    id: 'meeting-prep-and-conflicts',
    title: 'Flag calendar conflicts & meeting reminders',
    services: ['calendar', 'gmail'],
    prompt:
      'Each weekday morning, check my Google Calendar for overlapping meetings or missing agendas for the next 24 hours and prepare a reminder brief for me.',
  },
];
