import { NextRequest, NextResponse } from 'next/server';
import {
  listUserNotifications,
  markUserNotificationsRead,
} from '@/lib/server/engine/sheets-reporting';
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

  const rawLimit = Number(req.nextUrl.searchParams.get('limit') || '25');
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(60, Math.floor(rawLimit)))
    : 25;

  const data = await listUserNotifications(session.uid, limit);
  return NextResponse.json(data, { status: 200 });
}

export async function PATCH(req: NextRequest) {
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

  let body: { notificationIds?: unknown } = {};
  try {
    body = (await req.json()) as { notificationIds?: unknown };
  } catch {
    body = {};
  }

  const ids = Array.isArray(body.notificationIds)
    ? body.notificationIds
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
    : undefined;

  const updated = await markUserNotificationsRead(session.uid, ids);
  return NextResponse.json({ ok: true, updated }, { status: 200 });
}
