import type { GoogleServiceId } from '@/lib/integrations/google/catalog';

export interface PlannerPermissionItem {
  serviceId: GoogleServiceId;
  action: string;
  detail: string;
  scopes: string[];
}

export interface WorkflowProposal {
  id: string;
  workflowName: string;
  instructionSummary: string;
  trigger: string;
  requiredServices: GoogleServiceId[];
  conditions: string[];
  actions: string[];
  requiredData: string[];
  destination: string;
  executionFrequency: string;
  permissions: PlannerPermissionItem[];
  potentialRisks: string[];
}

export interface PlannerChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAtMs: number;
  isClarification?: boolean;
  proposal?: WorkflowProposal;
}

export interface PlanAutomationRequestMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface PlanAutomationResponse {
  decision: 'clarify' | 'proposal';
  assistantReply: string;
  clarificationQuestion?: string;
  proposal?: WorkflowProposal;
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
    title: 'Flag calendar conflicts & email reminders',
    services: ['calendar', 'gmail'],
    prompt:
      'Each weekday morning, check my Google Calendar for overlapping meetings or missing agendas for the next 24 hours and summarize them for me.',
  },
];
