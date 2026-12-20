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
  checkAssistantServiceAuthorization,
  sanitizeAssistantSteps,
} from '@/lib/server/assistant/planner';
import {
  buildHonestExecutionSummary,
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
    assert.equal(steps[0].requiresApproval, false);
    assert.equal(steps[1].requiresApproval, true);
    assert.equal(steps[3].requiresApproval, true);
    assert.equal('evilKey' in steps[0].config, false);
    assert.equal('injected' in steps[1].config, false);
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
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].kind, 'email');
    assert.equal(
      result.results[0].href,
      'https://mail.google.com/mail/u/0/#inbox/msg_123'
    );
    assert.equal(result.results[1].kind, 'file');
    assert.equal(result.results[1].subtitle, 'Folder: Invoices 2026');
    assert.match(result.summary, /2 verified results/);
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
});
