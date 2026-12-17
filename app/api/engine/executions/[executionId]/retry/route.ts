import { NextRequest, NextResponse } from 'next/server';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';
import { classifyFailure } from '@/lib/engine/failure-management';
import {
  BackendEngineError,
  retryWorkflowExecution,
} from '@/lib/server/engine/runner';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ executionId: string }> }
) {
  if (!verifySameOriginRequest(req)) {
    return NextResponse.json(
      { error: 'Invalid request origin' },
      { status: 403 }
    );
  }

  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { executionId } = await context.params;
  const cleanId = typeof executionId === 'string' ? executionId.trim() : '';
  if (!cleanId || !/^[a-zA-Z0-9_-]{1,128}$/.test(cleanId)) {
    return NextResponse.json(
      { error: 'Invalid executionId' },
      { status: 400 }
    );
  }

  let resumeWorkflow = false;
  try {
    const rawBody = (await req.json().catch(() => ({}))) as {
      resumeWorkflow?: unknown;
    };
    if (rawBody && rawBody.resumeWorkflow === true) {
      resumeWorkflow = true;
    }
  } catch {
    resumeWorkflow = false;
  }

  try {
    const retried = await retryWorkflowExecution({
      uid: session.uid,
      executionId: cleanId,
      resumeWorkflow,
    });
    return NextResponse.json({ execution: retried }, { status: 200 });
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
          failureClassification: classifyFailure({
            message: err.message,
            httpStatus: err.status,
            code: err.code,
          }),
          diagnostics: err.diagnostics,
        },
        { status: err.status }
      );
    }
    const message =
      err instanceof Error ? err.message : 'Failed to retry execution.';
    return NextResponse.json(
      {
        error: message,
        failureClassification: classifyFailure({ message, httpStatus: 500 }),
      },
      { status: 500 }
    );
  }
}
