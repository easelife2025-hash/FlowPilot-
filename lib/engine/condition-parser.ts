import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
import { ACTION_BY_ID } from '@/lib/automations/workflow-catalogue';
import type {
  ConditionLogicalOperator,
  ConditionalLogicSpec,
  WorkflowConditionRule,
} from './condition-types';

export type ConditionPresetId =
  | 'invoice_attachment'
  | 'invoice_amount_approval'
  | 'invoice_duplicate_skip'
  | 'extraction_failed_pause'
  | 'important_vip_or'
  | 'else_fallback_branch';

export interface ConditionPresetDefinition {
  id: ConditionPresetId;
  title: string;
  description: string;
}

export const CONDITION_PRESETS: ConditionPresetDefinition[] = [
  {
    id: 'invoice_attachment',
    title: 'IF email contains invoice attachment → Save to Drive',
    description:
      'Only save attachments when the email contains an invoice; stop safely otherwise.',
  },
  {
    id: 'invoice_amount_approval',
    title: 'IF invoice amount > ₹50,000 → Require approval',
    description:
      'Require explicit human approval before filing or logging high-value invoices.',
  },
  {
    id: 'invoice_duplicate_skip',
    title: 'IF invoice already exists → Skip Sheets insert',
    description:
      'Skip inserting duplicate rows into Google Sheets when a matching invoice was already processed.',
  },
  {
    id: 'extraction_failed_pause',
    title: 'IF extraction fails → Pause & notify user',
    description:
      'Pause workflow execution and notify the user whenever invoice or field extraction fails.',
  },
];

function findStepNumbers(
  actions: StructuredOrderedAction[],
  predicate: (a: StructuredOrderedAction) => boolean
): number[] | undefined {
  const matched = actions.filter(predicate).map((a) => a.stepNumber);
  return matched.length > 0 ? matched : undefined;
}

export function createPresetConditionRule(
  presetId: ConditionPresetId,
  actions: StructuredOrderedAction[]
): WorkflowConditionRule {
  switch (presetId) {
    case 'invoice_attachment': {
      const driveOrWriteSteps = findStepNumbers(
        actions,
        (a) =>
          a.actionType === 'drive_save_attachment' ||
          ACTION_BY_ID[a.actionType]?.accessMode === 'write'
      );
      return {
        id: 'rule_invoice_attachment',
        name: 'Require invoice attachment',
        enabled: true,
        combinator: 'AND',
        clauses: [
          {
            id: 'clause_inv_att',
            field: 'email_has_invoice_attachment',
            operator: 'is_true',
            value: true,
          },
        ],
        thenOutcome: 'run_then_actions',
        ...(driveOrWriteSteps ? { thenTargetSteps: driveOrWriteSteps } : {}),
        elseOutcome: 'stop_workflow',
        stopOnFail: true,
      };
    }

    case 'invoice_amount_approval': {
      const writeSteps = findStepNumbers(
        actions,
        (a) => ACTION_BY_ID[a.actionType]?.accessMode === 'write'
      );
      return {
        id: 'rule_invoice_amount_approval',
        name: 'Require approval for high-value invoices',
        enabled: true,
        combinator: 'AND',
        clauses: [
          {
            id: 'clause_inv_amt',
            field: 'invoice_amount',
            operator: 'greater_than',
            value: 50000,
            currencySymbol: '₹',
          },
        ],
        thenOutcome: 'require_approval',
        ...(writeSteps ? { thenTargetSteps: writeSteps } : {}),
        elseOutcome: 'continue',
        stopOnFail: false,
      };
    }

    case 'invoice_duplicate_skip': {
      const sheetsInsertSteps = findStepNumbers(
        actions,
        (a) =>
          a.actionType === 'sheets_append_row' ||
          a.actionType === 'sheets_update_cells'
      );
      return {
        id: 'rule_invoice_duplicate_skip',
        name: 'Skip duplicate invoice in Sheets',
        enabled: true,
        combinator: 'AND',
        clauses: [
          {
            id: 'clause_inv_dup',
            field: 'invoice_already_exists',
            operator: 'is_true',
            value: true,
          },
        ],
        thenOutcome: 'skip_action',
        ...(sheetsInsertSteps ? { thenTargetSteps: sheetsInsertSteps } : {}),
        elseOutcome: 'continue',
        stopOnFail: false,
      };
    }

    case 'extraction_failed_pause':
      return {
        id: 'rule_extraction_failed_pause',
        name: 'Pause & notify when extraction fails',
        enabled: true,
        combinator: 'AND',
        clauses: [
          {
            id: 'clause_ext_fail',
            field: 'extraction_failed',
            operator: 'is_true',
            value: true,
          },
        ],
        thenOutcome: 'pause_and_notify',
        elseOutcome: 'continue',
        stopOnFail: false,
        notifyMessage:
          'Workflow paused because invoice/field extraction failed — inspect the email attachment before resuming.',
      };

    case 'important_vip_or': {
      const writeSteps = findStepNumbers(
        actions,
        (a) => ACTION_BY_ID[a.actionType]?.accessMode === 'write'
      );
      return {
        id: 'rule_important_vip',
        name: 'Important or VIP sender gate',
        enabled: true,
        combinator: 'OR',
        clauses: [
          {
            id: 'clause_imp',
            field: 'email_is_important',
            operator: 'is_true',
            value: true,
          },
          {
            id: 'clause_unread',
            field: 'email_is_unread',
            operator: 'is_true',
            value: true,
          },
        ],
        thenOutcome: 'run_then_actions',
        ...(writeSteps ? { thenTargetSteps: writeSteps } : {}),
        elseOutcome: 'stop_workflow',
        stopOnFail: true,
      };
    }

    case 'else_fallback_branch': {
      const thenSteps = findStepNumbers(
        actions,
        (a) => a.branch === 'then' || a.actionType === 'drive_save_attachment'
      );
      const elseSteps = findStepNumbers(
        actions,
        (a) => a.branch === 'else' || a.actionType === 'gmail_classify_and_label'
      );
      return {
        id: 'rule_else_fallback',
        name: 'IF/ELSE branch routing',
        enabled: true,
        combinator: 'AND',
        clauses: [
          {
            id: 'clause_has_inv_att',
            field: 'email_has_invoice_attachment',
            operator: 'is_true',
            value: true,
          },
        ],
        thenOutcome: 'run_then_actions',
        ...(thenSteps ? { thenTargetSteps: thenSteps } : {}),
        elseOutcome: elseSteps ? 'run_else_actions' : 'stop_workflow',
        ...(elseSteps ? { elseTargetSteps: elseSteps } : {}),
        stopOnFail: !elseSteps,
      };
    }
  }
}

function parseAmountThresholdFromText(segment: string): {
  amount: number;
  currencySymbol: string;
  operator: 'greater_than' | 'greater_or_equal' | 'less_than' | 'less_or_equal';
} | null {
  const rx =
    /\b(?:amount|total|invoice(?:\s+amount)?|value)\s*(?:is\s+)?(above|over|more\s+than|greater\s+than|exceeds?|>=|at\s+least|below|under|less\s+than|<=|>|<)\s*(₹|\$|€|£|INR|USD|EUR|GBP|Rs\.?)?\s*([\d,]+(?:\.\d+)?)/i;
  const match = rx.exec(segment);
  if (!match) return null;

  const opWord = match[1].toLowerCase();
  const rawCurrency = (match[2] || '').trim().toUpperCase();
  const currencySymbol =
    rawCurrency === 'INR' || rawCurrency === 'RS' || rawCurrency === 'RS.' || rawCurrency === '₹'
      ? '₹'
      : rawCurrency === 'USD' || rawCurrency === '$'
        ? '$'
        : rawCurrency === 'EUR' || rawCurrency === '€'
          ? '€'
          : rawCurrency === 'GBP' || rawCurrency === '£'
            ? '£'
            : segment.includes('₹')
              ? '₹'
              : segment.includes('$')
                ? '$'
                : '₹';

  const parsedNum = Number.parseFloat(match[3].replace(/,/g, ''));
  if (!Number.isFinite(parsedNum) || parsedNum < 0) return null;

  const operator:
    | 'greater_than'
    | 'greater_or_equal'
    | 'less_than'
    | 'less_or_equal' =
    opWord === '>=' || opWord.includes('at least')
      ? 'greater_or_equal'
      : opWord === '<='
        ? 'less_or_equal'
        : opWord === '<' || opWord.includes('below') || opWord.includes('under') || opWord.includes('less')
          ? 'less_than'
          : 'greater_than';

  return { amount: parsedNum, currencySymbol, operator };
}

export function inferConditionLogicFromPrompt(
  prompt: string,
  actions: StructuredOrderedAction[]
): {
  conditionLogic: ConditionalLogicSpec | undefined;
  updatedActions: StructuredOrderedAction[];
} {
  const text = prompt.trim();
  if (!text) {
    return { conditionLogic: undefined, updatedActions: actions };
  }

  const lower = text.toLowerCase();
  const hasConditionalSignals =
    /\b(if|unless|otherwise|else|stop\s+(?:the\s+)?workflow|pause\s+and\s+notify|require\s+(?:user\s+)?approval|already\s+exists?|extraction\s+fails?)\b/i.test(
      text
    );

  if (!hasConditionalSignals) {
    return { conditionLogic: undefined, updatedActions: actions };
  }

  const rules: WorkflowConditionRule[] = [];
  let updatedActions = actions.map((a) => ({ ...a }));

  // 1. IF email contains an invoice attachment -> Save to Drive / THEN
  const mentionsInvoiceAttachmentRule =
    /\b(if|when)\b[^.!?\n]*\b(email|message|mail)\b[^.!?\n]*\b(contains?|has|includes?|with)\b[^.!?\n]*\binvoice\s+attachment\b/i.test(
      text
    ) ||
    /\bif\s+(?:the\s+)?email\s+(?:contains?|has)\s+(?:an?\s+)?invoice\b/i.test(text);

  if (mentionsInvoiceAttachmentRule) {
    const baseRule = createPresetConditionRule('invoice_attachment', updatedActions);
    const hasElseClause = /\belse\b|\botherwise\b/i.test(text);
    const fallbackStep = updatedActions.find(
      (a) =>
        a.branch === 'else' ||
        (hasElseClause &&
          a.actionType !== 'gmail_search_messages' &&
          a.actionType !== 'gmail_extract_fields' &&
          a.actionType !== 'drive_save_attachment' &&
          a.actionType !== 'sheets_append_row')
    );

    if (hasElseClause && fallbackStep) {
      const thenSteps = updatedActions
        .filter(
          (a) =>
            a.actionType === 'drive_save_attachment' ||
            a.actionType === 'sheets_append_row' ||
            a.branch === 'then'
        )
        .map((a) => a.stepNumber);
      baseRule.thenTargetSteps = thenSteps.length > 0 ? thenSteps : baseRule.thenTargetSteps;
      baseRule.elseOutcome = 'run_else_actions';
      baseRule.elseTargetSteps = [fallbackStep.stepNumber];
      baseRule.stopOnFail = false;

      updatedActions = updatedActions.map((a) => {
        if (a.stepNumber === fallbackStep.stepNumber) {
          return { ...a, branch: 'else', conditionRuleId: baseRule.id };
        }
        if (baseRule.thenTargetSteps?.includes(a.stepNumber)) {
          return { ...a, branch: 'then', conditionRuleId: baseRule.id };
        }
        return a;
      });
    }

    rules.push(baseRule);
  }

  // 2. IF invoice amount is above X -> Require user approval (or other action)
  const amountThreshold = parseAmountThresholdFromText(text);
  if (amountThreshold) {
    const amountRule = createPresetConditionRule(
      'invoice_amount_approval',
      updatedActions
    );
    amountRule.clauses[0] = {
      id: 'clause_inv_amt',
      field: 'invoice_amount',
      operator: amountThreshold.operator,
      value: amountThreshold.amount,
      currencySymbol: amountThreshold.currencySymbol,
    };

    if (/\b(stop\s+(?:the\s+)?workflow)\b/i.test(text) && !/\brequire\s+(?:user\s+)?approval\b/i.test(text)) {
      amountRule.thenOutcome = 'stop_workflow';
    } else if (/\bpause\b/i.test(text) && !/\brequire\s+(?:user\s+)?approval\b/i.test(text)) {
      amountRule.thenOutcome = 'pause_and_notify';
    } else {
      amountRule.thenOutcome = 'require_approval';
    }
    rules.push(amountRule);
  }

  // 3. IF invoice already exists -> Skip inserting into Sheets
  if (
    /\b(if|when)\b[^.!?\n]*\binvoice\s+already\s+exists?\b/i.test(text) ||
    /\bduplicate\s+invoice\b[^.!?\n]*\bskip\b/i.test(text)
  ) {
    rules.push(createPresetConditionRule('invoice_duplicate_skip', updatedActions));
  }

  // 4. IF extraction fails -> Pause and notify the user
  if (
    /\b(if|when)\b[^.!?\n]*\bextraction\s+fails?\b/i.test(text) ||
    /\bfails?\s+to\s+extract\b[^.!?\n]*\bpause\b/i.test(text)
  ) {
    rules.push(createPresetConditionRule('extraction_failed_pause', updatedActions));
  }

  // 5. Generic AND/OR sender/subject/important/attachment combinations when no specific invoice rule matched above
  if (rules.length === 0) {
    const clauses: WorkflowConditionRule['clauses'] = [];
    const combinator: ConditionLogicalOperator =
      /\bor\b/i.test(text) && !/\band\b/i.test(text) ? 'OR' : 'AND';

    if (/\bimportant\b|\bpriority\b|\burgent\b/i.test(lower)) {
      clauses.push({
        id: 'clause_imp',
        field: 'email_is_important',
        operator: 'is_true',
        value: true,
      });
    }
    if (/\bunread\b/i.test(lower)) {
      clauses.push({
        id: 'clause_unread',
        field: 'email_is_unread',
        operator: 'is_true',
        value: true,
      });
    }
    const senderMatch = /\bfrom\s+(?:sender\s+)?["']?([a-zA-Z0-9._%+-]+@?[a-zA-Z0-9.-]+)["']?/i.exec(
      text
    );
    if (
      senderMatch &&
      !/^(?:gmail|drive|sheets|calendar|the|an|a|my|me)$/i.test(senderMatch[1])
    ) {
      clauses.push({
        id: 'clause_sender',
        field: 'email_sender',
        operator: 'contains',
        value: senderMatch[1].slice(0, 120),
      });
    }
    if (/\battachment\b/i.test(lower)) {
      clauses.push({
        id: 'clause_att',
        field: /\binvoice\b/i.test(lower)
          ? 'email_has_invoice_attachment'
          : 'email_has_attachment',
        operator: 'is_true',
        value: true,
      });
    }
    if (/\bconflict\b|\boverlap\b/i.test(lower)) {
      clauses.push({
        id: 'clause_conflict',
        field: 'calendar_conflict_detected',
        operator: 'is_true',
        value: true,
      });
    }

    if (clauses.length > 0) {
      const writeSteps = findStepNumbers(
        updatedActions,
        (a) => ACTION_BY_ID[a.actionType]?.accessMode === 'write'
      );
      const asksApproval = /\brequire\s+(?:user\s+)?approval\b/i.test(lower);
      const asksPause = /\bpause\s+and\s+notify\b/i.test(lower);
      rules.push({
        id: 'rule_inferred_1',
        name: 'Prompt condition gate',
        enabled: true,
        combinator,
        clauses,
        thenOutcome: asksPause
          ? 'pause_and_notify'
          : asksApproval
            ? 'require_approval'
            : 'run_then_actions',
        ...(writeSteps && !asksPause ? { thenTargetSteps: writeSteps } : {}),
        elseOutcome: asksPause || asksApproval ? 'continue' : 'stop_workflow',
        stopOnFail: !(asksPause || asksApproval),
      });
    }
  }

  if (rules.length === 0) {
    return { conditionLogic: undefined, updatedActions };
  }

  return {
    conditionLogic: {
      mode: 'all_rules',
      stopWorkflowOnFailure: true,
      rules: rules.slice(0, 6),
    },
    updatedActions,
  };
}
