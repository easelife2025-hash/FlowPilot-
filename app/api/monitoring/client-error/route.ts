import { NextRequest } from 'next/server';
import { z } from 'zod';
import { reportServerError } from '@/lib/server/error-monitor';
import { enforceRateLimit, jsonSecure } from '@/lib/server/request-security';
import { verifySameOriginRequest } from '@/lib/server/session';

export const runtime = 'nodejs';

const ClientErrorSchema = z
  .object({
    scope: z.string().trim().min(1).max(48),
    message: z.string().trim().min(1).max(320),
    digest: z.string().trim().max(64).optional(),
    pathname: z.string().trim().max(128).optional(),
    severity: z.enum(['warn', 'error', 'fatal']).optional(),
  })
  .strict();

export async function POST(req: NextRequest) {
  if (!verifySameOriginRequest(req)) {
    return jsonSecure({ error: 'Invalid request origin' }, { status: 403 });
  }

  const rate = enforceRateLimit(req, 'api_write');
  if (!rate.allowed) return rate.response;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON body' },
      { status: 400, extraHeaders: rate.headers }
    );
  }

  const parsed = ClientErrorSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Invalid error report payload.' },
      { status: 400, extraHeaders: rate.headers }
    );
  }

  await reportServerError({
    source: 'client',
    scope: parsed.data.scope,
    message: parsed.data.message,
    digest: parsed.data.digest,
    pathname: parsed.data.pathname,
    severity: parsed.data.severity ?? 'error',
  });

  return jsonSecure(
    { accepted: true },
    { status: 202, extraHeaders: rate.headers }
  );
}
