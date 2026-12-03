import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
import type { ConditionalBranchDecision, WorkflowExecutionContext } from './types';

function extractNumericThreshold(text: string): number | null {
  const match = text.match(/(?:above|over|exceeds|greater than|>|>=)\s*[$€£]?\s*(\d+(?:\.\d+)?)/i);
  if (!match) return null;
  const parsed = Number.parseFloat(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseAmountValue(raw: string | undefined): number | null {
  if (!raw) return null;
  const normalized = raw.replace(/[^0-9.-]+/g, '');
  if (!normalized) return null;
  const num = Number.parseFloat(normalized);
  return Number.isFinite(num) ? num : null;
}

/**
 * Evaluates deterministic conditional branching rules before executing an action step
 * based strictly on real workspace context fetched so far (zero LLM eval or arbitrary code).
 */
export function evaluateActionBranch(
  step: StructuredOrderedAction,
  ctx: WorkflowExecutionContext
): ConditionalBranchDecision {
  const joinedConditions = ctx.spec.conditions.join(' | ').toLowerCase();
  const stepDesc = `${step.label} ${step.description}`.toLowerCase();

  // 1. Trigger item emptiness checks for Gmail-triggered pipelines
  if (
    ctx.spec.triggerType.startsWith('gmail_') &&
    ctx.gmailMessages.length === 0 &&
    (step.actionType === 'gmail_extract_fields' ||
      step.actionType === 'gmail_create_draft' ||
      step.actionType === 'drive_save_attachment')
  ) {
    return {
      stepNumber: step.stepNumber,
      actionType: step.actionType,
      shouldExecute: false,
      reason: 'Branch skipped: no matching Gmail messages were returned by the trigger scan.',
    };
  }

  // 2. Attachment-specific branch check
  if (step.actionType === 'drive_save_attachment') {
    const totalAttachments = ctx.gmailMessages.reduce(
      (sum, msg) => sum + msg.attachments.length,
      0
    );
    if (totalAttachments === 0) {
      return {
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        shouldExecute: false,
        reason: 'Branch skipped: matched messages contained 0 attachments to upload to Google Drive.',
      };
    }

    if (
      joinedConditions.includes('pdf') ||
      String(step.config.fileTypes ?? '').toLowerCase().includes('pdf')
    ) {
      const hasPdf = ctx.gmailMessages.some((m) =>
        m.attachments.some(
          (a) =>
            a.filename.toLowerCase().endsWith('.pdf') ||
            a.mimeType.toLowerCase().includes('pdf')
        )
      );
      if (!hasPdf) {
        return {
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          shouldExecute: false,
          reason: 'Branch skipped: workflow condition requires a PDF attachment, and none was found.',
        };
      }
    }
  }

  // 3. Conditional threshold branch (e.g., "only when amount exceeds $500")
  const threshold = extractNumericThreshold(`${joinedConditions} ${stepDesc}`);
  if (
    threshold !== null &&
    ctx.extractedRecords.length > 0 &&
    (step.actionType === 'sheets_append_row' ||
      step.actionType === 'gmail_create_draft')
  ) {
    const anyAbove = ctx.extractedRecords.some((rec) => {
      const amount = parseAmountValue(rec.amount);
      return amount !== null && amount >= threshold;
    });
    if (!anyAbove) {
      return {
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        shouldExecute: false,
        reason: `Branch skipped: extracted record amounts did not meet the >= ${threshold} threshold condition.`,
      };
    }
  }

  // 4. Priority-only conditional branch for reply drafts
  if (
    step.actionType === 'gmail_create_draft' &&
    (joinedConditions.includes('high priority only') ||
      joinedConditions.includes('urgent only')) &&
    ctx.classifications.length > 0
  ) {
    const hasHigh = ctx.classifications.some(
      (c) => c.priority.toLowerCase() === 'high'
    );
    if (!hasHigh) {
      return {
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        shouldExecute: false,
        reason: 'Branch skipped: condition restricts draft creation to high-priority messages.',
      };
    }
  }

  // 5. Conflict-triggered branching
  if (
    (step.actionType === 'calendar_create_event_proposal' ||
      step.actionType === 'gmail_create_draft') &&
    joinedConditions.includes('only if conflict') &&
    ctx.detectedConflicts.length === 0
  ) {
    return {
      stepNumber: step.stepNumber,
      actionType: step.actionType,
      shouldExecute: false,
      reason: 'Branch skipped: no Calendar scheduling conflicts were detected.',
    };
  }

  // 6. Sheets append branch guard when pipeline started from Gmail extraction but produced 0 records
  if (
    step.actionType === 'sheets_append_row' &&
    ctx.spec.triggerType.startsWith('gmail_') &&
    ctx.gmailMessages.length === 0 &&
    ctx.extractedRecords.length === 0
  ) {
    return {
      stepNumber: step.stepNumber,
      actionType: step.actionType,
      shouldExecute: false,
      reason: 'Branch skipped: no extracted email or invoice rows available to append.',
    };
  }

  return {
    stepNumber: step.stepNumber,
    actionType: step.actionType,
    shouldExecute: true,
    reason: 'Branch conditions satisfied for live execution.',
  };
}
