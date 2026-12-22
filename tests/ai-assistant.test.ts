import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  sanitizeExternalHttpsUrl,
  type AssistantPlannedStep,
  type AssistantStepProgress,
} from '@/lib/assistant/types';
import type {
  GoogleServiceId,
  PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  applyIntelligentAssistantDefaults,
  buildDeterministicFallbackPlan,
  checkAssistantServiceAuthorization,
  detectSheetsEnhancementFromPrompt,
  extractCurrencyFromPrompt,
  extractMonthAndYearFromPrompt,
  extractPromptRequirements,
  inferDefaultDriveFolder,
  inferDefaultSheetSpec,
  sanitizeAssistantSteps,
} from '@/lib/server/assistant/planner';
import {
  FirestoreTimeoutError,
  isAdminFirestoreTimeoutError,
  withFirestoreTimeout,
  withTimeout,
} from '@/lib/server/firebase-admin';
import {
  buildExecutionBreakdown,
  buildHonestExecutionSummary,
  classifyFailureRecovery,
  executeAssistantPlan,
  verifyOutcomeAgainstRequirements,
} from '@/lib/server/assistant/executor';
import {
  executeSheetsEnhancement,
  type SheetsWorkspaceApiFetch,
} from '@/lib/server/assistant/sheets-workspace-ops';
import {
  XLSX_MIME_TYPE,
  appendSpreadsheetLinkIfMissing,
  buildRawMimeEmail,
  buildSpreadsheetAttachmentEmailBody,
  buildThankYouFollowUpEmailBody,
  computeStepIdempotencyHeader,
  extractSpreadsheetSearchHint,
  isThankYouFollowUpEmail,
  isValidGmailMessageId,
  isValidZipArchiveBytes,
  normalizeEmailBodySignOff,
  sanitizeAttachmentFilename,
  scoreSpreadsheetTitleMatch,
  sendGmailMessageWithSafeRetry,
  shouldAttachSpreadsheetToEmail,
} from '@/lib/server/engine/gmail-send-helpers';
import { GoogleExecutorError } from '@/lib/server/engine/google-executor';
import {
  recordAssistantExecution,
  upsertAssistantConversationTurn,
  listAssistantConversations,
  listAssistantExecutions,
  getAssistantConversation,
  deleteAssistantConversation,
  resetAssistantHistoryBuffersForTests,
} from '@/lib/server/assistant/history-store';
import { POST as assistantChatPost } from '@/app/api/assistant/chat/route';
import {
  GET as assistantHistoryGet,
  DELETE as assistantHistoryDelete,
} from '@/app/api/assistant/history/route';
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
} from '@/lib/server/session';
import type { AssistantExecutionStage } from '@/lib/assistant/types';

function makeConnections(
  overrides?: Partial<Record<GoogleServiceId, Partial<PublicGoogleIntegrationStatus>>>
): Record<GoogleServiceId, PublicGoogleIntegrationStatus> {
  const base = (serviceId: GoogleServiceId): PublicGoogleIntegrationStatus => ({
    serviceId,
    status: 'not_connected',
    hasRefreshToken: false,
    grantedScopes: [],
    selectedAutomationIds: [],
    ...(overrides?.[serviceId] ?? {}),
  });
  return {
    gmail: base('gmail'),
    drive: base('drive'),
    sheets: base('sheets'),
    calendar: base('calendar'),
  };
}

describe('AI Assistant Security & Execution Safeguards', () => {
  it('sanitizeAssistantSteps blocks arbitrary tools, strips unknown keys, caps at 5 steps, and enforces approvals on sensitive actions', () => {
    const steps = sanitizeAssistantSteps([
      {
        actionType: 'exec_shell',
        label: 'Run bash command',
        config: { cmd: 'rm -rf /' },
      },
      {
        actionType: 'eval_code',
        config: { code: 'process.exit(1)' },
      },
      {
        actionType: 'gmail_search_messages',
        label: 'Search invoices',
        config: { query: 'invoice', __proto__: 'bad', evilKey: 'drop_me' },
      },
      {
        actionType: 'gmail_send_email',
        label: 'Send summary email',
        config: { to: 'finance@example.com', injected: true },
      },
      {
        actionType: 'drive_search_files',
        label: 'List Drive files',
      },
      {
        actionType: 'sheets_append_row',
        label: 'Append row',
      },
      {
        actionType: 'calendar_read_events',
        label: 'Check calendar',
      },
      {
        actionType: 'calendar_create_event_proposal',
        label: 'Create event (should exceed 5 step cap)',
      },
    ]);

    assert.equal(steps.length, 5);
    assert.deepEqual(
      steps.map((s) => s.actionType),
      [
        'gmail_search_messages',
        'gmail_send_email',
        'drive_search_files',
        'sheets_append_row',
        'calendar_read_events',
      ]
    );
    assert.equal(steps[0].requiresApproval, false); // gmail_search_messages (read)
    assert.equal(steps[1].requiresApproval, true); // gmail_send_email (external sensitive)
    assert.equal(steps[3].requiresApproval, false); // sheets_append_row (additive auto-run)
    assert.equal('evilKey' in steps[0].config, false);
    assert.equal('injected' in steps[1].config, false);
  });

  it('sensitive destructive/external actions always require approval while additive actions run immediately', () => {
    const sensitive = sanitizeAssistantSteps([
      { actionType: 'gmail_send_email' },
      { actionType: 'drive_organize_or_rename_file' },
      { actionType: 'sheets_update_cells' },
      { actionType: 'sheets_clean_or_deduplicate' },
      { actionType: 'calendar_cancel_event' },
    ]);
    assert.ok(sensitive.every((s) => s.requiresApproval === true));

    const additive = sanitizeAssistantSteps([
      { actionType: 'sheets_append_row' },
      { actionType: 'drive_save_attachment' },
    ]);
    assert.ok(additive.every((s) => s.requiresApproval === false));
  });

  it('applyIntelligentAssistantDefaults fills sensible spreadsheet, folder, query, and calendar defaults without asking', () => {
    const year = new Date().getFullYear();

    // Sheets: "Create a Google Sheet for my invoices"
    const invoiceSheet = applyIntelligentAssistantDefaults(
      sanitizeAssistantSteps([
        {
          actionType: 'sheets_append_row',
          label: 'Create invoice spreadsheet',
          config: { spreadsheetName: 'TBD', sheetTab: '<tab>' },
        },
      ]),
      'Create a Google Sheet for my invoices'
    );
    assert.equal(invoiceSheet[0].config.spreadsheetName, `Invoices Tracker ${year}`);
    assert.equal(invoiceSheet[0].config.sheetTab, 'Invoices');
    assert.ok(Array.isArray(invoiceSheet[0].config.columns));
    assert.ok((invoiceSheet[0].config.columns as string[]).includes('Vendor'));
    assert.equal(invoiceSheet[0].config.skipDuplicates, true);
    assert.equal(invoiceSheet[0].targetResource, `Invoices Tracker ${year}`);

    // Gmail + Drive: "Find invoices from this month and organise them in Drive"
    const gmailDrive = applyIntelligentAssistantDefaults(
      sanitizeAssistantSteps([
        { actionType: 'gmail_search_messages' },
        { actionType: 'drive_save_attachment', config: { destinationFolder: 'your folder' } },
      ]),
      'Find invoices from this month and organise them in Drive'
    );
    assert.match(String(gmailDrive[0].config.query), /invoice/i);
    assert.match(String(gmailDrive[0].config.query), /newer_than:30d/);
    assert.match(String(gmailDrive[0].config.query), /has:attachment/);
    assert.equal(gmailDrive[1].config.destinationFolder, `Invoices ${year}`);
    assert.equal(gmailDrive[1].config.fallbackFolderName, 'Other Attachments');

    // Calendar: default 30-min duration
    const cal = applyIntelligentAssistantDefaults(
      sanitizeAssistantSteps([{ actionType: 'calendar_suggest_slots' }]),
      'Check my Calendar availability tomorrow'
    );
    assert.equal(cal[0].config.durationMinutes, 30);

    // Contextual inference helpers
    assert.equal(inferDefaultDriveFolder('Save these contracts to Drive'), 'Contracts');
    assert.match(inferDefaultSheetSpec('Track my sales orders').spreadsheetName, /Sales Tracker/);
    assert.match(inferDefaultSheetSpec('Track my monthly expenses').sheetTab, /Expenses/);
  });

  it('checkAssistantServiceAuthorization blocks disconnected services and missing write scopes', () => {
    const steps = sanitizeAssistantSteps([
      { actionType: 'gmail_send_email', label: 'Send email' },
      { actionType: 'drive_search_files', label: 'List files' },
    ]);

    const connections = makeConnections({
      gmail: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'user@example.com',
        grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      },
      drive: {
        status: 'not_connected',
        hasRefreshToken: false,
        grantedScopes: [],
      },
    });

    const missing = checkAssistantServiceAuthorization(
      ['gmail', 'drive'],
      steps,
      connections
    );

    const gmailMissing = missing.find((m) => m.serviceId === 'gmail');
    const driveMissing = missing.find((m) => m.serviceId === 'drive');

    assert.ok(gmailMissing);
    assert.equal(gmailMissing.reason, 'missing_scopes');
    assert.ok(gmailMissing.missingScopes.length > 0);

    assert.ok(driveMissing);
    assert.equal(driveMissing.reason, 'not_connected');
  });

  it('sanitizeExternalHttpsUrl allows only https URLs', () => {
    assert.equal(
      sanitizeExternalHttpsUrl('https://drive.google.com/file/d/abc/view'),
      'https://drive.google.com/file/d/abc/view'
    );
    assert.equal(sanitizeExternalHttpsUrl('http://drive.google.com/file/d/abc/view'), undefined);
    assert.equal(sanitizeExternalHttpsUrl('javascript:alert(1)'), undefined);
    assert.equal(sanitizeExternalHttpsUrl('data:text/html,<script>alert(1)</script>'), undefined);
    assert.equal(sanitizeExternalHttpsUrl('not a url'), undefined);
    assert.equal(sanitizeExternalHttpsUrl(undefined), undefined);
  });

  it('executeAssistantPlan blocks unauthorized steps and holds sensitive actions without calling stepRunner', async () => {
    const called: string[] = [];
    const steps = sanitizeAssistantSteps([
      { actionType: 'drive_search_files', label: 'Search Drive' },
      { actionType: 'gmail_send_email', label: 'Send invoice email' },
    ]);

    const connections = makeConnections({
      gmail: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'user@example.com',
        grantedScopes: [
          'https://www.googleapis.com/auth/gmail.readonly',
          'https://www.googleapis.com/auth/gmail.send',
        ],
      },
      drive: {
        status: 'not_connected',
      },
    });

    const progress: AssistantStepProgress[] = [];
    const result = await executeAssistantPlan({
      uid: 'user_test_1',
      turnId: 'turn_hold_1',
      originalPrompt: 'List Drive and send an email',
      steps,
      connections,
      timeZone: 'UTC',
      callbacks: {
        onStep: (s) => {
          progress.push(s);
        },
      },
      stepRunner: async (step) => {
        called.push(step.actionType);
        return { outcomeStatus: 'succeeded', detail: 'Should not run', itemsProcessed: 1 };
      },
    });

    assert.equal(called.length, 0);
    assert.equal(result.status, 'awaiting_approval');
    assert.equal(result.steps[0].status, 'blocked');
    assert.equal(result.steps[1].status, 'awaiting_approval');
    assert.equal(result.approvals.length, 1);
    assert.ok(progress.length >= 2);
  });

  it('executeAssistantPlan runs approved steps with approval keys and returns verified artifacts', async () => {
    const seenApprovalKeys: string[] = [];
    const steps = sanitizeAssistantSteps([
      { actionType: 'gmail_search_messages', label: 'Find invoices' },
      { actionType: 'drive_save_attachment', label: 'Save PDFs to Drive' },
    ]);

    const connections = makeConnections({
      gmail: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'user@example.com',
        grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      },
      drive: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'user@example.com',
        grantedScopes: [
          'https://www.googleapis.com/auth/drive.metadata.readonly',
          'https://www.googleapis.com/auth/drive.file',
        ],
      },
    });

    const result = await executeAssistantPlan({
      uid: 'user_test_1',
      turnId: 'turn_exec_1',
      originalPrompt: 'Find invoices and save attachments',
      steps,
      connections,
      timeZone: 'UTC',
      approvedStepNumbers: [2],
      stepRunner: async (step, ctx) => {
        if (step.actionType === 'gmail_search_messages') {
          ctx.gmailMessages.push({
            id: 'msg_123',
            threadId: 'thr_123',
            subject: 'Invoice #404 from Acme',
            from: 'billing@acme.example',
            dateHeader: '2026-12-01',
            snippet: 'Invoice attached',
            bodyText: 'Total $120',
            labelIds: ['INBOX'],
            isImportant: false,
            isUnread: true,
            internalDateMs: 1733011200000,
            attachments: [
              {
                attachmentId: 'att_1',
                filename: 'invoice-404.pdf',
                mimeType: 'application/pdf',
                size: 1024,
              },
            ],
          });
          return { outcomeStatus: 'succeeded', detail: 'Found 1 invoice email.', itemsProcessed: 1 };
        }

        for (const k of ctx.approvedTaskActionKeys) seenApprovalKeys.push(k);
        ctx.savedDriveFiles.push({
          messageId: 'msg_123',
          fileId: 'drv_file_404',
          fileName: 'invoice-404.pdf',
          folderName: 'Invoices 2026',
          webViewLink: 'https://drive.google.com/file/d/drv_file_404/view',
        });
        return { outcomeStatus: 'succeeded', detail: 'Saved 1 file to Invoices 2026.', itemsProcessed: 1 };
      },
    });

    assert.equal(result.status, 'completed');
    assert.ok(seenApprovalKeys.includes('drive_save_attachment'));
    // Returns email, file, AND folder summary card
    assert.equal(result.results.length, 3);
    assert.equal(result.results[0].kind, 'email');
    assert.equal(
      result.results[0].href,
      'https://mail.google.com/mail/u/0/#inbox/msg_123'
    );
    assert.equal(result.results[1].kind, 'file');
    assert.equal(result.results[1].subtitle, 'Folder: Invoices 2026');
    assert.equal(result.results[2].kind, 'folder');
    assert.equal(result.results[2].title, 'Invoices 2026');
    assert.match(result.summary, /Invoices 2026/);
  });

  it('executeAssistantPlan runs "Create a Google Sheet for my invoices" immediately and returns a clickable Sheets link', async () => {
    const steps = applyIntelligentAssistantDefaults(
      sanitizeAssistantSteps([
        { actionType: 'sheets_append_row', label: 'Create invoice sheet' },
      ]),
      'Create a Google Sheet for my invoices'
    );

    const connections = makeConnections({
      sheets: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'user@example.com',
        grantedScopes: [
          'https://www.googleapis.com/auth/spreadsheets',
          'https://www.googleapis.com/auth/drive.metadata.readonly',
        ],
      },
    });

    const result = await executeAssistantPlan({
      uid: 'user_test_sheets',
      turnId: 'turn_sheet_create_1',
      originalPrompt: 'Create a Google Sheet for my invoices',
      steps,
      connections,
      timeZone: 'UTC',
      stepRunner: async (_step, ctx) => {
        ctx.sheetsPreview = {
          planId: 'plan_1',
          planHash: 'hash_1',
          operationType: 'append_rows',
          spreadsheetId: 'sheet_inv_999',
          spreadsheetTitle: 'Invoices Tracker 2026',
          sheetTab: 'Invoices',
          cellChanges: [],
          appendedRows: [],
          skippedFormulaCount: 0,
          skippedProtectedCount: 0,
          skippedDuplicateCount: 0,
          readyChangeCount: 0,
          warnings: [],
          summary: 'Created with invoice headers.',
          createdAtMs: Date.now(),
        };
        return {
          outcomeStatus: 'succeeded',
          detail: 'Created Google Sheet "Invoices Tracker 2026" (Invoices) with 13 columns.',
          itemsProcessed: 13,
        };
      },
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.approvals.length, 0);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].kind, 'sheet_summary');
    assert.equal(result.results[0].title, 'Invoices Tracker 2026');
    assert.equal(
      result.results[0].href,
      'https://docs.google.com/spreadsheets/d/sheet_inv_999/edit'
    );
    assert.match(result.summary, /Invoices Tracker 2026/);
  });

  it('classifyFailureRecovery provides actionable recovery hints and retryability without pretending success', () => {
    const authFail = classifyFailureRecovery('Google API 403 insufficient scope', 'drive');
    assert.equal(authFail.retryable, false);
    assert.match(authFail.recoveryHint, /Reconnect Google Drive/i);

    const rateFail = classifyFailureRecovery('429 rate limit exceeded', 'gmail');
    assert.equal(rateFail.retryable, true);
    assert.match(rateFail.recoveryHint, /Retry/i);

    const timeoutFail = classifyFailureRecovery('Request timed out after 15s', 'calendar');
    assert.equal(timeoutFail.retryable, true);
    assert.match(timeoutFail.recoveryHint, /No partial data was fabricated/i);

    const missingFail = classifyFailureRecovery('404 spreadsheet not found', 'sheets');
    assert.equal(missingFail.retryable, false);
    assert.match(missingFail.recoveryHint, /create a new one/i);
  });

  it('buildHonestExecutionSummary reports 0-item and failed runs honestly', () => {
    const failedSummary = buildHonestExecutionSummary({
      steps: [
        {
          stepNumber: 1,
          actionType: 'gmail_search_messages',
          serviceId: 'gmail',
          label: 'Search Gmail',
          accessMode: 'read',
          status: 'failed',
          detail: 'Google API rate limit exceeded.',
        },
      ],
      results: [],
      approvals: [],
    });
    assert.equal(failedSummary.status, 'error');
    assert.match(failedSummary.summary, /rate limit/i);

    const emptySummary = buildHonestExecutionSummary({
      steps: [
        {
          stepNumber: 1,
          actionType: 'calendar_read_events',
          serviceId: 'calendar',
          label: 'Read calendar',
          accessMode: 'read',
          status: 'completed',
        },
      ],
      results: [],
      approvals: [],
    });
    assert.equal(emptySummary.status, 'completed');
    assert.match(emptySummary.summary, /No matching items/i);
  });

  it('POST /api/assistant/chat enforces 401 unauthenticated, 403 cross-origin, and 400 strict payload validation', async () => {
    const unauth = await assistantChatPost(
      new NextRequest('https://flowpilot.example.test/api/assistant/chat', {
        method: 'POST',
        headers: {
          host: 'flowpilot.example.test',
          origin: 'https://flowpilot.example.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'chat', message: 'Check my calendar tomorrow' }),
      })
    );
    assert.equal(unauth.status, 401);

    const crossOrigin = await assistantChatPost(
      new NextRequest('https://flowpilot.example.test/api/assistant/chat', {
        method: 'POST',
        headers: {
          host: 'flowpilot.example.test',
          origin: 'https://evil.example.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'chat', message: 'Check my calendar tomorrow' }),
      })
    );
    assert.equal(crossOrigin.status, 403);

    const token = createSessionToken({
      uid: 'assistant_test_user',
      email: 'assistant-test@example.com',
      displayName: 'Assistant Tester',
      emailVerified: true,
      onboardingCompleted: true,
      signInProvider: 'password',
    });

    const extraField = await assistantChatPost(
      new NextRequest('https://flowpilot.example.test/api/assistant/chat', {
        method: 'POST',
        headers: {
          host: 'flowpilot.example.test',
          origin: 'https://flowpilot.example.test',
          'content-type': 'application/json',
          cookie: `${SESSION_COOKIE_NAME}=${token}`,
        },
        body: JSON.stringify({
          mode: 'chat',
          message: 'Check my calendar tomorrow',
          injectedCode: 'alert(1)',
        }),
      })
    );
    assert.equal(extraField.status, 400);

    const invalidApprove = await assistantChatPost(
      new NextRequest('https://flowpilot.example.test/api/assistant/chat', {
        method: 'POST',
        headers: {
          host: 'flowpilot.example.test',
          origin: 'https://flowpilot.example.test',
          'content-type': 'application/json',
          cookie: `${SESSION_COOKIE_NAME}=${token}`,
        },
        body: JSON.stringify({
          mode: 'approve',
          turnId: 't_valid_1234',
          originalPrompt: 'Send email',
          approvedStepNumbers: [],
          steps: [],
        }),
      })
    );
    assert.equal(invalidApprove.status, 400);
  });

  it('approving step 3 preserves its stepNumber and never fails with "No valid approved backend actions"', async () => {
    const preserved = sanitizeAssistantSteps(
      [
        {
          stepNumber: 3,
          actionType: 'sheets_append_row',
          label: 'Create Google Sheet with extracted details',
          config: { spreadsheetName: 'Extracted Spreadsheet Data 2026' },
        },
      ],
      { preserveStepNumbers: true }
    );
    assert.equal(preserved.length, 1);
    assert.equal(preserved[0].stepNumber, 3);

    // Non-destructive sheets_append_row receives engine approval key automatically
    // while sensitive gmail_send_email does not.
    const seenKeys: string[] = [];
    const autoCheckSteps = sanitizeAssistantSteps([
      { actionType: 'sheets_append_row', label: 'Create sheet' },
      { actionType: 'gmail_send_email', label: 'Send email' },
    ]);
    const connections = makeConnections({
      sheets: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'user@example.com',
        grantedScopes: [
          'https://www.googleapis.com/auth/spreadsheets',
          'https://www.googleapis.com/auth/drive.metadata.readonly',
        ],
      },
      gmail: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'user@example.com',
        grantedScopes: [
          'https://www.googleapis.com/auth/gmail.readonly',
          'https://www.googleapis.com/auth/gmail.send',
        ],
      },
    });
    const planRes = await executeAssistantPlan({
      uid: 'assistant_step3_user',
      turnId: 'turn_step3_keys',
      originalPrompt: 'Create a Google Sheet from extracted Gmail details',
      steps: autoCheckSteps,
      connections,
      timeZone: 'UTC',
      stepRunner: async (_step, ctx) => {
        for (const key of ctx.approvedTaskActionKeys) seenKeys.push(key);
        return { outcomeStatus: 'succeeded', detail: 'Created sheet.', itemsProcessed: 1 };
      },
    });
    assert.ok(seenKeys.includes('sheets_append_row'));
    assert.ok(!seenKeys.includes('gmail_send_email'));
    assert.equal(planRes.steps[1].status, 'awaiting_approval');

    // End-to-end route regression: approving only step 3 must proceed past step matching
    const token = createSessionToken({
      uid: 'assistant_step3_user',
      email: 'assistant-step3@example.com',
      displayName: 'Step 3 Tester',
      emailVerified: true,
      onboardingCompleted: true,
      signInProvider: 'password',
    });
    const res = await assistantChatPost(
      new NextRequest('https://flowpilot.example.test/api/assistant/chat', {
        method: 'POST',
        headers: {
          host: 'flowpilot.example.test',
          origin: 'https://flowpilot.example.test',
          'content-type': 'application/json',
          cookie: `${SESSION_COOKIE_NAME}=${token}`,
        },
        body: JSON.stringify({
          mode: 'approve',
          turnId: 'turn_step3_route',
          originalPrompt: 'Extract a spreadsheet from Gmail and create one in Google spreadsheet',
          approvedStepNumbers: [3],
          steps: [
            {
              stepNumber: 3,
              actionType: 'sheets_append_row',
              label: 'Create Google Sheet with extracted details',
              targetResource: 'Extracted Spreadsheet Data 2026',
              config: { spreadsheetName: 'Extracted Spreadsheet Data 2026' },
            },
          ],
        }),
      })
    );
    assert.equal(res.status, 200);
    const streamText = await res.text();
    assert.ok(
      !streamText.includes('No valid approved backend actions were found to execute.'),
      `Unexpected step-number mismatch error in stream: ${streamText}`
    );
  });

  it('detectSheetsEnhancementFromPrompt and extractPromptRequirements capture every requirement across Google services', () => {
    const prompt =
      'Add sample expense data showing with graph, pie diagram and in table sheet. Add this in existing spreadsheet in Google Sheets and Drive. Just update that existing.';
    const enh = detectSheetsEnhancementFromPrompt(prompt);

    assert.equal(enh.enabled, true);
    assert.equal(enh.preferExisting, true);
    assert.equal(enh.requireExisting, true);
    assert.equal(enh.includeSampleData, true);
    assert.equal(enh.sampleKind, 'expenses');
    assert.equal(enh.includeBarOrColumnChart, true);
    assert.equal(enh.includePieChart, true);
    assert.ok(enh.sampleRowCount >= 10);

    const sheetReqs = extractPromptRequirements(prompt, enh);
    assert.ok(sheetReqs.some((r) => /existing spreadsheet/i.test(r)));
    assert.ok(sheetReqs.some((r) => /preserve/i.test(r)));
    assert.ok(sheetReqs.some((r) => /expense/i.test(r)));
    assert.ok(sheetReqs.some((r) => /graph|column|bar/i.test(r)));
    assert.ok(sheetReqs.some((r) => /pie/i.test(r)));

    const multiReqs = extractPromptRequirements(
      'Find invoices in Gmail, extract details, save files to Drive, update Google Sheets, and check my Calendar tomorrow'
    );
    assert.ok(multiReqs.some((r) => /gmail/i.test(r)));
    assert.ok(multiReqs.some((r) => /extract/i.test(r)));
    assert.ok(multiReqs.some((r) => /drive/i.test(r)));
    assert.ok(multiReqs.some((r) => /sheet/i.test(r)));
    assert.ok(multiReqs.some((r) => /calendar/i.test(r)));
  });

  it('executeSheetsEnhancement updates an existing spreadsheet, preserves tabs, adds sample data + COLUMN & PIE charts, and independently verifies readback', async () => {
    const prompt =
      'Add sample expense data showing with graph, pie diagram and in table sheet. Add this in existing spreadsheet in Google Sheets and Drive. Just update that existing.';
    const enhancement = detectSheetsEnhancementFromPrompt(prompt);

    // Stateful in-memory fake Google Drive + Sheets API backend
    const state: {
      createSpreadsheetCalls: number;
      batchRequests: Record<string, unknown>[];
      tabs: Array<{
        sheetId: number;
        title: string;
        charts: Array<{
          chartId: number;
          spec: {
            title?: string;
            basicChart?: { chartType?: string };
            pieChart?: Record<string, unknown>;
          };
        }>;
      }>;
      values: Record<string, (string | number)[][]>;
    } = {
      createSpreadsheetCalls: 0,
      batchRequests: [],
      tabs: [{ sheetId: 10, title: 'Overview', charts: [] }],
      values: { Overview: [['Existing Header'], ['Important Existing Data']] },
    };

    const apiFetch: SheetsWorkspaceApiFetch = async ({ url, method = 'GET', body }) => {
      if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
        return new Response(
          JSON.stringify({
            files: [
              {
                id: 'existing_sheet_42',
                name: 'Monthly Expenses Workbook',
                modifiedTime: '2026-12-19T12:00:00Z',
                webViewLink: 'https://docs.google.com/spreadsheets/d/existing_sheet_42/edit',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && method === 'POST') {
        state.createSpreadsheetCalls += 1;
        return new Response(JSON.stringify({ spreadsheetId: 'unexpected_new' }), { status: 200 });
      }

      if (url.includes('/spreadsheets/existing_sheet_42?fields=')) {
        return new Response(
          JSON.stringify({
            spreadsheetId: 'existing_sheet_42',
            properties: { title: 'Monthly Expenses Workbook' },
            sheets: state.tabs.map((t) => ({
              properties: {
                sheetId: t.sheetId,
                title: t.title,
                gridProperties: { rowCount: 1000, columnCount: 26 },
              },
              charts: t.charts,
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/spreadsheets/existing_sheet_42:batchUpdate') && method === 'POST') {
        const reqs = ((body as { requests?: Record<string, unknown>[] })?.requests ?? []);
        const replies: Record<string, unknown>[] = [];
        for (const req of reqs) {
          state.batchRequests.push(req);
          const addSheet = req.addSheet as { properties?: { title?: string } } | undefined;
          if (addSheet?.properties?.title) {
            state.tabs.push({
              sheetId: 100 + state.tabs.length,
              title: addSheet.properties.title,
              charts: [],
            });
            replies.push({ addSheet: { properties: { title: addSheet.properties.title } } });
          }
          const addChart = req.addChart as {
            chart?: {
              spec?: {
                title?: string;
                basicChart?: { chartType?: string };
                pieChart?: Record<string, unknown>;
              };
            };
          } | undefined;
          if (addChart?.chart?.spec) {
            const chartId = 500 + state.batchRequests.length;
            const summaryTab = state.tabs.find((t) => t.title === 'Expense Summary') ?? state.tabs[0];
            summaryTab.charts.push({ chartId, spec: addChart.chart.spec });
            replies.push({ addChart: { chart: { chartId, spec: addChart.chart.spec } } });
          }
        }
        return new Response(JSON.stringify({ replies }), { status: 200 });
      }

      if (url.includes('/values/')) {
        const rawRange = decodeURIComponent(url.split('/values/')[1].split('?')[0].split(':')[0]);
        const tabName = rawRange.split('!')[0].replace(/^'|'$/g, '').replace(/''/g, "'");
        if (method === 'GET') {
          return new Response(JSON.stringify({ values: state.values[tabName] ?? [] }), {
            status: 200,
          });
        }
        if (method === 'POST' && url.includes(':append')) {
          const incoming = ((body as { values?: (string | number)[][] })?.values ?? []);
          state.values[tabName] = [...(state.values[tabName] ?? []), ...incoming];
          return new Response(JSON.stringify({ updates: { updatedRows: incoming.length } }), {
            status: 200,
          });
        }
        if (method === 'PUT') {
          const incoming = ((body as { values?: (string | number)[][] })?.values ?? []);
          state.values[tabName] = incoming;
          return new Response(JSON.stringify({ updatedRows: incoming.length }), { status: 200 });
        }
      }

      return new Response(JSON.stringify({ error: `Unexpected ${method} ${url}` }), { status: 500 });
    };

    const res = await executeSheetsEnhancement({
      apiFetch,
      enhancement,
      userMessage: prompt,
    });

    assert.equal(state.createSpreadsheetCalls, 0);
    assert.equal(res.status, 'completed');
    assert.equal(res.usedExisting, true);
    assert.equal(res.spreadsheetTitle, 'Monthly Expenses Workbook');
    assert.deepEqual(res.preservedTabs, ['Overview']);
    assert.ok(state.values.Overview.length === 2);
    assert.ok(res.verifiedTableRowCount >= 12);
    assert.ok(res.verifiedSummaryRowCount >= 4);
    assert.ok(res.verifiedCharts.some((c) => c.chartType === 'basic' && c.basicChartType === 'COLUMN'));
    assert.ok(res.verifiedCharts.some((c) => c.chartType === 'pie'));
    assert.ok(res.checks.every((c) => c.status === 'verified'));
    assert.ok(
      state.values['Expense Summary'].some((row) =>
        row.some((cell) => typeof cell === 'string' && cell.startsWith('=SUMIF('))
      )
    );
    assert.equal(res.results.filter((r) => r.kind === 'chart').length, 2);
  });

  it('executeSheetsEnhancement fails honestly when pie chart readback is missing or no existing spreadsheet is found', async () => {
    const prompt =
      'Add sample expense data showing with graph, pie diagram and in table sheet. Update existing spreadsheet.';
    const enhancement = detectSheetsEnhancementFromPrompt(prompt);

    // Case 1: requireExisting with 0 spreadsheets in Drive -> MUST NOT create a new spreadsheet
    let createAttempted = false;
    const emptyDriveFetch: SheetsWorkspaceApiFetch = async ({ url, method = 'GET' }) => {
      if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && method === 'POST') {
        createAttempted = true;
      }
      return new Response(JSON.stringify({}), { status: 500 });
    };
    const noMatchRes = await executeSheetsEnhancement({
      apiFetch: emptyDriveFetch,
      enhancement,
      userMessage: prompt,
    });
    assert.equal(createAttempted, false);
    assert.equal(noMatchRes.status, 'failed');
    assert.equal(noMatchRes.checks[0].status, 'incomplete');

    // Case 2: Post-write readback omits pie chart -> MUST report failed with incomplete pie_chart check
    const tabs: Array<{
      sheetId: number;
      title: string;
      charts: Array<{ chartId: number; spec: { title?: string; basicChart?: { chartType?: string } } }>;
    }> = [{ sheetId: 1, title: 'Data', charts: [] }];
    const values: Record<string, (string | number)[][]> = {};
    const missingPieFetch: SheetsWorkspaceApiFetch = async ({ url, method = 'GET', body }) => {
      if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
        return new Response(
          JSON.stringify({ files: [{ id: 'sheet_drop_pie', name: 'Expenses' }] }),
          { status: 200 }
        );
      }
      if (url.includes('/spreadsheets/sheet_drop_pie?fields=')) {
        return new Response(
          JSON.stringify({
            spreadsheetId: 'sheet_drop_pie',
            properties: { title: 'Expenses' },
            sheets: tabs.map((t) => ({
              properties: { sheetId: t.sheetId, title: t.title, gridProperties: { rowCount: 100, columnCount: 20 } },
              charts: t.charts,
            })),
          }),
          { status: 200 }
        );
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        const reqs = ((body as { requests?: Record<string, unknown>[] })?.requests ?? []);
        for (const req of reqs) {
          const addSheet = req.addSheet as { properties?: { title?: string } } | undefined;
          if (addSheet?.properties?.title) {
            tabs.push({ sheetId: 20 + tabs.length, title: addSheet.properties.title, charts: [] });
          }
          const addChart = req.addChart as {
            chart?: { spec?: { title?: string; basicChart?: { chartType?: string } } };
          } | undefined;
          // Intentionally drop pie charts to simulate partial backend response
          if (addChart?.chart?.spec?.basicChart) {
            tabs[tabs.length - 1].charts.push({
              chartId: 777,
              spec: addChart.chart.spec,
            });
          }
        }
        return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      }
      if (url.includes('/values/')) {
        const tabName = decodeURIComponent(url.split('/values/')[1].split('?')[0].split(':')[0])
          .split('!')[0]
          .replace(/^'|'$/g, '');
        if (method === 'GET') {
          return new Response(JSON.stringify({ values: values[tabName] ?? [] }), { status: 200 });
        }
        const incoming = ((body as { values?: (string | number)[][] })?.values ?? []);
        values[tabName] = method === 'PUT' ? incoming : [...(values[tabName] ?? []), ...incoming];
        return new Response(JSON.stringify({ updatedRows: incoming.length }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 500 });
    };

    const partialRes = await executeSheetsEnhancement({
      apiFetch: missingPieFetch,
      enhancement,
      userMessage: prompt,
    });
    assert.equal(partialRes.status, 'failed');
    assert.equal(partialRes.checks.find((c) => c.id === 'bar_graph')?.status, 'verified');
    assert.equal(partialRes.checks.find((c) => c.id === 'pie_chart')?.status, 'incomplete');
  });

  it('executeAssistantPlan surfaces verified outcome summary and blocks false completion when chart verification fails', async () => {
    const prompt =
      'Add sample expense data with graph, pie diagram and table in my existing spreadsheet.';
    const enhancement = detectSheetsEnhancementFromPrompt(prompt);
    const connections = makeConnections({
      sheets: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'owner@example.com',
        grantedScopes: [
          'https://www.googleapis.com/auth/spreadsheets',
          'https://www.googleapis.com/auth/drive.metadata.readonly',
        ],
      },
    });

    const tabs: Array<{
      sheetId: number;
      title: string;
      charts: Array<{
        chartId: number;
        spec: {
          title?: string;
          basicChart?: { chartType?: string };
          pieChart?: Record<string, unknown>;
        };
      }>;
    }> = [{ sheetId: 1, title: 'Summary', charts: [] }];
    const values: Record<string, (string | number)[][]> = {};

    const makeMockApi = (includePie: boolean): SheetsWorkspaceApiFetch => async ({ url, method = 'GET', body }) => {
      if (url.startsWith('https://www.googleapis.com/drive/v3/files')) {
        return new Response(
          JSON.stringify({ files: [{ id: 'sheet_e2e_1', name: 'Team Expenses' }] }),
          { status: 200 }
        );
      }
      if (url.includes('/spreadsheets/sheet_e2e_1?fields=')) {
        return new Response(
          JSON.stringify({
            spreadsheetId: 'sheet_e2e_1',
            properties: { title: 'Team Expenses' },
            sheets: tabs.map((t) => ({
              properties: { sheetId: t.sheetId, title: t.title, gridProperties: { rowCount: 500, columnCount: 20 } },
              charts: t.charts,
            })),
          }),
          { status: 200 }
        );
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        const reqs = ((body as { requests?: Record<string, unknown>[] })?.requests ?? []);
        const replies: Record<string, unknown>[] = [];
        for (const req of reqs) {
          const addSheet = req.addSheet as { properties?: { title?: string } } | undefined;
          if (addSheet?.properties?.title) {
            tabs.push({ sheetId: 30 + tabs.length, title: addSheet.properties.title, charts: [] });
          }
          const addChart = req.addChart as {
            chart?: {
              spec?: {
                title?: string;
                basicChart?: { chartType?: string };
                pieChart?: Record<string, unknown>;
              };
            };
          } | undefined;
          if (addChart?.chart?.spec) {
            if (addChart.chart.spec.pieChart && !includePie) continue;
            const cid = 900 + replies.length;
            tabs[tabs.length - 1].charts.push({ chartId: cid, spec: addChart.chart.spec });
            replies.push({ addChart: { chart: { chartId: cid, spec: addChart.chart.spec } } });
          }
        }
        return new Response(JSON.stringify({ replies }), { status: 200 });
      }
      if (url.includes('/values/')) {
        const tabName = decodeURIComponent(url.split('/values/')[1].split('?')[0].split(':')[0])
          .split('!')[0]
          .replace(/^'|'$/g, '');
        if (method === 'GET') {
          return new Response(JSON.stringify({ values: values[tabName] ?? [] }), { status: 200 });
        }
        const incoming = ((body as { values?: (string | number)[][] })?.values ?? []);
        values[tabName] = method === 'PUT' ? incoming : [...(values[tabName] ?? []), ...incoming];
        return new Response(JSON.stringify({ updatedRows: incoming.length }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 500 });
    };

    const okPlan = await executeAssistantPlan({
      uid: 'u_verify_1',
      turnId: 't_verify_ok',
      originalPrompt: prompt,
      steps: [],
      connections,
      timeZone: 'UTC',
      sheetsEnhancement: enhancement,
      sheetsApiFetch: makeMockApi(true),
    });
    assert.equal(okPlan.status, 'completed');
    assert.equal(okPlan.outcome.allRequirementsVerified, true);
    assert.match(okPlan.outcome.savedLocation || '', /Team Expenses/);
    assert.ok(
      okPlan.outcome.links.some((l) => l.href.includes('sheet_e2e_1'))
    );
    assert.equal(okPlan.results.filter((r) => r.kind === 'chart').length, 2);

    // Reset tabs/values and simulate missing pie chart -> MUST NOT report completed
    tabs.splice(1);
    tabs[0].charts = [];
    for (const k of Object.keys(values)) delete values[k];

    const badPlan = await executeAssistantPlan({
      uid: 'u_verify_1',
      turnId: 't_verify_bad',
      originalPrompt: prompt,
      steps: [],
      connections,
      timeZone: 'UTC',
      sheetsEnhancement: enhancement,
      sheetsApiFetch: makeMockApi(false),
    });
    assert.equal(badPlan.status, 'error');
    assert.equal(badPlan.outcome.allRequirementsVerified, false);
    assert.ok(badPlan.outcome.incomplete.some((i) => /pie chart/i.test(i)));
  });

  it('verifyOutcomeAgainstRequirements validates Gmail, Drive, Sheets, and Calendar accurately', () => {
    const verification = verifyOutcomeAgainstRequirements({
      originalPrompt: 'Find emails in Gmail, save to Drive, create a pie chart in Sheets, check Calendar',
      declaredRequirements: [
        'Search Gmail for invoices',
        'Save attachments to Drive folder',
        'Create pie chart in Google Sheets',
        'Check Calendar availability',
      ],
      steps: [
        {
          stepNumber: 1,
          actionType: 'gmail_search_messages',
          serviceId: 'gmail',
          label: 'Search Gmail',
          accessMode: 'read',
          status: 'completed',
        },
        {
          stepNumber: 2,
          actionType: 'calendar_read_events',
          serviceId: 'calendar',
          label: 'Read Calendar',
          accessMode: 'read',
          status: 'completed',
        },
      ],
      results: [
        {
          id: 'sheet_only',
          kind: 'sheet_summary',
          serviceId: 'sheets',
          title: 'Header Only Sheet',
        },
      ],
      approvals: [],
    });

    const gmail = verification.requirements.find((r) => /gmail/i.test(r.requirement));
    const drive = verification.requirements.find((r) => /drive/i.test(r.requirement));
    const sheetChart = verification.requirements.find((r) => /pie chart/i.test(r.requirement));
    const cal = verification.requirements.find((r) => /calendar/i.test(r.requirement));

    assert.equal(gmail?.status, 'verified');
    assert.equal(drive?.status, 'incomplete');
    assert.equal(sheetChart?.status, 'incomplete');
    assert.equal(cal?.status, 'verified');
    assert.equal(verification.outcome.allRequirementsVerified, false);
    assert.equal(verification.outcome.incomplete.length, 2);
  });

  it('creates a November expense spreadsheet with Overview tab FIRST, November dates, Column-A charts, pure pie range, #gid deep link, and zero Drive calls', async () => {
    const prompt =
      'Create a sample spreadsheet in Google sheets of expense sheet of November month with graph, pie diagram  and table ';
    const enh = detectSheetsEnhancementFromPrompt(prompt);

    assert.equal(enh.enabled, true);
    assert.equal(enh.preferExisting, false);
    assert.equal(enh.requireExisting, false);
    assert.equal(enh.targetMonth, 11);
    assert.match(enh.monthLabel || '', /^November \d{4}$/);
    assert.equal(enh.includeBarOrColumnChart, true);
    assert.equal(enh.includePieChart, true);
    assert.equal(enh.chartTypePreference, 'COLUMN');

    assert.equal(extractCurrencyFromPrompt('Show expenses in ₹ INR'), 'INR');
    assert.equal(extractMonthAndYearFromPrompt('budget for Feb 2027').targetMonth, 2);
    assert.equal(extractMonthAndYearFromPrompt('budget for Feb 2027').targetYear, 2027);

    let driveCalls = 0;
    let createdBody: {
      properties?: { title?: string };
      sheets?: Array<{ properties?: { title?: string; index?: number } }>;
    } | null = null;
    const chartRequests: Record<string, unknown>[] = [];
    const tabs: Array<{
      sheetId: number;
      title: string;
      charts: Array<{
        chartId: number;
        spec: {
          title?: string;
          basicChart?: { chartType?: string };
          pieChart?: Record<string, unknown>;
        };
      }>;
    }> = [];
    const values: Record<string, (string | number)[][]> = {};

    const apiFetch: SheetsWorkspaceApiFetch = async ({ url, method = 'GET', body }) => {
      if (url.startsWith('https://www.googleapis.com/drive/')) {
        driveCalls += 1;
        return new Response(JSON.stringify({ files: [] }), { status: 500 });
      }
      if (url === 'https://sheets.googleapis.com/v4/spreadsheets' && method === 'POST') {
        createdBody = body as typeof createdBody;
        for (const s of createdBody?.sheets ?? []) {
          tabs.push({
            sheetId: (s.properties?.index ?? 0) === 0 ? 1001 : 2002,
            title: s.properties?.title || 'Sheet1',
            charts: [],
          });
        }
        return new Response(
          JSON.stringify({
            spreadsheetId: 'nov_sheet_99',
            properties: { title: createdBody?.properties?.title },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/spreadsheets/nov_sheet_99?fields=')) {
        return new Response(
          JSON.stringify({
            spreadsheetId: 'nov_sheet_99',
            properties: { title: createdBody?.properties?.title },
            sheets: tabs.map((t) => ({
              properties: {
                sheetId: t.sheetId,
                title: t.title,
                gridProperties: { rowCount: 100, columnCount: 10 },
              },
              charts: t.charts,
            })),
          }),
          { status: 200 }
        );
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        const reqs = ((body as { requests?: Record<string, unknown>[] })?.requests ?? []);
        const replies: Record<string, unknown>[] = [];
        for (const req of reqs) {
          const addChart = req.addChart as {
            chart?: {
              spec?: {
                title?: string;
                basicChart?: { chartType?: string };
                pieChart?: Record<string, unknown>;
              };
              position?: { overlayPosition?: { anchorCell?: { sheetId?: number; columnIndex?: number } } };
            };
          } | undefined;
          if (addChart?.chart?.spec) {
            chartRequests.push(addChart as Record<string, unknown>);
            const cid = 400 + chartRequests.length;
            tabs[0].charts.push({ chartId: cid, spec: addChart.chart.spec });
            replies.push({ addChart: { chart: { chartId: cid, spec: addChart.chart.spec } } });
          }
        }
        return new Response(JSON.stringify({ replies }), { status: 200 });
      }
      if (url.includes('/values/')) {
        const tabName = decodeURIComponent(url.split('/values/')[1].split('?')[0].split(':')[0])
          .split('!')[0]
          .replace(/^'|'$/g, '');
        if (method === 'GET') {
          return new Response(JSON.stringify({ values: values[tabName] ?? [] }), { status: 200 });
        }
        const incoming = ((body as { values?: (string | number)[][] })?.values ?? []);
        values[tabName] = method === 'PUT' ? incoming : [...(values[tabName] ?? []), ...incoming];
        return new Response(JSON.stringify({ updatedRows: incoming.length }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 500 });
    };

    const res = await executeSheetsEnhancement({
      apiFetch,
      enhancement: enh,
      userMessage: prompt,
    });

    assert.equal(driveCalls, 0);
    assert.equal(res.status, 'completed');
    assert.equal(res.usedExisting, false);
    assert.match(res.spreadsheetTitle || '', /November \d{4} Expense Report/);
    assert.equal(tabs[0].title, 'Overview');
    assert.equal(tabs[1].title, 'Expenses Data');
    assert.match(res.spreadsheetUrl || '', /#gid=1001$/);

    // Every sample data date MUST be in November (not December!)
    const dataRows = (values['Expenses Data'] ?? []).slice(1).filter((r) => r[0] !== 'Total');
    assert.equal(dataRows.length, 12);
    assert.ok(dataRows.every((r) => /^\d{4}-11-\d{2}$/.test(String(r[0]))));

    // Both charts anchored on tab 0 (Overview) at Column A (columnIndex: 0)
    assert.equal(chartRequests.length, 2);
    for (const ch of chartRequests) {
      const anchor = (ch as {
        chart?: {
          position?: { overlayPosition?: { anchorCell?: { sheetId?: number; columnIndex?: number } } };
        };
      }).chart?.position?.overlayPosition?.anchorCell;
      assert.equal(anchor?.sheetId, 1001);
      assert.equal(anchor?.columnIndex, 0);
    }

    // Pie chart uses pure data row range (rowIndex 6, NOT header row 5) + LABELED_LEGEND
    const pieReq = chartRequests.find((c) =>
      Boolean((c as { chart?: { spec?: { pieChart?: unknown } } }).chart?.spec?.pieChart)
    ) as {
      chart?: {
        spec?: {
          pieChart?: {
            legendPosition?: string;
            domain?: { sourceRange?: { sources?: Array<{ startRowIndex?: number }> } };
          };
        };
      };
    };
    assert.equal(pieReq?.chart?.spec?.pieChart?.legendPosition, 'LABELED_LEGEND');
    assert.equal(pieReq?.chart?.spec?.pieChart?.domain?.sourceRange?.sources?.[0]?.startRowIndex, 6);
    assert.ok(res.checks.every((c) => c.status === 'verified'));
  });

  it('emits real-time backend stages via onStage and builds rich summaries with skipped duplicates and partial failures', async () => {
    const emittedStages: AssistantExecutionStage[] = [];
    const connections = makeConnections({
      gmail: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'user@example.com',
        grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      },
      drive: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'user@example.com',
        grantedScopes: [
          'https://www.googleapis.com/auth/drive.file',
          'https://www.googleapis.com/auth/drive.metadata.readonly',
        ],
      },
    });

    const steps = sanitizeAssistantSteps([
      { actionType: 'gmail_search_messages', label: 'Search Gmail for invoices' },
      { actionType: 'drive_save_attachment', label: 'Save PDF attachments to Drive' },
    ]);

    const res = await executeAssistantPlan({
      uid: 'stage_user_1',
      turnId: 'turn_stages_1',
      originalPrompt: "Find today's invoice emails and save their PDF attachments in Drive.",
      steps,
      connections,
      timeZone: 'UTC',
      callbacks: {
        onStage: (stage) => {
          emittedStages.push(stage);
        },
      },
      stepRunner: async (step, ctx) => {
        if (step.actionType === 'gmail_search_messages') {
          ctx.gmailMessages.push(
            {
              id: 'm1',
              threadId: 'th1',
              subject: 'Invoice #101',
              from: 'billing@acme.test',
              dateHeader: '2026-12-21',
              labelIds: ['INBOX'],
              isImportant: false,
              isUnread: true,
              internalDateMs: 1766275200000,
              snippet: 'Invoice attached',
              bodyText: 'Invoice attached',
              attachments: [{ attachmentId: 'a1', filename: 'inv_101.pdf', mimeType: 'application/pdf', size: 1000 }],
            },
            {
              id: 'm2',
              threadId: 'th2',
              subject: 'Invoice #102',
              from: 'billing@beta.test',
              dateHeader: '2026-12-21',
              labelIds: ['INBOX'],
              isImportant: false,
              isUnread: true,
              internalDateMs: 1766275200000,
              snippet: 'Invoice attached',
              bodyText: 'Invoice attached',
              attachments: [{ attachmentId: 'a2', filename: 'inv_102.pdf', mimeType: 'application/pdf', size: 1000 }],
            }
          );
          return { outcomeStatus: 'succeeded', detail: 'Matched 2 invoice emails.', itemsProcessed: 2 };
        }
        ctx.onProgress?.({
          stageKey: 'checking_duplicates',
          label: 'Checking previously processed attachments',
          detail: 'Checking ledger for 2 PDF attachment(s)',
          status: 'in_progress',
        });
        ctx.onProgress?.({
          stageKey: 'checking_duplicates',
          label: 'Checking previously processed attachments',
          detail: '1 already saved, 1 new',
          status: 'completed',
        });
        ctx.skippedDuplicates.push({
          dedupeKey: 'dup_inv_101',
          messageId: 'm1',
          vendor: 'inv_101.pdf',
          invoiceNumber: '101',
          reason: 'Already saved earlier in My Drive / Business / December Invoices',
        });
        ctx.attachmentFilingResults = [
          {
            messageId: 'm2',
            attachmentId: 'a2',
            sender: 'billing@beta.test',
            attachmentFilename: 'inv_102.pdf',
            fileType: 'PDF',
            mimeType: 'application/pdf',
            status: 'uploaded',
            folderId: 'fld_dec',
            folderName: 'December Invoices',
            folderPath: 'My Drive / Business / December Invoices',
            folderResolution: 'reused',
            driveFileId: 'drv_102',
            webViewLink: 'https://drive.google.com/file/d/drv_102/view',
          },
        ];
        ctx.onProgress?.({
          stageKey: 'upload_verified',
          label: 'Verifying successful uploads',
          detail: 'Confirmed inv_102.pdf in My Drive / Business / December Invoices',
          status: 'completed',
        });
        return { outcomeStatus: 'succeeded', detail: 'Saved 1 new PDF attachment.', itemsProcessed: 1 };
      },
    });

    assert.equal(res.status, 'completed');
    assert.ok(emittedStages.some((s) => s.stageKey === 'checking_duplicates' && s.status === 'completed'));
    assert.ok(emittedStages.some((s) => s.stageKey === 'upload_verified' && s.status === 'completed'));
    assert.equal(res.breakdown.skippedDuplicates.length, 1);
    assert.equal(res.breakdown.destinationFolders[0].path, 'My Drive / Business / December Invoices');
    assert.equal(res.breakdown.destinationFolders[0].count, 1);
    assert.match(res.summary, /Completed successfully\./);
    assert.match(res.summary, /Found 2 matching emails\./);
    assert.match(res.summary, /Saved 1 new file to My Drive \/ Business \/ December Invoices\./);
    assert.match(res.summary, /1 duplicate attachment was already saved and was skipped\./);

    const partial = buildHonestExecutionSummary({
      steps: [
        {
          stepNumber: 1,
          actionType: 'gmail_search_messages',
          serviceId: 'gmail',
          label: 'Search Gmail',
          accessMode: 'read',
          status: 'completed',
        },
        {
          stepNumber: 2,
          actionType: 'drive_save_attachment',
          serviceId: 'drive',
          label: 'Save PDF to Drive',
          accessMode: 'write',
          status: 'failed',
          detail: 'Drive storage quota exceeded',
        },
      ],
      results: [],
      approvals: [],
    });
    assert.equal(partial.status, 'error');
    assert.match(partial.summary, /Partially completed \(1 succeeded, 1 failed\)/);
    assert.match(partial.summary, /Succeeded: Search Gmail/);
    assert.match(partial.summary, /Failed: Save PDF to Drive: Drive storage quota exceeded/);
    assert.ok(typeof buildExecutionBreakdown === 'function');
  });

  it('stores conversations and executions separately, deduplicates repeated checks, and isolates history per user', async () => {
    resetAssistantHistoryBuffersForTests();

    const baseBreakdown = {
      completedActions: [{ label: 'Search Gmail', count: 2, serviceId: 'gmail' as const }],
      skippedDuplicates: [{ title: 'inv_101.pdf', reason: 'Already saved', serviceId: 'drive' as const }],
      failedActions: [],
      pendingApprovals: [],
      destinationFolders: [{ name: 'December Invoices', path: 'My Drive / Business / December Invoices', count: 1 }],
      resourceLinks: [{ label: 'inv_102.pdf', href: 'https://drive.google.com/file/d/drv_102/view', serviceId: 'drive' as const }],
    };

    const conv = await upsertAssistantConversationTurn({
      uid: 'hist_user_a',
      conversationId: 'conv_alpha_01',
      turnId: 'turn_a1',
      userText: "Find today's invoice emails and save PDFs",
      assistantMessage: {
        id: 'asst_a1',
        role: 'assistant',
        text: 'Completed successfully.',
        createdAtMs: Date.now(),
        status: 'completed',
        breakdown: baseBreakdown,
      },
      skipFirestore: true,
    });
    assert.equal(conv.id, 'conv_alpha_01');
    assert.equal(conv.messageCount, 2);

    const firstExec = await recordAssistantExecution({
      uid: 'hist_user_a',
      conversationId: 'conv_alpha_01',
      turnId: 'turn_a1',
      requestedPrompt: "Find today's invoice emails and save PDFs",
      status: 'completed',
      summary: 'Found 2 emails.',
      stages: [],
      breakdown: baseBreakdown,
      requirements: [],
      outcome: {
        requested: "Find today's invoice emails and save PDFs",
        completed: ['Search Gmail'],
        links: [],
        incomplete: [],
        allRequirementsVerified: true,
      },
      skipFirestore: true,
    });
    assert.equal(firstExec.deduplicatedFromExisting, false);
    assert.equal(firstExec.record.occurrenceCount, 1);

    const repeatExec = await recordAssistantExecution({
      uid: 'hist_user_a',
      conversationId: 'conv_alpha_01',
      turnId: 'turn_a2',
      requestedPrompt: "  find   today's invoice emails and save pdfs ",
      status: 'completed',
      summary: 'Found 2 emails.',
      stages: [],
      breakdown: baseBreakdown,
      requirements: [],
      outcome: {
        requested: "Find today's invoice emails and save PDFs",
        completed: ['Search Gmail'],
        links: [],
        incomplete: [],
        allRequirementsVerified: true,
      },
      skipFirestore: true,
    });
    assert.equal(repeatExec.deduplicatedFromExisting, true);
    assert.equal(repeatExec.record.id, firstExec.record.id);
    assert.equal(repeatExec.record.occurrenceCount, 2);

    const newExec = await recordAssistantExecution({
      uid: 'hist_user_a',
      conversationId: 'conv_alpha_01',
      turnId: 'turn_a3',
      requestedPrompt: "Find today's invoice emails and save PDFs",
      status: 'completed',
      summary: 'Saved 1 additional PDF.',
      stages: [],
      breakdown: {
        ...baseBreakdown,
        destinationFolders: [{ name: 'December Invoices', path: 'My Drive / Business / December Invoices', count: 2 }],
      },
      requirements: [],
      outcome: {
        requested: "Find today's invoice emails and save PDFs",
        completed: ['Search Gmail', 'Save PDFs'],
        links: [],
        incomplete: [],
        allRequirementsVerified: true,
      },
      skipFirestore: true,
    });
    assert.equal(newExec.deduplicatedFromExisting, false);
    assert.notEqual(newExec.record.id, firstExec.record.id);

    const userAConvs = await listAssistantConversations('hist_user_a');
    const userAExecs = await listAssistantExecutions('hist_user_a');
    assert.equal(userAConvs.length, 1);
    assert.equal(userAExecs.length, 2);

    assert.equal((await listAssistantConversations('hist_user_b')).length, 0);
    assert.equal((await listAssistantExecutions('hist_user_b')).length, 0);
    assert.equal(await getAssistantConversation('hist_user_b', 'conv_alpha_01'), null);

    const unauth = await assistantHistoryGet(
      new NextRequest('https://flowpilot.example.test/api/assistant/history')
    );
    assert.equal(unauth.status, 401);

    const tokenA = createSessionToken({
      uid: 'hist_user_a',
      email: 'a@example.com',
      displayName: 'User A',
      emailVerified: true,
      onboardingCompleted: true,
      signInProvider: 'password',
    });

    const badId = await assistantHistoryGet(
      new NextRequest('https://flowpilot.example.test/api/assistant/history?conversationId=x', {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenA}` },
      })
    );
    assert.equal(badId.status, 400);

    const missing = await assistantHistoryGet(
      new NextRequest('https://flowpilot.example.test/api/assistant/history?conversationId=conv_missing_99', {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenA}` },
      })
    );
    assert.equal(missing.status, 404);

    const listRes = await assistantHistoryGet(
      new NextRequest('https://flowpilot.example.test/api/assistant/history', {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${tokenA}` },
      })
    );
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      conversations: unknown[];
      executions: unknown[];
    };
    assert.equal(listBody.conversations.length, 1);
    assert.equal(listBody.executions.length, 2);

    const delRes = await assistantHistoryDelete(
      new NextRequest('https://flowpilot.example.test/api/assistant/history?conversationId=conv_alpha_01', {
        method: 'DELETE',
        headers: {
          host: 'flowpilot.example.test',
          origin: 'https://flowpilot.example.test',
          cookie: `${SESSION_COOKIE_NAME}=${tokenA}`,
        },
      })
    );
    assert.equal(delRes.status, 200);
    assert.equal((await listAssistantConversations('hist_user_a')).length, 0);
    assert.equal((await listAssistantExecutions('hist_user_a')).length, 2);

    await deleteAssistantConversation('hist_user_a', 'conv_alpha_01');
  });

  it('matches misspelled spreadsheet names, builds multipart XLSX emails without [FP-Key], signs off with real user name, and uses unique per-step dedupe headers', () => {
    // 1. Typo-tolerant Drive spreadsheet matching ("expanse tracker" -> "Expense Tracker")
    assert.ok(
      scoreSpreadsheetTitleMatch('Expense Tracker', 'expanse tracker') >= 70,
      'Expected typo "expanse tracker" to strongly match "Expense Tracker"'
    );
    assert.ok(
      scoreSpreadsheetTitleMatch('Expenses Tracker 2026', 'expanse tracker') >= 55,
      'Expected pluralized title with year to match'
    );
    assert.equal(
      scoreSpreadsheetTitleMatch('Student Attendance Log', 'expanse tracker'),
      0
    );

    const hint = extractSpreadsheetSearchHint({
      instructionSummary:
        'Send expanse tracker spreadsheet from my google sheet to kadamrajendra1958@gmail.com in Gmail. And after sending write a small Thanking message',
    });
    assert.match(hint, /expanse tracker/i);

    // 2. Step-unique idempotency headers even with long shared assistant:uid:turnId prefix
    const keyStep2 = 'assistant:aq6taU9zX1kL2mN3pQ4rS5tU6vW7:t_abc123456:step:2:gmail_send_email';
    const keyStep3 = 'assistant:aq6taU9zX1kL2mN3pQ4rS5tU6vW7:t_abc123456:step:3:gmail_send_email';
    assert.equal(keyStep2.slice(0, 32), keyStep3.slice(0, 32)); // demonstrates old bug
    const h2 = computeStepIdempotencyHeader(keyStep2);
    const h3 = computeStepIdempotencyHeader(keyStep3);
    assert.notEqual(h2, h3);
    assert.match(h2, /^fp-[0-9a-f]{24}$/);
    assert.equal(h2, computeStepIdempotencyHeader(keyStep2)); // deterministic on retry

    // 3. Correctly distinguishes spreadsheet-send step vs follow-up thank-you step
    const prompt =
      'Send expanse tracker spreadsheet from my google sheet to kadamrajendra1958@gmail.com in Gmail. And after sending write a small Thanking message';
    assert.equal(
      shouldAttachSpreadsheetToEmail({
        stepLabel: 'Send Expense Tracker Spreadsheet',
        stepDescription: 'Send the expense tracker spreadsheet details to kadamrajendra1958@gmail.com.',
        instructionSummary: prompt,
        hasLoadedSpreadsheet: true,
      }),
      true
    );
    assert.equal(
      isThankYouFollowUpEmail({
        stepLabel: 'Send Thanking Message',
        stepDescription: 'Send a short thanking message to kadamrajendra1958@gmail.com.',
        subject: 'Thank You',
      }),
      true
    );
    assert.equal(
      shouldAttachSpreadsheetToEmail({
        stepLabel: 'Send Thanking Message',
        stepDescription: 'Send a short thanking message to kadamrajendra1958@gmail.com.',
        subject: 'Thank You',
        instructionSummary: prompt,
        hasLoadedSpreadsheet: true,
      }),
      false
    );

    // 4. Sign-off normalization strips [FP-Key:...] and uses authenticated user name
    const cleanedBody = normalizeEmailBodySignOff(
      'Hello,\n\nPlease find attached the expense tracker spreadsheet as requested.\n\nBest regards,\n\n[FP-Key:assistant:aq6taU]',
      'EASE LIFE'
    );
    assert.ok(!cleanedBody.includes('FP-Key'));
    assert.ok(cleanedBody.endsWith('Best regards,\nEASE LIFE'));

    const cleanedPlaceholder = normalizeEmailBodySignOff(
      'Hi,\n\nThank you for your time.\n\nWarm regards,\n[Your Name]',
      'EASE LIFE'
    );
    assert.ok(!cleanedPlaceholder.includes('[Your Name]'));
    assert.ok(cleanedPlaceholder.endsWith('Warm regards,\nEASE LIFE'));

    // Exact literal reply untouched
    assert.equal(normalizeEmailBodySignOff('Received', 'EASE LIFE'), 'Received');

    // 5. Google Sheet link insertion + multipart MIME XLSX attachment + CRLF header safety
    const withLink = appendSpreadsheetLinkIfMissing(
      cleanedBody,
      'Expense Tracker',
      'https://docs.google.com/spreadsheets/d/sheet123/edit'
    );
    assert.ok(withLink.includes('https://docs.google.com/spreadsheets/d/sheet123/edit'));
    assert.ok(withLink.indexOf('docs.google.com') < withLink.indexOf('Best regards,'));

    const fakeZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    assert.equal(isValidZipArchiveBytes(fakeZip), true);
    assert.equal(isValidZipArchiveBytes(Buffer.from('{"error":"forbidden"}')), false);

    const safeFile = sanitizeAttachmentFilename('Expense/Tracker: 2026\r\nEvil', '.xlsx');
    assert.ok(!safeFile.includes('\r') && !safeFile.includes('\n') && !safeFile.includes('/'));
    assert.ok(safeFile.endsWith('.xlsx'));

    const mime = buildRawMimeEmail({
      to: 'kadamrajendra1958@gmail.com\r\nBcc: evil@example.com',
      subject: 'Expense Tracker Spreadsheet',
      bodyText: withLink,
      idempotencyHeader: h2,
      attachment: {
        filename: safeFile,
        contentType: XLSX_MIME_TYPE,
        dataBase64: fakeZip.toString('base64'),
      },
    });
    assert.ok(mime.includes(`X-FlowPilot-Idempotency: ${h2}`));
    assert.ok(!mime.includes('[FP-Key:'));
    assert.ok(mime.includes('Content-Type: multipart/mixed;'));
    assert.ok(mime.includes(`Content-Disposition: attachment; filename="${safeFile}"`));
    assert.ok(!mime.includes('\r\nBcc:'));
    assert.ok(mime.includes('Best regards,\r\nEASE LIFE'));
  });

  it('extractPromptRequirements and verifyOutcomeAgainstRequirements accurately verify spreadsheet-send + thank-you flows', async () => {
    const prompt =
      'Send expanse tracker spreadsheet from my google sheet to kadamrajendra1958@gmail.com in Gmail. And after sending write a small Thanking message';
    const reqs = extractPromptRequirements(prompt);
    assert.ok(reqs.some((r) => /locate/i.test(r) && /spreadsheet/i.test(r)));
    assert.ok(reqs.some((r) => /attachment/i.test(r) && /gmail/i.test(r)));
    assert.ok(reqs.some((r) => /thanking/i.test(r) && /gmail/i.test(r)));
    assert.ok(!reqs.some((r) => /create or populate/i.test(r)));

    // Missing attachment & missing thank-you MUST be marked incomplete
    const incompleteCheck = verifyOutcomeAgainstRequirements({
      originalPrompt: prompt,
      declaredRequirements: reqs,
      steps: [
        {
          stepNumber: 1,
          actionType: 'sheets_read_data',
          serviceId: 'sheets',
          label: 'Inspect Expense Tracker Spreadsheet',
          accessMode: 'read',
          status: 'failed',
          detail: 'Target spreadsheet could not be found.',
        },
        {
          stepNumber: 2,
          actionType: 'gmail_send_email',
          serviceId: 'gmail',
          label: 'Send Expense Tracker Spreadsheet',
          accessMode: 'write',
          status: 'completed',
        },
      ],
      results: [
        {
          id: 'sent:msg1',
          kind: 'email',
          serviceId: 'gmail',
          title: 'Sent: Expense Tracker Spreadsheet',
          subtitle: 'To: kadamrajendra1958@gmail.com',
        },
      ],
      approvals: [],
    });
    assert.equal(incompleteCheck.outcome.allRequirementsVerified, false);
    assert.equal(incompleteCheck.outcome.incomplete.length, 3);

    // Verified spreadsheet + real attachment + separate thank-you email -> ALL verified!
    const okCheck = verifyOutcomeAgainstRequirements({
      originalPrompt: prompt,
      declaredRequirements: reqs,
      steps: [
        {
          stepNumber: 1,
          actionType: 'sheets_read_data',
          serviceId: 'sheets',
          label: 'Locate Expense Tracker Spreadsheet',
          accessMode: 'read',
          status: 'completed',
        },
        {
          stepNumber: 2,
          actionType: 'gmail_send_email',
          serviceId: 'gmail',
          label: 'Send Expense Tracker Spreadsheet',
          accessMode: 'write',
          status: 'completed',
        },
        {
          stepNumber: 3,
          actionType: 'gmail_send_email',
          serviceId: 'gmail',
          label: 'Send Thanking Message',
          accessMode: 'write',
          status: 'completed',
        },
      ],
      results: [
        {
          id: 'sent:msg1',
          kind: 'email',
          serviceId: 'gmail',
          title: 'Sent: Expense Tracker Spreadsheet',
          subtitle: 'To: kadamrajendra1958@gmail.com · Attached: Expense Tracker.xlsx',
          meta: '1 attachment',
        },
        {
          id: 'sent:msg2',
          kind: 'email',
          serviceId: 'gmail',
          title: 'Sent: Thank You',
          subtitle: 'To: kadamrajendra1958@gmail.com',
        },
      ],
      approvals: [],
    });
    assert.equal(okCheck.outcome.allRequirementsVerified, true);
    assert.equal(okCheck.outcome.completed.length, 3);

    // executeAssistantPlan skips thank-you step when preceding spreadsheet email fails
    let step3Ran = false;
    const execRes = await executeAssistantPlan({
      uid: 'u_skip_thanks_1',
      turnId: 't_skip_thanks_1',
      originalPrompt: prompt,
      senderDisplayName: 'EASE LIFE',
      approvedStepNumbers: [2, 3],
      steps: [
        {
          stepNumber: 2,
          actionType: 'gmail_send_email',
          serviceId: 'gmail',
          label: 'Send Expense Tracker Spreadsheet',
          description: 'Send Expense Tracker spreadsheet to kadamrajendra1958@gmail.com',
          accessMode: 'write',
          requiresApproval: true,
          riskLevel: 'high',
          config: { recipient: 'kadamrajendra1958@gmail.com', attachSpreadsheet: true },
        },
        {
          stepNumber: 3,
          actionType: 'gmail_send_email',
          serviceId: 'gmail',
          label: 'Send Thanking Message',
          description: 'Send a small thanking message after sending.',
          accessMode: 'write',
          requiresApproval: true,
          riskLevel: 'high',
          config: { recipient: 'kadamrajendra1958@gmail.com', replySubject: 'Thank You', attachSpreadsheet: false },
        },
      ],
      connections: makeConnections({
        gmail: {
          status: 'connected',
          hasRefreshToken: true,
          accountEmail: 'easelife2025@gmail.com',
          grantedScopes: [
            'https://www.googleapis.com/auth/gmail.send',
            'https://www.googleapis.com/auth/gmail.readonly',
          ],
        },
      }),
      timeZone: 'UTC',
      stepRunner: async (step) => {
        if (step.stepNumber === 2) {
          return {
            outcomeStatus: 'failed',
            detail: 'Spreadsheet "Expense Tracker" could not be found in Google Drive.',
            itemsProcessed: 0,
          };
        }
        step3Ran = true;
        return { outcomeStatus: 'succeeded', detail: 'sent', itemsProcessed: 1 };
      },
    });
    assert.equal(step3Ran, false);
    assert.equal(execRes.status, 'error');
    assert.equal(execRes.steps[1].status, 'blocked');
    assert.match(execRes.steps[1].detail || '', /Skipped follow-up thanking message/i);
  });

  it('builds deterministic spreadsheet & thank-you emails using real metadata and sender name without placeholders', () => {
    const coverBody = buildSpreadsheetAttachmentEmailBody({
      recipient: 'kadamrajendra1958@gmail.com',
      spreadsheetTitle: 'Expense Tracker 2026',
      attachmentFilename: 'Expense Tracker 2026.xlsx',
      webViewLink: 'https://docs.google.com/spreadsheets/d/abc123/edit',
      senderDisplayName: 'EASE LIFE',
    });
    assert.match(coverBody, /Expense Tracker 2026\.xlsx/);
    assert.match(coverBody, /https:\/\/docs\.google\.com\/spreadsheets\/d\/abc123\/edit/);
    assert.match(coverBody, /Best regards,\nEASE LIFE$/);
    assert.ok(!/\[FP-Key|\[Your Name\]/i.test(coverBody));

    const thanksBody = buildThankYouFollowUpEmailBody({
      spreadsheetTitle: 'Expense Tracker 2026',
      senderDisplayName: 'EASE LIFE',
    });
    assert.match(thanksBody, /Thank you/i);
    assert.match(thanksBody, /Best regards,\nEASE LIFE$/);
    assert.ok(!/\battached?\b|\.xlsx/i.test(thanksBody));
  });

  it('validates real Gmail message IDs and retries POST sends safely without duplicates', async () => {
    assert.equal(isValidGmailMessageId(''), false);
    assert.equal(isValidGmailMessageId('sent'), false);
    assert.equal(isValidGmailMessageId('SENT'), false);
    assert.equal(isValidGmailMessageId('ab'), false);
    assert.equal(isValidGmailMessageId('1a29db4565dc4857'), true);

    // 1. Transient 503 where first attempt did NOT land -> retries with backoff and succeeds
    let sendCalls1 = 0;
    const delays1: number[] = [];
    const okRetry = await sendGmailMessageWithSafeRetry({
      maxAttempts: 3,
      baseDelayMs: 100,
      sleepFn: async (ms) => {
        delays1.push(ms);
      },
      verifyAlreadySent: async () => null,
      sendFn: async () => {
        sendCalls1 += 1;
        if (sendCalls1 === 1) {
          return { status: 503, retryable: true, errorMessage: 'Backend Error' };
        }
        return { status: 200, id: '1a29db4565dc4857', retryable: false };
      },
    });
    assert.equal(sendCalls1, 2);
    assert.equal(delays1.length, 1);
    assert.ok(delays1[0] >= 100);
    assert.equal(okRetry.id, '1a29db4565dc4857');
    assert.equal(okRetry.verifiedVia, 'send_response');

    // 2. Transient 504 where first attempt DID land remotely -> catches via Sent check, ZERO duplicate send
    let sendCalls2 = 0;
    const deduped = await sendGmailMessageWithSafeRetry({
      maxAttempts: 3,
      baseDelayMs: 100,
      sleepFn: async () => {},
      verifyAlreadySent: async () => ({ id: '1a99existing999', source: 'sent_search' }),
      sendFn: async () => {
        sendCalls2 += 1;
        return { status: 504, retryable: true, errorMessage: 'Timeout' };
      },
    });
    assert.equal(sendCalls2, 1);
    assert.equal(deduped.id, '1a99existing999');
    assert.equal(deduped.verifiedVia, 'sent_search');

    // 3. HTTP 200 without a real message ID (or fake "sent") -> MUST throw instead of marking sent
    await assert.rejects(
      () =>
        sendGmailMessageWithSafeRetry({
          maxAttempts: 2,
          sleepFn: async () => {},
          verifyAlreadySent: async () => null,
          sendFn: async () => ({ status: 200, id: 'sent', retryable: false }),
        }),
      /without a valid message ID/i
    );

    // 4. Non-retryable 403 stops after 1 attempt
    let sendCalls4 = 0;
    await assert.rejects(
      () =>
        sendGmailMessageWithSafeRetry({
          maxAttempts: 3,
          sleepFn: async () => {},
          verifyAlreadySent: async () => null,
          sendFn: async () => {
            sendCalls4 += 1;
            return { status: 403, retryable: false, errorMessage: 'Insufficient permission' };
          },
        }),
      /Insufficient permission/i
    );
    assert.equal(sendCalls4, 1);
  });

  it('attributes Gemini AI vs Google Drive/Gmail API failures accurately and never misleads users to reconnect Gmail for AI errors', async () => {
    const geminiRecovery = classifyFailureRecovery(
      'Our AI service is experiencing heavy traffic right now. Please try again in a few seconds.',
      'gmail',
      { errorSource: 'gemini_ai', errorStatus: 503 }
    );
    assert.equal(geminiRecovery.errorSource, 'gemini_ai');
    assert.equal(geminiRecovery.retryable, true);
    assert.match(geminiRecovery.recoveryHint, /gemini ai/i);
    assert.ok(!/reconnect gmail/i.test(geminiRecovery.recoveryHint));

    const driveRecovery = classifyFailureRecovery(
      'Google Drive rate limit exceeded while exporting spreadsheet.',
      'gmail',
      { errorSource: 'drive_api', errorStatus: 429 }
    );
    assert.equal(driveRecovery.errorSource, 'drive_api');
    assert.equal(driveRecovery.retryable, true);
    assert.match(driveRecovery.recoveryHint, /google drive/i);

    const gmailConn = makeConnections({
      gmail: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'easelife2025@gmail.com',
        grantedScopes: [
          'https://www.googleapis.com/auth/gmail.send',
          'https://www.googleapis.com/auth/gmail.readonly',
        ],
      },
    });
    const res = await executeAssistantPlan({
      uid: 'u_err_src_1',
      turnId: 't_err_src_1',
      originalPrompt: 'Send a custom reply in Gmail',
      approvedStepNumbers: [1],
      steps: [
        {
          stepNumber: 1,
          actionType: 'gmail_send_email',
          serviceId: 'gmail',
          label: 'Send Gmail reply',
          description: 'Send custom contextual reply',
          accessMode: 'write',
          requiresApproval: true,
          riskLevel: 'high',
          config: { recipient: 'kadamrajendra1958@gmail.com' },
        },
      ],
      connections: gmailConn,
      timeZone: 'UTC',
      stepRunner: async () => {
        throw new GoogleExecutorError(
          'Gemini AI service unavailable (503 Service Unavailable). Gmail was not called.',
          {
            httpStatus: 503,
            retryable: true,
            serviceId: 'gmail',
            errorSource: 'gemini_ai',
          }
        );
      },
    });
    assert.equal(res.status, 'error');
    assert.equal(res.steps[0].errorSource, 'gemini_ai');
    assert.equal(res.steps[0].errorStatus, 503);
    assert.equal(res.breakdown.failedActions[0].errorSource, 'gemini_ai');
    assert.equal(res.breakdown.failedActions[0].errorStatus, 503);
  });

  it('strictly gates follow-up thank-you email on verified spreadsheet send with real Gmail ID & attachment', async () => {
    const gmailConn = makeConnections({
      gmail: {
        status: 'connected',
        hasRefreshToken: true,
        accountEmail: 'easelife2025@gmail.com',
        grantedScopes: [
          'https://www.googleapis.com/auth/gmail.send',
          'https://www.googleapis.com/auth/gmail.readonly',
        ],
      },
    });
    const baseSteps: AssistantPlannedStep[] = [
      {
        stepNumber: 2,
        actionType: 'gmail_send_email',
        serviceId: 'gmail',
        label: 'Send Expense Tracker Spreadsheet',
        description: 'Send Expense Tracker spreadsheet to kadamrajendra1958@gmail.com',
        accessMode: 'write',
        requiresApproval: true,
        riskLevel: 'high',
        config: { recipient: 'kadamrajendra1958@gmail.com', attachSpreadsheet: true },
      },
      {
        stepNumber: 3,
        actionType: 'gmail_send_email',
        serviceId: 'gmail',
        label: 'Send Thanking Message',
        description: 'Write a short thanking message after sending.',
        accessMode: 'write',
        requiresApproval: true,
        riskLevel: 'high',
        config: { recipient: 'kadamrajendra1958@gmail.com', replySubject: 'Thank You', attachSpreadsheet: false },
      },
    ];

    // Case A: Step 2 reports succeeded WITHOUT attachment/real ID -> Step 3 MUST be blocked
    let thanksRanA = false;
    const resA = await executeAssistantPlan({
      uid: 'u_gate_a',
      turnId: 't_gate_a',
      originalPrompt: 'Send expense tracker spreadsheet and thank them after',
      approvedStepNumbers: [2, 3],
      steps: baseSteps,
      connections: gmailConn,
      timeZone: 'UTC',
      stepRunner: async (step, ctx) => {
        if (step.stepNumber === 2) {
          ctx.sentMessages.push({ id: 'sent', to: 'kadamrajendra1958@gmail.com', subject: 'Expense Tracker' });
          return { outcomeStatus: 'succeeded', detail: 'pretended sent', itemsProcessed: 1 };
        }
        thanksRanA = true;
        return { outcomeStatus: 'succeeded', detail: 'thanks', itemsProcessed: 1 };
      },
    });
    assert.equal(thanksRanA, false);
    assert.equal(resA.steps[1].status, 'blocked');

    // Case B: Step 2 unapproved, only Step 3 approved -> Step 3 MUST wait/block
    let thanksRanB = false;
    const resB = await executeAssistantPlan({
      uid: 'u_gate_b',
      turnId: 't_gate_b',
      originalPrompt: 'Send expense tracker spreadsheet and thank them after',
      approvedStepNumbers: [3],
      steps: baseSteps,
      connections: gmailConn,
      timeZone: 'UTC',
      stepRunner: async () => {
        thanksRanB = true;
        return { outcomeStatus: 'succeeded', detail: 'thanks', itemsProcessed: 1 };
      },
    });
    assert.equal(thanksRanB, false);
    assert.equal(resB.steps[0].status, 'awaiting_approval');
    assert.equal(resB.steps[1].status, 'blocked');

    // Case C: Step 2 succeeds with real Gmail ID & attachment -> Step 3 runs and verifies
    let thanksRanC = false;
    const resC = await executeAssistantPlan({
      uid: 'u_gate_c',
      turnId: 't_gate_c',
      originalPrompt: 'Send expense tracker spreadsheet and thank them after',
      approvedStepNumbers: [2, 3],
      steps: baseSteps,
      connections: gmailConn,
      timeZone: 'UTC',
      stepRunner: async (step, ctx) => {
        if (step.stepNumber === 2) {
          ctx.sentMessages.push({
            id: '1a29db4565dc4857',
            to: 'kadamrajendra1958@gmail.com',
            subject: 'Expense Tracker 2026',
            attachments: ['Expense Tracker 2026.xlsx'],
          });
          return { outcomeStatus: 'succeeded', detail: 'sent with attachment', itemsProcessed: 1 };
        }
        thanksRanC = true;
        ctx.sentMessages.push({
          id: '1a29db4565dc9999',
          to: 'kadamrajendra1958@gmail.com',
          subject: 'Thank You',
        });
        return { outcomeStatus: 'succeeded', detail: 'sent thanks', itemsProcessed: 1 };
      },
    });
    assert.equal(thanksRanC, true);
    assert.equal(resC.status, 'completed');
    assert.equal(resC.steps[0].status, 'completed');
    assert.equal(resC.steps[1].status, 'completed');

    // Summary must never emit double periods when a failed step detail ends with "."
    const punct = buildHonestExecutionSummary({
      steps: [
        {
          stepNumber: 1,
          actionType: 'sheets_read_data',
          serviceId: 'sheets',
          label: 'Locate Expense Tracker Spreadsheet',
          accessMode: 'read',
          status: 'completed',
        },
        {
          stepNumber: 2,
          actionType: 'gmail_send_email',
          serviceId: 'gmail',
          label: 'Send Expense Tracker Spreadsheet',
          accessMode: 'write',
          status: 'failed',
          detail: 'Gemini AI service unavailable. Please try again in a few seconds.',
          recoveryHint: 'Tap Retry safely.',
        },
      ],
      results: [],
      approvals: [],
    });
    assert.ok(!punct.summary.includes('..'), `Unexpected double period in summary: ${punct.summary}`);
  });

  it('withTimeout and withFirestoreTimeout fail fast on hung promises and resolve normally when fast', async () => {
    const fast = await withTimeout(Promise.resolve('ok'), 500, 'fast_op');
    assert.equal(fast, 'ok');

    await assert.rejects(
      () => withFirestoreTimeout(new Promise(() => undefined), 60, 'oauth_vault_read'),
      (err: unknown) => {
        assert.ok(err instanceof FirestoreTimeoutError);
        assert.equal(isAdminFirestoreTimeoutError(err), true);
        assert.match(err.message, /oauth_vault_read/);
        return true;
      }
    );
  });

  it('buildDeterministicFallbackPlan handles spreadsheet email + thank-you requests safely and skips ambiguous prompts', () => {
    const connections = makeConnections({
      sheets: {
        status: 'connected',
        hasRefreshToken: true,
        grantedScopes: [
          'https://www.googleapis.com/auth/spreadsheets.readonly',
          'https://www.googleapis.com/auth/drive.metadata.readonly',
        ],
      },
      drive: {
        status: 'connected',
        hasRefreshToken: true,
        grantedScopes: ['https://www.googleapis.com/auth/drive.readonly'],
      },
      gmail: {
        status: 'connected',
        hasRefreshToken: true,
        grantedScopes: [
          'https://www.googleapis.com/auth/gmail.readonly',
          'https://www.googleapis.com/auth/gmail.send',
        ],
      },
    });

    const plan = buildDeterministicFallbackPlan({
      message:
        'Find my expense tracker spreadsheet in Google Sheets and email it through Gmail to kadamrajendra1958@gmail.com with the subject "Expense Tracker". After it\'s sent, send a short thank-you email to the same address.',
      connections,
    });

    assert.ok(plan);
    assert.equal(plan.intent, 'execute');
    assert.equal(plan.model, 'deterministic-fallback');
    assert.equal(plan.steps.length, 3);
    assert.equal(plan.steps[0].actionType, 'sheets_read_data');
    assert.equal(plan.steps[1].actionType, 'gmail_send_email');
    assert.equal(plan.steps[1].requiresApproval, true);
    assert.equal(plan.steps[1].config.recipient, 'kadamrajendra1958@gmail.com');
    assert.equal(plan.steps[1].config.replySubject, 'Expense Tracker');
    assert.equal(plan.steps[1].config.attachSpreadsheet, true);
    assert.equal(plan.steps[2].actionType, 'gmail_send_email');
    assert.equal(plan.steps[2].requiresApproval, true);
    assert.equal(plan.steps[2].config.attachSpreadsheet, false);
    assert.equal(plan.missingServices.length, 0);

    const ambiguous = buildDeterministicFallbackPlan({
      message: 'Tell me a joke about cats',
      connections,
    });
    assert.equal(ambiguous, null);
  });
});
