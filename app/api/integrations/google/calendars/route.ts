import { NextRequest, NextResponse } from 'next/server';
import { resolveMinimumScopesForService } from '@/lib/integrations/google/catalog';
import { listFreshPublicIntegrationStatuses } from '@/lib/server/google-oauth';
import { listUserCalendars } from '@/lib/server/engine/calendar-automation';
import { makeCalendarApiFetcher } from '@/lib/server/engine/google-executor';
import { SESSION_COOKIE_NAME, verifySessionToken } from '@/lib/server/session';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const connections = await listFreshPublicIntegrationStatuses(session.uid);
    const calConn = connections.calendar;
    if (!calConn || calConn.status !== 'connected') {
      return NextResponse.json(
        {
          connected: false,
          accountEmail: null,
          calendars: [],
        },
        { status: 200 }
      );
    }

    const readScopes = resolveMinimumScopesForService('calendar', [
      'calendar_read',
    ]).scopes;
    const apiFetch = makeCalendarApiFetcher(session.uid, readScopes);
    const calendars = await listUserCalendars(apiFetch, calConn.accountEmail);

    return NextResponse.json(
      {
        connected: true,
        accountEmail: calConn.accountEmail ?? null,
        calendars,
      },
      { status: 200 }
    );
  } catch (err) {
    return NextResponse.json(
      {
        connected: false,
        accountEmail: null,
        calendars: [],
        error:
          err instanceof Error
            ? err.message
            : 'Unable to load Google Calendars.',
      },
      { status: 200 }
    );
  }
}
