import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractGmailConstraintsFromText,
  sanitizeGmailFilterValue,
} from '../lib/automations/prompt-constraints.ts';
import {
  actionCreatesApprovalTask,
  isGmailAutoSendEnabled,
} from '../lib/automations/workflow-review.ts';
import {
  draftBatchContextualGmailReplies,
  draftMultipleContextualGmailReplies,
  extractExactLiteralReplyInstruction,
  extractPureLiteralReplyBody,
  extractRequestedClosingLine,
  normalizeDraftOptionList,
} from '../lib/server/engine/gmail-intelligence.ts';
import { parseFilterTokens } from '../lib/server/engine/condition-evaluator.ts';
import {
  isInboundEligibleMessage,
  messageMatchesGmailCriteria,
} from '../lib/server/engine/google-executor.ts';
import {
  buildSanitizedCheckpoint,
  summarizeWorkflowExecutionOutcome,
} from '../lib/server/engine/runner.ts';
import type {
  FetchedGmailItem,
  WorkflowExecutionContext,
} from '../lib/server/engine/types.ts';
import { toPublicIntegrationStatus } from '../lib/server/oauth-vault.ts';
import {
  FREE_TIER_GEMINI_TEXT_MODELS,
  GeminiAllModelsExhaustedError,
  GeminiServiceUnavailableError,
  clearGeminiModelCooldownsForTest,
  computeExponentialBackoffMs,
  extractReadableGeminiErrorMessage,
  generateContentWithFallback,
  getGeminiModelCooldownSummary,
  isDailyOrZeroQuotaError,
  isTransientOverloadError,
  selectRoundRobinCandidateModels,
  type ModelCooldownEntry,
} from '../lib/server/gemini-client.ts';
import {
  isAdminFirestoreQuotaCooldownActive,
  isAdminFirestoreQuotaError,
  markAdminFirestoreQuotaExceeded,
} from '../lib/server/firebase-admin.ts';
import { startOrRenewGmailWatch } from '../lib/server/engine/gmail-watch.ts';

function makeGmailItem(overrides: Partial<FetchedGmailItem> = {}): FetchedGmailItem {
  return {
    id: 'msg-1',
    threadId: 'thread-1',
    subject: 'Special Offer This Week',
    from: 'Deals Team <deals@shop.example.com>',
    replyTo: 'support@shop.example.com',
    to: 'user@gmail.com',
    dateHeader: 'Fri, 05 Dec 2026 10:00:00 +0000',
    internalDateMs: Date.now(),
    snippet: 'Save 30% on your annual plan.',
    bodyText: 'Save 30% on your annual plan before Friday.',
    labelIds: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
    isImportant: false,
    isUnread: true,
    attachments: [],
    ...overrides,
  };
}

test('extractGmailConstraintsFromText parses both real user auto-reply prompts accurately', () => {
  const promptOne =
    'Write an polite reply to every email at the time it arrives and send it automatically. Reply with the same language the email arrived on my gmail.';
  const c1 = extractGmailConstraintsFromText(promptOne);
  assert.equal(c1.autoSend, true);
  assert.equal(c1.allMatching, true);
  assert.equal(c1.senderFilter, undefined);
  assert.equal(c1.categoryFilter, undefined);

  const promptTwo =
    'Write an email only for promotional emails by politely giving answer and than ask any one tough question to them according to their email. And automatically send them and atlast write By regarding Durvank. Send and reply instantly at the time it arrives.';
  const c2 = extractGmailConstraintsFromText(promptTwo);
  assert.equal(c2.autoSend, true);
  assert.equal(c2.allMatching, true);
  assert.equal(c2.categoryFilter, 'promotions');
  assert.equal(c2.senderFilter, undefined);

  const promptThree =
    "When an email arrives with PDF or spreadsheet attachments from a project client, file them into the matching Drive folder named after the sender. And reply 'Received' to the email (only those emails which have extension like pdf, spreadsheet, excel, etc) and sent automatically.";
  const c3 = extractGmailConstraintsFromText(promptThree);
  assert.equal(c3.autoSend, true);
  assert.equal(c3.senderFilter, undefined);
});

test('extractRequestedClosingLine preserves requested signature phrase verbatim', () => {
  const promptTwo =
    'Write an email only for promotional emails by politely giving answer and than ask any one tough question to them according to their email. And automatically send them and atlast write By regarding Durvank. Send and reply instantly at the time it arrives.';
  assert.equal(extractRequestedClosingLine(promptTwo), 'By regarding Durvank');

  const promptThree =
    'Reply to every email in primary inbox. Reply according to email sent by sender. Reply within 30 seconds the moment it arrives. And at last, write, "Bye faithfully, Raj."';
  assert.equal(extractRequestedClosingLine(promptThree), 'Bye faithfully, Raj');
  const c3 = extractGmailConstraintsFromText(promptThree);
  assert.equal(c3.autoSend, true);
  assert.equal(c3.allMatching, true);
});

test('auto-send Gmail action does not create blocking approval tasks while draft and manual send do', () => {
  const autoSendAction = {
    actionType: 'gmail_send_email' as const,
    description: 'Send polite reply automatically when an email arrives.',
    config: { autoSend: true, applyToAllMatched: true },
  };
  assert.equal(isGmailAutoSendEnabled(autoSendAction), true);
  assert.equal(actionCreatesApprovalTask(autoSendAction), false);

  const manualSendAction = {
    actionType: 'gmail_send_email' as const,
    description: 'Prepare reply and confirm before sending.',
    config: { autoSend: false },
  };
  assert.equal(isGmailAutoSendEnabled(manualSendAction), false);
  assert.equal(actionCreatesApprovalTask(manualSendAction), true);

  const draftAction = {
    actionType: 'gmail_create_draft' as const,
    description: 'Create draft replies for review.',
    config: { draftsPerMessage: 2 },
  };
  assert.equal(isGmailAutoSendEnabled(draftAction), false);
  assert.equal(actionCreatesApprovalTask(draftAction), true);
});

test('messageMatchesGmailCriteria filters CATEGORY_PROMOTIONS and ignores non-promotional mail', () => {
  const promoMsg = makeGmailItem({
    labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'],
  });
  const primaryMsg = makeGmailItem({
    id: 'msg-2',
    labelIds: ['INBOX', 'CATEGORY_PERSONAL'],
  });

  assert.equal(
    messageMatchesGmailCriteria(promoMsg, { categoryFilter: 'promotions' }),
    true
  );
  assert.equal(
    messageMatchesGmailCriteria(primaryMsg, { categoryFilter: 'promotions' }),
    false
  );
});

test('isInboundEligibleMessage prevents self-reply loops, bounce loops, and SENT/DRAFT echoes', () => {
  assert.equal(
    isInboundEligibleMessage(makeGmailItem(), 'user@gmail.com'),
    true
  );
  assert.equal(
    isInboundEligibleMessage(
      makeGmailItem({ from: 'user@gmail.com', replyTo: 'user@gmail.com' }),
      'user@gmail.com'
    ),
    false
  );
  assert.equal(
    isInboundEligibleMessage(
      makeGmailItem({ from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>' }),
      'user@gmail.com'
    ),
    false
  );
  assert.equal(
    isInboundEligibleMessage(
      makeGmailItem({ labelIds: ['SENT'] }),
      'user@gmail.com'
    ),
    false
  );
  assert.equal(
    isInboundEligibleMessage(
      makeGmailItem({ labelIds: ['DRAFT'] }),
      'user@gmail.com'
    ),
    false
  );
});

test('summarizeWorkflowExecutionOutcome reports accurate statuses for 0 matches, approval tasks, and sent replies', () => {
  const noMatches = summarizeWorkflowExecutionOutcome({
    workflowName: 'Promotional Auto Reply',
    stepsCount: 1,
    stepsSucceeded: 1,
    stepsSkipped: 0,
    totalItemsProcessed: 0,
    attemptNumber: 1,
    maxAttempts: 3,
    awaitingApproval: false,
    failureError: null,
    hasMeaningfulOutput: false,
    isGmailTriggeredOrSearch: true,
    sentMessages: [],
    pendingApprovalCount: 0,
  });
  assert.equal(noMatches.finalStatus, 'skipped');
  assert.match(noMatches.summary, /All caught up|0 new un-replied matches/i);

  const alreadyReplied = summarizeWorkflowExecutionOutcome({
    workflowName: 'Polite Reply Drafts for Incoming Emails',
    stepsCount: 1,
    stepsSucceeded: 1,
    stepsSkipped: 0,
    totalItemsProcessed: 0,
    attemptNumber: 1,
    maxAttempts: 3,
    awaitingApproval: false,
    failureError: null,
    hasMeaningfulOutput: false,
    isGmailTriggeredOrSearch: true,
    sentMessages: [],
    pendingApprovalCount: 0,
    gmailScanStats: {
      queryReturnedCount: 25,
      skippedAlreadyRepliedCount: 25,
      skippedSelfOrOutboundCount: 0,
      skippedCriteriaCount: 0,
      matchedCount: 0,
      activeFilterNotes: [],
    },
  });
  assert.equal(alreadyReplied.finalStatus, 'skipped');
  assert.match(alreadyReplied.summary, /all 25 matching email\(s\) were already replied to earlier/i);

  const needsApproval = summarizeWorkflowExecutionOutcome({
    workflowName: 'Trustmrr Drafts',
    stepsCount: 1,
    stepsSucceeded: 0,
    stepsSkipped: 0,
    totalItemsProcessed: 0,
    attemptNumber: 1,
    maxAttempts: 3,
    awaitingApproval: true,
    failureError: null,
    hasMeaningfulOutput: false,
    isGmailTriggeredOrSearch: true,
    sentMessages: [],
    pendingApprovalCount: 2,
  });
  assert.equal(needsApproval.finalStatus, 'awaiting_approval');
  assert.match(needsApproval.summary, /^Needs approval:/);

  const sentOk = summarizeWorkflowExecutionOutcome({
    workflowName: 'Every Email Reply',
    stepsCount: 1,
    stepsSucceeded: 1,
    stepsSkipped: 0,
    totalItemsProcessed: 2,
    attemptNumber: 1,
    maxAttempts: 3,
    awaitingApproval: false,
    failureError: null,
    hasMeaningfulOutput: true,
    isGmailTriggeredOrSearch: true,
    sentMessages: [
      { id: 's1', to: 'alice@example.com', subject: 'Re: Hi' },
      { id: 's2', to: 'bob@example.com', subject: 'Re: Quote' },
    ],
    pendingApprovalCount: 0,
  });
  assert.equal(sentOk.finalStatus, 'succeeded');
  assert.match(sentOk.summary, /Sent 2 Gmail replies automatically to alice@example.com, bob@example.com/i);
});

test('toPublicIntegrationStatus keeps refresh-token-backed connections connected after 1h access token expiry', () => {
  const pastExpiry = Date.now() - 3 * 60 * 60 * 1000;

  const withRefresh = toPublicIntegrationStatus('gmail', {
    uid: 'user-1',
    serviceId: 'gmail',
    status: 'connected',
    accountEmail: 'user@gmail.com',
    selectedAutomationIds: ['gmail_triage', 'gmail_send'],
    grantedScopes: [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
    ],
    accessToken: 'expired-short-token',
    refreshToken: 'valid-offline-refresh-token',
    expiresAt: pastExpiry,
    updatedAt: pastExpiry,
  });
  assert.equal(withRefresh.status, 'connected');
  assert.equal(withRefresh.hasRefreshToken, true);

  const recoveredLegacy = toPublicIntegrationStatus('gmail', {
    uid: 'user-1',
    serviceId: 'gmail',
    status: 'expired',
    accountEmail: 'user@gmail.com',
    selectedAutomationIds: ['gmail_triage'],
    grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    refreshToken: 'valid-offline-refresh-token',
    expiresAt: pastExpiry,
    updatedAt: pastExpiry,
  });
  assert.equal(recoveredLegacy.status, 'connected');

  const withoutRefresh = toPublicIntegrationStatus('gmail', {
    uid: 'user-1',
    serviceId: 'gmail',
    status: 'connected',
    accountEmail: 'user@gmail.com',
    selectedAutomationIds: ['gmail_triage'],
    grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    accessToken: 'expired-short-token',
    expiresAt: pastExpiry,
    updatedAt: pastExpiry,
  });
  assert.equal(withoutRefresh.status, 'expired');
  assert.equal(withoutRefresh.hasRefreshToken, false);
});

test('buildSanitizedCheckpoint strips undefined keys such as replyTo so Firestore never rejects checkpoint writes', () => {
  const ctx = {
    triggerMatchedCount: 1,
    gmailMessages: [
      makeGmailItem({
        replyTo: undefined,
        to: undefined,
        messageIdHeader: undefined,
        referencesHeader: undefined,
      }),
    ],
    followupCandidates: [],
    extractedRecords: [],
    savedDriveFiles: [],
    skippedDuplicates: [],
    sheetsUpdatedRows: 0,
    sheetsData: { rows: [] },
    summaryNotes: [],
  } as unknown as WorkflowExecutionContext;

  const checkpoint = buildSanitizedCheckpoint(ctx);
  assert.equal(checkpoint.gmailMessages.length, 1);
  assert.equal('replyTo' in checkpoint.gmailMessages[0], false);
  assert.equal('to' in checkpoint.gmailMessages[0], false);
  assert.equal('messageIdHeader' in checkpoint.gmailMessages[0], false);
  assert.equal('referencesHeader' in checkpoint.gmailMessages[0], false);
});

test('sanitizeGmailFilterValue strips catch-all placeholders while keeping real sender and keyword filters', () => {
  assert.equal(sanitizeGmailFilterValue('senderFilter', 'any'), undefined);
  assert.equal(sanitizeGmailFilterValue('senderFilter', 'all senders'), undefined);
  assert.equal(sanitizeGmailFilterValue('keywords', 'incoming, every email'), undefined);
  assert.equal(sanitizeGmailFilterValue('labelFilter', 'incoming'), undefined);
  assert.equal(sanitizeGmailFilterValue('categoryFilter', 'primary'), undefined);

  assert.equal(sanitizeGmailFilterValue('senderFilter', 'Trustmrr'), 'Trustmrr');
  assert.equal(sanitizeGmailFilterValue('keywords', 'invoice, incoming'), 'invoice');
  assert.equal(sanitizeGmailFilterValue('labelFilter', 'INBOX'), 'INBOX');
  assert.equal(sanitizeGmailFilterValue('categoryFilter', 'promotions'), 'promotions');
});

test('FREE_TIER_GEMINI_TEXT_MODELS contains healthy Free Tier models in exact fallback order', () => {
  assert.deepEqual([...FREE_TIER_GEMINI_TEXT_MODELS], [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
  ]);
  assert.equal(
    (FREE_TIER_GEMINI_TEXT_MODELS as readonly string[]).includes('gemini-2.5-flash-lite'),
    false
  );
});

test('selectRoundRobinCandidateModels balances requests across healthy models and switches automatically on quota cooldown', () => {
  const now = 1_000_000;
  const cooldowns = new Map<string, ModelCooldownEntry>();

  const first = selectRoundRobinCandidateModels(cooldowns, now, 0);
  assert.deepEqual(first.ready, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
  ]);

  const second = selectRoundRobinCandidateModels(cooldowns, now, 1);
  assert.deepEqual(second.ready, [
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
  ]);

  cooldowns.set('gemini-3.5-flash-lite', {
    cooldownUntilMs: now + 60_000,
    reason: 'quota',
    lastError: 'RESOURCE_EXHAUSTED',
  });
  const afterFlashQuota = selectRoundRobinCandidateModels(cooldowns, now, 0);
  assert.deepEqual(afterFlashQuota.ready, [
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
  ]);
  assert.equal(afterFlashQuota.cooling.length, 1);
  assert.equal(afterFlashQuota.cooling[0].model, 'gemini-3.5-flash-lite');

  const afterCooldownExpires = selectRoundRobinCandidateModels(
    cooldowns,
    now + 61_000,
    0
  );
  assert.deepEqual(afterCooldownExpires.ready, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
  ]);
  assert.equal(afterCooldownExpires.cooling.length, 0);
});

test('isAdminFirestoreQuotaError detects RESOURCE_EXHAUSTED errors and activates quota cooldown', () => {
  assert.equal(
    isAdminFirestoreQuotaError(new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.')),
    true
  );
  assert.equal(
    isAdminFirestoreQuotaError({ code: 8, message: 'Quota exceeded' }),
    true
  );
  assert.equal(
    isAdminFirestoreQuotaError({ code: 'resource-exhausted', message: 'Limit hit' }),
    true
  );
  assert.equal(
    isAdminFirestoreQuotaError(new Error('7 PERMISSION_DENIED')),
    false
  );

  markAdminFirestoreQuotaExceeded(20_000);
  assert.equal(isAdminFirestoreQuotaCooldownActive(), true);
  globalThis.__flowpilotFirestoreQuotaCooldownUntilMs = 0;
  assert.equal(isAdminFirestoreQuotaCooldownActive(), false);
});

test('startOrRenewGmailWatch rejects honestly instead of pretending success when GMAIL_PUBSUB_TOPIC is missing', async () => {
  const prevTopic = process.env.GMAIL_PUBSUB_TOPIC;
  delete process.env.GMAIL_PUBSUB_TOPIC;
  try {
    await assert.rejects(
      () => startOrRenewGmailWatch('test-user-watch'),
      /GMAIL_PUBSUB_TOPIC is missing/i
    );
  } finally {
    if (prevTopic !== undefined) {
      process.env.GMAIL_PUBSUB_TOPIC = prevTopic;
    }
  }
});

test('extractReadableGeminiErrorMessage unwraps raw SDK 503 JSON payloads cleanly', () => {
  const rawSdkError = new Error(
    '{"error":{"code":503,"message":"This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.","status":"UNAVAILABLE"}}'
  );
  assert.equal(isTransientOverloadError(rawSdkError), true);
  const clean = extractReadableGeminiErrorMessage(rawSdkError);
  assert.equal(
    clean,
    'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.'
  );
  assert.equal(clean.includes('{'), false);
});

test('computeExponentialBackoffMs produces 1s, 2s, 4s + 0-500ms jitter across retries 0..2', () => {
  assert.equal(computeExponentialBackoffMs(0, 1000, 500, () => 0), 1000);
  assert.equal(computeExponentialBackoffMs(0, 1000, 500, () => 0.999), 1499);
  assert.equal(computeExponentialBackoffMs(1, 1000, 500, () => 0), 2000);
  assert.equal(computeExponentialBackoffMs(1, 1000, 500, () => 0.5), 2250);
  assert.equal(computeExponentialBackoffMs(2, 1000, 500, () => 0), 4000);
  assert.equal(computeExponentialBackoffMs(2, 1000, 500, () => 1), 4500);
});

test('generateContentWithFallback retries up to 3 times per model on 503/429 before falling through, and never retries 400/401/403', async () => {
  clearGeminiModelCooldownsForTest();
  const attemptedModels: string[] = [];

  const fallbackClient = {
    models: {
      generateContent: async (args: { model: string }) => {
        attemptedModels.push(args.model);
        if (args.model === 'gemini-3.5-flash-lite') {
          throw new Error(
            '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
          );
        }
        if (args.model === 'gemini-3.1-flash-lite') {
          throw new Error(
            '{"error":{"code":429,"message":"Rate limit exceeded","status":"RESOURCE_EXHAUSTED"}}'
          );
        }
        return { text: '{"decision":"proposal"}' } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
        >;
      },
    },
  };

  const result = await generateContentWithFallback(
    { contents: 'Plan workflow' },
    {
      client: fallbackClient as unknown as Pick<
        import('@google/genai').GoogleGenAI,
        'models'
      >,
      maxRetriesPerModel: 3,
      baseBackoffMs: 1,
      maxJitterMs: 1,
    }
  );

  // 1 initial + 3 retries = 4 attempts per failing model before falling through in order:
  // gemini-3.5-flash-lite -> gemini-3.1-flash-lite -> gemini-3.6-flash
  assert.equal(attemptedModels.filter((m) => m === 'gemini-3.5-flash-lite').length, 4);
  assert.equal(attemptedModels.filter((m) => m === 'gemini-3.1-flash-lite').length, 4);
  assert.equal(result.model, 'gemini-3.6-flash');
  assert.equal(result.response.text, '{"decision":"proposal"}');

  // Verify 400 / 401 / 403 fail immediately without retries or fallback
  for (const code of [400, 401, 403]) {
    clearGeminiModelCooldownsForTest();
    let calls = 0;
    const nonRetryClient = {
      models: {
        generateContent: async () => {
          calls += 1;
          const err = new Error(
            JSON.stringify({ error: { code, message: `Client error ${code}` } })
          );
          throw err;
        },
      },
    };
    await assert.rejects(() =>
      generateContentWithFallback(
        { contents: 'Plan workflow' },
        {
          client: nonRetryClient as unknown as Pick<
            import('@google/genai').GoogleGenAI,
            'models'
          >,
          maxRetriesPerModel: 3,
          baseBackoffMs: 1,
          maxJitterMs: 1,
        }
      )
    );
    assert.equal(calls, 1, `HTTP ${code} must not be retried or fall through`);
  }
});

test('generateContentWithFallback throws clean user-friendly traffic message when all models & retries fail', async () => {
  clearGeminiModelCooldownsForTest();
  let primaryAttempts = 0;

  const recoverOnRetryClient = {
    models: {
      generateContent: async (args: { model: string }) => {
        if (args.model === 'gemini-3.5-flash-lite') {
          primaryAttempts += 1;
          if (primaryAttempts < 4) {
            throw new Error(
              '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
            );
          }
        }
        return { text: `ok:${args.model}` } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
        >;
      },
    },
  };

  const recovered = await generateContentWithFallback(
    { contents: 'Plan workflow' },
    {
      client: recoverOnRetryClient as unknown as Pick<
        import('@google/genai').GoogleGenAI,
        'models'
      >,
      maxRetriesPerModel: 3,
      baseBackoffMs: 1,
      maxJitterMs: 1,
    }
  );
  assert.equal(primaryAttempts, 4);
  assert.equal(recovered.model, 'gemini-3.5-flash-lite');

  clearGeminiModelCooldownsForTest();
  const alwaysBusyClient = {
    models: {
      generateContent: async () => {
        throw new Error(
          '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
        );
      },
    },
  };

  await assert.rejects(
    () =>
      generateContentWithFallback(
        { contents: 'Plan workflow' },
        {
          client: alwaysBusyClient as unknown as Pick<
            import('@google/genai').GoogleGenAI,
            'models'
          >,
          maxRetriesPerModel: 3,
          baseBackoffMs: 1,
          maxJitterMs: 1,
        }
      ),
    (err: unknown) =>
      err instanceof GeminiServiceUnavailableError &&
      err.message ===
        'Our AI planner is experiencing heavy traffic right now. Please try again in a few seconds.' &&
      !err.message.includes('{"error"') &&
      err.triedModels.includes('gemini-3.5-flash-lite') &&
      err.triedModels.includes('gemini-3.6-flash') &&
      err.triedModels.includes('gemini-4-hydrogen') &&
      err.triedModels.includes('gemini-3.8-flash') &&
      err.triedModels.includes('gemini-3.1-flash-lite')
  );
});

test('generateContentWithFallback aborts stalled model attempt via attemptTimeoutMs and fails over fast', async () => {
  clearGeminiModelCooldownsForTest();
  const attempted: string[] = [];

  const hangingPrimaryClient = {
    models: {
      generateContent: async (args: {
        model: string;
        config?: { abortSignal?: AbortSignal };
      }) => {
        attempted.push(args.model);
        if (args.model === 'gemini-3.5-flash-lite') {
          await new Promise<void>((_, reject) => {
            args.config?.abortSignal?.addEventListener('abort', () => {
              reject(new Error('Aborted'));
            });
          });
        }
        return { text: '{"decision":"proposal"}' } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
        >;
      },
    },
  };

  const startedAt = Date.now();
  const result = await generateContentWithFallback(
    { contents: 'Plan workflow' },
    {
      client: hangingPrimaryClient as unknown as Pick<
        import('@google/genai').GoogleGenAI,
        'models'
      >,
      maxRetriesPerModel: 0,
      attemptTimeoutMs: 60,
      totalBudgetMs: 3000,
    }
  );
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(attempted, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  assert.ok(elapsedMs < 1500, `Expected fast failover (<1500ms), got ${elapsedMs}ms`);
});

test('generateContentWithFallback slices totalBudgetMs fairly so stalled earlier models never starve gemini-4-hydrogen', async () => {
  clearGeminiModelCooldownsForTest();
  const attempted: string[] = [];

  const multiStallClient = {
    models: {
      generateContent: async (args: {
        model: string;
        config?: { abortSignal?: AbortSignal };
      }) => {
        attempted.push(args.model);
        if (args.model !== 'gemini-4-hydrogen') {
          await new Promise<void>((_, reject) => {
            args.config?.abortSignal?.addEventListener('abort', () => {
              reject(new Error('Aborted'));
            });
          });
        }
        return { text: '{"decision":"proposal"}' } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
        >;
      },
    },
  };

  const result = await generateContentWithFallback(
    { contents: 'Plan workflow' },
    {
      client: multiStallClient as unknown as Pick<
        import('@google/genai').GoogleGenAI,
        'models'
      >,
      maxRetriesPerModel: 0,
      baseBackoffMs: 25,
      maxJitterMs: 10,
      attemptTimeoutMs: 120,
      totalBudgetMs: 1500,
    }
  );

  assert.equal(result.model, 'gemini-4-hydrogen');
  assert.deepEqual(Array.from(new Set(attempted)), [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
  ]);
});

test('generateContentWithFallback skips retries on daily free-tier quota errors and moves immediately to next model in sequence', async () => {
  clearGeminiModelCooldownsForTest();
  const attempted: string[] = [];

  const dailyQuotaClient = {
    models: {
      generateContent: async (args: { model: string }) => {
        attempted.push(args.model);
        if (args.model === 'gemini-3.5-flash-lite') {
          throw new Error(
            '{"error":{"code":429,"message":"Generate content requests per day limit exceeded on Free Tier. GenerateRequestsPerDayPerProjectPerModel-FreeTier. Please retry in 42s.","status":"RESOURCE_EXHAUSTED"}}'
          );
        }
        return { text: '{"decision":"proposal"}' } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
        >;
      },
    },
  };

  const result = await generateContentWithFallback(
    { contents: 'Plan workflow' },
    {
      client: dailyQuotaClient as unknown as Pick<
        import('@google/genai').GoogleGenAI,
        'models'
      >,
      maxRetriesPerModel: 3,
      baseBackoffMs: 500,
      maxJitterMs: 100,
    }
  );

  assert.equal(result.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(attempted, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);

  // Subsequent request immediately starts on gemini-3.1-flash-lite without re-hitting 3.5-flash-lite
  const secondAttempted: string[] = [];
  const secondResult = await generateContentWithFallback(
    { contents: 'Plan second workflow' },
    {
      client: {
        models: {
          generateContent: async (args: { model: string }) => {
            secondAttempted.push(args.model);
            return { text: '{"decision":"proposal"}' } as unknown as Awaited<
              ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
            >;
          },
        },
      } as unknown as Pick<import('@google/genai').GoogleGenAI, 'models'>,
      maxRetriesPerModel: 0,
    }
  );
  assert.equal(secondResult.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(secondAttempted, ['gemini-3.1-flash-lite']);
});

test('generateContentWithFallback uses AI service wording when callerContext is execution', async () => {
  clearGeminiModelCooldownsForTest();
  const alwaysBusyClient = {
    models: {
      generateContent: async () => {
        throw new Error(
          '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}'
        );
      },
    },
  };

  await assert.rejects(
    () =>
      generateContentWithFallback(
        { contents: 'Classify email' },
        {
          client: alwaysBusyClient as unknown as Pick<
            import('@google/genai').GoogleGenAI,
            'models'
          >,
          maxRetriesPerModel: 0,
          callerContext: 'execution',
        }
      ),
    (err: unknown) =>
      err instanceof GeminiServiceUnavailableError &&
      err.callerContext === 'execution' &&
      err.message ===
        'Our AI service is experiencing heavy traffic right now. Please try again in a few seconds.'
  );
});

test('generateContentWithFallback recovers from brief 503 spike via overloadRecoveryDelayMs', async () => {
  clearGeminiModelCooldownsForTest();
  let callCount = 0;
  const seenThinkingLevels: Record<string, unknown> = {};
  const spikingClient = {
    models: {
      generateContent: async (args: {
        model: string;
        config?: { thinkingConfig?: { thinkingLevel?: unknown } };
      }) => {
        seenThinkingLevels[args.model] = args.config?.thinkingConfig?.thinkingLevel;
        callCount += 1;
        if (callCount <= 5) {
          throw new Error(
            `{"error":{"code":503,"message":"Temporary overload on ${args.model}","status":"UNAVAILABLE"}}`
          );
        }
        return { text: '{"ok":true}' } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
        >;
      },
    },
  };

  const { ThinkingLevel } = await import('@google/genai');
  const result = await generateContentWithFallback(
    {
      contents: 'Classify email',
      config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
    },
    {
      client: spikingClient as unknown as Pick<
        import('@google/genai').GoogleGenAI,
        'models'
      >,
      maxRetriesPerModel: 0,
      attemptTimeoutMs: 5_000,
      totalBudgetMs: 15_000,
      overloadRecoveryDelayMs: 25,
      callerContext: 'execution',
    }
  );

  assert.equal(callCount, 6);
  assert.equal(result.model, 'gemini-3.5-flash-lite');
  assert.equal(seenThinkingLevels['gemini-3.5-flash-lite'], ThinkingLevel.MINIMAL);
  assert.equal(seenThinkingLevels['gemini-3.1-flash-lite'], ThinkingLevel.MINIMAL);
  assert.equal(seenThinkingLevels['gemini-3.6-flash'], ThinkingLevel.LOW);
});

test('generateContentWithFallback fails over immediately on 504 timeout without retrying the stalled model', async () => {
  clearGeminiModelCooldownsForTest();
  const attemptsByModel: string[] = [];

  const timeoutPrimaryClient = {
    models: {
      generateContent: async (args: {
        model: string;
        config?: { abortSignal?: AbortSignal };
      }) => {
        attemptsByModel.push(args.model);
        if (args.model === 'gemini-3.5-flash-lite') {
          await new Promise<void>((_, reject) => {
            args.config?.abortSignal?.addEventListener('abort', () => {
              reject(new Error('Aborted'));
            });
          });
        }
        return { text: '{"ok":true}' } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
        >;
      },
    },
  };

  const result = await generateContentWithFallback(
    { contents: 'Summarize PDF' },
    {
      client: timeoutPrimaryClient as unknown as Pick<
        import('@google/genai').GoogleGenAI,
        'models'
      >,
      maxRetriesPerModel: 2,
      attemptTimeoutMs: 60,
      totalBudgetMs: 3_000,
      callerContext: 'execution',
    }
  );

  assert.equal(result.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(attemptsByModel, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
});

test('generateContentWithFallback does not re-call 504 timed-out models during overloadRecoveryDelayMs', async () => {
  clearGeminiModelCooldownsForTest();
  const attemptsByModel: string[] = [];

  const allTimeoutClient = {
    models: {
      generateContent: async (args: {
        model: string;
        config?: { abortSignal?: AbortSignal };
      }) => {
        attemptsByModel.push(args.model);
        await new Promise<void>((_, reject) => {
          args.config?.abortSignal?.addEventListener('abort', () => {
            reject(new Error('Aborted'));
          });
        });
        return { text: '{"ok":true}' } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
        >;
      },
    },
  };

  await assert.rejects(
    () =>
      generateContentWithFallback(
        { contents: 'Route Drive attachment' },
        {
          client: allTimeoutClient as unknown as Pick<
            import('@google/genai').GoogleGenAI,
            'models'
          >,
          maxRetriesPerModel: 0,
          attemptTimeoutMs: 40,
          totalBudgetMs: 12_000,
          overloadRecoveryDelayMs: 50,
          callerContext: 'execution',
        }
      ),
    (err: unknown) => err instanceof GeminiServiceUnavailableError
  );

  // Each candidate model should be attempted at most once (no second 504 retry on the same model)
  assert.equal(attemptsByModel.length, 5);
  assert.equal(new Set(attemptsByModel).size, 5);
});

test('generateContentWithFallback strips unsupported sampling params for gemini-4-hydrogen and recovers expired cooldowns mid-call', async () => {
  clearGeminiModelCooldownsForTest();

  let sawTemperatureOnHydrogen: number | undefined = 999;
  const hydrogenFallbackClient = {
    models: {
      generateContent: async (args: {
        model: string;
        config?: { temperature?: number };
      }) => {
        if (args.model !== 'gemini-4-hydrogen') {
          throw new Error(
            '{"error":{"code":503,"message":"Busy","status":"UNAVAILABLE"}}'
          );
        }
        sawTemperatureOnHydrogen = args.config?.temperature;
        return { text: '{"ok":true}' } as unknown as Awaited<
          ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
        >;
      },
    },
  };

  const resHydrogen = await generateContentWithFallback(
    {
      contents: 'Route attachment',
      config: { temperature: 0.1 },
    },
    {
      client: hydrogenFallbackClient as unknown as Pick<
        import('@google/genai').GoogleGenAI,
        'models'
      >,
      maxRetriesPerModel: 0,
      attemptTimeoutMs: 500,
      totalBudgetMs: 5_000,
    }
  );
  assert.equal(resHydrogen.model, 'gemini-4-hydrogen');
  assert.equal(sawTemperatureOnHydrogen, undefined);

  // Simulate gemini-3.5-flash-lite recovering from a short 25ms cooldown while 3.6-flash takes 45ms
  clearGeminiModelCooldownsForTest();
  const globalObj = globalThis as unknown as Record<
    string,
    Map<string, ModelCooldownEntry>
  >;
  globalObj.__flowpilot_gemini_model_cooldowns__.set('gemini-3.5-flash-lite', {
    cooldownUntilMs: Date.now() + 25,
    reason: 'quota',
    lastError: 'Temporary RPM spike',
  });

  const attemptedOrder: string[] = [];
  const recoveryClient = {
    models: {
      generateContent: async (args: { model: string }) => {
        attemptedOrder.push(args.model);
        if (args.model === 'gemini-3.5-flash-lite') {
          return { text: '{"recovered":true}' } as unknown as Awaited<
            ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
          >;
        }
        await new Promise((r) => setTimeout(r, 15));
        throw new Error(
          '{"error":{"code":503,"message":"Overloaded","status":"UNAVAILABLE"}}'
        );
      },
    },
  };

  const recovered = await generateContentWithFallback(
    { contents: 'Test recovery' },
    {
      client: recoveryClient as unknown as Pick<
        import('@google/genai').GoogleGenAI,
        'models'
      >,
      maxRetriesPerModel: 0,
      attemptTimeoutMs: 500,
      totalBudgetMs: 5_000,
    }
  );
  assert.equal(recovered.model, 'gemini-3.5-flash-lite');
  assert.equal(attemptedOrder[attemptedOrder.length - 1], 'gemini-3.5-flash-lite');
});

test('daily quota exhaustion cascades strictly through 3.5-flash-lite -> 3.1-flash-lite -> 3.6-flash -> 3.8-flash -> 4-hydrogen', async () => {
  assert.equal(
    isDailyOrZeroQuotaError(
      new Error("Quota exceeded for quota metric 'Generate Content API requests per day'")
    ),
    true
  );
  assert.equal(
    isDailyOrZeroQuotaError(new Error('GenerateContentRequestsPerModelPerDay exceeded')),
    true
  );
  assert.equal(
    isDailyOrZeroQuotaError(new Error('GenerateRequestsPerMinutePerProjectPerModel exceeded')),
    false
  );

  clearGeminiModelCooldownsForTest();
  const exhaustedOrder: string[] = [];
  let allowModel: string = 'gemini-3.1-flash-lite';

  const makeCascadeClient = () =>
    ({
      models: {
        generateContent: async (args: { model: string }) => {
          exhaustedOrder.push(args.model);
          if (args.model !== allowModel) {
            throw new Error(
              `{"error":{"code":429,"message":"Daily limit reached: GenerateRequestsPerDayPerProjectPerModel-FreeTier on ${args.model}","status":"RESOURCE_EXHAUSTED"}}`
            );
          }
          return { text: `{"ok":"${args.model}"}` } as unknown as Awaited<
            ReturnType<import('@google/genai').GoogleGenAI['models']['generateContent']>
          >;
        },
      },
    }) as unknown as Pick<import('@google/genai').GoogleGenAI, 'models'>;

  // Step 1: 3.5-flash-lite daily quota exceeded -> switches to 3.1-flash-lite
  allowModel = 'gemini-3.1-flash-lite';
  const step1 = await generateContentWithFallback(
    { contents: 'Run step 1' },
    { client: makeCascadeClient(), maxRetriesPerModel: 2 }
  );
  assert.equal(step1.model, 'gemini-3.1-flash-lite');

  // Step 2: 3.1-flash-lite daily quota exceeded -> switches to 3.6-flash
  allowModel = 'gemini-3.6-flash';
  const step2 = await generateContentWithFallback(
    { contents: 'Run step 2' },
    { client: makeCascadeClient(), maxRetriesPerModel: 2 }
  );
  assert.equal(step2.model, 'gemini-3.6-flash');

  // Step 3: 3.6-flash daily quota exceeded -> switches to 3.8-flash
  allowModel = 'gemini-3.8-flash';
  const step3 = await generateContentWithFallback(
    { contents: 'Run step 3' },
    { client: makeCascadeClient(), maxRetriesPerModel: 2 }
  );
  assert.equal(step3.model, 'gemini-3.8-flash');

  // Step 4: 3.8-flash daily quota exceeded -> switches to 4-hydrogen
  allowModel = 'gemini-4-hydrogen';
  const step4 = await generateContentWithFallback(
    { contents: 'Run step 4' },
    { client: makeCascadeClient(), maxRetriesPerModel: 2 }
  );
  assert.equal(step4.model, 'gemini-4-hydrogen');

  assert.deepEqual(exhaustedOrder, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-3.8-flash',
    'gemini-4-hydrogen',
  ]);

  const summary = getGeminiModelCooldownSummary();
  assert.equal(summary.activeModel, 'gemini-4-hydrogen');
  assert.deepEqual(
    summary.coolingModels.map((m) => [m.model, m.reason]),
    [
      ['gemini-3.5-flash-lite', 'daily_quota'],
      ['gemini-3.1-flash-lite', 'daily_quota'],
      ['gemini-3.6-flash', 'daily_quota'],
      ['gemini-3.8-flash', 'daily_quota'],
    ]
  );

  // Step 5: when 4-hydrogen also hits daily quota, throws GeminiAllModelsExhaustedError
  allowModel = 'none';
  await assert.rejects(
    () =>
      generateContentWithFallback(
        { contents: 'Run step 5' },
        { client: makeCascadeClient(), maxRetriesPerModel: 0 }
      ),
    (err: unknown) => err instanceof GeminiAllModelsExhaustedError
  );
});

test('normalizeDraftOptionList preserves one-word and short replies like "received", "Received", and "OK"', () => {
  const shortOptions = normalizeDraftOptionList(
    [
      {
        approachLabel: 'One-word reply',
        subject: 'Re: Vendor Invoice',
        bodyText: 'received',
      },
      {
        approachLabel: 'Short acknowledgement',
        subject: 'Re: Vendor Invoice',
        bodyText: 'OK',
      },
      {
        approachLabel: 'Blank option',
        subject: 'Re: Blank',
        bodyText: '   ',
      },
    ],
    'Re: Vendor Invoice',
    3
  );

  assert.equal(shortOptions.length, 2);
  assert.equal(shortOptions[0].bodyText, 'received');
  assert.equal(shortOptions[1].bodyText, 'OK');

  assert.equal(
    extractExactLiteralReplyInstruction(
      "When an email arrives with PDF or spreadsheet attachments from a project client, file them into the matching Drive folder named after the vendor, and reply in one word 'received' to the email."
    ),
    'received'
  );
  assert.equal(
    extractExactLiteralReplyInstruction(
      "And reply 'Received' to the email (only those emails which have extension like pdf, spreadsheet, excel, etc) and sent automatically."
    ),
    'Received'
  );
  assert.equal(
    extractExactLiteralReplyInstruction(
      'Write a detailed polite answer explaining our onboarding timeline.'
    ),
    null
  );
});

test('parseFilterTokens and messageMatchesGmailCriteria handle PDF, spreadsheet, and Excel filters in string or array form', () => {
  assert.deepEqual(parseFilterTokens(['.PDF', 'xlsx', 'spreadsheet']), [
    'pdf',
    'xlsx',
    'spreadsheet',
  ]);
  const msgWithXlsx = makeGmailItem({
    attachments: [
      {
        attachmentId: 'att-xlsx',
        filename: 'Q4-budget.xlsx',
        mimeType:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size: 12000,
      },
    ],
  });
  const msgWithPngOnly = makeGmailItem({
    attachments: [
      {
        attachmentId: 'att-png',
        filename: 'banner.png',
        mimeType: 'image/png',
        size: 5000,
      },
    ],
  });
  assert.equal(
    messageMatchesGmailCriteria(msgWithXlsx, {
      fileExtensions: ['pdf', 'spreadsheet', 'excel'],
    }),
    true
  );
  assert.equal(
    messageMatchesGmailCriteria(msgWithPngOnly, {
      fileExtensions: ['pdf', 'spreadsheet', 'excel'],
    }),
    false
  );
});

test('extractPureLiteralReplyBody and draftBatchContextualGmailReplies resolve fixed one-word replies in 0ms without calling Gemini', async () => {
  assert.equal(
    extractPureLiteralReplyBody(
      "When an email arrives with PDF or spreadsheet attachments from a project client, file them into the matching Drive folder named after the sender. And reply 'Received' to the email (only those emails which have extension like pdf, spreadsheet, excel, etc) and sent automatically."
    ),
    'Received'
  );
  assert.equal(
    extractPureLiteralReplyBody(
      "File PDFs to Drive and reply in one word 'received' to the email."
    ),
    'received'
  );
  assert.equal(
    extractPureLiteralReplyBody(
      "Reply 'Received' in the same language as the email."
    ),
    null
  );
  assert.equal(
    extractPureLiteralReplyBody(
      "Reply 'Received' and answer their billing question, atlast write By regarding Durvank."
    ),
    null
  );

  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const msg = makeGmailItem({
      id: 'msg-literal-1',
      subject: 'Monthly Sales Spreadsheet',
    });
    const batchMap = await draftBatchContextualGmailReplies({
      workflowName: 'Client Attachment Filing',
      messages: [msg],
      workflowInstruction:
        "File attachments into vendor folder and reply 'Received' to the email automatically.",
      summaryNotes: [],
      draftCount: 1,
    });
    const drafted = batchMap.get('msg-literal-1');
    assert.ok(drafted && drafted.length === 1);
    assert.equal(drafted[0].bodyText, 'Received');
    assert.equal(drafted[0].subject, 'Re: Monthly Sales Spreadsheet');

    const single = await draftMultipleContextualGmailReplies({
      workflowName: 'Client Attachment Filing',
      message: makeGmailItem({
        id: 'msg-literal-2',
        subject: 'Re: Vendor Invoice',
      }),
      workflowInstruction: "Reply in one word 'received' to the email.",
      summaryNotes: [],
      draftCount: 1,
    });
    assert.equal(single.length, 1);
    assert.equal(single[0].bodyText, 'received');
    assert.equal(single[0].subject, 'Re: Vendor Invoice');
  } finally {
    if (prevKey !== undefined) {
      process.env.GEMINI_API_KEY = prevKey;
    }
  }
});

