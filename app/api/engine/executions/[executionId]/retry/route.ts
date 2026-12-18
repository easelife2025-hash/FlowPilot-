import { NextRequest } from 'next/server';
import { z } from 'zod';
import { classifyFailure } from '@/lib/engine/failure-management';
import {
  BackendEngineError,
  retryWorkflowExecution,
} from '@/lib/server/engine/runner';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  isValidResourceId,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';
export const maxDuration = 60;

const RetryBodySchema = z
  .object({
    resumeWorkflow: z.boolean().optional(),
  })
  .strict();

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ executionId: string }> }
) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'workflow_run' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  const { executionId } = await context.params;
  const cleanId = typeof executionId === 'string' ? executionId.trim() : '';
  if (!isValidResourceId(cleanId)) {
    return jsonSecure(
      { error: 'Invalid executionId' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  let resumeWorkflow = false;
  const rawText = await req.text().catch(() => '');
  if (rawText.trim()) {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText);
    } catch {
      return jsonSecure(
        { error: 'Invalid JSON body' },
        { status: 400, extraHeaders: rateLimitHeaders }
      );
    }
    const parsed = RetryBodySchema.safeParse(rawJson);
    if (!parsed.success) {
      return jsonSecure(
        { error: 'Invalid retry request payload.' },
        { status: 400, extraHeaders: rateLimitHeaders }
      );
    }
    resumeWorkflow = parsed.data.resumeWorkflow === true;
  }

  try {
    const retried = await retryWorkflowExecution({
      uid: session.uid,
      executionId: cleanId,
      resumeWorkflow,
    });
    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'workflow',
      action: 'execution_retried',
      outcome: 'allowed',
      resourceType: 'execution',
      resourceId: cleanId,
      summary: `Manual execution retry invoked (resumeWorkflow=${resumeWorkflow}).`,
    });
    return jsonSecure(
      { execution: retried },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      const safeMsg = sanitizeErrorMessage(err.message);
      return jsonSecure(
        {
          error: safeMsg,
          code: err.code,
          failureClassification: classifyFailure({
            message: safeMsg,
            httpStatus: err.status,
            code: err.code,
          }),
          diagnostics: err.diagnostics,
        },
        { status: err.status, extraHeaders: rateLimitHeaders }
      );
    }
    const message = sanitizeErrorMessage(err, 'Failed to retry execution.');
    return jsonSecure(
      {
        error: message,
        failureClassification: classifyFailure({ message, httpStatus: 500 }),
      },
      { status: 500, extraHeaders: rateLimitHeaders }
    );
  }
}
