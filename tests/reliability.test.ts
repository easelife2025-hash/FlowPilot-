import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatUserFriendlyError } from '@/lib/ui/user-friendly-error';
import { redactObjectSecrets } from '@/lib/server/redact';
import { deriveVaultKey } from '@/lib/server/oauth-vault';

describe('FlowPilot Reliability Safeguards', () => {
  it('formatUserFriendlyError converts serialized FirestoreErrorInfo JSON into plain-language text without leaking paths or UIDs', () => {
    const raw = JSON.stringify({
      error: 'Missing or insufficient permissions.',
      operationType: 'list',
      path: 'users/secret-uid-123/workflows',
      authInfo: { userId: 'secret-uid-123' },
    });

    const friendly = formatUserFriendlyError(new Error(raw));
    assert.ok(!friendly.includes('secret-uid-123'));
    assert.ok(!friendly.includes('operationType'));
    assert.ok(!friendly.startsWith('{'));
    assert.match(friendly, /permission/i);
  });

  it('formatUserFriendlyError handles quota, offline, timeout, expired session, and generic JSON blobs', () => {
    assert.match(
      formatUserFriendlyError(new Error('Quota exceeded for free daily read units')),
      /quota/i
    );
    assert.match(
      formatUserFriendlyError(new Error('Failed to fetch')),
      /internet connection/i
    );
    assert.match(
      formatUserFriendlyError(new Error('Request timed out after 30s')),
      /timed out/i
    );
    assert.match(
      formatUserFriendlyError(new Error('UNAUTHENTICATED: session expired')),
      /session has expired/i
    );
    assert.equal(
      formatUserFriendlyError(new Error('{"unexpected":"object"}'), 'Safe fallback.'),
      'Safe fallback.'
    );
  });

  it('redactObjectSecrets preserves benign keys like dateKey and idempotencyKey while redacting secrets', () => {
    const payload = {
      dateKey: '2026-12-18',
      idempotencyKey: 'wf-123:trigger:abc',
      apiKey: 'AIzaSyFakeKeyValue1234567890',
      privateKey: '-----BEGIN PRIVATE KEY-----',
      accessToken: 'ya29.fake',
      key: 'raw-secret',
      emailBody: 'Private message body',
    };

    const cleaned = redactObjectSecrets(payload) as Record<string, unknown>;
    assert.equal(cleaned.dateKey, '2026-12-18');
    assert.equal(cleaned.idempotencyKey, 'wf-123:trigger:abc');
    assert.equal(cleaned.apiKey, '[REDACTED]');
    assert.equal(cleaned.privateKey, '[REDACTED]');
    assert.equal(cleaned.accessToken, '[REDACTED]');
    assert.equal(cleaned.key, '[REDACTED]');
    assert.equal(cleaned.emailBody, '[REDACTED_CONTENT]');
  });

  it('deriveVaultKey produces a 32-byte HKDF key without falling back to a hardcoded literal secret', () => {
    const keyA = deriveVaultKey('test-secret-one-1234567890');
    const keyB = deriveVaultKey('test-secret-two-1234567890');
    assert.equal(keyA.length, 32);
    assert.equal(keyB.length, 32);
    assert.notDeepEqual(keyA, keyB);
  });
});
