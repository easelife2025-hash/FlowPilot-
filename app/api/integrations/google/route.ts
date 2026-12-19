import { NextRequest } from 'next/server';
import {
  isGoogleOAuthConfigured,
  listFreshPublicIntegrationStatuses,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;

  try {
    const connections = await listFreshPublicIntegrationStatuses(auth.session.uid);

    return jsonSecure(
      {
        oauthConfigured: isGoogleOAuthConfigured(),
        callbackUrl: resolveGoogleCallbackUrl(req),
        connections,
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    return jsonSecure(
      {
        error: sanitizeErrorMessage(
          err,
          'Could not load Google Workspace connection statuses.'
        ),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
