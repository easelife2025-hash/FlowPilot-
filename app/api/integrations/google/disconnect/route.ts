import { NextRequest, NextResponse } from 'next/server';
import { isValidGoogleServiceId } from '@/lib/integrations/google/catalog';
import { revokeAndDisconnectService } from '@/lib/server/google-oauth';
import { toPublicIntegrationStatus } from '@/lib/server/oauth-vault';
import {
  buildSessionCookieHeader,
  createSessionToken,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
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

  const result = await revokeAndDisconnectService(session.uid, body.serviceId);
  const nextConnected = { ...(session.connectedServices ?? {}) };
  delete nextConnected[body.serviceId];

  const nextToken = createSessionToken({
    uid: session.uid,
    email: session.email,
    emailVerified: session.emailVerified,
    displayName: session.displayName,
    onboardingCompleted: session.onboardingCompleted,
    onboardingStep: session.onboardingStep,
    primaryGoal: session.primaryGoal,
    onboardingPurposeDetail: session.onboardingPurposeDetail,
    skippedIntegrations: session.skippedIntegrations,
    connectedServices: nextConnected,
    signInProvider: session.signInProvider,
  });

  const response = NextResponse.json(
    {
      ok: true,
      serviceId: body.serviceId,
      revokedWithGoogle: result.revokedWithGoogle,
      integration: toPublicIntegrationStatus(body.serviceId, null),
    },
    { status: 200 }
  );

  response.headers.set(
    'Set-Cookie',
    buildSessionCookieHeader(req, nextToken, SESSION_TTL_SECONDS)
  );

  return response;
}
