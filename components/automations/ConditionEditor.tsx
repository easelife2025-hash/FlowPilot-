'use client';

import * as React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  Plus,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { TouchCheckbox } from '@/components/ui/MotionPrimitives';
import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
import {
  CONDITION_FIELDS,
  CONDITION_FIELD_BY_ID,
  CONDITION_OPERATORS,
  ELSE_OUTCOME_OPTIONS,
  THEN_OUTCOME_OPTIONS,
  type ConditionClause,
  type ConditionalLogicSpec,
  type ConditionElseOutcome,
  type ConditionFieldId,
  type ConditionLogicalOperator,
  type ConditionOperator,
  type ConditionThenOutcome,
  type WorkflowConditionRule,
} from '@/lib/engine/condition-types';
import {
  defaultOperatorForField,
  formatRulePlainEnglish,
  isOperatorCompatibleWithField,
  validateConditionalLogic,
} from '@/lib/engine/condition-validator';
import {
  CONDITION_PRESETS,
  createPresetConditionRule,
  type ConditionPresetId,
} from '@/lib/engine/condition-parser';

interface ConditionEditorProps {
  value: ConditionalLogicSpec | undefined;
  actions: StructuredOrderedAction[];
  onChange: (
    nextLogic: ConditionalLogicSpec | undefined,
    updatedActions?: StructuredOrderedAction[]
  ) => void;
}

const SCOPE_LABELS: Record<
  'gmail' | 'invoice' | 'drive' | 'sheets' | 'calendar' | 'execution',
  string
> = {
  gmail: 'Gmail Email & Attachments',
  invoice: 'Extracted Invoice Fields',
  drive: 'Google Drive Files',
  sheets: 'Google Sheets Data',
  calendar: 'Google Calendar',
  execution: 'Execution & Extraction Health',
};

const SCOPE_ORDER: Array<keyof typeof SCOPE_LABELS> = [
  'gmail',
  'invoice',
  'execution',
  'drive',
  'sheets',
  'calendar',
];

function makeId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 8)}`;
}

function createBlankRule(): WorkflowConditionRule {
  return {
    id: makeId('rule'),
    name: 'Condition rule',
    enabled: true,
    combinator: 'AND',
    clauses: [
      {
        id: makeId('clause'),
        field: 'email_has_invoice_attachment',
        operator: 'is_true',
        value: true,
      },
    ],
    thenOutcome: 'run_then_actions',
    elseOutcome: 'stop_workflow',
    stopOnFail: true,
  };
}

export function ConditionEditor({
  value,
  actions,
  onChange,
}: ConditionEditorProps) {
  const rules = value?.rules ?? [];
  const validation = React.useMemo(
    () => validateConditionalLogic(value, actions),
    [value, actions]
  );

  const commitLogic = (
    nextRules: WorkflowConditionRule[],
    patch?: Partial<Pick<ConditionalLogicSpec, 'mode' | 'stopWorkflowOnFailure'>>,
    nextActions?: StructuredOrderedAction[]
  ) => {
    if (nextRules.length === 0) {
      onChange(undefined, nextActions);
      return;
    }
    onChange(
      {
        mode: patch?.mode ?? value?.mode ?? 'all_rules',
        stopWorkflowOnFailure:
          patch?.stopWorkflowOnFailure ?? value?.stopWorkflowOnFailure ?? true,
        rules: nextRules,
      },
      nextActions
    );
  };

  const handleAddBlankRule = () => {
    const newRule = createBlankRule();
    newRule.name = `Rule ${rules.length + 1}`;
    commitLogic([...rules, newRule].slice(0, 6));
  };

  const handleAddPreset = (presetId: ConditionPresetId) => {
    const presetRule = createPresetConditionRule(presetId, actions);
    const exists = rules.some((r) => r.id === presetRule.id);
    const ruleToInsert = exists
      ? { ...presetRule, id: makeId(presetRule.id) }
      : presetRule;
    commitLogic([...rules, ruleToInsert].slice(0, 6));
  };

  const handleUpdateRule = (
    ruleId: string,
    updater: (r: WorkflowConditionRule) => WorkflowConditionRule,
    nextActions?: StructuredOrderedAction[]
  ) => {
    commitLogic(
      rules.map((r) => (r.id === ruleId ? updater(r) : r)),
      undefined,
      nextActions
    );
  };

  const handleRemoveRule = (ruleId: string) => {
    const remaining = rules.filter((r) => r.id !== ruleId);
    const cleanedActions = actions.map((a) =>
      a.conditionRuleId === ruleId
        ? { ...a, branch: 'always' as const, conditionRuleId: undefined }
        : a
    );
    commitLogic(remaining, undefined, cleanedActions);
  };

  const handleToggleTargetStep = (
    rule: WorkflowConditionRule,
    which: 'then' | 'else',
    stepNumber: number
  ) => {
    const key = which === 'then' ? 'thenTargetSteps' : 'elseTargetSteps';
    const current = new Set(rule[key] ?? []);
    if (current.has(stepNumber)) {
      current.delete(stepNumber);
    } else {
      current.add(stepNumber);
    }
    const sorted = Array.from(current).sort((a, b) => a - b);

    // Sync branch role on orderedActions when ELSE branch execution is enabled
    let updatedActions: StructuredOrderedAction[] | undefined;
    if (rule.elseOutcome === 'run_else_actions') {
      const nextThenSet =
        which === 'then' ? current : new Set(rule.thenTargetSteps ?? []);
      const nextElseSet =
        which === 'else' ? current : new Set(rule.elseTargetSteps ?? []);
      updatedActions = actions.map((act) => {
        if (nextElseSet.has(act.stepNumber)) {
          return { ...act, branch: 'else', conditionRuleId: rule.id };
        }
        if (nextThenSet.has(act.stepNumber)) {
          return { ...act, branch: 'then', conditionRuleId: rule.id };
        }
        if (act.conditionRuleId === rule.id) {
          return { ...act, branch: 'always', conditionRuleId: undefined };
        }
        return act;
      });
    }

    handleUpdateRule(
      rule.id,
      (prev) => ({
        ...prev,
        [key]: sorted.length > 0 ? sorted : undefined,
      }),
      updatedActions
    );
  };

  return (
    <div className="space-y-4 rounded-xl border border-border bg-canvas/70 p-4">
      {/* Header & Quick Presets */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <GitBranch className="h-4 w-4 text-accent shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-0.5">
            <h4 className="text-[14px] font-semibold text-ink">
              IF / AND / OR / ELSE Conditional Logic
            </h4>
            <p className="text-[12px] text-ink-secondary leading-relaxed">
              Control when actions execute, add approval gates, skip duplicates, pause on unclear extraction, or stop safely when conditions fail.
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          leftIcon={<Plus className="h-3.5 w-3.5" />}
          disabled={rules.length >= 6}
          onClick={handleAddBlankRule}
          className="whitespace-nowrap shrink-0"
        >
          Add IF rule
        </Button>
      </div>

      {/* Preset Quick-Add Row */}
      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
          Quick-add common rules
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {CONDITION_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              disabled={rules.length >= 6}
              onClick={() => handleAddPreset(preset.id)}
              className="flex min-h-[44px] items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-left text-[12px] text-ink hover:border-accent/60 hover:bg-surface-subtle/60 transition-colors cursor-pointer touch-manipulation disabled:opacity-45 disabled:pointer-events-none"
            >
              <span className="font-medium leading-snug">{preset.title}</span>
              <Plus className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>

      {/* Multi-rule Mode & Fail-Closed Protection */}
      {rules.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-lg border border-border bg-surface p-3">
          {rules.length > 1 ? (
            <label className="block space-y-1">
              <span className="text-[12px] font-semibold text-ink-muted">
                When multiple IF rules exist
              </span>
              <select
                value={value?.mode ?? 'all_rules'}
                onChange={(e) =>
                  commitLogic(rules, {
                    mode: e.target.value as 'all_rules' | 'any_rule',
                  })
                }
                className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <option value="all_rules">
                  All enabled gate rules must pass (AND)
                </option>
                <option value="any_rule">
                  Any enabled gate rule can pass (OR)
                </option>
              </select>
            </label>
          ) : (
            <div className="flex items-center text-[12px] text-ink-secondary">
              Add a second IF rule anytime to combine multiple conditions across Gmail, Invoices, Drive, Sheets, or Calendar.
            </div>
          )}

          <label className="flex min-h-[44px] items-center gap-2 rounded-lg border border-border bg-canvas/60 px-3 py-2 text-[12px] font-medium text-ink cursor-pointer touch-manipulation select-none">
            <TouchCheckbox
              checked={value?.stopWorkflowOnFailure !== false}
              onChange={(checked) =>
                commitLogic(rules, { stopWorkflowOnFailure: checked })
              }
            />
            <span>Stop workflow safely when conditions fail</span>
          </label>
        </div>
      )}

      {/* Rule Cards */}
      {rules.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border-strong bg-surface/60 px-4 py-3 text-[12px] text-ink-muted">
          No IF/ELSE rules configured yet. Use a quick-add template above or click <strong className="text-ink">Add IF rule</strong> to enforce conditional branching, threshold approvals, duplicate skipping, or extraction fail-safes.
        </div>
      ) : (
        <div className="space-y-3">
          {rules.map((rule, ruleIndex) => {
            const plainSummary = formatRulePlainEnglish(rule, actions);
            const showElseSection =
              rule.thenOutcome === 'run_then_actions' ||
              rule.elseOutcome === 'run_else_actions';

            return (
              <div
                key={rule.id}
                className={cn(
                  'rounded-xl border bg-surface p-3.5 sm:p-4 space-y-3.5 transition-opacity',
                  rule.enabled ? 'border-border' : 'border-border/60 opacity-70'
                )}
              >
                {/* Rule Card Header */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                    <TouchCheckbox
                      checked={rule.enabled}
                      onChange={(checked) =>
                        handleUpdateRule(rule.id, (prev) => ({
                          ...prev,
                          enabled: checked,
                        }))
                      }
                    />
                    <span className="font-mono text-[11px] font-bold uppercase tabular-nums text-accent shrink-0">
                      Rule {ruleIndex + 1}
                    </span>
                    <input
                      type="text"
                      value={rule.name ?? ''}
                      onChange={(e) =>
                        handleUpdateRule(rule.id, (prev) => ({
                          ...prev,
                          name: e.target.value.slice(0, 100),
                        }))
                      }
                      placeholder="Short rule title (optional)"
                      aria-label={`Rule ${ruleIndex + 1} name`}
                      className="flex-1 min-w-0 min-h-[38px] rounded-md border border-border bg-canvas px-2.5 text-[13px] font-medium text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    />
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {rule.clauses.length > 1 && (
                      <select
                        value={rule.combinator}
                        onChange={(e) =>
                          handleUpdateRule(rule.id, (prev) => ({
                            ...prev,
                            combinator: e.target.value as ConditionLogicalOperator,
                          }))
                        }
                        aria-label="Combine clauses with AND or OR"
                        className="min-h-[38px] rounded-md border border-border-strong bg-canvas px-2.5 text-[12px] font-semibold text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <option value="AND">Match ALL (AND)</option>
                        <option value="OR">Match ANY (OR)</option>
                      </select>
                    )}

                    <button
                      type="button"
                      onClick={() => handleRemoveRule(rule.id)}
                      aria-label={`Delete rule ${ruleIndex + 1}`}
                      className="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-lg text-ink-muted hover:text-danger transition-colors cursor-pointer touch-manipulation"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {/* Clauses List (IF / AND / OR) */}
                <div className="space-y-2">
                  {rule.clauses.map((clause, clauseIndex) => {
                    const fieldMeta = CONDITION_FIELD_BY_ID[clause.field];
                    const compatibleOps = CONDITION_OPERATORS.filter((op) =>
                      isOperatorCompatibleWithField(clause.field, op.id)
                    );

                    const updateClause = (patch: Partial<ConditionClause>) => {
                      handleUpdateRule(rule.id, (prev) => ({
                        ...prev,
                        clauses: prev.clauses.map((c) =>
                          c.id === clause.id ? { ...c, ...patch } : c
                        ),
                      }));
                    };

                    return (
                      <div
                        key={clause.id}
                        className="flex flex-col lg:flex-row lg:items-center gap-2 rounded-lg border border-border bg-canvas/70 p-2.5"
                      >
                        <span className="font-mono text-[11px] font-bold uppercase text-accent w-10 shrink-0">
                          {clauseIndex === 0 ? 'IF' : rule.combinator}
                        </span>

                        {/* Field Select */}
                        <select
                          value={clause.field}
                          onChange={(e) => {
                            const nextField = e.target.value as ConditionFieldId;
                            const nextMeta = CONDITION_FIELD_BY_ID[nextField];
                            const nextOp = defaultOperatorForField(nextField);
                            updateClause({
                              field: nextField,
                              operator: nextOp,
                              value:
                                nextMeta.valueType === 'boolean'
                                  ? true
                                  : nextMeta.valueType === 'number'
                                    ? 50000
                                    : '',
                              currencySymbol:
                                nextField === 'invoice_amount' ? '₹' : undefined,
                            });
                          }}
                          aria-label="Condition field"
                          className="flex-1 min-h-[44px] rounded-lg border border-border-strong bg-surface px-2.5 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {SCOPE_ORDER.map((scope) => {
                            const groupFields = CONDITION_FIELDS.filter(
                              (f) => f.serviceScope === scope
                            );
                            if (groupFields.length === 0) return null;
                            return (
                              <optgroup key={scope} label={SCOPE_LABELS[scope]}>
                                {groupFields.map((f) => (
                                  <option key={f.id} value={f.id}>
                                    {f.label}
                                  </option>
                                ))}
                              </optgroup>
                            );
                          })}
                        </select>

                        {/* Operator Select */}
                        <select
                          value={clause.operator}
                          onChange={(e) => {
                            const nextOp = e.target.value as ConditionOperator;
                            updateClause({
                              operator: nextOp,
                              ...(fieldMeta?.valueType === 'boolean'
                                ? { value: nextOp !== 'is_false' }
                                : {}),
                            });
                          }}
                          aria-label="Condition operator"
                          className="lg:w-48 min-h-[44px] rounded-lg border border-border-strong bg-surface px-2.5 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {compatibleOps.map((op) => (
                            <option key={op.id} value={op.id}>
                              {op.label}
                            </option>
                          ))}
                        </select>

                        {/* Value Input */}
                        {fieldMeta?.valueType === 'number' && (
                          <div className="flex items-center gap-1.5 lg:w-44 shrink-0">
                            {clause.field === 'invoice_amount' && (
                              <select
                                value={clause.currencySymbol || '₹'}
                                onChange={(e) =>
                                  updateClause({ currencySymbol: e.target.value })
                                }
                                aria-label="Currency symbol"
                                className="min-h-[44px] w-16 rounded-lg border border-border-strong bg-surface px-2 text-[13px] font-semibold text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                              >
                                <option value="₹">₹</option>
                                <option value="$">$</option>
                                <option value="€">€</option>
                                <option value="£">£</option>
                              </select>
                            )}
                            <input
                              type="number"
                              min={0}
                              step="any"
                              value={
                                typeof clause.value === 'number'
                                  ? clause.value
                                  : clause.value !== undefined
                                    ? String(clause.value)
                                    : ''
                              }
                              onChange={(e) => {
                                const raw = e.target.value.trim();
                                const parsed = Number.parseFloat(raw);
                                updateClause({
                                  value:
                                    raw === '' || !Number.isFinite(parsed)
                                      ? undefined
                                      : parsed,
                                });
                              }}
                              placeholder={fieldMeta.placeholder || '50000'}
                              aria-label="Numeric threshold value"
                              className="flex-1 min-w-0 min-h-[44px] rounded-lg border border-border-strong bg-surface px-2.5 text-[13px] tabular-nums text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                            />
                          </div>
                        )}

                        {fieldMeta?.valueType === 'string' && (
                          <input
                            type="text"
                            value={
                              typeof clause.value === 'string'
                                ? clause.value
                                : ''
                            }
                            onChange={(e) =>
                              updateClause({
                                value: e.target.value.slice(0, 160),
                              })
                            }
                            placeholder={fieldMeta.placeholder || 'Enter value...'}
                            aria-label="Condition comparison text"
                            className="lg:w-48 min-h-[44px] rounded-lg border border-border-strong bg-surface px-2.5 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          />
                        )}

                        <button
                          type="button"
                          disabled={rule.clauses.length <= 1}
                          onClick={() =>
                            handleUpdateRule(rule.id, (prev) => ({
                              ...prev,
                              clauses: prev.clauses.filter(
                                (c) => c.id !== clause.id
                              ),
                            }))
                          }
                          aria-label="Remove condition clause"
                          className="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-lg text-ink-muted hover:text-danger disabled:opacity-25 disabled:pointer-events-none cursor-pointer touch-manipulation shrink-0"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    );
                  })}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      leftIcon={<Plus className="h-3.5 w-3.5" />}
                      disabled={rule.clauses.length >= 8}
                      onClick={() =>
                        handleUpdateRule(rule.id, (prev) => ({
                          ...prev,
                          clauses: [
                            ...prev.clauses,
                            {
                              id: makeId('clause'),
                              field: 'email_sender',
                              operator: 'contains',
                              value: '',
                            },
                          ],
                        }))
                      }
                    >
                      Add {rule.combinator} clause
                    </Button>
                  </div>
                </div>

                {/* THEN & ELSE Branches */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                  {/* THEN Branch */}
                  <div className="rounded-lg border border-border bg-canvas/50 p-3 space-y-2.5">
                    <label className="block space-y-1">
                      <span className="text-[11px] font-mono font-bold uppercase text-sage">
                        THEN (if condition matches)
                      </span>
                      <select
                        value={rule.thenOutcome}
                        onChange={(e) => {
                          const nextThen = e.target.value as ConditionThenOutcome;
                          handleUpdateRule(rule.id, (prev) => ({
                            ...prev,
                            thenOutcome: nextThen,
                            stopOnFail:
                              nextThen === 'run_then_actions'
                                ? prev.elseOutcome === 'stop_workflow'
                                : false,
                          }));
                        }}
                        className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-2.5 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {THEN_OUTCOME_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    {(rule.thenOutcome === 'run_then_actions' ||
                      rule.thenOutcome === 'skip_action' ||
                      rule.thenOutcome === 'require_approval') &&
                      actions.length > 0 && (
                        <div className="space-y-1">
                          <span className="block text-[11px] font-semibold text-ink-muted">
                            {rule.thenOutcome === 'skip_action'
                              ? 'Steps to skip (or leave unchecked for Sheets/write steps):'
                              : rule.thenOutcome === 'require_approval'
                                ? 'Steps gated by approval (optional):'
                                : 'THEN steps (optional):'}
                          </span>
                          <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                            {actions.map((act) => {
                              const checked =
                                rule.thenTargetSteps?.includes(act.stepNumber) ??
                                false;
                              return (
                                <label
                                  key={act.stepNumber}
                                  className="flex items-center gap-2 text-[12px] text-ink cursor-pointer"
                                >
                                  <TouchCheckbox
                                    checked={checked}
                                    onChange={() =>
                                      handleToggleTargetStep(
                                        rule,
                                        'then',
                                        act.stepNumber
                                      )
                                    }
                                  />
                                  <span className="truncate">
                                    Step {act.stepNumber}: {act.label}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      )}

                    {rule.thenOutcome === 'pause_and_notify' && (
                      <label className="block space-y-1">
                        <span className="text-[11px] font-semibold text-ink-muted">
                          Pause notification message
                        </span>
                        <input
                          type="text"
                          value={rule.notifyMessage ?? ''}
                          onChange={(e) =>
                            handleUpdateRule(rule.id, (prev) => ({
                              ...prev,
                              notifyMessage: e.target.value.slice(0, 240),
                            }))
                          }
                          placeholder="e.g. Workflow paused because extraction failed."
                          className="w-full min-h-[40px] rounded-lg border border-border-strong bg-surface px-2.5 text-[12px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        />
                      </label>
                    )}
                  </div>

                  {/* ELSE Branch */}
                  <div className="rounded-lg border border-border bg-canvas/50 p-3 space-y-2.5">
                    {showElseSection ? (
                      <>
                        <label className="block space-y-1">
                          <span className="text-[11px] font-mono font-bold uppercase text-ink-muted">
                            ELSE (if condition fails)
                          </span>
                          <select
                            value={rule.elseOutcome}
                            onChange={(e) => {
                              const nextElse = e.target
                                .value as ConditionElseOutcome;
                              handleUpdateRule(rule.id, (prev) => ({
                                ...prev,
                                elseOutcome: nextElse,
                                stopOnFail:
                                  nextElse === 'stop_workflow'
                                    ? true
                                    : nextElse === 'run_else_actions'
                                      ? false
                                      : prev.stopOnFail,
                              }));
                            }}
                            className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-2.5 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            {ELSE_OUTCOME_OPTIONS.map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </label>

                        {rule.elseOutcome === 'run_else_actions' &&
                          actions.length > 0 && (
                            <div className="space-y-1">
                              <span className="block text-[11px] font-semibold text-ink-muted">
                                Select action steps for the ELSE branch:
                              </span>
                              <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                                {actions.map((act) => {
                                  const checked =
                                    (rule.elseTargetSteps?.includes(
                                      act.stepNumber
                                    ) ??
                                      false) ||
                                    (act.branch === 'else' &&
                                      (!act.conditionRuleId ||
                                        act.conditionRuleId === rule.id));
                                  return (
                                    <label
                                      key={act.stepNumber}
                                      className="flex items-center gap-2 text-[12px] text-ink cursor-pointer"
                                    >
                                      <TouchCheckbox
                                        checked={checked}
                                        onChange={() =>
                                          handleToggleTargetStep(
                                            rule,
                                            'else',
                                            act.stepNumber
                                          )
                                        }
                                      />
                                      <span className="truncate">
                                        Step {act.stepNumber}: {act.label}
                                      </span>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                        <label className="flex min-h-[38px] items-center gap-2 text-[12px] text-ink cursor-pointer">
                          <TouchCheckbox
                            checked={rule.stopOnFail}
                            onChange={(checked) =>
                              handleUpdateRule(rule.id, (prev) => ({
                                ...prev,
                                stopOnFail: checked,
                                elseOutcome: checked
                                  ? 'stop_workflow'
                                  : prev.elseOutcome === 'stop_workflow'
                                    ? 'skip_action'
                                    : prev.elseOutcome,
                              }))
                            }
                          />
                          <span>Stop workflow safely if condition fails</span>
                        </label>
                      </>
                    ) : (
                      <div className="flex h-full flex-col justify-between gap-2 text-[12px] text-ink-secondary">
                        <div>
                          <p className="text-[11px] font-mono font-bold uppercase text-ink-muted mb-1">
                            WHEN CONDITION IS NOT MET
                          </p>
                          <p>
                            Workflow continues evaluating remaining steps normally when this guard condition is false.
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Live Plain-English Rule Preview */}
                <div className="rounded-lg border border-border bg-canvas px-3 py-2 text-[12px] text-ink">
                  <span className="font-semibold text-ink-muted mr-1.5">
                    Summary:
                  </span>
                  <span>{plainSummary}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Validation Status Bar */}
      {rules.length > 0 && (
        <div
          className={cn(
            'rounded-lg border px-3 py-2.5 text-[12px]',
            validation.valid
              ? 'border-sage/35 bg-sage/10 text-ink'
              : 'border-danger/45 bg-danger/10 text-ink'
          )}
        >
          {validation.valid ? (
            <div className="flex items-center gap-2">
              <CheckCircle2
                className="h-4 w-4 text-sage shrink-0"
                aria-hidden="true"
              />
              <span>
                All conditional rules validated cleanly — failed conditions cannot fall through into unsafe write actions.
              </span>
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 font-semibold text-danger">
                <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Fix these condition issues before activating:</span>
              </div>
              <ul className="space-y-1 pl-6 list-disc text-ink">
                {validation.issues.map((iss) => (
                  <li key={iss.id}>{iss.message}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
