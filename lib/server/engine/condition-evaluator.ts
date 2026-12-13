import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
import type {
  ConditionalBranchDecision,
  FetchedGmailAttachment,
  FetchedGmailItem,
  WorkflowExecutionContext,
} from './types';

function extractNumericThreshold(text: string): number | null {
  const match = text.match(/(?:above|over|exceeds|greater than|>|>=)\s*(?:₹|[$€£]|INR|USD|EUR|GBP|Rs\.?)?\s*(\d+(?:,\d{2,3})*(?:\.\d+)?)/i);
  if (!match) return null;
  const parsed = Number.parseFloat(match[1].replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function parseAmountValue(raw: string | undefined): number | null {
  if (!raw) return null;
  const normalized = raw.replace(/[^0-9.-]+/g, '');
  if (!normalized) return null;
  const num = Number.parseFloat(normalized);
  return Number.isFinite(num) ? num : null;
}

export function parseFilterTokens(raw: unknown): string[] {
  const parts: string[] = Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === 'string')
    : typeof raw === 'string'
      ? raw.split(/[,|\n;]+/)
      : [];
  return parts
    .map((token) => token.trim().toLowerCase().replace(/^\./, ''))
    .filter((token) => token.length > 0);
}

export function isInvoiceRelatedMessage(msg: FetchedGmailItem): boolean {
  const haystack = `${msg.subject} ${msg.from} ${msg.snippet} ${msg.bodyText} ${msg.attachments
    .map((a) => a.filename)
    .join(' ')}`.toLowerCase();

  return (
    /\b(invoice|receipt|billing|bill|statement|amount due|payment due|tax invoice|vat|gst|purchase order|remittance)\b/i.test(
      haystack
    ) ||
    /inv[-_\s#]*\d+/i.test(haystack) ||
    /(?:₹|[$€£]|inr|usd|eur|gbp|rs\.?)\s?\d+(?:,\d{2,3})*(?:\.\d{1,2})?/i.test(haystack)
  );
}

export function attachmentMatchesGmailFilter(
  att: FetchedGmailAttachment,
  msg: FetchedGmailItem,
  criteria: {
    attachmentTypesRaw?: unknown;
    fileTypesRaw?: unknown;
    fileExtensionsRaw?: unknown;
    invoiceOnly?: boolean;
  }
): boolean {
  const tokens = Array.from(
    new Set([
      ...parseFilterTokens(criteria.attachmentTypesRaw),
      ...parseFilterTokens(criteria.fileTypesRaw),
      ...parseFilterTokens(criteria.fileExtensionsRaw),
    ])
  );

  const filename = att.filename.toLowerCase();
  const mime = att.mimeType.toLowerCase();

  if (tokens.length > 0 && !tokens.includes('all') && !tokens.includes('any')) {
    const typeMatched = tokens.some((tok) => {
      if (tok === 'pdf') {
        return filename.endsWith('.pdf') || mime.includes('pdf');
      }
      if (
        tok === 'csv' ||
        tok === 'spreadsheet' ||
        tok === 'spreadsheets' ||
        tok === 'excel' ||
        tok === 'xls' ||
        tok === 'xlsx'
      ) {
        return (
          /\.(csv|xlsx?|xlsm|ods)$/i.test(filename) ||
          mime.includes('spreadsheet') ||
          mime.includes('csv') ||
          mime.includes('excel')
        );
      }
      if (tok === 'image' || tok === 'images' || tok === 'photo' || tok === 'photos') {
        return (
          mime.startsWith('image/') ||
          /\.(png|jpe?g|gif|webp|tiff?|bmp|svg|heic)$/i.test(filename)
        );
      }
      if (
        tok === 'doc' ||
        tok === 'docx' ||
        tok === 'word' ||
        tok === 'document' ||
        tok === 'documents'
      ) {
        return (
          /\.(docx?|odt|rtf)$/i.test(filename) ||
          mime.includes('wordprocessingml') ||
          mime.includes('msword') ||
          mime.includes('opendocument.text')
        );
      }
      if (tok === 'presentation' || tok === 'presentations' || tok === 'ppt' || tok === 'pptx') {
        return (
          /\.(pptx?|odp)$/i.test(filename) ||
          mime.includes('presentation') ||
          mime.includes('powerpoint')
        );
      }
      if (tok === 'archive' || tok === 'zip') {
        return /\.(zip|tar|gz|rar|7z)$/i.test(filename) || mime.includes('zip');
      }
      if (tok === 'text' || tok === 'txt') {
        return /\.(txt|md|json|log)$/i.test(filename) || mime.startsWith('text/');
      }
      return filename.endsWith(`.${tok}`) || filename.includes(tok) || mime.includes(tok);
    });
    if (!typeMatched) return false;
  }

  if (criteria.invoiceOnly) {
    const filenameInvoice =
      /\b(invoice|inv|receipt|bill|statement|po)\b/i.test(filename);
    if (!filenameInvoice && !isInvoiceRelatedMessage(msg)) {
      return false;
    }
  }

  return true;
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
  if (ctx.spec.triggerType === 'gmail_thread_unanswered') {
    if (
      ctx.followupCandidates.length === 0 &&
      ctx.gmailMessages.length === 0 &&
      (step.actionType === 'gmail_extract_fields' ||
        step.actionType === 'gmail_create_draft' ||
        step.actionType === 'gmail_send_email' ||
        step.actionType === 'drive_save_attachment')
    ) {
      return {
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        shouldExecute: false,
        reason:
          'Branch skipped: no unanswered Gmail threads exceeded the follow-up wait threshold.',
      };
    }
  } else if (
    (ctx.spec.triggerType.startsWith('gmail_') ||
      (ctx.spec.triggerType === 'scheduled_interval' &&
        ctx.spec.orderedActions.some((a) => a.actionType.startsWith('gmail_')))) &&
    ctx.gmailMessages.length === 0 &&
    (step.actionType === 'gmail_classify_and_label' ||
      step.actionType === 'gmail_extract_fields' ||
      step.actionType === 'gmail_create_draft' ||
      step.actionType === 'gmail_send_email' ||
      step.actionType === 'drive_save_attachment')
  ) {
    return {
      stepNumber: step.stepNumber,
      actionType: step.actionType,
      shouldExecute: false,
      reason: 'Branch skipped: no matching Gmail messages were returned by the scan.',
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

    const triggerCfg = ctx.spec.triggerConfig ?? {};
    const stepCfg = step.config ?? {};
    const invoiceOnly =
      stepCfg.invoiceOnly === true || triggerCfg.invoiceOnly === true;

    const mentionsOtherFormatsInConditions =
      /\b(spreadsheet|excel|csv|xlsx?|docx?|word|image|photo|presentation|ppt|archive|zip|all|any|other supported)\b/i.test(
        joinedConditions
      );
    const matchingCount = ctx.gmailMessages.reduce(
      (sum, msg) =>
        sum +
        msg.attachments.filter((att) =>
          attachmentMatchesGmailFilter(att, msg, {
            attachmentTypesRaw:
              stepCfg.attachmentTypes ??
              triggerCfg.attachmentTypes ??
              (joinedConditions.includes('pdf') &&
              !mentionsOtherFormatsInConditions
                ? 'pdf'
                : undefined),
            fileTypesRaw: stepCfg.fileTypes ?? triggerCfg.fileTypes,
            fileExtensionsRaw:
              stepCfg.fileExtensions ?? triggerCfg.fileExtensions,
            invoiceOnly,
          })
        ).length,
      0
    );

    if (matchingCount === 0) {
      return {
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        shouldExecute: false,
        reason:
          'Branch skipped: attachments did not match the configured attachment type or invoice criteria.',
      };
    }
  }

  // 3. Conditional threshold branch (e.g., "only when amount exceeds $500")
  const threshold = extractNumericThreshold(`${joinedConditions} ${stepDesc}`);
  if (
    threshold !== null &&
    ctx.extractedRecords.length > 0 &&
    (step.actionType === 'sheets_append_row' ||
      step.actionType === 'gmail_create_draft' ||
      step.actionType === 'gmail_send_email')
  ) {
    const anyAbove = ctx.extractedRecords.some((rec) => {
      const amount = parseAmountValue(rec.amount || rec.totalAmount);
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

  // 4. Priority-only conditional branch for reply drafts or send actions
  if (
    (step.actionType === 'gmail_create_draft' ||
      step.actionType === 'gmail_send_email') &&
    (joinedConditions.includes('high priority only') ||
      joinedConditions.includes('urgent only') ||
      step.config.importantOnly === true) &&
    ctx.classifications.length > 0
  ) {
    const hasHigh = ctx.classifications.some(
      (c) => c.priority.toLowerCase() === 'high' || c.isImportant === true
    );
    if (!hasHigh) {
      return {
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        shouldExecute: false,
        reason: 'Branch skipped: condition restricts action to high-priority or important messages.',
      };
    }
  }

  // 5. Conflict-triggered branching
  if (
    (step.actionType === 'calendar_create_event_proposal' ||
      step.actionType === 'calendar_update_event' ||
      step.actionType === 'calendar_cancel_event' ||
      step.actionType === 'gmail_create_draft' ||
      step.actionType === 'gmail_send_email') &&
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
    ctx.extractedRecords.length === 0 &&
    ctx.followupCandidates.length === 0
  ) {
    return {
      stepNumber: step.stepNumber,
      actionType: step.actionType,
      shouldExecute: false,
      reason: 'Branch skipped: no extracted email or invoice rows available to append.',
    };
  }

  // 7. Drive pipeline branch guard when trigger was drive_file_added with 0 matches
  if (
    ctx.spec.triggerType === 'drive_file_added' &&
    ctx.driveFiles.length === 0 &&
    step.serviceId === 'drive' &&
    step.actionType !== 'drive_search_files' &&
    step.actionType !== 'drive_save_attachment'
  ) {
    return {
      stepNumber: step.stepNumber,
      actionType: step.actionType,
      shouldExecute: false,
      reason: 'Branch skipped: no matching Google Drive files were returned by the scan.',
    };
  }

  return {
    stepNumber: step.stepNumber,
    actionType: step.actionType,
    shouldExecute: true,
    reason: 'Branch conditions satisfied for live execution.',
  };
}
