import { NextRequest } from 'next/server';
import {
  applySecurityHeaders,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { listUserSecurityAuditLogs } from '@/lib/server/security-audit';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;

  const rawLimit = Number(req.nextUrl.searchParams.get('limit') || '50');
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
    : 50;

  const logs = await listUserSecurityAuditLogs(auth.session.uid, limit);
  const res = jsonSecure(
    {
      logs,
      count: logs.length,
    },
    { status: 200 }
  );
  return applySecurityHeaders(res, auth.rateLimitHeaders);
}
