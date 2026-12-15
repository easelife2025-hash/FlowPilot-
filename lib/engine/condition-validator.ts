import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
import { ACTION_BY_ID } from '@/lib/automations/workflow-catalogue';
import {
  CONDITION_FIELD_BY_ID,
  type ConditionClause,
  type ConditionElseOutcome,
  type ConditionFieldId,
  type ConditionalLogicSpec,
  type ConditionOperator,
  type ConditionThenOutcome,
  type WorkflowConditionRule,
} from './condition-types';

export interface ConditionValidationIssue {
  id: string;
  ruleId?: string;
  message: string;
}

export interface ConditionValidationResult {
  valid: boolean;
  issues: ConditionValidationIssue[];
}

const VALID_FIELD_IDS = new Set<string>(Object.keys(CONDITION_FIELD_BY_ID));

const VALID_THEN_OUTCOMES = new Set<ConditionThenOutcome>([
  'run_then_actions',
  'require_approval',
  'skip_action',
  'pause_and_notify',
  'stop_workflow',
]);

const VALID_ELSE_OUTCOMES = new Set<ConditionElseOutcome>([
  'stop_workflow',
  'run_else_actions',
  'skip_action',
  'continue',
]);

export function defaultOperatorForField(
  field: ConditionFieldId
): ConditionOperator {
  const meta = CONDITION_FIELD_BY_ID[field];
  if (!meta) return 'is_true';
  return meta.allowedOperators[0] ?? 'is_true';
}

export function isOperatorCompatibleWithField(
  field: ConditionFieldId,
  operator: ConditionOperator
): boolean {
  const meta = CONDITION_FIELD_BY_ID[field];
  if (!meta) return false;
  return meta.allowedOperators.includes(operator);
}

function sanitizeStepArray(
  steps: unknown,
  maxStepCount: number
): number[] | undefined {
  if (!Array.isArray(steps) || steps.length === 0) return undefined;
  const cleaned = Array.from(
    new Set(
      steps
        .map((n) => Number(n))
        .filter(
          (n) => Number.isInteger(n) && n >= 1 && n <= Math.max(1, maxStepCount)
        )
    )
  ).sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned.slice(0, 8) : undefined;
}

function normalizeClause(raw: unknown, idx: number): ConditionClause | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<ConditionClause>;
  const field: ConditionFieldId =
    typeof r.field === 'string' && VALID_FIELD_IDS.has(r.field)
      ? (r.field as ConditionFieldId)
      : 'email_has_invoice_attachment';
  const meta = CONDITION_FIELD_BY_ID[field];
  const operator: ConditionOperator =
    typeof r.operator === 'string' &&
    isOperatorCompatibleWithField(field, r.operator as ConditionOperator)
      ? (r.operator as ConditionOperator)
      : defaultOperatorForField(field);

  const id =
    typeof r.id === 'string' && r.id.trim().length > 0
      ? r.id.trim().slice(0, 64)
      : `clause_${idx + 1}`;

  if (meta.valueType === 'boolean') {
    const boolVal = operator === 'is_false' ? false : true;
    return { id, field, operator, value: boolVal };
  }

  if (meta.valueType === 'number') {
    const numVal =
      typeof r.value === 'number' && Number.isFinite(r.value)
        ? r.value
        : typeof r.value === 'string' && r.value.trim() !== ''
          ? Number.parseFloat(r.value.trim())
          : undefined;
    return {
      id,
      field,
      operator,
      ...(typeof numVal === 'number' && Number.isFinite(numVal)
        ? { value: numVal }
        : {}),
      ...(typeof r.currencySymbol === 'string' && r.currencySymbol.trim()
        ? { currencySymbol: r.currencySymbol.trim().slice(0, 8) }
        : {}),
    };
  }

  const strVal =
    typeof r.value === 'string'
      ? r.value.trim().slice(0, 160)
      : r.value !== undefined && r.value !== null
        ? String(r.value).trim().slice(0, 160)
        : '';

  return {
    id,
    field,
    operator,
    value: strVal,
  };
}

export function normalizeConditionalLogic(
  logic: ConditionalLogicSpec | undefined,
  maxStepCount = 8
): ConditionalLogicSpec | undefined {
  if (!logic || typeof logic !== 'object' || !Array.isArray(logic.rules)) {
    return undefined;
  }

  const normalizedRules: WorkflowConditionRule[] = [];
  for (let i = 0; i < Math.min(logic.rules.length, 6); i += 1) {
    const rawRule = logic.rules[i];
    if (!rawRule || typeof rawRule !== 'object') continue;

    const clauses: ConditionClause[] = [];
    const rawClauses = Array.isArray(rawRule.clauses) ? rawRule.clauses : [];
    for (let j = 0; j < Math.min(rawClauses.length, 8); j += 1) {
      const nc = normalizeClause(rawClauses[j], j);
      if (nc) clauses.push(nc);
    }
    if (clauses.length === 0) continue;

    const thenOutcome: ConditionThenOutcome = VALID_THEN_OUTCOMES.has(
      rawRule.thenOutcome
    )
      ? rawRule.thenOutcome
      : 'run_then_actions';
    const elseOutcome: ConditionElseOutcome = VALID_ELSE_OUTCOMES.has(
      rawRule.elseOutcome
    )
      ? rawRule.elseOutcome
      : thenOutcome === 'run_then_actions'
        ? 'stop_workflow'
        : 'continue';

    const thenTargetSteps = sanitizeStepArray(rawRule.thenTargetSteps, maxStepCount);
    const elseTargetSteps = sanitizeStepArray(rawRule.elseTargetSteps, maxStepCount);

    const ruleName =
      typeof rawRule.name === 'string' && rawRule.name.trim().length > 0
        ? rawRule.name.trim().slice(0, 100)
        : undefined;
    const notifyMessage =
      typeof rawRule.notifyMessage === 'string' &&
      rawRule.notifyMessage.trim().length > 0
        ? rawRule.notifyMessage.trim().slice(0, 240)
        : undefined;

    normalizedRules.push({
      id:
        typeof rawRule.id === 'string' && rawRule.id.trim().length > 0
          ? rawRule.id.trim().slice(0, 64)
          : `rule_${i + 1}`,
      ...(ruleName ? { name: ruleName } : {}),
      enabled: rawRule.enabled !== false,
      combinator: rawRule.combinator === 'OR' ? 'OR' : 'AND',
      clauses,
      thenOutcome,
      ...(thenTargetSteps ? { thenTargetSteps } : {}),
      elseOutcome,
      ...(elseTargetSteps ? { elseTargetSteps } : {}),
      stopOnFail:
        typeof rawRule.stopOnFail === 'boolean'
          ? rawRule.stopOnFail
          : elseOutcome === 'stop_workflow',
      ...(notifyMessage ? { notifyMessage } : {}),
    });
  }

  if (normalizedRules.length === 0) {
    return undefined;
  }

  return {
    mode: logic.mode === 'any_rule' ? 'any_rule' : 'all_rules',
    stopWorkflowOnFailure: logic.stopWorkflowOnFailure !== false,
    rules: normalizedRules,
  };
}

function formatNumberWithCurrency(
  value: number,
  currencySymbol?: string
): string {
  const formatted = currencySymbol === '₹'
    ? value.toLocaleString('en-IN')
    : value.toLocaleString('en-US');
  return currencySymbol ? `${currencySymbol}${formatted}` : formatted;
}

function formatClausePlainEnglish(clause: ConditionClause): string {
  const meta = CONDITION_FIELD_BY_ID[clause.field];
  if (!meta) return 'Condition matches';

  if (meta.valueType === 'boolean') {
    if (clause.operator === 'is_false') {
      if (clause.field === 'email_has_invoice_attachment') {
        return 'Email does NOT contain an invoice attachment';
      }
      if (clause.field === 'extraction_failed') {
        return 'Extraction succeeds';
      }
      return `${meta.shortLabel} is false`;
    }
    return meta.shortLabel;
  }

  if (meta.valueType === 'number') {
    const num =
      typeof clause.value === 'number' && Number.isFinite(clause.value)
        ? clause.value
        : 0;
    const formattedVal = formatNumberWithCurrency(num, clause.currencySymbol);
    switch (clause.operator) {
      case 'greater_than':
        return `${meta.shortLabel} is above ${formattedVal}`;
      case 'greater_or_equal':
        return `${meta.shortLabel} is at least ${formattedVal}`;
      case 'less_than':
        return `${meta.shortLabel} is below ${formattedVal}`;
      case 'less_or_equal':
        return `${meta.shortLabel} is at most ${formattedVal}`;
      case 'equals':
        return `${meta.shortLabel} equals ${formattedVal}`;
      case 'not_equals':
        return `${meta.shortLabel} does not equal ${formattedVal}`;
      default:
        return `${meta.shortLabel} ${formattedVal}`;
    }
  }

  const textVal =
    typeof clause.value === 'string' && clause.value.trim()
      ? `"${clause.value.trim()}"`
      : '(not specified)';
  switch (clause.operator) {
    case 'contains':
      return `${meta.shortLabel} contains ${textVal}`;
    case 'not_contains':
      return `${meta.shortLabel} does not contain ${textVal}`;
    case 'equals':
      return `${meta.shortLabel} equals ${textVal}`;
    case 'not_equals':
      return `${meta.shortLabel} does not equal ${textVal}`;
    default:
      return `${meta.shortLabel} ${textVal}`;
  }
}

function formatStepTargetPhrase(
  targetSteps: number[] | undefined,
  actions: StructuredOrderedAction[],
  fallbackVerb: string
): string {
  if (!targetSteps || targetSteps.length === 0) {
    return fallbackVerb;
  }
  const labels = targetSteps.map((num) => {
    const found = actions.find((a) => a.stepNumber === num);
    return found ? `Step ${num} (${found.label})` : `Step ${num}`;
  });
  return labels.join(', ');
}

export function formatRulePlainEnglish(
  rule: WorkflowConditionRule,
  actions: StructuredOrderedAction[]
): string {
  const clauseStr = rule.clauses
    .map((c) => formatClausePlainEnglish(c))
    .join(` ${rule.combinator} `);

  let thenStr: string;
  switch (rule.thenOutcome) {
    case 'require_approval':
      thenStr = rule.thenTargetSteps?.length
        ? `require user approval for ${formatStepTargetPhrase(
            rule.thenTargetSteps,
            actions,
            'matching actions'
          )}`
        : 'require user approval';
      break;
    case 'skip_action':
      thenStr = rule.thenTargetSteps?.length
        ? `skip ${formatStepTargetPhrase(
            rule.thenTargetSteps,
            actions,
            'targeted action(s)'
          )}`
        : 'skip targeted write step(s)';
      break;
    case 'pause_and_notify':
      thenStr = 'pause workflow and notify user';
      break;
    case 'stop_workflow':
      thenStr = 'stop workflow safely';
      break;
    case 'run_then_actions':
    default:
      thenStr = rule.thenTargetSteps?.length
        ? `run ${formatStepTargetPhrase(
            rule.thenTargetSteps,
            actions,
            'workflow actions'
          )}`
        : 'run matching actions';
      break;
  }

  let elseStr = '';
  if (rule.thenOutcome === 'run_then_actions') {
    if (rule.elseOutcome === 'run_else_actions') {
      const elseSteps =
        rule.elseTargetSteps && rule.elseTargetSteps.length > 0
          ? rule.elseTargetSteps
          : actions
              .filter(
                (a) =>
                  a.branch === 'else' &&
                  (!a.conditionRuleId || a.conditionRuleId === rule.id)
              )
              .map((a) => a.stepNumber);
      elseStr = `; ELSE run ${formatStepTargetPhrase(
        elseSteps,
        actions,
        'fallback action(s)'
      )}`;
    } else if (rule.elseOutcome === 'stop_workflow' || rule.stopOnFail) {
      elseStr = '; ELSE stop workflow safely';
    } else if (rule.elseOutcome === 'skip_action') {
      elseStr = '; ELSE skip conditional step(s)';
    }
  }

  return `IF ${clauseStr} → ${thenStr}${elseStr}.`;
}

export function buildConditionSummaryList(
  logic: ConditionalLogicSpec | undefined,
  actions: StructuredOrderedAction[]
): string[] {
  if (!logic || !Array.isArray(logic.rules) || logic.rules.length === 0) {
    return [];
  }
  const enabledRules = logic.rules.filter((r) => r.enabled);
  const targetRules = enabledRules.length > 0 ? enabledRules : logic.rules;
  return targetRules
    .slice(0, 8)
    .map((rule) => formatRulePlainEnglish(rule, actions).slice(0, 240));
}

export function validateConditionalLogic(
  logic: ConditionalLogicSpec | undefined,
  actions: StructuredOrderedAction[]
): ConditionValidationResult {
  if (!logic || !Array.isArray(logic.rules) || logic.rules.length === 0) {
    return { valid: true, issues: [] };
  }

  const issues: ConditionValidationIssue[] = [];
  const validStepNums = new Set(actions.map((a) => a.stepNumber));
  const hasWriteAction = actions.some(
    (a) => ACTION_BY_ID[a.actionType]?.accessMode === 'write'
  );

  for (let i = 0; i < logic.rules.length; i += 1) {
    const rule = logic.rules[i];
    const ruleLabel = rule.name?.trim() || `Rule ${i + 1}`;

    if (!Array.isArray(rule.clauses) || rule.clauses.length === 0) {
      issues.push({
        id: `empty_clauses_${rule.id}`,
        ruleId: rule.id,
        message: `${ruleLabel}: Add at least one IF clause.`,
      });
      continue;
    }

    for (const clause of rule.clauses) {
      const fieldMeta = CONDITION_FIELD_BY_ID[clause.field];
      if (!fieldMeta) {
        issues.push({
          id: `unknown_field_${rule.id}_${clause.id}`,
          ruleId: rule.id,
          message: `${ruleLabel}: Unknown condition field "${clause.field}".`,
        });
        continue;
      }

      if (!isOperatorCompatibleWithField(clause.field, clause.operator)) {
        issues.push({
          id: `incompatible_operator_${rule.id}_${clause.id}`,
          ruleId: rule.id,
          message: `${ruleLabel}: Operator "${clause.operator}" is incompatible with "${fieldMeta.label}".`,
        });
      }

      if (fieldMeta.valueType === 'number') {
        const num =
          typeof clause.value === 'number'
            ? clause.value
            : typeof clause.value === 'string' && clause.value.trim() !== ''
              ? Number.parseFloat(clause.value.trim())
              : Number.NaN;
        if (!Number.isFinite(num) || num < 0) {
          issues.push({
            id: `invalid_number_${rule.id}_${clause.id}`,
            ruleId: rule.id,
            message: `${ruleLabel}: Enter a valid non-negative number for "${fieldMeta.shortLabel}".`,
          });
        }
      }

      if (fieldMeta.valueType === 'string') {
        const str =
          typeof clause.value === 'string' ? clause.value.trim() : '';
        if (str.length === 0) {
          issues.push({
            id: `missing_text_${rule.id}_${clause.id}`,
            ruleId: rule.id,
            message: `${ruleLabel}: Enter comparison text for "${fieldMeta.shortLabel}".`,
          });
        }
      }
    }

    if (!rule.enabled) continue;

    // Validate target step references exist
    if (rule.thenTargetSteps) {
      for (const sn of rule.thenTargetSteps) {
        if (!validStepNums.has(sn)) {
          issues.push({
            id: `missing_then_step_${rule.id}_${sn}`,
            ruleId: rule.id,
            message: `${ruleLabel}: THEN target Step ${sn} does not exist in workflow actions.`,
          });
        }
      }
    }
    if (rule.elseTargetSteps) {
      for (const sn of rule.elseTargetSteps) {
        if (!validStepNums.has(sn)) {
          issues.push({
            id: `missing_else_step_${rule.id}_${sn}`,
            ruleId: rule.id,
            message: `${ruleLabel}: ELSE target Step ${sn} does not exist in workflow actions.`,
          });
        }
      }
    }

    // Check ELSE branch completeness when run_else_actions is chosen
    if (rule.elseOutcome === 'run_else_actions') {
      const explicitElseSteps = rule.elseTargetSteps ?? [];
      const actionTaggedElse = actions.filter(
        (a) =>
          a.branch === 'else' &&
          (!a.conditionRuleId || a.conditionRuleId === rule.id)
      );
      if (explicitElseSteps.length === 0 && actionTaggedElse.length === 0) {
        issues.push({
          id: `empty_else_branch_${rule.id}`,
          ruleId: rule.id,
          message: `${ruleLabel}: Select at least one action step for the ELSE branch or choose "Stop workflow safely".`,
        });
      }
    }

    // Fail-closed safety gate: never allow a gate condition failure to silently fall through into unguarded write actions
    if (
      rule.thenOutcome === 'run_then_actions' &&
      hasWriteAction &&
      !rule.stopOnFail &&
      !logic.stopWorkflowOnFailure &&
      rule.elseOutcome !== 'stop_workflow' &&
      rule.elseOutcome !== 'run_else_actions'
    ) {
      const hasTargetedThenSteps =
        Boolean(rule.thenTargetSteps && rule.thenTargetSteps.length > 0) ||
        actions.some(
          (a) =>
            (a.branch === 'then' || a.branch === 'else') &&
            (!a.conditionRuleId || a.conditionRuleId === rule.id)
        );

      if (rule.elseOutcome === 'continue' || !hasTargetedThenSteps) {
        issues.push({
          id: `unguarded_write_fallthrough_${rule.id}`,
          ruleId: rule.id,
          message: `${ruleLabel}: Enable "Stop workflow safely when conditions fail" (or configure an ELSE branch / targeted THEN step) so failed conditions cannot continue into write actions.`,
        });
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}
