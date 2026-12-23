import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSessionToken,
  verifySessionToken,
} from '@/lib/server/session';
import {
  checkRateLimit,
  resetRateLimiterForTests,
} from '@/lib/server/rate-limit';
import {
  recordSecurityAuditLog,
  resetSecurityAuditBufferForTests,
} from '@/lib/server/security-audit';

test('session secret caching supports round-trip and immediate rotation invalidation', () => {
  const prev = process.env.SESSION_SECRET;
  try {
    process.env.SESSION_SECRET = 'first-synthetic-secret-key-32-chars';
    const tokenA = createSessionToken({
      uid: 'sim_cache_user_1',
      email: 'sim1@example.invalid',
      emailVerified: true,
      displayName: 'Cache User',
      onboardingCompleted: true,
      signInProvider: 'password',
    });
    const verifiedA = verifySessionToken(tokenA);
    assert.ok(verifiedA);
    assert.equal(verifiedA.uid, 'sim_cache_user_1');

    process.env.SESSION_SECRET = 'second-synthetic-secret-key-32-chars';
    assert.equal(verifySessionToken(tokenA), null);

    const tokenB = createSessionToken({
      uid: 'sim_cache_user_2',
      email: 'sim2@example.invalid',
      emailVerified: true,
      displayName: 'Rotated User',
      onboardingCompleted: true,
      signInProvider: 'password',
    });
    assert.equal(verifySessionToken(tokenB)?.uid, 'sim_cache_user_2');
  } finally {
    if (prev === undefined) {
      delete process.env.SESSION_SECRET;
    } else {
      process.env.SESSION_SECRET = prev;
    }
  }
});

test('rate limiter retains all 12,500 distinct active keys without premature eviction', () => {
  resetRateLimiterForTests();
  const baseMs = 1_700_000_000_000;
  for (let i = 0; i < 12_500; i += 1) {
    const res = checkRateLimit({
      policy: 'api_read',
      key: `uid:sat_unit_${i}`,
      nowMs: baseMs + i,
    });
    assert.equal(res.allowed, true);
  }

  const store = (
    globalThis as unknown as {
      __flowpilotRateLimitStore?: Map<string, unknown>;
    }
  ).__flowpilotRateLimitStore;
  assert.ok(store);
  assert.equal(store.size, 12_500);

  const repeat = checkRateLimit({
    policy: 'api_read',
    key: 'uid:sat_unit_0',
    nowMs: baseMs + 12_501,
  });
  assert.equal(repeat.remaining, 118);
});

test('security audit memory buffer caps unique users at 500 with LRU eviction', async () => {
  resetSecurityAuditBufferForTests();
  for (let i = 0; i < 1_000; i += 1) {
    await recordSecurityAuditLog({
      uid: `sim_lru_${i}`,
      category: 'workflow',
      action: 'unit_lru_check',
      outcome: 'allowed',
      summary: `Synthetic audit entry ${i}`,
      skipFirestore: true,
    });
  }

  const buffer = (
    globalThis as unknown as {
      __flowpilotSecurityAuditBuffer?: Map<string, unknown[]>;
    }
  ).__flowpilotSecurityAuditBuffer;
  assert.ok(buffer);
  assert.equal(buffer.size, 500);
  assert.equal(buffer.has('sim_lru_0'), false);
  assert.equal(buffer.has('sim_lru_499'), false);
  assert.equal(buffer.has('sim_lru_500'), true);
  assert.equal(buffer.has('sim_lru_999'), true);
});
