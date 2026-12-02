import { NextRequest, NextResponse } from 'next/server';
import { isValidGoogleServiceId } from '@/lib/integrations/google/catalog';
import { verifyServiceConnection } from '@/lib/server/google-oauth';
import {
  getStoredIntegrationRecord,
  toPublicIntegrationStatus,
} from '@/lib/server/oauth-vault';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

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

  let body: { serviceId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!isValidGoogleServiceId(body.serviceId)) {
    return NextResponse.json(
      { error: 'Unsupported Google Workspace integration.' },
      { status: 400 }
    );
  }

  try {
    const integration = await verifyServiceConnection(
      session.uid,
      body.serviceId
    );
    return NextResponse.json(
      { ok: true, integration },
      { status: 200 }
    );
  } catch (error) {
    const latestRecord = await getStoredIntegrationRecord(
      session.uid,
      body.serviceId
    );
    const integration = toPublicIntegrationStatus(body.serviceId, latestRecord);
    const message =
      error instanceof Error
        ? error.message
        : 'Connection check failed.';

    return NextResponse.json(
      { ok: false, error: message, integration },
      { status: integration.status === 'not_connected' ? 404 : 502 }
    );
  }
}
