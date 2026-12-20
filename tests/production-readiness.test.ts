import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import {
  buildErrorAlertPayload,
  isSafeWebhookUrl,
} from '@/lib/server/error-monitor';
import { GET as healthGet } from '@/app/api/health/route';
import { POST as clientErrorPost } from '@/app/api/monitoring/client-error/route';

describe('Production Readiness Safeguards', () => {
  it('isSafeWebhookUrl allows HTTPS public endpoints and blocks SSRF/HTTP targets', () => {
    assert.equal(isSafeWebhookUrl('https://hooks.slack.com/services/T0/B0/XX'), true);
    assert.equal(isSafeWebhookUrl('https://alerts.example.com/flowpilot'), true);
    assert.equal(isSafeWebhookUrl('http://alerts.example.com/flowpilot'), false);
    assert.equal(isSafeWebhookUrl('https://localhost:3000/hook'), false);
    assert.equal(isSafeWebhookUrl('https://127.0.0.1/hook'), false);
    assert.equal(isSafeWebhookUrl('https://169.254.169.254/latest/meta-data'), false);
    assert.equal(isSafeWebhookUrl('https://10.0.0.5/internal'), false);
    assert.equal(isSafeWebhookUrl('https://192.168.1.10/internal'), false);
    assert.equal(isSafeWebhookUrl(''), false);
    assert.equal(isSafeWebhookUrl('not-a-url'), false);
  });

  it('buildErrorAlertPayload redacts tokens, secrets, email bodies, and URL queries', () => {
    const payload = buildErrorAlertPayload({
      source: 'server',
      scope: 'oauth_refresh',
      message: 'Failed with ya29.fake_access_token and Bearer super_secret_token',
      pathname: '/connections?code=secret_auth_code&state=abc',
      metadata: {
        accessToken: 'ya29.secret',
        emailBody: 'Private customer invoice details',
        retryCount: 2,
      },
    });

    assert.equal(payload.service, 'flowpilot');
    assert.equal(payload.pathname, '/connections');
    assert.ok(!payload.message.includes('ya29.fake_access_token'));
    assert.ok(!payload.message.includes('super_secret_token'));
    assert.equal(payload.metadata?.accessToken, '[REDACTED]');
    assert.equal(payload.metadata?.emailBody, '[REDACTED_CONTENT]');
    assert.equal(payload.metadata?.retryCount, 2);
  });

  it('GET /api/health serves liveness 200 and readiness 503/200 without leaking secrets', async () => {
    const saved = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      APP_URL: process.env.APP_URL,
      SESSION_SECRET: process.env.SESSION_SECRET,
      OAUTH_TOKEN_ENCRYPTION_KEY: process.env.OAUTH_TOKEN_ENCRYPTION_KEY,
      GOOGLE_OAUTH_CLIENT_ID: process.env.GOOGLE_OAUTH_CLIENT_ID,
      GOOGLE_OAUTH_CLIENT_SECRET: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
      FIREBASE_SERVICE_ACCOUNT_JSON: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
      FLOWPILOT_WORKER_SECRET: process.env.FLOWPILOT_WORKER_SECRET,
    };

    try {
      // Liveness always 200
      const liveRes = await healthGet(
        new NextRequest('https://flowpilot.example.test/api/health?probe=live')
      );
      assert.equal(liveRes.status, 200);
      const liveBody = (await liveRes.json()) as { status: string; probe: string };
      assert.equal(liveBody.status, 'ok');
      assert.equal(liveBody.probe, 'live');

      // Missing secrets -> 503 degraded
      delete process.env.SESSION_SECRET;
      delete process.env.GOOGLE_OAUTH_CLIENT_ID;
      delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
      delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      delete process.env.FLOWPILOT_WORKER_SECRET;

      const degradedRes = await healthGet(
        new NextRequest('https://flowpilot.example.test/api/health')
      );
      assert.equal(degradedRes.status, 503);
      const degradedBody = (await degradedRes.json()) as {
        status: string;
        checks: Record<string, boolean>;
      };
      assert.equal(degradedBody.status, 'degraded');
      assert.equal(degradedBody.checks.sessionSecretPersistent, false);
      assert.equal(degradedBody.checks.googleOAuthConfigured, false);

      // Complete required env -> 200 ok, zero secret values echoed
      const fakeSecretValue = 'ultra_secret_test_value_do_not_leak_987654';
      process.env.GEMINI_API_KEY = 'gemini_test_key_placeholder_123456';
      process.env.APP_URL = 'https://flowpilot.example.test';
      process.env.SESSION_SECRET = fakeSecretValue;
      process.env.OAUTH_TOKEN_ENCRYPTION_KEY = 'different_encryption_key_9876543210';
      process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
      process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-oauth-secret-placeholder';
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({
        client_email: 'svc@test.iam.gserviceaccount.com',
        private_key: 'placeholder',
      });
      process.env.FLOWPILOT_WORKER_SECRET = 'worker_secret_placeholder_1234567890';

      const okRes = await healthGet(
        new NextRequest('https://flowpilot.example.test/api/health')
      );
      assert.equal(okRes.status, 200);
      const okText = await okRes.text();
      assert.ok(!okText.includes(fakeSecretValue));
      assert.ok(!okText.includes('test-oauth-secret-placeholder'));
      assert.equal(JSON.parse(okText).status, 'ok');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('POST /api/monitoring/client-error enforces origin check, strict schema, and accepts sanitized reports', async () => {
    const crossOrigin = await clientErrorPost(
      new NextRequest('https://flowpilot.example.test/api/monitoring/client-error', {
        method: 'POST',
        headers: {
          host: 'flowpilot.example.test',
          origin: 'https://evil.example.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'ui', message: 'boom' }),
      })
    );
    assert.equal(crossOrigin.status, 403);

    const extraField = await clientErrorPost(
      new NextRequest('https://flowpilot.example.test/api/monitoring/client-error', {
        method: 'POST',
        headers: {
          host: 'flowpilot.example.test',
          origin: 'https://flowpilot.example.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scope: 'ui',
          message: 'boom',
          accessToken: 'should_reject',
        }),
      })
    );
    assert.equal(extraField.status, 400);

    const accepted = await clientErrorPost(
      new NextRequest('https://flowpilot.example.test/api/monitoring/client-error', {
        method: 'POST',
        headers: {
          host: 'flowpilot.example.test',
          origin: 'https://flowpilot.example.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scope: 'app_error_boundary',
          message: 'Temporary rendering issue',
          pathname: '/dashboard',
          severity: 'error',
        }),
      })
    );
    assert.equal(accepted.status, 202);
  });

  it('scripts/preflight-check.mjs fails cleanly when missing secrets and passes when complete without leaking values', () => {
    const secretSentinel = 'sentinel_secret_value_never_print_1234567890';
    let failed = false;
    try {
      execFileSync('node', ['scripts/preflight-check.mjs'], {
        env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production' },
        encoding: 'utf8',
      });
    } catch (err) {
      failed = true;
      const out = String((err as { stdout?: string }).stdout ?? '');
      assert.match(out, /Missing or invalid required configuration/);
    }
    assert.equal(failed, true);

    const passOut = execFileSync('node', ['scripts/preflight-check.mjs'], {
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'production',
        GEMINI_API_KEY: 'valid_gemini_placeholder_1234567890',
        APP_URL: 'https://flowpilot.example.test',
        SESSION_SECRET: secretSentinel,
        OAUTH_TOKEN_ENCRYPTION_KEY: 'distinct_encryption_key_1234567890_abcdef',
        FLOWPILOT_WORKER_SECRET: 'distinct_worker_secret_1234567890_abcdef',
        GOOGLE_OAUTH_CLIENT_ID: 'client-id.apps.googleusercontent.com',
        GOOGLE_OAUTH_CLIENT_SECRET: 'oauth_client_secret_placeholder',
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
          client_email: 'svc@test.iam.gserviceaccount.com',
          private_key: 'placeholder-private-key',
        }),
      },
      encoding: 'utf8',
    });
    assert.match(passOut, /All required production environment checks passed/);
    assert.ok(!passOut.includes(secretSentinel));
  });
});
