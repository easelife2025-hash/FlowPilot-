import { NextRequest, NextResponse } from 'next/server';
import {
  buildRateLimitHeaders,
  checkRateLimit,
  resolveRateLimitKey,
  type RateLimitPolicyId,
} from '@/lib/server/rate-limit';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
  type ServerSession,
} from '@/lib/server/session';

export const SAFE_RESOURCE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export function isValidResourceId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_RESOURCE_ID_REGEX.test(value.trim());
}

export const STANDARD_SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, private',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
};

export function applySecurityHeaders(
  res: NextResponse,
  extraHeaders?: Record<string, string>
): NextResponse {
  for (const [k, v] of Object.entries(STANDARD_SECURITY_HEADERS)) {
    if (!res.headers.has(k)) {
      res.headers.set(k, v);
    }
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.headers.set(k, v);
    }
  }
  return res;
}

export function jsonSecure(
  body: unknown,
  init?: ResponseInit & { extraHeaders?: Record<string, string> }
): NextResponse {
  const res = NextResponse.json(body, init);
  return applySecurityHeaders(res, init?.extraHeaders);
}

export function enforceRateLimit(
  req: NextRequest,
  policy: RateLimitPolicyId,
  uid?: string
):
  | {
      allowed: true;
      headers: Record<string, string>;
    }
  | {
      allowed: false;
      response: NextResponse;
    } {
  const key = resolveRateLimitKey(req, uid);
  const result = checkRateLimit({ policy, key });
  const headers = buildRateLimitHeaders(result);

  if (!result.allowed) {
    if (uid) {
      void recordSecurityAuditLog({
        uid,
        category: 'rate_limit',
        action: 'rate_limit_exceeded',
        outcome: 'blocked',
        summary: `Rate limit exceeded for policy "${policy}". Retry in ${result.retryAfterSeconds}s.`,
        resourceType: 'api_route',
        resourceId: req.nextUrl.pathname.slice(0, 128),
      });
    }

    return {
      allowed: false,
      response: jsonSecure(
        {
          error: `Too many requests. Please wait ${result.retryAfterSeconds} seconds before trying again.`,
          code: 'RATE_LIMITED',
          retryAfterSeconds: result.retryAfterSeconds,
        },
        {
          status: 429,
          extraHeaders: headers,
        }
      ),
    };
  }

  return { allowed: true, headers };
}

export type RequireApiSessionResult =
  | {
      ok: true;
      session: ServerSession;
      rateLimitHeaders: Record<string, string>;
    }
  | {
      ok: false;
      response: NextResponse;
    };

export function requireApiSession(
  req: NextRequest,
  options?: {
    requireSameOrigin?: boolean;
    rateLimitPolicy?: RateLimitPolicyId;
  }
): RequireApiSessionResult {
  const enforceOrigin =
    options?.requireSameOrigin ??
    (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS');

  if (enforceOrigin && !verifySameOriginRequest(req)) {
    return {
      ok: false,
      response: jsonSecure(
        { error: 'Invalid request origin' },
        { status: 403 }
      ),
    };
  }

  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return {
      ok: false,
      response: jsonSecure({ error: 'Unauthorized' }, { status: 401 }),
    };
  }

  const policy: RateLimitPolicyId =
    options?.rateLimitPolicy ??
    (req.method === 'GET' || req.method === 'HEAD' ? 'api_read' : 'api_write');

  const rate = enforceRateLimit(req, policy, session.uid);
  if (!rate.allowed) {
    return {
      ok: false,
      response: rate.response,
    };
  }

  return {
    ok: true,
    session,
    rateLimitHeaders: rate.headers,
  };
}
