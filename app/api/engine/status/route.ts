import { NextRequest, NextResponse } from 'next/server';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import { getUserGmailSyncDiagnostics } from '@/lib/server/engine/gmail-watch';
import {
  SESSION_COOKIE_NAME,
  verifySessionToken,
} from '@/lib/server/session';
import { listUserExecutionsWithLogs } from '@/lib/server/engine/runner';
import { getSchedulerInfrastructureStatus } from '@/lib/server/engine/scheduler';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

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

  return NextResponse.json(
    {
      diagnostics,
      queueDepth,
    },
    { status: 200 }
  );
}
