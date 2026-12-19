import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import type { Firestore } from 'firebase-admin/firestore';
import {
  buildSessionCookieHeader,
  createSessionToken,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';
import { requireApiSession } from '@/lib/server/request-security';
import {
  consumeOAuthTransaction,
  createGoogleAuthorizationRequest,
  isOAuthStateAlreadyConsumed,
  markOAuthStateConsumed,
} from '@/lib/server/google-oauth';
import {
  buildStructuredSpecFromWorkflowData,
  computeMissingScopesByService,
  evaluateWorkflowCompleteness,
} from '@/lib/automations/workflow-review';
import type {
  GoogleServiceId,
  PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  buildSheetDuplicateIndex,
  computeInvoiceFingerprints,
  isInvoiceRowInSheet,
} from '@/lib/server/engine/invoice-processor';
import {
  acquireActionIdempotencyLock,
  claimTriggerIdempotency,
  commitActionIdempotency,
  releaseUncommittedActionLock,
} from '@/lib/server/engine/idempotency';
import { authenticateEngineCaller } from '@/lib/server/engine/worker-auth';

/**
 * Minimal in-memory Firestore harness supporting nested collections,
 * doc().get/set/delete, and runTransaction() for non-destructive tests.
 */
function createInMemoryFirestore() {
  const store = new Map<string, Record<string, unknown>>();

  function makeDocRef(path: string) {
    return {
      path,
      collection(sub: string) {
        return makeColRef(`${path}/${sub}`);
      },
      async get() {
        const data = store.get(path);
        return {
          exists: data !== undefined,
          id: path.split('/').pop() ?? '',
          data: () => (data ? { ...data } : undefined),
        };
      },
      async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
        if (opts?.merge && store.has(path)) {
          store.set(path, { ...store.get(path)!, ...data });
        } else {
          store.set(path, { ...data });
        }
      },
      async delete() {
        store.delete(path);
      },
    };
  }

  function makeColRef(path: string) {
    return {
      doc(id: string) {
        return makeDocRef(`${path}/${id}`);
      },
    };
  }

  const db = {
    collection(name: string) {
      return makeColRef(name);
    },
    async runTransaction<T>(
      fn: (tx: {
        get: (ref: ReturnType<typeof makeDocRef>) => ReturnType<ReturnType<typeof makeDocRef>['get']>;
        set: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>,
          opts?: { merge?: boolean }
        ) => void;
        delete: (ref: ReturnType<typeof makeDocRef>) => void;
      }) => Promise<T>
    ): Promise<T> {
      const pendingOps: Array<() => void> = [];
      const tx = {
        get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
        set: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>,
          opts?: { merge?: boolean }
        ) => {
          pendingOps.push(() => {
            if (opts?.merge && store.has(ref.path)) {
              store.set(ref.path, { ...store.get(ref.path)!, ...data });
            } else {
              store.set(ref.path, { ...data });
            }
          });
        },
        delete: (ref: ReturnType<typeof makeDocRef>) => {
          pendingOps.push(() => {
            store.delete(ref.path);
          });
        },
      };
      const result = await fn(tx);
      for (const op of pendingOps) op();
      return result;
    },
  };

  return { db: db as unknown as Firestore, store };
}

function makeEmptyConnections(): Record<GoogleServiceId, PublicGoogleIntegrationStatus> {
  const mk = (id: GoogleServiceId): PublicGoogleIntegrationStatus => ({
    serviceId: id,
    status: 'not_connected',
    hasRefreshToken: false,
    grantedScopes: [],
    selectedAutomationIds: [],
  });
  return {
    gmail: mk('gmail'),
    drive: mk('drive'),
    sheets: mk('sheets'),
    calendar: mk('calendar'),
  };
}

function makeReq(
  url: string,
  options?: {
    method?: string;
    headers?: Record<string, string>;
    cookieToken?: string;
  }
): NextRequest {
  const headers = new Headers(options?.headers ?? {});
  if (options?.cookieToken) {
    headers.set('cookie', `${SESSION_COOKIE_NAME}=${options.cookieToken}`);
  }
  return new NextRequest(url, {
    method: options?.method ?? 'POST',
    headers,
  });
}

describe('FlowPilot Multi-User Non-Destructive Verification', () => {
  it('1. Registration & login session lifecycle isolates User A and User B and blocks CSRF origins', () => {
    const tokenA = createSessionToken({
      uid: 'test_user_alpha',
      email: 'alpha@example.test',
      emailVerified: true,
      displayName: 'Alpha Tester',
      onboardingCompleted: true,
      signInProvider: 'password',
    });
    const tokenB = createSessionToken({
      uid: 'test_user_beta',
      email: 'beta@example.test',
      emailVerified: true,
      displayName: 'Beta Tester',
      onboardingCompleted: false,
      signInProvider: 'google.com',
    });

    const sessionA = verifySessionToken(tokenA);
    const sessionB = verifySessionToken(tokenB);
    assert.equal(sessionA?.uid, 'test_user_alpha');
    assert.equal(sessionB?.uid, 'test_user_beta');
    assert.notEqual(tokenA, tokenB);

    const httpsReq = makeReq('https://flowpilot.example.test/api/auth/session', {
      headers: { 'x-forwarded-proto': 'https', host: 'flowpilot.example.test' },
    });
    const cookieHeader = buildSessionCookieHeader(httpsReq, tokenA, SESSION_TTL_SECONDS);
    assert.match(cookieHeader, /HttpOnly/);
    assert.match(cookieHeader, /Secure/);
    assert.match(cookieHeader, /SameSite=None/);
    assert.match(cookieHeader, /Max-Age=432000/);

    const clearHeader = buildSessionCookieHeader(httpsReq, '', 0);
    assert.match(clearHeader, /Max-Age=0/);

    // Missing cookie -> 401
    const unauthReq = makeReq('https://flowpilot.example.test/api/workflows/run', {
      headers: {
        host: 'flowpilot.example.test',
        origin: 'https://flowpilot.example.test',
      },
    });
    const unauthRes = requireApiSession(unauthReq);
    assert.equal(unauthRes.ok, false);
    if (!unauthRes.ok) assert.equal(unauthRes.response.status, 401);

    // Cross-site mutation -> 403
    const csrfReq = makeReq('https://flowpilot.example.test/api/workflows/run', {
      cookieToken: tokenA,
      headers: {
        host: 'flowpilot.example.test',
        origin: 'https://evil.example.test',
      },
    });
    assert.equal(verifySameOriginRequest(csrfReq), false);
    const csrfRes = requireApiSession(csrfReq);
    assert.equal(csrfRes.ok, false);
    if (!csrfRes.ok) assert.equal(csrfRes.response.status, 403);

    // Same-origin authenticated request -> ok with caller's exact UID
    const validReq = makeReq('https://flowpilot.example.test/api/workflows/run', {
      cookieToken: tokenB,
      headers: {
        host: 'flowpilot.example.test',
        origin: 'https://flowpilot.example.test',
      },
    });
    const validRes = requireApiSession(validReq);
    assert.equal(validRes.ok, true);
    if (validRes.ok) assert.equal(validRes.session.uid, 'test_user_beta');
  });

  it('2 & 3. Google OAuth PKCE S256 enforces single-use state consumption, replay rejection, and least-privilege scope checks', () => {
    const prevId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    const prevSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret-placeholder';

    try {
      const { authUrl, transaction } = createGoogleAuthorizationRequest({
        uid: 'test_user_alpha',
        serviceId: 'gmail',
        selectedAutomationIds: ['gmail_triage'],
        redirectUri: 'https://flowpilot.example.test/api/integrations/google/callback',
      });

      const parsed = new URL(authUrl);
      assert.equal(parsed.origin, 'https://accounts.google.com');
      assert.equal(parsed.searchParams.get('access_type'), 'offline');
      assert.equal(parsed.searchParams.get('prompt'), 'consent select_account');
      assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(parsed.searchParams.get('state'), transaction.state);

      const expectedChallenge = crypto
        .createHash('sha256')
        .update(transaction.codeVerifier)
        .digest('base64url');
      assert.equal(parsed.searchParams.get('code_challenge'), expectedChallenge);

      // Single-use atomic consumption succeeds once and blocks replay
      assert.equal(isOAuthStateAlreadyConsumed(transaction.state), false);
      const consumed = consumeOAuthTransaction(transaction.state);
      assert.equal(consumed?.uid, 'test_user_alpha');
      assert.equal(isOAuthStateAlreadyConsumed(transaction.state), true);
      assert.equal(consumeOAuthTransaction(transaction.state), null);

      // Manually marked consumed state also stays blocked
      markOAuthStateConsumed('manual_replay_state_123', Math.floor(Date.now() / 1000) + 60);
      assert.equal(isOAuthStateAlreadyConsumed('manual_replay_state_123'), true);
      assert.equal(consumeOAuthTransaction('manual_replay_state_123'), null);
    } finally {
      if (prevId === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID;
      else process.env.GOOGLE_OAUTH_CLIENT_ID = prevId;
      if (prevSecret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
      else process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevSecret;
    }

    // Read-only Gmail scope cannot satisfy send-email action
    const connections = makeEmptyConnections();
    connections.gmail = {
      serviceId: 'gmail',
      status: 'connected',
      hasRefreshToken: true,
      grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      selectedAutomationIds: ['gmail_triage'],
    };
    const missing = computeMissingScopesByService(
      ['gmail'],
      [
        {
          stepNumber: 1,
          serviceId: 'gmail',
          actionType: 'gmail_send_email',
          label: 'Send invoice confirmation email',
          description: 'Sends invoice confirmation reply.',
          config: {},
        },
      ],
      'gmail_message_received',
      connections
    );
    assert.ok(missing.gmail && missing.gmail.length > 0);
  });

  it('5 & 8. Invoice fingerprinting and sheet duplicate index detect duplicates across formatting variants', () => {
    const fpA = computeInvoiceFingerprints(
      {
        vendor: 'Acme Cloud Inc.',
        invoiceNumber: 'INV-2026-0042',
        invoiceDate: '2026-12-01',
        totalAmount: '₹12,500.00',
        messageId: 'msg_001',
      },
      'abc123sha256'
    );
    const fpB = computeInvoiceFingerprints(
      {
        vendor: 'acme cloud inc',
        invoiceNumber: 'inv 2026 0042',
        invoiceDate: '12/01/2026',
        totalAmount: '12500',
        messageId: 'msg_999',
      },
      'different_sha'
    );

    // Same normalized vendor + invoice number must collide on candidateIds
    const overlap = fpA.candidateIds.filter((id) => fpB.candidateIds.includes(id));
    assert.ok(overlap.length > 0, 'Expected matching normalized invoice fingerprint');

    // Sheet index detects duplicate row even with currency/whitespace differences
    const existingRows = [
      ['Date', 'Vendor', 'Invoice #', 'Amount'],
      ['2026-12-01', 'Acme Cloud Inc.', 'INV-2026-0042', '12500.00'],
    ];
    const index = buildSheetDuplicateIndex(existingRows);
    const isDup = isInvoiceRowInSheet(
      {
        vendor: 'ACME CLOUD INC',
        invoiceNumber: 'inv-2026-0042',
        invoiceDate: '2026-12-01',
        totalAmount: '12,500',
      },
      'v_inv:acmecloudinc:inv20260042',
      'row_dup_test',
      index
    );
    assert.equal(isDup.isDuplicate, true);

    const isDifferent = isInvoiceRowInSheet(
      {
        vendor: 'Other Vendor LLC',
        invoiceNumber: 'INV-2026-9999',
        invoiceDate: '2026-12-19',
        totalAmount: '450.00',
      },
      'v_inv:othervendorllc:inv20269999',
      'row_new_test',
      index
    );
    assert.equal(isDifferent.isDuplicate, false);
  });

  it('8, 14 & 17. Transactional idempotency prevents duplicate runs/retries while isolating User A and User B', async () => {
    const { db } = createInMemoryFirestore();

    // Trigger idempotency: same workflowId + fingerprint blocked for User A, allowed for User B
    const claimA1 = await claimTriggerIdempotency({
      db,
      uid: 'test_user_alpha',
      workflowId: 'wf_invoice_sync',
      executionId: 'exec_a1',
      triggerFingerprint: 'msg_42',
    });
    const claimA2 = await claimTriggerIdempotency({
      db,
      uid: 'test_user_alpha',
      workflowId: 'wf_invoice_sync',
      executionId: 'exec_a2',
      triggerFingerprint: 'msg_42',
    });
    const claimB1 = await claimTriggerIdempotency({
      db,
      uid: 'test_user_beta',
      workflowId: 'wf_invoice_sync',
      executionId: 'exec_b1',
      triggerFingerprint: 'msg_42',
    });

    assert.equal(claimA1.claimed, true);
    assert.equal(claimA2.claimed, false);
    assert.equal(claimA2.existingExecutionId, 'exec_a1');
    assert.equal(claimB1.claimed, true);

    // Action lock: concurrent execution blocked, release allows safe retry, commit blocks duplicate retry
    const actionKey = 'wf_invoice_sync:msg_42:sheets_append';
    const lock1 = await acquireActionIdempotencyLock({
      db,
      uid: 'test_user_alpha',
      workflowId: 'wf_invoice_sync',
      executionId: 'exec_a1',
      stepNumber: 2,
      actionType: 'sheets_append_rows',
      idempotencyKey: actionKey,
    });
    assert.equal(lock1.acquired, true);

    const concurrent = await acquireActionIdempotencyLock({
      db,
      uid: 'test_user_alpha',
      workflowId: 'wf_invoice_sync',
      executionId: 'exec_a_concurrent',
      stepNumber: 2,
      actionType: 'sheets_append_rows',
      idempotencyKey: actionKey,
    });
    assert.equal(concurrent.acquired, false);
    assert.equal(concurrent.alreadyCommitted, false);

    // User B with identical key is completely isolated
    const lockB = await acquireActionIdempotencyLock({
      db,
      uid: 'test_user_beta',
      workflowId: 'wf_invoice_sync',
      executionId: 'exec_b1',
      stepNumber: 2,
      actionType: 'sheets_append_rows',
      idempotencyKey: actionKey,
    });
    assert.equal(lockB.acquired, true);

    // Transient failure before side effect releases User A's uncommitted lock for safe retry
    await releaseUncommittedActionLock({
      db,
      uid: 'test_user_alpha',
      idempotencyKey: actionKey,
    });
    const retryAfterRelease = await acquireActionIdempotencyLock({
      db,
      uid: 'test_user_alpha',
      workflowId: 'wf_invoice_sync',
      executionId: 'exec_a_retry',
      stepNumber: 2,
      actionType: 'sheets_append_rows',
      idempotencyKey: actionKey,
    });
    assert.equal(retryAfterRelease.acquired, true);

    // Once committed, future retries skip cleanly and release refuses to delete committed state
    await commitActionIdempotency({
      db,
      uid: 'test_user_alpha',
      idempotencyKey: actionKey,
      resultSummary: 'Appended 1 invoice row to Expenses sheet.',
    });
    await releaseUncommittedActionLock({
      db,
      uid: 'test_user_alpha',
      idempotencyKey: actionKey,
    });
    const afterCommit = await acquireActionIdempotencyLock({
      db,
      uid: 'test_user_alpha',
      workflowId: 'wf_invoice_sync',
      executionId: 'exec_a_retry_2',
      stepNumber: 2,
      actionType: 'sheets_append_rows',
      idempotencyKey: actionKey,
    });
    assert.equal(afterCommit.acquired, false);
    assert.equal(afterCommit.alreadyCommitted, true);
    assert.match(afterCommit.committedSummary ?? '', /Appended 1 invoice row/);
  });

  it('11. Headless worker authentication supports browser-independent execution and rejects invalid secrets', () => {
    const prevWorker = process.env.FLOWPILOT_WORKER_SECRET;
    const prevCron = process.env.CRON_SECRET;

    try {
      delete process.env.FLOWPILOT_WORKER_SECRET;
      delete process.env.CRON_SECRET;

      // Missing server secret returns 503 when bearer token is supplied
      const unconfigured = authenticateEngineCaller(
        makeReq('https://flowpilot.example.test/api/engine/triggers', {
          headers: { authorization: 'Bearer some-token' },
        })
      );
      assert.equal(unconfigured.ok, false);
      if (!unconfigured.ok) assert.equal(unconfigured.status, 503);

      // Missing both secret and session cookie returns 401
      const anon = authenticateEngineCaller(
        makeReq('https://flowpilot.example.test/api/engine/triggers', {
          method: 'GET',
        })
      );
      assert.equal(anon.ok, false);
      if (!anon.ok) assert.equal(anon.status, 401);

      process.env.FLOWPILOT_WORKER_SECRET = 'fp_test_worker_secret_9876543210';

      // Wrong secret returns 401
      const badSecret = authenticateEngineCaller(
        makeReq('https://flowpilot.example.test/api/engine/triggers', {
          headers: { authorization: 'Bearer wrong_secret' },
        })
      );
      assert.equal(badSecret.ok, false);
      if (!badSecret.ok) assert.equal(badSecret.status, 401);

      // Valid bearer secret works with zero browser cookies or Origin header
      const workerOk = authenticateEngineCaller(
        makeReq('https://flowpilot.example.test/api/engine/triggers', {
          headers: { authorization: 'Bearer fp_test_worker_secret_9876543210' },
        })
      );
      assert.deepEqual(workerOk, { ok: true, mode: 'worker' });

      // Valid x-worker-secret header works too
      const headerOk = authenticateEngineCaller(
        makeReq('https://flowpilot.example.test/api/engine/worker', {
          headers: { 'x-worker-secret': 'fp_test_worker_secret_9876543210' },
        })
      );
      assert.deepEqual(headerOk, { ok: true, mode: 'worker' });

      // User session fallback scopes strictly to authenticated UID and rejects cross-origin POST
      const tokenA = createSessionToken({
        uid: 'test_user_alpha',
        email: 'alpha@example.test',
        emailVerified: true,
        displayName: 'Alpha',
        onboardingCompleted: true,
        signInProvider: 'password',
      });
      const userCrossOrigin = authenticateEngineCaller(
        makeReq('https://flowpilot.example.test/api/engine/triggers', {
          cookieToken: tokenA,
          headers: {
            host: 'flowpilot.example.test',
            origin: 'https://attacker.example.test',
          },
        }),
        { requireSameOriginForUserPost: true }
      );
      assert.equal(userCrossOrigin.ok, false);
      if (!userCrossOrigin.ok) assert.equal(userCrossOrigin.status, 403);

      const userOk = authenticateEngineCaller(
        makeReq('https://flowpilot.example.test/api/engine/triggers', {
          cookieToken: tokenA,
          headers: {
            host: 'flowpilot.example.test',
            origin: 'https://flowpilot.example.test',
          },
        }),
        { requireSameOriginForUserPost: true }
      );
      assert.deepEqual(userOk, { ok: true, mode: 'user', uid: 'test_user_alpha' });
    } finally {
      if (prevWorker === undefined) delete process.env.FLOWPILOT_WORKER_SECRET;
      else process.env.FLOWPILOT_WORKER_SECRET = prevWorker;
      if (prevCron === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = prevCron;
    }
  });

  it('12 & 15. Approval and scope gates block activation/resume until required permissions and sensitive approvals are granted', () => {
    const spec = buildStructuredSpecFromWorkflowData({
      id: 'wf_send_notice',
      name: 'Client Follow-Up Sender',
      instruction: 'Search Gmail for follow-ups and send confirmation emails.',
      services: ['gmail'],
      triggerType: 'gmail_message_received',
      workflowPlan: {
        id: 'wf_send_notice',
        workflowName: 'Client Follow-Up Sender',
        description: 'Finds follow-up emails and sends confirmation replies.',
        instructionSummary: 'Search Gmail for follow-ups and send confirmation emails.',
        triggerType: 'gmail_message_received',
        triggerLabel: 'When a matching email arrives in Gmail',
        triggerConfig: {},
        requiredGoogleIntegrations: ['gmail'],
        conditions: ['Email subject includes follow-up'],
        orderedActions: [
          {
            stepNumber: 1,
            serviceId: 'gmail',
            actionType: 'gmail_search_messages',
            label: 'Find follow-up emails',
            description: 'Search matching follow-up threads.',
            config: {},
          },
          {
            stepNumber: 2,
            serviceId: 'gmail',
            actionType: 'gmail_send_email',
            label: 'Send confirmation reply',
            description: 'Send confirmation reply to sender.',
            config: {},
          },
        ],
        inputData: ['Gmail messages'],
        destinationResources: [
          {
            serviceId: 'gmail',
            resourceType: 'email_inbox',
            targetName: 'Primary Gmail mailbox',
            detail: 'Sends approved follow-up replies.',
          },
        ],
        executionSchedule: {
          mode: 'event_driven',
          frequencySummary: 'When a matching email arrives',
          intervalLabel: 'Event-driven',
          timezone: 'UTC',
        },
        approvalRequirements: {
          requiresExplicitActivation: true,
          requiresHumanReviewBeforeExecution: true,
          requiredApprovalSteps: ['Confirm before sending emails.'],
          permissions: [
            {
              serviceId: 'gmail',
              action: 'gmail_send_email',
              detail: 'Send approved confirmation replies.',
              scopes: ['https://www.googleapis.com/auth/gmail.send'],
            },
          ],
        },
        riskClassification: {
          level: 'high',
          summary: 'Sends outbound email to external recipients.',
          factors: ['Outbound email sending'],
        },
      },
    });

    const disconnected = makeEmptyConnections();
    const blocked = evaluateWorkflowCompleteness(spec, disconnected, []);
    assert.equal(blocked.canActivate, false);
    assert.ok(blocked.blockingIssues.length > 0);

    const connected = makeEmptyConnections();
    connected.gmail = {
      serviceId: 'gmail',
      status: 'connected',
      hasRefreshToken: true,
      grantedScopes: [
        'https://www.googleapis.com/auth/gmail.readonly',
        'https://www.googleapis.com/auth/gmail.send',
      ],
      selectedAutomationIds: ['gmail_triage'],
    };

    // Missing scope warning still blocks resume when passed
    const missingScopeReport = evaluateWorkflowCompleteness(spec, connected, [], {
      gmail: ['Send emails on your behalf'],
    });
    assert.equal(missingScopeReport.canActivate, false);

    // Granted scope + acknowledged sensitive category clears connection/scope blockers
    const ready = evaluateWorkflowCompleteness(spec, connected, ['send_emails'], {});
    assert.ok(
      !ready.blockingIssues.some((i) => i.id.startsWith('scope_') || i.id.startsWith('conn_'))
    );
  });
});
