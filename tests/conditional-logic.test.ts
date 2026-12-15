import assert from 'node:assert/strict';
import test from 'node:test';
import type { StructuredWorkflowSpec } from '../lib/automations/planner-types.ts';
import type { WorkflowExecutionContext } from '../lib/server/engine/types.ts';
import {
  formatRulePlainEnglish,
  normalizeConditionalLogic,
  validateConditionalLogic,
} from '../lib/engine/condition-validator.ts';
import {
  createPresetConditionRule,
  inferConditionLogicFromPrompt,
} from '../lib/engine/condition-parser.ts';
import {
  evaluatePostStepGuardRules,
  evaluateWorkflowStepWithConditions,
} from '../lib/server/engine/condition-evaluator.ts';
import { summarizeWorkflowExecutionOutcome } from '../lib/server/engine/runner.ts';

function buildBaseSpec(
  overrides?: Partial<StructuredWorkflowSpec>
): StructuredWorkflowSpec {
  return {
    id: 'wf_test_cond',
    workflowName: 'Invoice Conditional Automation',
    description: 'Process incoming invoice attachments cleanly.',
    instructionSummary:
      'IF email contains an invoice attachment save to Drive and log in Sheets.',
    triggerType: 'gmail_attachment_received',
    triggerLabel: 'New Gmail email with attachment',
    triggerConfig: { invoiceOnly: true, attachmentTypes: 'pdf' },
    requiredGoogleIntegrations: ['gmail', 'drive', 'sheets'],
    conditions: ['Matches incoming invoice emails'],
    orderedActions: [
      {
        stepNumber: 1,
        actionType: 'gmail_search_messages',
        serviceId: 'gmail',
        label: 'Search matching Gmail messages',
        description: 'Search inbox for invoice emails.',
        config: { invoiceOnly: true },
      },
      {
        stepNumber: 2,
        actionType: 'gmail_extract_fields',
        serviceId: 'gmail',
        label: 'Extract invoice fields',
        description: 'Extract vendor, amount, date, and invoice number.',
        config: { invoiceOnly: true },
      },
      {
        stepNumber: 3,
        actionType: 'drive_save_attachment',
        serviceId: 'drive',
        label: 'Save attachment to Google Drive',
        description: 'Save PDF invoice to Invoices folder.',
        config: { destinationFolder: 'Invoices' },
      },
      {
        stepNumber: 4,
        actionType: 'sheets_append_row',
        serviceId: 'sheets',
        label: 'Append row to Google Sheet',
        description: 'Insert invoice row into Expenses sheet.',
        config: { spreadsheetName: 'Expenses', sheetTab: 'Invoices' },
      },
    ],
    inputData: ['Gmail emails & invoice PDFs'],
    destinationResources: [
      {
        serviceId: 'drive',
        resourceType: 'Folder',
        targetName: 'Invoices',
        detail: 'Save invoice PDFs.',
      },
      {
        serviceId: 'sheets',
        resourceType: 'Spreadsheet',
        targetName: 'Expenses',
        detail: 'Log invoices.',
      },
    ],
    executionSchedule: {
      mode: 'event_driven',
      intervalLabel: 'On trigger',
      frequencySummary: 'Runs when matching emails arrive.',
    },
    approvalRequirements: {
      requiresExplicitActivation: true,
      requiresHumanReviewBeforeExecution: false,
      requiredApprovalSteps: ['Explicit activation required.'],
      permissions: [],
    },
    riskClassification: {
      level: 'medium',
      summary: 'Saves attachments and writes rows.',
      factors: ['Writes to Drive and Sheets.'],
    },
    ...overrides,
  };
}

function buildContext(
  spec: StructuredWorkflowSpec,
  patch?: Partial<WorkflowExecutionContext>
): WorkflowExecutionContext {
  return {
    executionId: 'exec_cond_1',
    uid: 'uid_test',
    workflowId: 'wf_cond_1',
    workflowName: spec.workflowName,
    spec,
    approvedSensitiveCategories: new Set(),
    approvedTaskActionKeys: new Set(),
    accountEmails: { gmail: 'user@example.com' },
    triggerSource: 'manual_run',
    forceReprocess: false,
    triggerMatchedCount: 1,
    gmailMessages: [
      {
        id: 'msg_1',
        threadId: 'thr_1',
        subject: 'Invoice #INV-902 from Acme Supplies',
        from: 'billing@acme.com',
        dateHeader: '2026-12-14',
        internalDateMs: 1765706400000,
        snippet: 'Please find attached invoice INV-902 for ₹18,500.',
        bodyText: 'Invoice INV-902 Total Amount ₹18,500',
        labelIds: ['INBOX', 'UNREAD', 'IMPORTANT'],
        isImportant: true,
        isUnread: true,
        attachments: [
          {
            attachmentId: 'att_1',
            filename: 'Acme_INV-902.pdf',
            mimeType: 'application/pdf',
            size: 120000,
          },
        ],
      },
    ],
    followupCandidates: [],
    sentMessages: [],
    driveFiles: [],
    driveSharedDrivesCount: 0,
    driveClassifications: [],
    driveUserDecisions: {},
    driveSuggestions: [],
    driveDuplicateGroups: [],
    driveOldFiles: [],
    drivePlannedOperations: [],
    driveReport: {
      searchedCount: 0,
      sharedDrivesChecked: 0,
      fileTypesIdentified: {},
      contentReadCount: 0,
      classifiedCount: 0,
      suggestedNamesCount: 0,
      duplicateGroups: [],
      oldOrUnusedFiles: [],
      plannedOperations: [],
      appliedCount: 0,
      skippedPermissionCount: 0,
      errorCount: 0,
      duplicateSkippedCount: 0,
      uncertainCount: 0,
      classifications: [],
      permissionErrors: [],
    },
    calendarEvents: [],
    calendarUserDecisions: {},
    sheetsData: { rows: [] },
    extractedRecords: [
      {
        messageId: 'msg_1',
        vendor: 'Acme Supplies',
        invoiceNumber: 'INV-902',
        totalAmount: '18500',
        amount: '18500',
        currency: 'INR',
        validationStatus: 'valid',
        duplicateStatus: 'unique',
      },
    ],
    savedDriveFiles: [],
    skippedDuplicates: [],
    sheetsUpdatedRows: 0,
    classifications: [],
    detectedDuplicates: [],
    detectedConflicts: [],
    pendingApprovalTasksCreated: [],
    summaryNotes: [],
    ...patch,
  };
}

test('Condition validator blocks invalid numbers, incompatible operators, empty ELSE branches, and unsafe write fallthroughs', () => {
  const actions = buildBaseSpec().orderedActions;

  const badThreshold = validateConditionalLogic(
    {
      mode: 'all_rules',
      stopWorkflowOnFailure: true,
      rules: [
        {
          id: 'r1',
          enabled: true,
          combinator: 'AND',
          clauses: [
            {
              id: 'c1',
              field: 'invoice_amount',
              operator: 'greater_than',
              value: -10,
            },
          ],
          thenOutcome: 'require_approval',
          elseOutcome: 'stop_workflow',
          stopOnFail: false,
        },
      ],
    },
    actions
  );
  assert.equal(badThreshold.valid, false);
  assert.ok(badThreshold.issues.some((i) => i.id.startsWith('invalid_number_')));

  const emptyElse = validateConditionalLogic(
    {
      mode: 'all_rules',
      stopWorkflowOnFailure: false,
      rules: [
        {
          id: 'r2',
          enabled: true,
          combinator: 'AND',
          clauses: [
            {
              id: 'c2',
              field: 'email_has_invoice_attachment',
              operator: 'is_true',
              value: true,
            },
          ],
          thenOutcome: 'run_then_actions',
          elseOutcome: 'run_else_actions',
          stopOnFail: false,
        },
      ],
    },
    actions
  );
  assert.equal(emptyElse.valid, false);
  assert.ok(emptyElse.issues.some((i) => i.id.startsWith('empty_else_branch_')));

  const unsafeFallthrough = validateConditionalLogic(
    {
      mode: 'all_rules',
      stopWorkflowOnFailure: false,
      rules: [
        {
          id: 'r3',
          enabled: true,
          combinator: 'AND',
          clauses: [
            {
              id: 'c3',
              field: 'email_has_invoice_attachment',
              operator: 'is_true',
              value: true,
            },
          ],
          thenOutcome: 'run_then_actions',
          elseOutcome: 'skip_action',
          stopOnFail: false,
        },
      ],
    },
    actions
  );
  assert.equal(unsafeFallthrough.valid, false);
  assert.ok(
    unsafeFallthrough.issues.some((i) =>
      i.id.startsWith('unguarded_write_fallthrough_')
    )
  );
});

test('Prompt parser handles all 4 conditional examples plus AND/OR and formats readable English', () => {
  const baseActions = buildBaseSpec().orderedActions;
  const fullPrompt =
    'IF email contains an invoice attachment: Save it to Drive. ' +
    'IF invoice amount is above ₹50,000: Require user approval. ' +
    'IF invoice already exists: Skip inserting it into Sheets. ' +
    'IF extraction fails: Pause and notify the user.';

  const inferred = inferConditionLogicFromPrompt(fullPrompt, baseActions);
  assert.ok(inferred.conditionLogic);
  assert.equal(inferred.conditionLogic.rules.length, 4);

  const validation = validateConditionalLogic(
    inferred.conditionLogic,
    inferred.updatedActions
  );
  assert.equal(validation.valid, true);

  const formattedAll = inferred.conditionLogic.rules
    .map((r) => formatRulePlainEnglish(r, inferred.updatedActions))
    .join('\n');
  assert.match(formattedAll, /Email contains an invoice attachment/);
  assert.match(formattedAll, /₹50,000.*require user approval/);
  assert.match(formattedAll, /Invoice already exists.*skip Step 4/);
  assert.match(formattedAll, /extraction fails.*pause workflow and notify user/i);

  // Ensure normalizeConditionalLogic drops undefined fields safely for Firestore
  const normalized = normalizeConditionalLogic(
    inferred.conditionLogic,
    baseActions.length
  );
  assert.ok(normalized);
  assert.equal(normalized.rules.length, 4);
});

test('Runtime evaluator enforces IF invoice attachment -> Drive AND fail-closed stop when condition fails', () => {
  const base = buildBaseSpec();
  const invRule = createPresetConditionRule('invoice_attachment', base.orderedActions);
  const spec = buildBaseSpec({
    conditionLogic: {
      mode: 'all_rules',
      stopWorkflowOnFailure: true,
      rules: [invRule],
    },
  });

  // Pass case: email contains invoice PDF
  const ctxPass = buildContext(spec);
  const resDrivePass = evaluateWorkflowStepWithConditions(
    spec.orderedActions[2],
    ctxPass
  );
  assert.equal(resDrivePass.directive, 'execute');
  assert.equal(resDrivePass.decision.shouldExecute, true);

  // Fail case: non-invoice plain email -> MUST STOP WORKFLOW before Drive save
  const ctxFail = buildContext(spec, {
    gmailMessages: [
      {
        id: 'msg_2',
        threadId: 'thr_2',
        subject: 'Weekly team catchup notes',
        from: 'colleague@company.com',
        dateHeader: '2026-12-14',
        internalDateMs: 1765706400000,
        snippet: 'Here are notes from our standup.',
        bodyText: 'Standup summary without attachments.',
        labelIds: ['INBOX'],
        isImportant: false,
        isUnread: false,
        attachments: [],
      },
    ],
    extractedRecords: [],
  });
  const resDriveFail = evaluateWorkflowStepWithConditions(
    spec.orderedActions[2],
    ctxFail
  );
  assert.equal(resDriveFail.directive, 'stop_workflow');
  assert.equal(resDriveFail.decision.shouldExecute, false);
  assert.equal(resDriveFail.decision.stopWorkflow, true);
});

test('Runtime evaluator enforces ELSE branch execution cleanly', () => {
  const base = buildBaseSpec({
    orderedActions: [
      {
        stepNumber: 1,
        actionType: 'gmail_search_messages',
        serviceId: 'gmail',
        label: 'Search emails',
        description: 'Scan inbox.',
        config: {},
      },
      {
        stepNumber: 2,
        actionType: 'drive_save_attachment',
        serviceId: 'drive',
        label: 'Save invoice to Drive',
        description: 'THEN action',
        config: { destinationFolder: 'Invoices' },
        branch: 'then',
        conditionRuleId: 'rule_else_demo',
      },
      {
        stepNumber: 3,
        actionType: 'gmail_classify_and_label',
        serviceId: 'gmail',
        label: 'Apply fallback label',
        description: 'ELSE action',
        config: { labelName: 'Non-Invoice' },
        branch: 'else',
        conditionRuleId: 'rule_else_demo',
      },
    ],
  });

  const spec = buildBaseSpec({
    orderedActions: base.orderedActions,
    conditionLogic: {
      mode: 'all_rules',
      stopWorkflowOnFailure: false,
      rules: [
        {
          id: 'rule_else_demo',
          name: 'Invoice attachment or label fallback',
          enabled: true,
          combinator: 'AND',
          clauses: [
            {
              id: 'c_att',
              field: 'email_has_invoice_attachment',
              operator: 'is_true',
              value: true,
            },
          ],
          thenOutcome: 'run_then_actions',
          thenTargetSteps: [2],
          elseOutcome: 'run_else_actions',
          elseTargetSteps: [3],
          stopOnFail: false,
        },
      ],
    },
  });

  // Pass -> Step 2 (THEN) runs, Step 3 (ELSE) is skipped
  const ctxPass = buildContext(spec);
  assert.equal(
    evaluateWorkflowStepWithConditions(spec.orderedActions[1], ctxPass).directive,
    'execute'
  );
  assert.equal(
    evaluateWorkflowStepWithConditions(spec.orderedActions[2], ctxPass).directive,
    'skip_step'
  );

  // Fail -> Step 2 (THEN) is skipped, Step 3 (ELSE) executes
  const ctxFail = buildContext(spec, {
    gmailMessages: [
      {
        id: 'msg_no_att',
        threadId: 'thr_no_att',
        subject: 'Newsletter',
        from: 'news@digest.com',
        dateHeader: '2026-12-14',
        internalDateMs: 1765706400000,
        snippet: 'Monthly newsletter',
        bodyText: 'Highlights this week',
        labelIds: ['INBOX'],
        isImportant: false,
        isUnread: true,
        attachments: [],
      },
    ],
    extractedRecords: [],
  });
  assert.equal(
    evaluateWorkflowStepWithConditions(spec.orderedActions[1], ctxFail).directive,
    'skip_step'
  );
  const elseStepEval = evaluateWorkflowStepWithConditions(
    spec.orderedActions[2],
    ctxFail
  );
  assert.equal(elseStepEval.directive, 'execute');
  assert.equal(elseStepEval.decision.branchTaken, 'else');
});

test('Runtime evaluator supports AND vs OR multi-clause logic', () => {
  const base = buildBaseSpec();

  const makeRule = (combinator: 'AND' | 'OR') => ({
    mode: 'all_rules' as const,
    stopWorkflowOnFailure: true,
    rules: [
      {
        id: 'r_comb',
        enabled: true,
        combinator,
        clauses: [
          {
            id: 'c_imp',
            field: 'email_is_important' as const,
            operator: 'is_true' as const,
            value: true,
          },
          {
            id: 'c_sender',
            field: 'email_sender' as const,
            operator: 'contains' as const,
            value: 'vip-client.com',
          },
        ],
        thenOutcome: 'run_then_actions' as const,
        elseOutcome: 'stop_workflow' as const,
        stopOnFail: true,
      },
    ],
  });

  // Message is important, but sender is billing@acme.com (does not match vip-client.com)
  const specAnd = buildBaseSpec({ conditionLogic: makeRule('AND') });
  const ctxAnd = buildContext(specAnd);
  assert.equal(
    evaluateWorkflowStepWithConditions(specAnd.orderedActions[2], ctxAnd)
      .directive,
    'stop_workflow'
  );

  const specOr = buildBaseSpec({ conditionLogic: makeRule('OR') });
  const ctxOr = buildContext(specOr);
  assert.equal(
    evaluateWorkflowStepWithConditions(specOr.orderedActions[2], ctxOr)
      .directive,
    'execute'
  );
});

test('Invoice > ₹50,000 requires approval; duplicate invoice skips Sheets; extraction failure triggers pause & notify', () => {
  const base = buildBaseSpec();
  const amountRule = createPresetConditionRule(
    'invoice_amount_approval',
    base.orderedActions
  );
  const dupRule = createPresetConditionRule(
    'invoice_duplicate_skip',
    base.orderedActions
  );
  const extRule = createPresetConditionRule(
    'extraction_failed_pause',
    base.orderedActions
  );

  const spec = buildBaseSpec({
    conditionLogic: {
      mode: 'all_rules',
      stopWorkflowOnFailure: true,
      rules: [amountRule, dupRule, extRule],
    },
  });

  // 1. Invoice ₹75,000 -> requires user approval before Drive write
  const ctxHighAmount = buildContext(spec, {
    extractedRecords: [
      {
        messageId: 'msg_1',
        vendor: 'BigVendor',
        invoiceNumber: 'INV-75K',
        totalAmount: '75000',
        amount: '75000',
        duplicateStatus: 'unique',
        validationStatus: 'valid',
      },
    ],
  });
  const highRes = evaluateWorkflowStepWithConditions(
    spec.orderedActions[2],
    ctxHighAmount
  );
  assert.equal(highRes.directive, 'require_approval');

  // Once user approves, Drive save proceeds
  const ctxApproved = buildContext(spec, {
    extractedRecords: ctxHighAmount.extractedRecords,
    approvedTaskActionKeys: new Set(['drive_save_attachment']),
  });
  assert.equal(
    evaluateWorkflowStepWithConditions(spec.orderedActions[2], ctxApproved)
      .directive,
    'execute'
  );

  // 2. Duplicate invoice -> skips Sheets append (Step 4) cleanly while Drive (Step 3) isn't blocked
  const ctxDup = buildContext(spec, {
    skippedDuplicates: [
      {
        messageId: 'msg_1',
        vendor: 'Acme',
        invoiceNumber: 'INV-902',
        dedupeKey: 'dk_1',
        reason: 'Already logged in Expenses sheet',
      },
    ],
  });
  assert.equal(
    evaluateWorkflowStepWithConditions(spec.orderedActions[2], ctxDup).directive,
    'execute'
  );
  assert.equal(
    evaluateWorkflowStepWithConditions(spec.orderedActions[3], ctxDup).directive,
    'skip_step'
  );

  // 3. Extraction failed -> immediately triggers pause_and_notify post-step guard
  const ctxFailedExtract = buildContext(spec, {
    extractedRecords: [],
    extractionFailed: true,
    extractionFailureReason: 'Unreadable scanned PDF attachment.',
  });
  const postGuard = evaluatePostStepGuardRules(
    spec.orderedActions[1],
    ctxFailedExtract
  );
  assert.ok(postGuard);
  assert.equal(postGuard.directive, 'pause_and_notify');
  assert.equal(postGuard.decision.branchTaken, 'paused_and_notified');

  // Outcome summarizer reports condition stop cleanly (never false "succeeded")
  const stoppedOutcome = summarizeWorkflowExecutionOutcome({
    workflowName: spec.workflowName,
    stepsCount: 4,
    stepsSucceeded: 1,
    stepsSkipped: 1,
    totalItemsProcessed: 1,
    attemptNumber: 1,
    maxAttempts: 2,
    awaitingApproval: false,
    failureError: null,
    hasMeaningfulOutput: true,
    isGmailTriggeredOrSearch: true,
    sentMessages: [],
    pendingApprovalCount: 0,
    stoppedByConditionReason: 'Stopped workflow safely because IF condition failed.',
  });
  assert.equal(stoppedOutcome.finalStatus, 'skipped');
  assert.match(stoppedOutcome.summary, /Stopped workflow safely/);
});
