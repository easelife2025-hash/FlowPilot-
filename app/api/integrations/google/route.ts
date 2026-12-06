import { NextRequest, NextResponse } from 'next/server';
import {
  isGoogleOAuthConfigured,
  listFreshPublicIntegrationStatuses,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
import { SESSION_COOKIE_NAME, verifySessionToken } from '@/lib/server/session';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const connections = await listFreshPublicIntegrationStatuses(session.uid);

  return NextResponse.json(
    {
      oauthConfigured: isGoogleOAuthConfigured(),
      callbackUrl: resolveGoogleCallbackUrl(req),
      connections,
    },
    { status: 200 }
  );
}
