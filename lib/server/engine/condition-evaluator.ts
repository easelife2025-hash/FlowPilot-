import { ACTION_BY_ID } from '@/lib/automations/workflow-catalogue';
import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
import type {
  ConditionClause,
  ConditionOperator,
  WorkflowConditionRule,
} from '@/lib/engine/condition-types';
import { formatRulePlainEnglish } from '@/lib/engine/condition-validator';
import type {
  ConditionalBranchDecision,
  FetchedGmailAttachment,
  FetchedGmailItem,
  WorkflowExecutionContext,
} from './types';

function extractNumericThreshold(text: string): number | null {
  const match = text.match(
    /(?:above|over|exceeds|greater than|>|>=)\s*(?:₹|[$€£]|INR|USD|EUR|GBP|Rs\.?)?\s*(\d+(?:,\d{2,3})*(?:\.\d+)?)/i
  );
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

export type ConditionEvaluationDirective =
  | 'execute'
  | 'skip_step'
  | 'require_approval'
  | 'pause_and_notify'
  | 'stop_workflow';

export interface StepConditionEvaluationResult {
  directive: ConditionEvaluationDirective;
  decision: ConditionalBranchDecision;
  approvalReason?: string;
  notifyMessage?: string;
}

function compareBoolean(actual: boolean, op: ConditionOperator): boolean {
  return op === 'is_false' ? !actual : actual;
}

function compareStringValue(
  actual: string,
  op: ConditionOperator,
  expected: string
): boolean {
  const left = actual.trim().toLowerCase();
  const right = expected.trim().toLowerCase();
  if (!right) return false;
  switch (op) {
    case 'equals':
      return left === right;
    case 'not_equals':
      return left !== right;
    case 'contains':
      return left.includes(right);
    case 'not_contains':
      return !left.includes(right);
    default:
      return left.includes(right);
  }
}

function compareNumberValue(
  actual: number | null,
  op: ConditionOperator,
  expected: number
): boolean {
  if (actual === null || !Number.isFinite(actual) || !Number.isFinite(expected)) {
    return false;
  }
  switch (op) {
    case 'greater_than':
      return actual > expected;
    case 'greater_or_equal':
      return actual >= expected;
    case 'less_than':
      return actual < expected;
    case 'less_or_equal':
      return actual <= expected;
    case 'equals':
      return actual === expected;
    case 'not_equals':
      return actual !== expected;
    default:
      return false;
  }
}

function evaluateStringAcrossCollection(
  values: string[],
  op: ConditionOperator,
  expected: string
): boolean {
  if (values.length === 0) return false;
  if (op === 'not_contains' || op === 'not_equals') {
    return values.every((v) => compareStringValue(v, op, expected));
  }
  return values.some((v) => compareStringValue(v, op, expected));
}

function evaluateConditionClause(
  clause: ConditionClause,
  ctx: WorkflowExecutionContext
): boolean {
  const strExpected =
    typeof clause.value === 'string'
      ? clause.value
      : clause.value !== undefined && clause.value !== null
        ? String(clause.value)
        : '';
  const numExpected =
    typeof clause.value === 'number'
      ? clause.value
      : typeof clause.value === 'string' && clause.value.trim() !== ''
        ? Number.parseFloat(clause.value.trim())
        : Number.NaN;

  switch (clause.field) {
    case 'email_has_invoice_attachment': {
      const hasInvoiceAtt = ctx.gmailMessages.some((msg) =>
        msg.attachments.some((att) =>
          attachmentMatchesGmailFilter(att, msg, { invoiceOnly: true })
        )
      );
      return compareBoolean(hasInvoiceAtt, clause.operator);
    }

    case 'email_has_attachment': {
      const hasAnyAtt = ctx.gmailMessages.some((m) => m.attachments.length > 0);
      return compareBoolean(hasAnyAtt, clause.operator);
    }

    case 'email_attachment_type': {
      const allAtts = ctx.gmailMessages.flatMap((m) =>
        m.attachments.map((att) => `${att.filename} ${att.mimeType}`)
      );
      if (allAtts.length === 0) return false;
      const tokens = parseFilterTokens(strExpected);
      if (clause.operator === 'not_contains' || clause.operator === 'not_equals') {
        return !ctx.gmailMessages.some((msg) =>
          msg.attachments.some((att) =>
            attachmentMatchesGmailFilter(att, msg, { attachmentTypesRaw: tokens })
          )
        );
      }
      return ctx.gmailMessages.some((msg) =>
        msg.attachments.some((att) =>
          attachmentMatchesGmailFilter(att, msg, { attachmentTypesRaw: tokens })
        )
      );
    }

    case 'email_sender':
      return evaluateStringAcrossCollection(
        ctx.gmailMessages.map((m) => m.from || ''),
        clause.operator,
        strExpected
      );

    case 'email_subject':
      return evaluateStringAcrossCollection(
        ctx.gmailMessages.map((m) => m.subject || ''),
        clause.operator,
        strExpected
      );

    case 'email_keywords':
      return evaluateStringAcrossCollection(
        ctx.gmailMessages.map(
          (m) => `${m.subject || ''} ${m.snippet || ''} ${m.bodyText || ''}`
        ),
        clause.operator,
        strExpected
      );

    case 'email_is_important': {
      const isImp =
        ctx.gmailMessages.some(
          (m) => m.isImportant === true || m.labelIds?.includes('IMPORTANT')
        ) ||
        ctx.classifications.some(
          (c) => c.isImportant === true || c.priority.toLowerCase() === 'high'
        );
      return compareBoolean(isImp, clause.operator);
    }

    case 'email_is_unread': {
      const isUnread = ctx.gmailMessages.some(
        (m) => m.isUnread === true || m.labelIds?.includes('UNREAD')
      );
      return compareBoolean(isUnread, clause.operator);
    }

    case 'invoice_amount': {
      const activeRecords = ctx.extractedRecords.filter(
        (r) => r.duplicateStatus !== 'duplicate_skipped'
      );
      const pool = activeRecords.length > 0 ? activeRecords : ctx.extractedRecords;
      if (pool.length === 0) return false;
      return pool.some((rec) => {
        const amt = parseAmountValue(rec.totalAmount || rec.amount);
        return compareNumberValue(amt, clause.operator, numExpected);
      });
    }

    case 'invoice_already_exists': {
      const exists =
        ctx.skippedDuplicates.length > 0 ||
        ctx.extractedRecords.some((r) => r.duplicateStatus === 'duplicate_skipped');
      return compareBoolean(exists, clause.operator);
    }

    case 'invoice_vendor':
      return evaluateStringAcrossCollection(
        ctx.extractedRecords.map((r) => r.vendor || ''),
        clause.operator,
        strExpected
      );

    case 'invoice_currency':
      return evaluateStringAcrossCollection(
        ctx.extractedRecords.map((r) => r.currency || ''),
        clause.operator,
        strExpected
      );

    case 'invoice_is_unclear': {
      const unclear = ctx.extractedRecords.some(
        (r) =>
          r.validationStatus === 'unclear' &&
          r.duplicateStatus !== 'duplicate_skipped'
      );
      return compareBoolean(unclear, clause.operator);
    }

    case 'extraction_failed':
      return compareBoolean(
        Boolean(ctx.extractionFailed) || Boolean(ctx.extractionFailureReason),
        clause.operator
      );

    case 'drive_duplicate_detected': {
      const hasDups =
        ctx.driveDuplicateGroups.length > 0 ||
        ctx.driveReport.duplicateGroups.length > 0 ||
        ctx.detectedDuplicates.length > 0;
      return compareBoolean(hasDups, clause.operator);
    }

    case 'drive_uncertain_classification': {
      const hasUncertain =
        (ctx.driveReport.uncertainCount ?? 0) > 0 ||
        ctx.driveClassifications.some((c) => c.uncertain === true);
      return compareBoolean(hasUncertain, clause.operator);
    }

    case 'sheets_structure_changed':
      return compareBoolean(
        Boolean(ctx.sheetsStructureAlert?.detected),
        clause.operator
      );

    case 'calendar_conflict_detected': {
      const hasConflict =
        ctx.detectedConflicts.length > 0 ||
        (ctx.calendarPreview?.conflicts?.length ?? 0) > 0 ||
        (ctx.calendarReport?.conflicts?.length ?? 0) > 0;
      return compareBoolean(hasConflict, clause.operator);
    }

    default:
      return false;
  }
}

function evaluateRule(
  rule: WorkflowConditionRule,
  ctx: WorkflowExecutionContext
): {
  passed: boolean;
  matchedClauses: string[];
} {
  if (!rule.clauses || rule.clauses.length === 0) {
    return { passed: true, matchedClauses: [] };
  }
  const results: boolean[] = [];
  const matchedClauses: string[] = [];

  for (const clause of rule.clauses) {
    const ok = evaluateConditionClause(clause, ctx);
    results.push(ok);
    if (ok) {
      matchedClauses.push(clause.field);
    }
  }

  const passed =
    rule.combinator === 'OR'
      ? results.some(Boolean)
      : results.every(Boolean);

  return { passed, matchedClauses };
}

function isRuleTargetingStep(
  rule: WorkflowConditionRule,
  step: StructuredOrderedAction
): boolean {
  if (step.conditionRuleId === rule.id && step.branch !== 'else') {
    return true;
  }
  if (Array.isArray(rule.thenTargetSteps) && rule.thenTargetSteps.length > 0) {
    return rule.thenTargetSteps.includes(step.stepNumber);
  }
  const accessMode = ACTION_BY_ID[step.actionType]?.accessMode;
  return accessMode === 'write' || step.branch === 'then';
}

function isRuleElseForStep(
  rule: WorkflowConditionRule,
  step: StructuredOrderedAction
): boolean {
  if (rule.thenOutcome !== 'run_then_actions' || rule.elseOutcome !== 'run_else_actions') {
    return false;
  }
  if (Array.isArray(rule.elseTargetSteps) && rule.elseTargetSteps.length > 0) {
    return rule.elseTargetSteps.includes(step.stepNumber);
  }
  return (
    step.branch === 'else' &&
    (!step.conditionRuleId || step.conditionRuleId === rule.id)
  );
}

/**
 * Evaluates all user-configured conditional logic rules (`conditionLogic`) + step branch tags,
 * plus legacy contextual branch guards, enforcing fail-closed protection before running any action.
 */
export function evaluateWorkflowStepWithConditions(
  step: StructuredOrderedAction,
  ctx: WorkflowExecutionContext
): StepConditionEvaluationResult {
  const logic = ctx.spec.conditionLogic;
  const enabledRules = (logic?.rules ?? []).filter((r) => r.enabled);

  if (enabledRules.length === 0) {
    const legacy = evaluateActionBranch(step, ctx);
    return {
      directive: legacy.shouldExecute ? 'execute' : 'skip_step',
      decision: {
        ...legacy,
        branchTaken: legacy.shouldExecute ? 'executed' : 'skipped',
      },
    };
  }

  const actions = ctx.spec.orderedActions;

  // 1. Check if this step belongs to an ELSE branch of any gate rule
  const elseOwnerRules = enabledRules.filter((r) => isRuleElseForStep(r, step));
  if (elseOwnerRules.length > 0 || step.branch === 'else') {
    const matchingRules =
      elseOwnerRules.length > 0
        ? elseOwnerRules
        : enabledRules.filter((r) => r.thenOutcome === 'run_then_actions');

    const anyRulePassed = matchingRules.some((r) => evaluateRule(r, ctx).passed);
    const primaryRule = matchingRules[0];

    if (anyRulePassed) {
      return {
        directive: 'skip_step',
        decision: {
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          shouldExecute: false,
          ruleId: primaryRule?.id,
          ruleName: primaryRule?.name,
          branchTaken: 'skipped',
          reason: `Skipped ELSE branch step "${step.label}" because the IF condition passed.`,
        },
      };
    }

    return {
      directive: 'execute',
      decision: {
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        shouldExecute: true,
        ruleId: primaryRule?.id,
        ruleName: primaryRule?.name,
        branchTaken: 'else',
        reason: `Executing ELSE branch step "${step.label}" because the IF condition failed (${
          primaryRule ? formatRulePlainEnglish(primaryRule, actions) : 'ELSE fallback'
        }).`,
      },
    };
  }

  // 2. Immediate safety / halt rules when triggered (pause_and_notify / stop_workflow)
  for (const rule of enabledRules) {
    if (
      rule.thenOutcome !== 'pause_and_notify' &&
      rule.thenOutcome !== 'stop_workflow'
    ) {
      continue;
    }
    const { passed, matchedClauses } = evaluateRule(rule, ctx);
    if (!passed) continue;

    if (rule.thenOutcome === 'pause_and_notify') {
      const notifyMsg =
        rule.notifyMessage ||
        ctx.extractionFailureReason ||
        `Paused workflow because condition "${rule.name || formatRulePlainEnglish(rule, actions)}" matched.`;
      return {
        directive: 'pause_and_notify',
        notifyMessage: notifyMsg,
        decision: {
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          shouldExecute: false,
          ruleId: rule.id,
          ruleName: rule.name,
          branchTaken: 'paused_and_notified',
          pauseWorkflow: true,
          matchedClauses,
          reason: notifyMsg,
        },
      };
    }

    return {
      directive: 'stop_workflow',
      decision: {
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        shouldExecute: false,
        ruleId: rule.id,
        ruleName: rule.name,
        branchTaken: 'stopped',
        stopWorkflow: true,
        matchedClauses,
        reason: `Stopped workflow safely before "${step.label}": ${formatRulePlainEnglish(
          rule,
          actions
        )}`,
      },
    };
  }

  // 3. Targeted skip_action rules (e.g., IF invoice already exists -> Skip Sheets append)
  for (const rule of enabledRules) {
    if (rule.thenOutcome !== 'skip_action') continue;
    if (!isRuleTargetingStep(rule, step)) continue;

    const { passed, matchedClauses } = evaluateRule(rule, ctx);
    if (passed) {
      return {
        directive: 'skip_step',
        decision: {
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          shouldExecute: false,
          ruleId: rule.id,
          ruleName: rule.name,
          branchTaken: 'skipped',
          matchedClauses,
          reason: `Skipped "${step.label}": ${formatRulePlainEnglish(rule, actions)}`,
        },
      };
    }
  }

  // 4. Conditional approval rules (e.g., IF invoice amount > ₹50,000 -> Require user approval)
  const isStepApproved =
    ctx.approvedTaskActionKeys.has(`${step.actionType}:${step.stepNumber}`) ||
    ctx.approvedTaskActionKeys.has(step.actionType);

  for (const rule of enabledRules) {
    if (rule.thenOutcome !== 'require_approval') continue;
    if (!isRuleTargetingStep(rule, step)) continue;

    const { passed, matchedClauses } = evaluateRule(rule, ctx);
    if (passed && !isStepApproved) {
      const approvalReason = `Approval required before "${step.label}": ${formatRulePlainEnglish(
        rule,
        actions
      )}`;
      return {
        directive: 'require_approval',
        approvalReason,
        decision: {
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          shouldExecute: false,
          ruleId: rule.id,
          ruleName: rule.name,
          branchTaken: 'approval_required',
          requiresApproval: true,
          matchedClauses,
          reason: approvalReason,
        },
      };
    }
  }

  // 5. Gate rules (`run_then_actions`) controlling THEN/write steps
  const applicableGateRules = enabledRules.filter(
    (r) => r.thenOutcome === 'run_then_actions' && isRuleTargetingStep(r, step)
  );

  if (applicableGateRules.length > 0) {
    const evaluations = applicableGateRules.map((rule) => ({
      rule,
      ...evaluateRule(rule, ctx),
    }));

    const mode = logic?.mode === 'any_rule' ? 'any_rule' : 'all_rules';
    const overallPassed =
      mode === 'any_rule'
        ? evaluations.some((e) => e.passed)
        : evaluations.every((e) => e.passed);

    if (!overallPassed) {
      const failedEval = evaluations.find((e) => !e.passed) ?? evaluations[0];
      const failedRule = failedEval.rule;
      const summaryLine = formatRulePlainEnglish(failedRule, actions);

      if (failedRule.elseOutcome === 'run_else_actions') {
        return {
          directive: 'skip_step',
          decision: {
            stepNumber: step.stepNumber,
            actionType: step.actionType,
            shouldExecute: false,
            ruleId: failedRule.id,
            ruleName: failedRule.name,
            branchTaken: 'skipped',
            reason: `Skipped THEN step "${step.label}" and routing to ELSE branch: ${summaryLine}`,
          },
        };
      }

      if (
        failedRule.stopOnFail ||
        failedRule.elseOutcome === 'stop_workflow' ||
        logic?.stopWorkflowOnFailure !== false
      ) {
        return {
          directive: 'stop_workflow',
          decision: {
            stepNumber: step.stepNumber,
            actionType: step.actionType,
            shouldExecute: false,
            ruleId: failedRule.id,
            ruleName: failedRule.name,
            branchTaken: 'stopped',
            stopWorkflow: true,
            reason: `Stopped workflow safely before "${step.label}" because condition failed: ${summaryLine}`,
          },
        };
      }

      if (failedRule.elseOutcome === 'skip_action') {
        return {
          directive: 'skip_step',
          decision: {
            stepNumber: step.stepNumber,
            actionType: step.actionType,
            shouldExecute: false,
            ruleId: failedRule.id,
            ruleName: failedRule.name,
            branchTaken: 'skipped',
            reason: `Skipped "${step.label}" because condition failed: ${summaryLine}`,
          },
        };
      }
    }
  }

  // 6. Legacy context safety checks (zero-attachment / empty-scan safeguards)
  const legacyDecision = evaluateActionBranch(step, ctx);
  if (!legacyDecision.shouldExecute) {
    return {
      directive: 'skip_step',
      decision: {
        ...legacyDecision,
        branchTaken: 'skipped',
      },
    };
  }

  const matchedRuleIds = applicableGateRules.map((r) => r.id);
  return {
    directive: 'execute',
    decision: {
      ...legacyDecision,
      ...(matchedRuleIds.length > 0 ? { ruleId: matchedRuleIds[0] } : {}),
      branchTaken: 'executed',
    },
  };
}

/**
 * Evaluates post-step safety rules (such as IF extraction fails -> Pause workflow & notify user)
 * right after data extraction or inspection steps succeed.
 */
export function evaluatePostStepGuardRules(
  step: StructuredOrderedAction,
  ctx: WorkflowExecutionContext
): StepConditionEvaluationResult | null {
  const enabledRules = (ctx.spec.conditionLogic?.rules ?? []).filter(
    (r) =>
      r.enabled &&
      (r.thenOutcome === 'pause_and_notify' || r.thenOutcome === 'stop_workflow')
  );
  if (enabledRules.length === 0) return null;

  const actions = ctx.spec.orderedActions;

  for (const rule of enabledRules) {
    const { passed, matchedClauses } = evaluateRule(rule, ctx);
    if (!passed) continue;

    if (rule.thenOutcome === 'pause_and_notify') {
      const notifyMessage =
        rule.notifyMessage ||
        ctx.extractionFailureReason ||
        `Workflow paused after "${step.label}" because condition matched: ${formatRulePlainEnglish(
          rule,
          actions
        )}`;

      return {
        directive: 'pause_and_notify',
        notifyMessage,
        decision: {
          stepNumber: step.stepNumber,
          actionType: step.actionType,
          shouldExecute: false,
          ruleId: rule.id,
          ruleName: rule.name,
          branchTaken: 'paused_and_notified',
          pauseWorkflow: true,
          matchedClauses,
          reason: notifyMessage,
        },
      };
    }

    return {
      directive: 'stop_workflow',
      decision: {
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        shouldExecute: false,
        ruleId: rule.id,
        ruleName: rule.name,
        branchTaken: 'stopped',
        stopWorkflow: true,
        matchedClauses,
        reason: `Stopped workflow safely after "${step.label}": ${formatRulePlainEnglish(
          rule,
          actions
        )}`,
      },
    };
  }

  return null;
}
