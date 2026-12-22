import { redactObjectSecrets, redactSensitiveText } from '@/lib/server/redact';

export type ErrorSeverity = 'warn' | 'error' | 'fatal';

export interface ServerErrorEvent {
  source: 'server' | 'client' | 'worker';
  scope: string;
  message: string;
  severity?: ErrorSeverity;
  digest?: string;
  pathname?: string;
  metadata?: Record<string, unknown>;
}

export interface SanitizedErrorAlert {
  timestamp: string;
  service: 'flowpilot';
  environment: string;
  severity: ErrorSeverity;
  source: ServerErrorEvent['source'];
  scope: string;
  message: string;
  digest?: string;
  pathname?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Validates that an alert webhook target is HTTPS and does not point to
 * loopback or private-network hosts (SSRF protection).
 */
export function isSafeWebhookUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    host.startsWith('::ffff:') ||
    /^fc[0-9a-f]{2}:/.test(host) ||
    /^fd[0-9a-f]{2}:/.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    /^\d+$/.test(host) ||
    /^0x[0-9a-f]+$/.test(host) ||
    /^0\d+\./.test(host) ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return false;
  }
  return true;
}

export function buildErrorAlertPayload(
  event: ServerErrorEvent
): SanitizedErrorAlert {
  const safeScope = redactSensitiveText(event.scope || 'unknown', 64);
  const safeMessage = redactSensitiveText(event.message || 'Unknown error', 400);
  const safeDigest = event.digest
    ? redactSensitiveText(event.digest, 64)
    : undefined;
  const safePathname = event.pathname
    ? redactSensitiveText(event.pathname.split('?')[0] ?? '', 128)
    : undefined;
  const safeMeta = event.metadata
    ? (redactObjectSecrets(event.metadata) as Record<string, unknown>)
    : undefined;

  return {
    timestamp: new Date().toISOString(),
    service: 'flowpilot',
    environment: process.env.NODE_ENV || 'development',
    severity: event.severity ?? 'error',
    source: event.source,
    scope: safeScope,
    message: safeMessage,
    ...(safeDigest ? { digest: safeDigest } : {}),
    ...(safePathname ? { pathname: safePathname } : {}),
    ...(safeMeta ? { metadata: safeMeta } : {}),
  };
}

/**
 * Emits a sanitized structured JSON log (captured by Cloud Logging / Vercel Logs)
 * and optionally forwards it to ERROR_MONITOR_WEBHOOK_URL if securely configured.
 * Never throws or blocks normal error responses.
 */
export async function reportServerError(
  event: ServerErrorEvent
): Promise<{ logged: true; webhookSent: boolean }> {
  const payload = buildErrorAlertPayload(event);
  const line = JSON.stringify({
    level: payload.severity.toUpperCase(),
    event: 'FLOWPILOT_ERROR_REPORT',
    ...payload,
  });

  if (payload.severity === 'warn') {
    console.warn(line);
  } else {
    console.error(line);
  }

  const webhookUrl = process.env.ERROR_MONITOR_WEBHOOK_URL?.trim();
  if (!isSafeWebhookUrl(webhookUrl)) {
    return { logged: true, webhookSent: false };
  }

  try {
    const res = await fetch(webhookUrl!, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'FlowPilot-ErrorMonitor/1.0',
      },
      body: JSON.stringify({
        text: `[FlowPilot ${payload.severity.toUpperCase()}] (${payload.source}/${payload.scope}) ${payload.message}${payload.digest ? ` [ref: ${payload.digest}]` : ''}`,
        alert: payload,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    return { logged: true, webhookSent: res.ok };
  } catch {
    return { logged: true, webhookSent: false };
  }
}
