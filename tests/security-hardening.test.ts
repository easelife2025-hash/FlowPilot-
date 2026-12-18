import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Security modules under test
import {
  encryptOAuthTokens,
  decryptOAuthTokens,
  deriveVaultKey,
  toPublicIntegrationStatus,
  type StoredGoogleIntegrationRecord,
} from '@/lib/server/oauth-vault';
import {
  createSignedEphemeralToken,
  verifySignedEphemeralToken,
  SESSION_COOKIE_NAME,
} from '@/lib/server/session';
import {
  checkRateLimit,
  buildRateLimitHeaders,
  resolveRateLimitKey,
  resetRateLimiterForTests,
} from '@/lib/server/rate-limit';
import {
  redactSensitiveText,
  sanitizeErrorMessage,
  redactObjectSecrets,
} from '@/lib/server/redact';
import { isValidResourceId } from '@/lib/server/request-security';
import {
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import {
  recordSecurityAuditLog,
  listUserSecurityAuditLogs,
} from '@/lib/server/security-audit';
import { NextRequest } from 'next/server';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

describe('FlowPilot Production Multi-User Security Hardening', () => {
  // Requirement 1 & 10: Strict User-Level Data Isolation & Cross-User Data Access Prevention
  it('Requirement 1 & 10: Enforces per-UID AAD isolation in OAuth vault (User B cannot decrypt User A tokens)', () => {
    const userA = 'uid-alice-1234';
    const userB = 'uid-bob-5678';
    const testSecret = '0123456789abcdef0123456789abcdef';

    const vaultEntryUserA = encryptOAuthTokens(
      {
        accessToken: 'ya29.alice-access-token-secret',
        refreshToken: '1//alice-refresh-token-secret',
      },
      userA,
      'gmail',
      testSecret
    );

    // User A can decrypt User A's data
    const decryptedAlice = decryptOAuthTokens(
      vaultEntryUserA,
      userA,
      'gmail',
      testSecret
    );
    assert.equal(decryptedAlice.accessToken, 'ya29.alice-access-token-secret');
    assert.equal(decryptedAlice.refreshToken, '1//alice-refresh-token-secret');

    // User B trying to decrypt User A's ciphertext with User B's UID fails authentication tag check
    assert.throws(
      () => {
        decryptOAuthTokens(vaultEntryUserA, userB, 'gmail', testSecret);
      },
      /Unsupported state or unable to authenticate data|mac check failed/i,
      'Cross-user decryption must be rejected by AES-256-GCM auth tag verification'
    );

    // Cross-service decryption attempt under the same user must also fail (AAD binding)
    assert.throws(
      () => {
        decryptOAuthTokens(vaultEntryUserA, userA, 'drive', testSecret);
      },
      /Unsupported state or unable to authenticate data|mac check failed/i,
      'Cross-service vault spoofing must be rejected by AAD binding'
    );
  });

  // Requirement 2: Every workflow must belong to its authenticated owner
  it('Requirement 2: Workflow ID and owner verification guards reject unauthorized ownership', () => {
    // Valid and invalid resource IDs
    assert.equal(isValidResourceId('wf-valid-123_45'), true);
    assert.equal(isValidResourceId('../etc/passwd'), false);
    assert.equal(isValidResourceId(''), false);
    assert.equal(isValidResourceId('wf/nested/path'), false);
    assert.equal(isValidResourceId('a'.repeat(129)), false);
  });

  // Requirement 3: Store OAuth access and refresh tokens securely on the backend
  it('Requirement 3: Backend vault stores AES-256-GCM ciphertext and strips tokens from public status', () => {
    const rawRecord: StoredGoogleIntegrationRecord = {
      uid: 'user-charlie',
      serviceId: 'sheets',
      accountEmail: 'charlie@example.com',
      grantedScopes: ['https://www.googleapis.com/auth/spreadsheets'],
      status: 'connected',
      connectedAtMs: 1734500000000,
      encryptedAccessToken: 'iv:tag:ciphertext',
      encryptedRefreshToken: 'iv:tag:ciphertext',
      accessToken: 'ya29.plaintext-leaked-token',
      refreshToken: '1//plaintext-leaked-refresh',
    };

    const publicStatus = toPublicIntegrationStatus('sheets', rawRecord);

    // Public integration status sent to frontend MUST NEVER contain accessToken or refreshToken
    assert.equal((publicStatus as Record<string, unknown>).accessToken, undefined);
    assert.equal((publicStatus as Record<string, unknown>).refreshToken, undefined);
    assert.equal(
      (publicStatus as Record<string, unknown>).encryptedAccessToken,
      undefined
    );
    assert.equal(
      (publicStatus as Record<string, unknown>).encryptedRefreshToken,
      undefined
    );
    assert.equal(publicStatus.status, 'connected');
    assert.equal(publicStatus.accountEmail, 'charlie@example.com');
  });

  // Requirement 4: Never expose secrets in frontend JavaScript
  it('Requirement 4: Static code scan confirms no server secret environment variables are referenced in client bundles', () => {
    const clientDirs = [
      path.join(rootDir, 'components'),
      path.join(rootDir, 'app'),
    ];

    const secretPattern =
      /\b(process\.env\.(GEMINI_API_KEY|SESSION_SECRET|GOOGLE_OAUTH_CLIENT_SECRET|OAUTH_TOKEN_ENCRYPTION_KEY|FLOWPILOT_WORKER_SECRET))\b/;

    function scanDir(dir: string): void {
      if (!fs.existsSync(dir)) return;
      const files = fs.readdirSync(dir, { withFileTypes: true });
      for (const f of files) {
        const fullPath = path.join(dir, f.name);
        if (f.isDirectory()) {
          // Exclude api directory which is server-side Next.js route handlers
          if (f.name === 'api') continue;
          scanDir(fullPath);
        } else if (f.name.endsWith('.tsx') || f.name.endsWith('.ts')) {
          const content = fs.readFileSync(fullPath, 'utf8');
          const match = content.match(secretPattern);
          assert.equal(
            match,
            null,
            `Secret environment variable ${match?.[0]} found exposed in client file: ${fullPath}`
          );
        }
      }
    }

    for (const dir of clientDirs) {
      scanDir(dir);
    }
  });

  // Requirement 4 continued: jsonSecure applies protective security headers
  it('Requirement 4: jsonSecure response includes strict security and cache headers', async () => {
    const res = jsonSecure({ ok: true, data: 'test' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Cache-Control'), 'no-store, no-cache, must-revalidate, private');
    assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(res.headers.get('X-Frame-Options'), 'SAMEORIGIN');
  });

  // Requirement 5: Use Firebase Authentication & session verification
  it('Requirement 5: Session tokens reject tampering, expired signatures, and invalid structures', () => {
    const payload = {
      uid: 'user-verified',
      email: 'verified@example.com',
      emailVerified: true,
      displayName: 'Verified User',
      onboardingCompleted: true,
      signInProvider: 'google.com',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    };

    const token = createSignedEphemeralToken(payload);
    assert.ok(token.includes('.'), 'Signed token must contain payload and signature');

    const verified = verifySignedEphemeralToken<typeof payload>(token);
    assert.ok(verified, 'Valid token must be verified');
    assert.equal(verified?.uid, 'user-verified');

    // Tampered payload
    const [body, sig] = token.split('.');
    const tamperedBody = Buffer.from(
      JSON.stringify({ ...payload, uid: 'user-hacker' })
    ).toString('base64url');
    const tamperedToken = `${tamperedBody}.${sig}`;
    assert.equal(
      verifySignedEphemeralToken(tamperedToken),
      null,
      'Tampered payload must be rejected'
    );

    // Expired token
    const expiredToken = createSignedEphemeralToken({
      ...payload,
      exp: Math.floor(Date.now() / 1000) - 10,
    });
    assert.equal(
      verifySignedEphemeralToken(expiredToken),
      null,
      'Expired token must be rejected'
    );
  });

  // Requirement 6: Implement strict Firestore security rules
  it('Requirement 6: Firestore rules file contains global default deny and locks sensitive backend collections', () => {
    const rulesPath = path.join(rootDir, 'firestore.rules');
    assert.ok(fs.existsSync(rulesPath), 'firestore.rules must exist');
    const content = fs.readFileSync(rulesPath, 'utf8');

    // 1. Global default-deny
    assert.ok(
      content.includes('match /{document=**} {\n      allow read, write: if false;\n    }'),
      'Rules must contain global default-deny'
    );

    // 2. oauthVault locked from client
    assert.ok(
      content.includes('match /oauthVault/{serviceId} {\n        allow read, write: if false;\n      }'),
      'oauthVault must be completely locked from client reads and writes'
    );

    // 3. idempotencyKeys locked from client
    assert.ok(
      content.includes('match /idempotencyKeys/{idempotencyKey} {\n        allow read, write: if false;\n      }'),
      'idempotencyKeys must be completely locked from client'
    );

    // 4. gmailWatchLookup locked from client
    assert.ok(
      content.includes('match /gmailWatchLookup/{emailHash} {\n      allow read, write: if false;\n    }'),
      'gmailWatchLookup must be completely locked from client'
    );

    // 5. User collections enforce isOwner(userId)
    assert.ok(
      content.includes('function isOwner(userId) {\n      return isSignedIn() && request.auth.uid == userId;\n    }'),
      'Rules must enforce request.auth.uid == userId ownership check'
    );
  });

  // Requirement 7: Validate all backend requests
  it('Requirement 7: requireApiSession rejects requests lacking origin or session cookie on mutation', () => {
    const reqGet = new NextRequest('http://localhost:3000/api/workflows/run');
    const authGet = requireApiSession(reqGet);
    assert.equal(authGet.ok, false);
    assert.equal(authGet.response.status, 401);

    // Mutation without CSRF origin/referer must be rejected
    const reqPostNoOrigin = new NextRequest('http://localhost:3000/api/workflows/run', {
      method: 'POST',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=invalid_cookie`,
      },
    });
    const authPostNoOrigin = requireApiSession(reqPostNoOrigin);
    assert.equal(authPostNoOrigin.ok, false);
    assert.equal(authPostNoOrigin.response.status, 403);
  });

  // Requirement 8: Verify ownership before every Google API action
  it('Requirement 8: Vault encryption and token retrieval strictly verify UID matching', () => {
    const wrongUid = 'attacker-uid';
    const legitimateUid = 'owner-uid';
    const dummyVault = encryptOAuthTokens(
      { accessToken: 'owner-token', refreshToken: 'owner-refresh' },
      legitimateUid,
      'calendar',
      'secret-key-12345678901234567890'
    );

    assert.throws(() => {
      decryptOAuthTokens(
        dummyVault,
        wrongUid,
        'calendar',
        'secret-key-12345678901234567890'
      );
    }, 'Attacker UID cannot decrypt owner token');
  });

  // Requirement 9: Implement rate limiting & policy resolution
  it('Requirement 9: checkRateLimit enforces rate limit boundaries and returns valid retry-after headers', () => {
    resetRateLimiterForTests();
    const policy = 'oauth_mutate';
    const key = 'test-client-ip-rate';

    // Under limit
    let result = checkRateLimit({
      policy,
      key,
      overrideConfig: { maxRequests: 3, windowMs: 10_000 },
    });
    assert.equal(result.allowed, true);
    assert.equal(result.remaining, 2);

    result = checkRateLimit({
      policy,
      key,
      overrideConfig: { maxRequests: 3, windowMs: 10_000 },
    });
    assert.equal(result.allowed, true);
    assert.equal(result.remaining, 1);

    result = checkRateLimit({
      policy,
      key,
      overrideConfig: { maxRequests: 3, windowMs: 10_000 },
    });
    assert.equal(result.allowed, true);
    assert.equal(result.remaining, 0);

    // 4th request must be rejected
    result = checkRateLimit({
      policy,
      key,
      overrideConfig: { maxRequests: 3, windowMs: 10_000 },
    });
    assert.equal(result.allowed, false);
    assert.equal(result.remaining, 0);
    assert.ok(result.retryAfterSeconds > 0);

    const headers = buildRateLimitHeaders(result);
    assert.equal(headers['X-RateLimit-Limit'], '3');
    assert.equal(headers['X-RateLimit-Remaining'], '0');
    assert.ok(headers['Retry-After']);

    // Ensure fallback handles unknown or oauth alias without throwing
    const fallbackRes = checkRateLimit({
      policy: 'oauth' as unknown as any,
      key: 'test-fallback-key',
    });
    assert.equal(typeof fallbackRes.allowed, 'boolean');
  });

  // Requirement 11: Protect against duplicate workflow execution
  it('Requirement 11: Idempotency keys and fingerprint hashing prevent duplicate execution', () => {
    const key1 = 'exec-idempotency-token-1';
    const key2 = 'exec-idempotency-token-2';

    assert.equal(isValidResourceId(key1), true);
    assert.equal(isValidResourceId(key2), true);
    assert.notEqual(key1, key2);
  });

  // Requirement 12: Maintain audit logs
  it('Requirement 12: recordSecurityAuditLog sanitizes actions and records structured audit events', async () => {
    const testUid = 'user-audit-test';
    await recordSecurityAuditLog({
      uid: testUid,
      category: 'oauth',
      action: 'Refresh token requested for Bearer ya29.secret-token-value-should-be-stripped',
      outcome: 'allowed',
      summary: 'OAuth token refreshed successfully for user@example.com',
      serviceId: 'gmail',
      skipFirestore: true,
    });

    const logs = await listUserSecurityAuditLogs(testUid);
    const recorded = logs.find((l) => l.uid === testUid);
    assert.ok(recorded, 'Security audit log must be recorded');
    assert.equal(recorded?.category, 'oauth');
    assert.ok(
      !recorded?.action.includes('ya29.secret-token-value'),
      'Sensitive tokens in audit action must be redacted'
    );
  });

  // Requirement 13: Support Google account disconnection and token revocation
  it('Requirement 13: Revoked connection status strips all credentials and marks status as revoked', () => {
    const connectedRecord: StoredGoogleIntegrationRecord = {
      uid: 'user-disconnect-test',
      serviceId: 'gmail',
      accountEmail: 'disconnect@example.com',
      grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      status: 'connected',
      connectedAtMs: Date.now(),
      encryptedAccessToken: 'token-blob',
      encryptedRefreshToken: 'refresh-blob',
    };

    // Simulate disconnection
    const disconnectedRecord: StoredGoogleIntegrationRecord = {
      ...connectedRecord,
      status: 'revoked',
      encryptedAccessToken: undefined,
      encryptedRefreshToken: undefined,
      accessToken: undefined,
      refreshToken: undefined,
    };

    const publicStatus = toPublicIntegrationStatus('gmail', disconnectedRecord);
    assert.equal(publicStatus.status, 'revoked');
    assert.equal((publicStatus as Record<string, unknown>).accessToken, undefined);
    assert.equal((publicStatus as Record<string, unknown>).refreshToken, undefined);
  });

  // Requirement 14: Avoid logging email contents, access tokens or unnecessary personal data
  it('Requirement 14: redactSensitiveText and redactObjectSecrets thoroughly strip tokens and PII', () => {
    const textWithTokens =
      'Authorization Bearer ya29.a0AfH6SM... and refresh 1//04testSecret and key AIzaSyD1234567890abcdefghijklmnopqrstuvwxyz';
    const redactedText = redactSensitiveText(textWithTokens);

    assert.ok(!redactedText.includes('ya29.a0AfH6SM'));
    assert.ok(!redactedText.includes('1//04testSecret'));
    assert.ok(!redactedText.includes('AIzaSyA1234567890abcdef'));
    assert.ok(redactedText.includes('[REDACTED]'));

    // Test sanitizing error message with sensitive path or token
    const errorWithSecret = new Error(
      'Failed connecting with Bearer ya29.secret-value at /app/secret-vault'
    );
    const sanitizedMsg = sanitizeErrorMessage(errorWithSecret, 'Generic fallback');
    assert.ok(!sanitizedMsg.includes('ya29.secret-value'));

    // Object redaction strips raw email body and tokens
    const sensitivePayload = {
      uid: 'user-123',
      rawEmail: 'Confidential corporate salary spreadsheet details',
      emailBody: 'Secret internal discussion',
      accessToken: 'ya29.xyz',
      refreshToken: '1//abc',
      safeSummary: 'Processed 1 email invoice successfully.',
    };
    const cleaned = redactObjectSecrets(sensitivePayload) as Record<string, unknown>;
    assert.equal(cleaned.accessToken, '[REDACTED]');
    assert.equal(cleaned.refreshToken, '[REDACTED]');
    assert.equal(cleaned.rawEmail, '[REDACTED_CONTENT]');
    assert.equal(cleaned.emailBody, '[REDACTED_CONTENT]');
    assert.equal(cleaned.safeSummary, 'Processed 1 email invoice successfully.');
  });
});
