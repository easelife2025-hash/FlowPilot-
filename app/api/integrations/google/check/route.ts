import { NextRequest } from 'next/server';
import { z } from 'zod';
import { isValidGoogleServiceId } from '@/lib/integrations/google/catalog';
import { verifyServiceConnection } from '@/lib/server/google-oauth';
import {
  getStoredIntegrationRecord,
  toPublicIntegrationStatus,
} from '@/lib/server/oauth-vault';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

export const runtime = 'nodejs';

const CheckServiceSchema = z
  .object({
    serviceId: z.string().trim().min(1).max(64),
  })
  .strict();

export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'oauth_mutate' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON body' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const parsed = CheckServiceSchema.safeParse(rawBody);
  if (!parsed.success || !isValidGoogleServiceId(parsed.data.serviceId)) {
    return jsonSecure(
      { error: 'Unsupported Google Workspace integration.' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const serviceId = parsed.data.serviceId;

  try {
    const integration = await verifyServiceConnection(session.uid, serviceId);
    return jsonSecure(
      { ok: true, integration },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (error) {
    const latestRecord = await getStoredIntegrationRecord(
      session.uid,
      serviceId
    ).catch(() => null);
    const integration = toPublicIntegrationStatus(serviceId, latestRecord);
    const message = sanitizeErrorMessage(error, 'Connection check failed.');

    return jsonSecure(
      { ok: false, error: message, integration },
      {
        status: integration.status === 'not_connected' ? 404 : 502,
        extraHeaders: rateLimitHeaders,
      }
    );
  }
}
