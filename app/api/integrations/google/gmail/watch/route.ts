import { NextRequest, NextResponse } from 'next/server';
import {
  getUserGmailSyncDiagnostics,
  startOrRenewGmailWatch,
  stopGmailWatch,
} from '@/lib/server/engine/gmail-watch';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const sync = await getUserGmailSyncDiagnostics(session.uid);
  return NextResponse.json({ sync }, { status: 200 });
}

export async function POST(req: NextRequest) {
  if (!verifySameOriginRequest(req)) {
    return NextResponse.json(
      { error: 'Invalid request origin' },
      { status: 403 }
    );
  }

  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const sync = await startOrRenewGmailWatch(session.uid);
    return NextResponse.json({ sync }, { status: 200 });
  } catch (err) {
    const sync = await getUserGmailSyncDiagnostics(session.uid).catch(
      () => undefined
    );
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Could not enable Gmail push watch.',
        sync,
      },
      { status: 400 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  if (!verifySameOriginRequest(req)) {
    return NextResponse.json(
      { error: 'Invalid request origin' },
      { status: 403 }
    );
  }

  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const sync = await stopGmailWatch(session.uid);
    return NextResponse.json({ sync }, { status: 200 });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Could not stop Gmail push watch.',
      },
      { status: 400 }
    );
  }
}
