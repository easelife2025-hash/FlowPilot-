import { NextRequest } from 'next/server';
import { z } from 'zod';
import { verifyFirebaseIdToken } from '@/lib/server/firebase-admin';
import { safeLogWarn } from '@/lib/server/redact';
import {
  enforceRateLimit,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';
import {
  buildSessionCookieHeader,
  createSessionToken,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const rate = enforceRateLimit(req, 'api_read');
  if (!rate.allowed) return rate.response;

  const raw = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  const session = verifySessionToken(raw);

  if (!session) {
    return jsonSecure(
      { authenticated: false, session: null },
      { status: 200, extraHeaders: rate.headers }
    );
  }

  return jsonSecure(
    { authenticated: true, session },
    { status: 200, extraHeaders: rate.headers }
  );
}

const VALID_SERVICE_IDS = new Set(['gmail', 'drive', 'sheets', 'calendar']);
type ServiceId = 'gmail' | 'drive' | 'sheets' | 'calendar';

function sanitizeConnectedServices(
  input: unknown
): Partial<Record<ServiceId, string>> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  const result: Partial<Record<ServiceId, string>> = {};
  for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
    if (
      VALID_SERVICE_IDS.has(key) &&
      typeof val === 'string' &&
      val.trim().length >= 3 &&
      val.trim().length <= 320
    ) {
      result[key as ServiceId] = val.trim().slice(0, 320);
    }
  }
  return result;
}

function sanitizeSkippedIntegrations(input: unknown): ServiceId[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const seen = new Set<ServiceId>();
  for (const item of input) {
    if (typeof item === 'string' && VALID_SERVICE_IDS.has(item)) {
      seen.add(item as ServiceId);
    }
  }
  return Array.from(seen).slice(0, 4);
}

const SessionPostBodySchema = z
  .object({
    idToken: z.string().min(20).max(8192),
    displayName: z.string().max(200).optional(),
    onboardingCompleted: z.boolean().optional(),
    onboardingStep: z.number().int().min(1).max(5).optional(),
    primaryGoal: z.string().max(300).optional(),
    onboardingPurposeDetail: z.string().max(300).optional(),
    connectedServices: z.record(z.string(), z.unknown()).optional(),
    skippedIntegrations: z.array(z.string()).max(4).optional(),
  })
  .strict();

const SessionPatchBodySchema = z
  .object({
    idToken: z.string().min(20).max(8192).optional(),
    onboardingCompleted: z.boolean().optional(),
    onboardingStep: z.number().int().min(1).max(5).optional(),
    primaryGoal: z.string().max(300).optional(),
    onboardingPurposeDetail: z.string().max(300).optional(),
    connectedServices: z.record(z.string(), z.unknown()).optional(),
    skippedIntegrations: z.array(z.string()).max(4).optional(),
    displayName: z.string().max(200).optional(),
  })
  .strict();

export async function POST(req: NextRequest) {
  if (!verifySameOriginRequest(req)) {
    return jsonSecure({ error: 'Invalid request origin' }, { status: 403 });
  }

  const rate = enforceRateLimit(req, 'auth_session');
  if (!rate.allowed) return rate.response;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = SessionPostBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Missing Firebase ID token' },
      { status: 400, extraHeaders: rate.headers }
    );
  }
  const body = parsed.data;

  try {
    const verified = await verifyFirebaseIdToken(body.idToken);
    const displayName =
      typeof body.displayName === 'string' && body.displayName.trim()
        ? body.displayName.trim().slice(0, 120)
        : verified.displayName;
    const onboardingCompleted =
      typeof body.onboardingCompleted === 'boolean'
        ? body.onboardingCompleted
        : false;
    const onboardingStep = body.onboardingStep;
    const primaryGoal =
      typeof body.primaryGoal === 'string' && body.primaryGoal.trim()
        ? body.primaryGoal.trim().slice(0, 200)
        : undefined;
    const onboardingPurposeDetail =
      typeof body.onboardingPurposeDetail === 'string' &&
      body.onboardingPurposeDetail.trim()
        ? body.onboardingPurposeDetail.trim().slice(0, 120)
        : undefined;
    const connectedServices = sanitizeConnectedServices(body.connectedServices);
    const skippedIntegrations = sanitizeSkippedIntegrations(
      body.skippedIntegrations
    );

    const sessionPayload = {
      uid: verified.uid,
      email: verified.email,
      emailVerified: verified.emailVerified,
      displayName,
      onboardingCompleted,
      onboardingStep,
      primaryGoal,
      onboardingPurposeDetail,
      connectedServices,
      skippedIntegrations,
      signInProvider: verified.signInProvider,
    };

    const token = createSessionToken(sessionPayload);
    void recordSecurityAuditLog({
      uid: verified.uid,
      category: 'auth',
      action: 'session_created',
      outcome: 'allowed',
      resourceType: 'session',
      resourceId: verified.uid,
      summary: `Authenticated session established via ${verified.signInProvider}.`,
    });

    const response = jsonSecure(
      {
        authenticated: true,
        session: sessionPayload,
      },
      { status: 200, extraHeaders: rate.headers }
    );

    response.headers.set(
      'Set-Cookie',
      buildSessionCookieHeader(req, token, SESSION_TTL_SECONDS)
    );

    return response;
  } catch (error) {
    safeLogWarn('auth_session', 'Session verification failed', error);
    return jsonSecure(
      { error: 'Invalid or expired Firebase ID token' },
      { status: 401, extraHeaders: rate.headers }
    );
  }
}

export async function PATCH(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'auth_session' });
  if (!auth.ok) return auth.response;
  const existing = auth.session;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = SessionPatchBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Invalid session update payload.' },
      { status: 400, extraHeaders: auth.rateLimitHeaders }
    );
  }
  const body = parsed.data;

  let emailVerified = existing.emailVerified;
  let displayName = existing.displayName;

  if (typeof body.idToken === 'string' && body.idToken.length >= 20) {
    try {
      const verified = await verifyFirebaseIdToken(body.idToken);
      if (verified.uid !== existing.uid) {
        void recordSecurityAuditLog({
          uid: existing.uid,
          category: 'access_control',
          action: 'session_uid_mismatch_blocked',
          outcome: 'blocked',
          resourceType: 'session',
          resourceId: existing.uid,
          actorUid: verified.uid,
          summary: 'Blocked session update due to Firebase ID token UID mismatch.',
        });
        return jsonSecure(
          { error: 'Token UID mismatch' },
          { status: 403, extraHeaders: auth.rateLimitHeaders }
        );
      }
      emailVerified = verified.emailVerified;
      displayName = verified.displayName;
    } catch {
      return jsonSecure(
        { error: 'Invalid Firebase ID token' },
        { status: 401, extraHeaders: auth.rateLimitHeaders }
      );
    }
  }

  if (typeof body.displayName === 'string' && body.displayName.trim()) {
    displayName = body.displayName.trim().slice(0, 120);
  }

  const onboardingStep = body.onboardingStep ?? existing.onboardingStep;

  const primaryGoal =
    typeof body.primaryGoal === 'string' && body.primaryGoal.trim()
      ? body.primaryGoal.trim().slice(0, 200)
      : existing.primaryGoal;

  const onboardingPurposeDetail =
    typeof body.onboardingPurposeDetail === 'string'
      ? body.onboardingPurposeDetail.trim().slice(0, 120)
      : existing.onboardingPurposeDetail;

  const connectedServices =
    body.connectedServices !== undefined
      ? sanitizeConnectedServices(body.connectedServices)
      : existing.connectedServices;

  const skippedIntegrations =
    body.skippedIntegrations !== undefined
      ? sanitizeSkippedIntegrations(body.skippedIntegrations)
      : existing.skippedIntegrations;

  const nextPayload = {
    uid: existing.uid,
    email: existing.email,
    emailVerified,
    displayName,
    onboardingCompleted:
      typeof body.onboardingCompleted === 'boolean'
        ? body.onboardingCompleted
        : existing.onboardingCompleted,
    onboardingStep,
    primaryGoal,
    onboardingPurposeDetail,
    connectedServices,
    skippedIntegrations,
    signInProvider: existing.signInProvider,
  };

  const token = createSessionToken(nextPayload);
  const response = jsonSecure(
    { authenticated: true, session: nextPayload },
    { status: 200, extraHeaders: auth.rateLimitHeaders }
  );
  response.headers.set(
    'Set-Cookie',
    buildSessionCookieHeader(req, token, SESSION_TTL_SECONDS)
  );
  return response;
}

export async function DELETE(req: NextRequest) {
  const rate = enforceRateLimit(req, 'auth_session');
  if (!rate.allowed) return rate.response;

  if (!verifySameOriginRequest(req)) {
    return jsonSecure(
      { error: 'Invalid request origin' },
      { status: 403, extraHeaders: rate.headers }
    );
  }

  const existing = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (existing) {
    void recordSecurityAuditLog({
      uid: existing.uid,
      category: 'auth',
      action: 'session_signed_out',
      outcome: 'allowed',
      resourceType: 'session',
      resourceId: existing.uid,
      summary: 'Signed out and cleared session cookie.',
    });
  }

  const response = jsonSecure(
    { authenticated: false, session: null },
    { status: 200, extraHeaders: rate.headers }
  );
  response.headers.set('Set-Cookie', buildSessionCookieHeader(req, '', 0));
  return response;
}
