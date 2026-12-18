import { NextRequest } from 'next/server';
import { resolveMinimumScopesForService } from '@/lib/integrations/google/catalog';
import { listFreshPublicIntegrationStatuses } from '@/lib/server/google-oauth';
import { listUserCalendars } from '@/lib/server/engine/calendar-automation';
import { makeCalendarApiFetcher } from '@/lib/server/engine/google-executor';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  try {
    const connections = await listFreshPublicIntegrationStatuses(session.uid);
    const calConn = connections.calendar;
    if (!calConn || calConn.status !== 'connected') {
      return jsonSecure(
        {
          connected: false,
          accountEmail: null,
          calendars: [],
        },
        { status: 200, extraHeaders: rateLimitHeaders }
      );
    }

    const readScopes = resolveMinimumScopesForService('calendar', [
      'calendar_read',
    ]).scopes;
    const apiFetch = makeCalendarApiFetcher(session.uid, readScopes);
    const calendars = await listUserCalendars(apiFetch, calConn.accountEmail);

    return jsonSecure(
      {
        connected: true,
        accountEmail: calConn.accountEmail ?? null,
        calendars,
      },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    return jsonSecure(
      {
        connected: false,
        accountEmail: null,
        calendars: [],
        error: sanitizeErrorMessage(err, 'Unable to load Google Calendars.'),
      },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  }
}
