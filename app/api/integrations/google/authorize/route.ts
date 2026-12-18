import { NextRequest } from 'next/server';
import { z } from 'zod';
import { isValidGoogleServiceId } from '@/lib/integrations/google/catalog';
import {
  createGoogleAuthorizationRequest,
  isGoogleOAuthConfigured,
  OAUTH_TX_COOKIE_NAME,
  OAUTH_TX_TTL_SECONDS,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  jsonSecure,
  requireApiSession,
  SAFE_RESOURCE_ID_REGEX,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';
import {
  buildScopedCookieHeader,
  createSignedEphemeralToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

const AuthorizeBodySchema = z
  .object({
    serviceId: z.string().trim().min(1).max(32),
    selectedAutomationIds: z
      .array(z.string().trim().regex(SAFE_RESOURCE_ID_REGEX))
      .max(20)
      .optional(),
  })
  .strict();

export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'oauth_mutate' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = AuthorizeBodySchema.safeParse(rawBody);
  if (!parsed.success || !isValidGoogleServiceId(parsed.data.serviceId)) {
    return jsonSecure(
      { error: 'Unsupported Google Workspace integration.' },
      { status: 400 }
    );
  }

  const serviceId = parsed.data.serviceId;
  const selectedAutomationIds = parsed.data.selectedAutomationIds;

  const callbackUrl = resolveGoogleCallbackUrl(req);
  if (!isGoogleOAuthConfigured()) {
    return jsonSecure(
      {
        error:
          'Google OAuth 2.0 credentials are not configured on the server yet. Add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET to your server Secrets.',
        oauthConfigured: false,
        callbackUrl,
      },
      { status: 503, extraHeaders: auth.rateLimitHeaders }
    );
  }

  try {
    const { authUrl, transaction } = createGoogleAuthorizationRequest({
      uid: session.uid,
      serviceId,
      selectedAutomationIds,
      redirectUri: callbackUrl,
    });

    const txCookieValue = createSignedEphemeralToken(transaction);
    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'oauth',
      action: 'oauth_authorize_started',
      outcome: 'allowed',
      serviceId,
      resourceType: 'google_integration',
      resourceId: serviceId,
      summary: `Started Google OAuth consent flow for ${serviceId}.`,
    });

    const response = jsonSecure(
      {
        authUrl,
        callbackUrl,
        serviceId,
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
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
    return jsonSecure(
      {
        error: sanitizeErrorMessage(
          error,
          'Could not start Google authorization.'
        ),
      },
      { status: 400, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
