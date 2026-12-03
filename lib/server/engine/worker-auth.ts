import crypto from 'node:crypto';
import type { NextRequest } from 'next/server';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';

export type EngineCallerAuth =
  | {
      ok: true;
      mode: 'worker';
    }
  | {
      ok: true;
      mode: 'user';
      uid: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

function timingSafeMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Authenticates callers to trigger/worker routes.
 * - Headless scheduler/worker requests MUST present a valid FLOWPILOT_WORKER_SECRET
 *   or CRON_SECRET bearer token.
 * - Interactive dashboard requests must present a valid verified session cookie
 *   and same-origin header, and are strictly scoped to session.uid.
 */
export function authenticateEngineCaller(
  req: NextRequest,
  options?: { requireSameOriginForUserPost?: boolean }
): EngineCallerAuth {
  const authHeader = req.headers.get('authorization')?.trim() || '';
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const headerSecret = req.headers.get('x-worker-secret')?.trim() || '';
  const presentedSecret = bearerToken || headerSecret;

  const configuredSecret =
    process.env.FLOWPILOT_WORKER_SECRET?.trim() ||
    process.env.CRON_SECRET?.trim() ||
    '';

  if (presentedSecret) {
    if (!configuredSecret) {
      return {
        ok: false,
        status: 503,
        error:
          'Autonomous worker authentication is not configured on this server (missing FLOWPILOT_WORKER_SECRET or CRON_SECRET).',
      };
    }
    if (!timingSafeMatch(presentedSecret, configuredSecret)) {
      return {
        ok: false,
        status: 401,
        error: 'Invalid worker authorization secret.',
      };
    }
    return { ok: true, mode: 'worker' };
  }

  // Fallback to authenticated user session (strictly scoped to caller's own UID)
  if (
    options?.requireSameOriginForUserPost &&
    req.method !== 'GET' &&
    !verifySameOriginRequest(req)
  ) {
    return {
      ok: false,
      status: 403,
      error: 'Invalid request origin.',
    };
  }

  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized. Sign in or supply a valid worker bearer secret.',
    };
  }

  return { ok: true, mode: 'user', uid: session.uid };
}
