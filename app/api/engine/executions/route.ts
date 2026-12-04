import { NextRequest, NextResponse } from 'next/server';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import { getUserGmailSyncDiagnostics } from '@/lib/server/engine/gmail-watch';
import {
  SESSION_COOKIE_NAME,
  verifySessionToken,
} from '@/lib/server/session';
import {
  BackendEngineError,
  listUserExecutionsWithLogs,
} from '@/lib/server/engine/runner';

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
  const firestoreService = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );

  if (!firestoreService || firestoreService.status !== 'configured') {
    return NextResponse.json(
      {
        configured: false,
        diagnostics,
        executions: [],
        queueDepth: 0,
      },
      { status: 200 }
    );
  }

  try {
    const result = await listUserExecutionsWithLogs({
      uid: session.uid,
      limit: 15,
    });
    return NextResponse.json(
      {
        configured: true,
        diagnostics,
        executions: result.executions,
        queueDepth: result.queueDepth,
      },
      { status: 200 }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return NextResponse.json(
        {
          configured: false,
          error: err.message,
          diagnostics: err.diagnostics ?? diagnostics,
          executions: [],
          queueDepth: 0,
        },
        { status: 200 }
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Could not load execution records.',
      },
      { status: 500 }
    );
  }
}
