import { NextRequest } from 'next/server';
import { z } from 'zod';
import {
  listUserNotifications,
  markUserNotificationsRead,
} from '@/lib/server/engine/sheets-reporting';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  jsonSecure,
  requireApiSession,
  SAFE_RESOURCE_ID_REGEX,
} from '@/lib/server/request-security';

export const runtime = 'nodejs';

const MarkNotificationsBodySchema = z
  .object({
    notificationIds: z
      .array(z.string().trim().regex(SAFE_RESOURCE_ID_REGEX))
      .max(100)
      .optional(),
  })
  .strict();

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;

  const rawLimit = Number(req.nextUrl.searchParams.get('limit') || '25');
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(60, Math.floor(rawLimit)))
    : 25;

  try {
    const data = await listUserNotifications(auth.session.uid, limit);
    return jsonSecure(data, { status: 200, extraHeaders: auth.rateLimitHeaders });
  } catch (err) {
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not load notifications.'),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}

export async function PATCH(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;

  let rawBody: unknown = {};
  try {
    const text = await req.text();
    rawBody = text.trim() ? JSON.parse(text) : {};
  } catch {
    return jsonSecure({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = MarkNotificationsBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Invalid notification IDs payload.' },
      { status: 400 }
    );
  }

  try {
    const updated = await markUserNotificationsRead(
      auth.session.uid,
      parsed.data.notificationIds
    );
    return jsonSecure(
      { ok: true, updated },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not update notifications.'),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
