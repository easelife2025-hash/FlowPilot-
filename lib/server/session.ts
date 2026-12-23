import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import type { NextRequest } from 'next/server';

export const SESSION_COOKIE_NAME = 'flowpilot_session';
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 5; // 5 days

export interface ServerSession {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  onboardingCompleted: boolean;
  onboardingStep?: number;
  primaryGoal?: string;
  onboardingPurposeDetail?: string;
  connectedServices?: Partial<Record<'gmail' | 'drive' | 'sheets' | 'calendar', string>>;
  skippedIntegrations?: ('gmail' | 'drive' | 'sheets' | 'calendar')[];
  signInProvider: string;
  iat: number;
  exp: number;
}

declare global {
  var __flowpilotSessionSecret: Buffer | undefined;
  var __flowpilotSessionSecretCache:
    | { raw: string; derived: Buffer }
    | undefined;
}

function getSessionSecret(): Buffer {
  const envSecret = process.env.SESSION_SECRET?.trim();
  if (envSecret && envSecret.length >= 16) {
    const cached = globalThis.__flowpilotSessionSecretCache;
    if (cached && cached.raw === envSecret) {
      return cached.derived;
    }
    const derived = crypto.createHash('sha256').update(envSecret).digest();
    globalThis.__flowpilotSessionSecretCache = { raw: envSecret, derived };
    return derived;
  }
  if (!globalThis.__flowpilotSessionSecret) {
    globalThis.__flowpilotSessionSecret = crypto.randomBytes(32);
  }
  return globalThis.__flowpilotSessionSecret;
}

function signPayload(encodedPayload: string): string {
  return crypto
    .createHmac('sha256', getSessionSecret())
    .update(encodedPayload)
    .digest('base64url');
}

export function createSignedEphemeralToken<T extends { exp: number }>(
  payload: T
): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url'
  );
  const signature = signPayload(encodedPayload);
  return `${encodedPayload}.${signature}`;
}

export function verifySignedEphemeralToken<T extends { exp: number }>(
  token: string | undefined
): T | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encodedPayload, signature] = parts;
  if (!encodedPayload || !signature) return null;

  const expectedSignature = signPayload(encodedPayload);
  const sigBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expectedSignature, 'utf8');
  if (sigBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8')
    ) as T;
    const now = Math.floor(Date.now() / 1000);
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp <= now) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function createSessionToken(
  session: Omit<ServerSession, 'iat' | 'exp'>
): string {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: ServerSession = {
    ...session,
    iat: now,
    exp: now + SESSION_TTL_SECONDS,
  };
  return createSignedEphemeralToken(fullPayload);
}

export function verifySessionToken(token: string | undefined): ServerSession | null {
  const parsed = verifySignedEphemeralToken<ServerSession>(token);
  if (
    !parsed ||
    typeof parsed.uid !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(parsed.uid)
  ) {
    return null;
  }
  return parsed;
}

export async function getServerSession(): Promise<ServerSession | null> {
  const cookieStore = await cookies();
  const raw = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  return verifySessionToken(raw);
}

export function verifySameOriginRequest(req: NextRequest): boolean {
  const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }

  const forwardedHost = req.headers
    .get('x-forwarded-host')
    ?.split(',')[0]
    ?.trim();
  const host = forwardedHost || req.headers.get('host')?.split(',')[0]?.trim();
  const origin = req.headers.get('origin');
  const referer = req.headers.get('referer');
  const requestedWith = req.headers.get('x-requested-with');

  if (origin) {
    if (!host) return false;
    try {
      const originHost = new URL(origin).host;
      return originHost === host;
    } catch {
      return false;
    }
  }

  if (referer) {
    if (!host) return false;
    try {
      const refererHost = new URL(referer).host;
      return refererHost === host;
    } catch {
      return false;
    }
  }

  return requestedWith === 'FlowPilot' || requestedWith === 'XMLHttpRequest';
}

export function buildScopedCookieHeader(
  req: NextRequest,
  name: string,
  value: string,
  maxAgeSeconds: number,
  cookiePath = '/'
): string {
  const forwardedProto = req.headers
    .get('x-forwarded-proto')
    ?.split(',')[0]
    ?.trim();
  const isHttps =
    forwardedProto === 'https' || req.nextUrl.protocol === 'https:';

  const parts = [
    `${name}=${value}`,
    `Path=${cookiePath}`,
    'HttpOnly',
    `Max-Age=${maxAgeSeconds}`,
  ];

  if (isHttps) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }

  return parts.join('; ');
}

export function buildSessionCookieHeader(
  req: NextRequest,
  value: string,
  maxAgeSeconds: number
): string {
  return buildScopedCookieHeader(
    req,
    SESSION_COOKIE_NAME,
    value,
    maxAgeSeconds,
    '/'
  );
}
