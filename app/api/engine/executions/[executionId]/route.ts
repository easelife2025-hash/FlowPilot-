import { NextRequest, NextResponse } from 'next/server';
import {
  SESSION_COOKIE_NAME,
  verifySessionToken,
} from '@/lib/server/session';
import {
  BackendEngineError,
  getUserExecutionDetail,
} from '@/lib/server/engine/runner';

export const runtime = 'nodejs';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ executionId: string }> }
) {
  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { executionId } = await context.params;

  try {
    const execution = await getUserExecutionDetail({
      uid: session.uid,
      executionId,
    });
    return NextResponse.json({ execution }, { status: 200 });
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
          diagnostics: err.diagnostics,
        },
        { status: err.status }
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Could not load execution details.',
      },
      { status: 500 }
    );
  }
}
