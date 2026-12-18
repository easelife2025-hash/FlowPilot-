import { NextRequest } from 'next/server';
import {
  getUserGmailSyncDiagnostics,
  startOrRenewGmailWatch,
  stopGmailWatch,
} from '@/lib/server/engine/gmail-watch';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;

  const sync = await getUserGmailSyncDiagnostics(auth.session.uid);
  return jsonSecure(
    { sync },
    { status: 200, extraHeaders: auth.rateLimitHeaders }
  );
}

export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  try {
    const sync = await startOrRenewGmailWatch(session.uid);
    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'oauth',
      action: 'gmail_watch_enabled',
      outcome: 'allowed',
      serviceId: 'gmail',
      summary: 'Enabled or renewed Gmail push watch for authenticated owner.',
    });
    return jsonSecure(
      { sync },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    const sync = await getUserGmailSyncDiagnostics(session.uid).catch(
      () => undefined
    );
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not enable Gmail push watch.'),
        sync,
      },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  try {
    const sync = await stopGmailWatch(session.uid);
    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'oauth',
      action: 'gmail_watch_stopped',
      outcome: 'allowed',
      serviceId: 'gmail',
      summary: 'Stopped Gmail push watch for authenticated owner.',
    });
    return jsonSecure(
      { sync },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not stop Gmail push watch.'),
      },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }
}
