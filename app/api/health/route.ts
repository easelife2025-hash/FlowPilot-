import { NextRequest } from 'next/server';
import { isSafeWebhookUrl } from '@/lib/server/error-monitor';
import { enforceRateLimit, jsonSecure } from '@/lib/server/request-security';

export const runtime = 'nodejs';

function hasFirestoreAdminEnv(): boolean {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()) return true;
  return Boolean(
    process.env.FIREBASE_CLIENT_EMAIL?.trim() &&
      process.env.FIREBASE_PRIVATE_KEY?.trim()
  );
}

/**
 * Public, secret-free health & readiness endpoint for uptime monitors and hosts.
 * - GET /api/health?probe=live  -> always 200 when Node process is responsive
 * - GET /api/health             -> 200 when required prod env is configured, 503 degraded otherwise
 */
export async function GET(req: NextRequest) {
  const rate = enforceRateLimit(req, 'api_read');
  if (!rate.allowed) return rate.response;

  const probe = req.nextUrl.searchParams.get('probe');
  if (probe === 'live') {
    return jsonSecure(
      {
        status: 'ok',
        service: 'flowpilot',
        probe: 'live',
        timestamp: new Date().toISOString(),
      },
      { status: 200, extraHeaders: rate.headers }
    );
  }

  const sessionSecret = process.env.SESSION_SECRET?.trim() ?? '';
  const encKey = process.env.OAUTH_TOKEN_ENCRYPTION_KEY?.trim() ?? '';
  const workerSecret =
    process.env.FLOWPILOT_WORKER_SECRET?.trim() ||
    process.env.CRON_SECRET?.trim() ||
    '';

  const checks = {
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    appUrlConfigured: Boolean(process.env.APP_URL?.trim()),
    sessionSecretPersistent: sessionSecret.length >= 16,
    oauthEncryptionKeyPersistent:
      encKey.length >= 16 || sessionSecret.length >= 16,
    googleOAuthConfigured: Boolean(
      process.env.GOOGLE_OAUTH_CLIENT_ID?.trim() &&
        process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim()
    ),
    firestoreAdminConfigured: hasFirestoreAdminEnv(),
    workerSecretConfigured: workerSecret.length >= 16,
    gmailPubSubConfigured: Boolean(
      process.env.GMAIL_PUBSUB_TOPIC?.trim() &&
        process.env.GMAIL_PUBSUB_VERIFICATION_TOKEN?.trim()
    ),
    errorMonitorWebhookConfigured: isSafeWebhookUrl(
      process.env.ERROR_MONITOR_WEBHOOK_URL
    ),
  };

  const ready =
    checks.geminiConfigured &&
    checks.appUrlConfigured &&
    checks.sessionSecretPersistent &&
    checks.oauthEncryptionKeyPersistent &&
    checks.googleOAuthConfigured &&
    checks.firestoreAdminConfigured &&
    checks.workerSecretConfigured;

  return jsonSecure(
    {
      status: ready ? 'ok' : 'degraded',
      service: 'flowpilot',
      timestamp: new Date().toISOString(),
      checks,
    },
    { status: ready ? 200 : 503, extraHeaders: rate.headers }
  );
}
