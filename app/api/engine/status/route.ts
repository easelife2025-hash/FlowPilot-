import { NextRequest } from 'next/server';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import { getUserGmailSyncDiagnostics } from '@/lib/server/engine/gmail-watch';
import { listUserExecutionsWithLogs } from '@/lib/server/engine/runner';
import { getSchedulerInfrastructureStatus } from '@/lib/server/engine/scheduler';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  const [diagnostics, gmailSync] = await Promise.all([
    checkBackendEngineHealth(),
    getUserGmailSyncDiagnostics(session.uid),
  ]);
  diagnostics.gmailSync = gmailSync;
  diagnostics.schedulerStatus = await getSchedulerInfrastructureStatus(
    diagnostics
  ).catch(() => undefined);
  let queueDepth = 0;

  if (diagnostics.interactiveExecutionReady) {
    try {
      const execState = await listUserExecutionsWithLogs({
        uid: session.uid,
        limit: 1,
      });
      queueDepth = execState.queueDepth;
    } catch {
      queueDepth = 0;
    }
  }

  return jsonSecure(
    {
      diagnostics,
      queueDepth,
    },
    { status: 200, extraHeaders: rateLimitHeaders }
  );
}
