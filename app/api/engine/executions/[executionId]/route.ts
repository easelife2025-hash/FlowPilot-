import { NextRequest } from 'next/server';
import {
  BackendEngineError,
  getUserExecutionDetail,
} from '@/lib/server/engine/runner';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  isValidResourceId,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';

export const runtime = 'nodejs';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ executionId: string }> }
) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  const { executionId } = await context.params;
  if (!isValidResourceId(executionId)) {
    return jsonSecure(
      { error: 'Invalid execution identifier.' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  try {
    const execution = await getUserExecutionDetail({
      uid: session.uid,
      executionId,
    });
    return jsonSecure(
      { execution },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return jsonSecure(
        {
          error: sanitizeErrorMessage(err.message),
          code: err.code,
          diagnostics: err.diagnostics,
        },
        { status: err.status, extraHeaders: rateLimitHeaders }
      );
    }
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not load execution details.'),
      },
      { status: 500, extraHeaders: rateLimitHeaders }
    );
  }
}
