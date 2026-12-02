import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseIdToken } from '@/lib/server/firebase-admin';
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
  const raw = req.cookies.get(SESSION_COOKIE_NAME)?.value;
  const session = verifySessionToken(raw);

  if (!session) {
    return NextResponse.json(
      { authenticated: false, session: null },
      { status: 200 }
    );
  }

  return NextResponse.json({ authenticated: true, session }, { status: 200 });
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

export async function POST(req: NextRequest) {
  if (!verifySameOriginRequest(req)) {
    return NextResponse.json({ error: 'Invalid request origin' }, { status: 403 });
  }

  let body: {
    idToken?: unknown;
    displayName?: unknown;
    onboardingCompleted?: unknown;
    onboardingStep?: unknown;
    primaryGoal?: unknown;
    onboardingPurposeDetail?: unknown;
    connectedServices?: unknown;
    skippedIntegrations?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (typeof body.idToken !== 'string' || body.idToken.length < 20) {
    return NextResponse.json({ error: 'Missing Firebase ID token' }, { status: 400 });
  }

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
    const onboardingStep =
      typeof body.onboardingStep === 'number' &&
      Number.isInteger(body.onboardingStep) &&
      body.onboardingStep >= 1 &&
      body.onboardingStep <= 5
        ? body.onboardingStep
        : undefined;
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
    const response = NextResponse.json(
      {
        authenticated: true,
        session: sessionPayload,
      },
      { status: 200 }
    );

    response.headers.set(
      'Set-Cookie',
      buildSessionCookieHeader(req, token, SESSION_TTL_SECONDS)
    );

    return response;
  } catch (error) {
    console.error('Session verification failed:', error);
    return NextResponse.json(
      { error: 'Invalid or expired Firebase ID token' },
      { status: 401 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  if (!verifySameOriginRequest(req)) {
    return NextResponse.json({ error: 'Invalid request origin' }, { status: 403 });
  }

  const existing = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!existing) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: {
    idToken?: unknown;
    onboardingCompleted?: unknown;
    onboardingStep?: unknown;
    primaryGoal?: unknown;
    onboardingPurposeDetail?: unknown;
    connectedServices?: unknown;
    skippedIntegrations?: unknown;
    displayName?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  let emailVerified = existing.emailVerified;
  let displayName = existing.displayName;

  if (typeof body.idToken === 'string' && body.idToken.length >= 20) {
    try {
      const verified = await verifyFirebaseIdToken(body.idToken);
      if (verified.uid !== existing.uid) {
        return NextResponse.json({ error: 'Token UID mismatch' }, { status: 403 });
      }
      emailVerified = verified.emailVerified;
      displayName = verified.displayName;
    } catch {
      return NextResponse.json({ error: 'Invalid Firebase ID token' }, { status: 401 });
    }
  }

  if (typeof body.displayName === 'string' && body.displayName.trim()) {
    displayName = body.displayName.trim().slice(0, 120);
  }

  const onboardingStep =
    typeof body.onboardingStep === 'number' &&
    Number.isInteger(body.onboardingStep) &&
    body.onboardingStep >= 1 &&
    body.onboardingStep <= 5
      ? body.onboardingStep
      : existing.onboardingStep;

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
  const response = NextResponse.json(
    { authenticated: true, session: nextPayload },
    { status: 200 }
  );
  response.headers.set(
    'Set-Cookie',
    buildSessionCookieHeader(req, token, SESSION_TTL_SECONDS)
  );
  return response;
}

export async function DELETE(req: NextRequest) {
  if (!verifySameOriginRequest(req)) {
    return NextResponse.json({ error: 'Invalid request origin' }, { status: 403 });
  }

  const response = NextResponse.json(
    { authenticated: false, session: null },
    { status: 200 }
  );
  response.headers.set('Set-Cookie', buildSessionCookieHeader(req, '', 0));
  return response;
}
