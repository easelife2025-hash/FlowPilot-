import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  sanitizeExternalHttpsUrl,
  type AssistantStepProgress,
} from '@/lib/assistant/types';
import type {
  GoogleServiceId,
  PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  applyIntelligentAssistantDefaults,
  checkAssistantServiceAuthorization,
  inferDefaultDriveFolder,
  inferDefaultSheetSpec,
  sanitizeAssistantSteps,
} from '@/lib/server/assistant/planner';
import {
  buildHonestExecutionSummary,
  classifyFailureRecovery,
  executeAssistantPlan,
} from '@/lib/server/assistant/executor';
import { POST as assistantChatPost } from '@/app/api/assistant/chat/route';
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
} from '@/lib/server/session';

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
});
