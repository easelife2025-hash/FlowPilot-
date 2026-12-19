import { NextRequest } from 'next/server';
import { z } from 'zod';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import { listFreshPublicIntegrationStatuses } from '@/lib/server/google-oauth';
import { classifyFailure } from '@/lib/engine/failure-management';
import {
  BackendEngineError,
  claimAndProcessQueue,
  enqueueWorkflowExecution,
} from '@/lib/server/engine/runner';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  jsonSecure,
  requireApiSession,
  SAFE_RESOURCE_ID_REGEX,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';
export const maxDuration = 60;

const RunWorkflowBodySchema = z
  .object({
    workflowId: z.string().trim().regex(SAFE_RESOURCE_ID_REGEX),
    forceReprocess: z.boolean().optional(),
  })
  .strict();

/**
 * Triggers immediate backend execution of a persisted, approved workflow.
 * Security rule: NEVER accepts workflow instructions, actions, services, or status
 * supplied by the browser. Reads only { workflowId } and loads the authoritative
 * workflow directly from Firestore after verifying session, ownership, and scopes.
 */
export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'workflow_run' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = RunWorkflowBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      {
        error:
          'A valid persisted workflowId is required. Browser-supplied workflow instructions are never executed directly.',
      },
      { status: 400 }
    );
  }

  const { workflowId } = parsed.data;
  const forceReprocess = parsed.data.forceReprocess === true;

  let diagnostics: Awaited<ReturnType<typeof checkBackendEngineHealth>>;
  try {
    diagnostics = await checkBackendEngineHealth();
    const firestoreService = diagnostics.services.find(
      (s) => s.id === 'firestore_admin'
    );
    if (!firestoreService || firestoreService.status !== 'configured') {
      return jsonSecure(
        {
          error:
            firestoreService?.summary ||
            'Backend persistent execution database (Firebase Admin Firestore) is not configured yet.',
          remediation: firestoreService?.remediation,
          code: 'BACKEND_SERVICE_UNCONFIGURED',
          diagnostics,
        },
        { status: 503, extraHeaders: auth.rateLimitHeaders }
      );
    }
  } catch (err) {
    return jsonSecure(
      {
        error: sanitizeErrorMessage(
          err,
          'Could not verify backend execution engine readiness.'
        ),
        code: 'BACKEND_HEALTH_CHECK_FAILED',
      },
      { status: 503, extraHeaders: auth.rateLimitHeaders }
    );
  }

  try {
    const queued = await enqueueWorkflowExecution({
      uid: session.uid,
      workflowId,
      triggerSource: 'manual_run',
      forceReprocess,
    });

    if (queued.duplicateSkipped || !queued.queueItemId) {
      const dupClassification = classifyFailure({
        message:
          'Duplicate execution attempt blocked because a run is already queued or recently completed.',
        duplicateSkipped: true,
      });
      void recordSecurityAuditLog({
        uid: session.uid,
        category: 'workflow',
        action: 'duplicate_execution_blocked',
        outcome: 'blocked',
        resourceType: 'workflow',
        resourceId: workflowId,
        summary: dupClassification.explanation,
      });
      return jsonSecure(
        {
          executionId: queued.executionId,
          status: 'skipped',
          duplicateSkipped: true,
          summary: dupClassification.explanation,
          failureClassification: dupClassification,
          tasksProcessed: 0,
          actionLogs: [],
        },
        { status: 200, extraHeaders: auth.rateLimitHeaders }
      );
    }

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'workflow',
      action: 'workflow_run_requested',
      outcome: 'allowed',
      resourceType: 'workflow',
      resourceId: workflowId,
      summary: `Queued manual workflow execution (${queued.executionId}).`,
    });

    const processed = await claimAndProcessQueue({
      uid: session.uid,
      targetQueueId: queued.queueItemId,
      maxJobs: 1,
    });

    const execution = processed.executions[0];
    const latestConnections = await listFreshPublicIntegrationStatuses(
      session.uid
    ).catch(() => undefined);

    if (!execution) {
      return jsonSecure(
        {
          executionId: queued.executionId,
          status: 'queued',
          summary: 'Workflow was queued in Firestore for background processing.',
          tasksProcessed: 0,
          actionLogs: [],
          connections: latestConnections,
        },
        { status: 202, extraHeaders: auth.rateLimitHeaders }
      );
    }

    return jsonSecure(
      {
        executionId: execution.id,
        status: execution.status,
        summary: execution.summary,
        tasksProcessed: execution.tasksProcessed,
        errorDetail: execution.errorDetail,
        failureClassification: execution.failureClassification,
        nextRetryAtMs: execution.nextRetryAtMs,
        retryable: execution.retryable,
        attemptCount: execution.attemptCount,
        maxAttempts: execution.maxAttempts,
        branchDecisions: execution.branchDecisions,
        ...(execution.attachmentFilingResults
          ? { attachmentFilingResults: execution.attachmentFilingResults }
          : {}),
        actionLogs: execution.actionLogs ?? [],
        executedAtMs: execution.completedAtMs ?? execution.updatedAtMs,
        connections: latestConnections,
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      if (err.code === 'OWNERSHIP_MISMATCH') {
        void recordSecurityAuditLog({
          uid: session.uid,
          category: 'access_control',
          action: 'workflow_ownership_denied',
          outcome: 'blocked',
          resourceType: 'workflow',
          resourceId: workflowId,
          summary: 'Blocked workflow run due to ownership mismatch.',
        });
      }
      return jsonSecure(
        {
          error: sanitizeErrorMessage(err, 'Workflow execution failed.'),
          code: err.code,
          failureClassification: classifyFailure({
            message: sanitizeErrorMessage(err, 'Workflow execution failed.'),
            httpStatus: err.status,
            code: err.code,
          }),
          diagnostics: err.diagnostics,
        },
        { status: err.status, extraHeaders: auth.rateLimitHeaders }
      );
    }

    const message = sanitizeErrorMessage(
      err,
      'Unexpected backend execution engine error.'
    );
    return jsonSecure(
      {
        error: message,
        failureClassification: classifyFailure({ message, httpStatus: 500 }),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
