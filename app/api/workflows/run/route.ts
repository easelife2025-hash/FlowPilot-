import { NextRequest, NextResponse } from 'next/server';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import { listFreshPublicIntegrationStatuses } from '@/lib/server/google-oauth';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';
import {
  BackendEngineError,
  claimAndProcessQueue,
  enqueueWorkflowExecution,
} from '@/lib/server/engine/runner';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * Triggers immediate backend execution of a persisted, approved workflow.
 * Security rule: NEVER accepts workflow instructions, actions, services, or status
 * supplied by the browser. Reads only { workflowId } and loads the authoritative
 * workflow directly from Firestore after verifying session, ownership, and scopes.
 */
export async function POST(req: NextRequest) {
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

  let body: { workflowId?: unknown; forceReprocess?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const workflowId =
    typeof body.workflowId === 'string' ? body.workflowId.trim() : '';
  const forceReprocess = body.forceReprocess === true;
  if (!workflowId || !/^[a-zA-Z0-9_-]{1,128}$/.test(workflowId)) {
    return NextResponse.json(
      {
        error:
          'A valid persisted workflowId is required. Browser-supplied workflow instructions are never executed directly.',
      },
      { status: 400 }
    );
  }

  const diagnostics = await checkBackendEngineHealth();
  const firestoreService = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );
  if (!firestoreService || firestoreService.status !== 'configured') {
    return NextResponse.json(
      {
        error:
          firestoreService?.summary ||
          'Backend persistent execution database (Firebase Admin Firestore) is not configured yet.',
        remediation: firestoreService?.remediation,
        code: 'BACKEND_SERVICE_UNCONFIGURED',
        diagnostics,
      },
      { status: 503 }
    );
  }

  try {
    const queued = await enqueueWorkflowExecution({
      uid: session.uid,
      workflowId,
      triggerSource: 'manual_run',
      forceReprocess,
    });

    const processed = await claimAndProcessQueue({
      uid: session.uid,
      targetQueueId: queued.queueItemId,
      maxJobs: 1,
    });

    const execution = processed.executions[0];
    const latestConnections = await listFreshPublicIntegrationStatuses(session.uid);

    if (!execution) {
      return NextResponse.json(
        {
          executionId: queued.executionId,
          status: 'queued',
          summary: 'Workflow was queued in Firestore for background processing.',
          tasksProcessed: 0,
          actionLogs: [],
          connections: latestConnections,
        },
        { status: 202 }
      );
    }

    return NextResponse.json(
      {
        executionId: execution.id,
        status: execution.status,
        summary: execution.summary,
        tasksProcessed: execution.tasksProcessed,
        errorDetail: execution.errorDetail,
        retryable: execution.retryable,
        attemptCount: execution.attemptCount,
        branchDecisions: execution.branchDecisions,
        ...(execution.attachmentFilingResults
          ? { attachmentFilingResults: execution.attachmentFilingResults }
          : {}),
        actionLogs: execution.actionLogs ?? [],
        executedAtMs: execution.completedAtMs ?? execution.updatedAtMs,
        connections: latestConnections,
      },
      { status: 200 }
    );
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
            : 'Unexpected backend execution engine error.',
      },
      { status: 500 }
    );
  }
}
