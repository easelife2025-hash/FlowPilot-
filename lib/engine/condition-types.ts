export type ActionBranchRole = 'always' | 'then' | 'else';

export type ConditionLogicalOperator = 'AND' | 'OR';

export type ConditionFieldId =
  | 'email_has_invoice_attachment'
  | 'email_has_attachment'
  | 'email_attachment_type'
  | 'email_sender'
  | 'email_subject'
  | 'email_keywords'
  | 'email_is_important'
  | 'email_is_unread'
  | 'invoice_amount'
  | 'invoice_already_exists'
  | 'invoice_vendor'
  | 'invoice_currency'
  | 'invoice_is_unclear'
  | 'extraction_failed'
  | 'drive_duplicate_detected'
  | 'drive_uncertain_classification'
  | 'sheets_structure_changed'
  | 'calendar_conflict_detected';

export type ConditionOperator =
  | 'is_true'
  | 'is_false'
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'greater_than'
  | 'greater_or_equal'
  | 'less_than'
  | 'less_or_equal';

export type ConditionThenOutcome =
  | 'run_then_actions'
  | 'require_approval'
  | 'skip_action'
  | 'pause_and_notify'
  | 'stop_workflow';

export type ConditionElseOutcome =
  | 'stop_workflow'
  | 'run_else_actions'
  | 'skip_action'
  | 'continue';

export type ConditionValueType = 'boolean' | 'number' | 'string';

export type ConditionScope =
  | 'gmail'
  | 'invoice'
  | 'execution'
  | 'drive'
  | 'sheets'
  | 'calendar';

export interface ConditionFieldMeta {
  id: ConditionFieldId;
  label: string;
  shortLabel: string;
  serviceScope: ConditionScope;
  valueType: ConditionValueType;
  allowedOperators: ConditionOperator[];
  placeholder?: string;
}

export interface ConditionOperatorMeta {
  id: ConditionOperator;
  label: string;
  shortLabel: string;
  valueTypes: ConditionValueType[];
}

export interface ConditionClause {
  id: string;
  field: ConditionFieldId;
  operator: ConditionOperator;
  value?: string | number | boolean;
  currencySymbol?: string;
}

export interface WorkflowConditionRule {
  id: string;
  name?: string;
  enabled: boolean;
  combinator: ConditionLogicalOperator;
  clauses: ConditionClause[];
  thenOutcome: ConditionThenOutcome;
  thenTargetSteps?: number[];
  elseOutcome: ConditionElseOutcome;
  elseTargetSteps?: number[];
  stopOnFail: boolean;
  notifyMessage?: string;
}

export interface ConditionalLogicSpec {
  mode: 'all_rules' | 'any_rule';
  stopWorkflowOnFailure: boolean;
  rules: WorkflowConditionRule[];
}

export type ConditionalBranchOutcome =
  | 'executed'
  | 'else'
  | 'skipped'
  | 'stopped'
  | 'approval_required'
  | 'paused_and_notified';

export const CONDITION_FIELDS: ConditionFieldMeta[] = [
  {
    id: 'email_has_invoice_attachment',
    label: 'Email contains an invoice attachment',
    shortLabel: 'Email contains an invoice attachment',
    serviceScope: 'gmail',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'email_has_attachment',
    label: 'Email has any attachment',
    shortLabel: 'Email has an attachment',
    serviceScope: 'gmail',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'email_attachment_type',
    label: 'Attachment file type (e.g. pdf, csv, xlsx)',
    shortLabel: 'Attachment file type',
    serviceScope: 'gmail',
    valueType: 'string',
    allowedOperators: ['equals', 'not_equals', 'contains', 'not_contains'],
    placeholder: 'pdf',
  },
  {
    id: 'email_sender',
    label: 'Email sender address or domain',
    shortLabel: 'Email sender',
    serviceScope: 'gmail',
    valueType: 'string',
    allowedOperators: ['contains', 'not_contains', 'equals', 'not_equals'],
    placeholder: 'billing@vendor.com',
  },
  {
    id: 'email_subject',
    label: 'Email subject',
    shortLabel: 'Email subject',
    serviceScope: 'gmail',
    valueType: 'string',
    allowedOperators: ['contains', 'not_contains', 'equals', 'not_equals'],
    placeholder: 'Invoice',
  },
  {
    id: 'email_keywords',
    label: 'Email body or snippet keywords',
    shortLabel: 'Email keywords',
    serviceScope: 'gmail',
    valueType: 'string',
    allowedOperators: ['contains', 'not_contains'],
    placeholder: 'payment due',
  },
  {
    id: 'email_is_important',
    label: 'Email is marked Important / Priority',
    shortLabel: 'Email is important',
    serviceScope: 'gmail',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'email_is_unread',
    label: 'Email is unread',
    shortLabel: 'Email is unread',
    serviceScope: 'gmail',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'invoice_amount',
    label: 'Invoice amount',
    shortLabel: 'Invoice amount',
    serviceScope: 'invoice',
    valueType: 'number',
    allowedOperators: [
      'greater_than',
      'greater_or_equal',
      'less_than',
      'less_or_equal',
      'equals',
      'not_equals',
    ],
    placeholder: '50000',
  },
  {
    id: 'invoice_already_exists',
    label: 'Invoice already exists (duplicate detected)',
    shortLabel: 'Invoice already exists',
    serviceScope: 'invoice',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'invoice_vendor',
    label: 'Invoice vendor name',
    shortLabel: 'Invoice vendor',
    serviceScope: 'invoice',
    valueType: 'string',
    allowedOperators: ['contains', 'not_contains', 'equals', 'not_equals'],
    placeholder: 'Acme Corp',
  },
  {
    id: 'invoice_currency',
    label: 'Invoice currency code (e.g. INR, USD)',
    shortLabel: 'Invoice currency',
    serviceScope: 'invoice',
    valueType: 'string',
    allowedOperators: ['equals', 'not_equals', 'contains'],
    placeholder: 'INR',
  },
  {
    id: 'invoice_is_unclear',
    label: 'Extracted invoice fields are incomplete or unclear',
    shortLabel: 'Invoice details are unclear',
    serviceScope: 'invoice',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'extraction_failed',
    label: 'Field or PDF extraction fails',
    shortLabel: 'Extraction fails',
    serviceScope: 'execution',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'drive_duplicate_detected',
    label: 'Duplicate Drive file is detected',
    shortLabel: 'Duplicate Drive file detected',
    serviceScope: 'drive',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'drive_uncertain_classification',
    label: 'Drive document classification confidence is low',
    shortLabel: 'Document classification is uncertain',
    serviceScope: 'drive',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'sheets_structure_changed',
    label: 'Spreadsheet column structure changed',
    shortLabel: 'Spreadsheet structure changed',
    serviceScope: 'sheets',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
  {
    id: 'calendar_conflict_detected',
    label: 'Calendar scheduling conflict detected',
    shortLabel: 'Calendar conflict detected',
    serviceScope: 'calendar',
    valueType: 'boolean',
    allowedOperators: ['is_true', 'is_false'],
  },
];

export const CONDITION_FIELD_BY_ID: Record<ConditionFieldId, ConditionFieldMeta> =
  Object.fromEntries(CONDITION_FIELDS.map((f) => [f.id, f])) as Record<
    ConditionFieldId,
    ConditionFieldMeta
  >;

export const CONDITION_OPERATORS: ConditionOperatorMeta[] = [
  {
    id: 'is_true',
    label: 'is true / yes',
    shortLabel: 'is true',
    valueTypes: ['boolean'],
  },
  {
    id: 'is_false',
    label: 'is false / no',
    shortLabel: 'is not true',
    valueTypes: ['boolean'],
  },
  {
    id: 'greater_than',
    label: 'is above (>)',
    shortLabel: 'is above',
    valueTypes: ['number'],
  },
  {
    id: 'greater_or_equal',
    label: 'is at least (>=)',
    shortLabel: 'is at least',
    valueTypes: ['number'],
  },
  {
    id: 'less_than',
    label: 'is below (<)',
    shortLabel: 'is below',
    valueTypes: ['number'],
  },
  {
    id: 'less_or_equal',
    label: 'is at most (<=)',
    shortLabel: 'is at most',
    valueTypes: ['number'],
  },
  {
    id: 'contains',
    label: 'contains',
    shortLabel: 'contains',
    valueTypes: ['string'],
  },
  {
    id: 'not_contains',
    label: 'does not contain',
    shortLabel: 'does not contain',
    valueTypes: ['string'],
  },
  {
    id: 'equals',
    label: 'equals',
    shortLabel: 'equals',
    valueTypes: ['string', 'number'],
  },
  {
    id: 'not_equals',
    label: 'does not equal',
    shortLabel: 'does not equal',
    valueTypes: ['string', 'number'],
  },
];

export const THEN_OUTCOME_OPTIONS: {
  id: ConditionThenOutcome;
  label: string;
  description: string;
}[] = [
  {
    id: 'run_then_actions',
    label: 'Run THEN actions (save / continue)',
    description: 'Execute the matching THEN steps or downstream workflow actions.',
  },
  {
    id: 'require_approval',
    label: 'Require user approval',
    description: 'Pause and create an Approval Task before running write steps.',
  },
  {
    id: 'skip_action',
    label: 'Skip targeted action step(s)',
    description: 'Skip the selected write step (such as Sheets append) safely.',
  },
  {
    id: 'pause_and_notify',
    label: 'Pause workflow and notify user',
    description: 'Pause the workflow and record an alert notification for the user.',
  },
  {
    id: 'stop_workflow',
    label: 'Stop workflow immediately',
    description: 'Halt execution immediately before running later actions.',
  },
];

export const ELSE_OUTCOME_OPTIONS: {
  id: ConditionElseOutcome;
  label: string;
  description: string;
}[] = [
  {
    id: 'stop_workflow',
    label: 'Stop workflow safely (fail-closed)',
    description: 'Do not continue into downstream write actions when condition fails.',
  },
  {
    id: 'run_else_actions',
    label: 'Run ELSE branch actions',
    description: 'Skip THEN steps and execute the selected ELSE branch step(s) instead.',
  },
  {
    id: 'skip_action',
    label: 'Skip targeted THEN action(s)',
    description: 'Skip only the conditional THEN action steps.',
  },
  {
    id: 'continue',
    label: 'Continue remaining steps',
    description: 'Allow non-conditional workflow steps to keep running.',
  },
];
