import { NextRequest } from 'next/server';
import { z } from 'zod';
import { isValidGoogleServiceId } from '@/lib/integrations/google/catalog';
import { revokeAndDisconnectService } from '@/lib/server/google-oauth';
import { toPublicIntegrationStatus } from '@/lib/server/oauth-vault';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';
import {
  buildSessionCookieHeader,
  createSessionToken,
  SESSION_TTL_SECONDS,
} from '@/lib/server/session';

export const runtime = 'nodejs';

const DisconnectBodySchema = z
  .object({
    serviceId: z.string().trim().min(1).max(32),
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

  const parsed = DisconnectBodySchema.safeParse(rawBody);
  if (!parsed.success || !isValidGoogleServiceId(parsed.data.serviceId)) {
    return jsonSecure(
      { error: 'Unsupported Google Workspace integration.' },
      { status: 400 }
    );
  }

  const serviceId = parsed.data.serviceId;
  let result: { revokedWithGoogle: boolean };
  try {
    result = await revokeAndDisconnectService(session.uid, serviceId);
  } catch (err) {
    return jsonSecure(
      {
        error: sanitizeErrorMessage(
          err,
          'Could not disconnect this Google integration right now.'
        ),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }

  const nextConnected = { ...(session.connectedServices ?? {}) };
  delete nextConnected[serviceId];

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

  const response = jsonSecure(
    {
      ok: true,
      serviceId,
      revokedWithGoogle: result.revokedWithGoogle,
      integration: toPublicIntegrationStatus(serviceId, null),
    },
    { status: 200, extraHeaders: auth.rateLimitHeaders }
  );

  response.headers.set(
    'Set-Cookie',
    buildSessionCookieHeader(req, nextToken, SESSION_TTL_SECONDS)
  );

  return response;
}
