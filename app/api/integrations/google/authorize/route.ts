import { NextRequest, NextResponse } from 'next/server';
import { isValidGoogleServiceId } from '@/lib/integrations/google/catalog';
import {
  createGoogleAuthorizationRequest,
  isGoogleOAuthConfigured,
  OAUTH_TX_COOKIE_NAME,
  OAUTH_TX_TTL_SECONDS,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
import {
  buildScopedCookieHeader,
  createSignedEphemeralToken,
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

  let body: {
    serviceId?: unknown;
    selectedAutomationIds?: unknown;
  };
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

  const selectedAutomationIds = Array.isArray(body.selectedAutomationIds)
    ? body.selectedAutomationIds.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0
      )
    : undefined;

  const callbackUrl = resolveGoogleCallbackUrl(req);
  if (!isGoogleOAuthConfigured()) {
    return NextResponse.json(
      {
        error:
          'Google OAuth 2.0 credentials are not configured on the server yet. Add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET to your server Secrets.',
        oauthConfigured: false,
        callbackUrl,
      },
      { status: 503 }
    );
  }

  try {
    const { authUrl, transaction } = createGoogleAuthorizationRequest({
      uid: session.uid,
      serviceId: body.serviceId,
      selectedAutomationIds,
      redirectUri: callbackUrl,
    });

    const txCookieValue = createSignedEphemeralToken(transaction);
    const response = NextResponse.json(
      {
        authUrl,
        callbackUrl,
        serviceId: body.serviceId,
      },
      { status: 200 }
    );

    response.headers.set(
      'Set-Cookie',
      buildScopedCookieHeader(
        req,
        OAUTH_TX_COOKIE_NAME,
        txCookieValue,
        OAUTH_TX_TTL_SECONDS,
        '/api/integrations/google'
      )
    );

    return response;
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : 'Could not start Google authorization.',
      },
      { status: 400 }
    );
  }
}
