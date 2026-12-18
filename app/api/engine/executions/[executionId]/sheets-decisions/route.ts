import { NextRequest } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import {
  BackendEngineError,
  retryWorkflowExecution,
} from '@/lib/server/engine/runner';
import type {
  WorkflowExecutionCheckpoint,
  WorkflowExecutionRecord,
} from '@/lib/server/engine/types';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  isValidResourceId,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';
export const maxDuration = 60;

const SheetsDecisionBodySchema = z
  .object({
    decisions: z
      .array(
        z
          .object({
            changeId: z.string().trim().min(1).max(160),
            action: z.enum(['apply', 'skip']),
          })
          .strict()
      )
      .min(1)
      .max(2500),
    approveAndResume: z.boolean().optional(),
  })
  .strict();

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ executionId: string }> }
) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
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

  let bodyRaw: unknown;
  try {
    bodyRaw = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON payload' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const parsed = SheetsDecisionBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    return jsonSecure(
      {
        error:
          parsed.error.issues[0]?.message ||
          'Invalid Sheets change selection payload.',
      },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  try {
    const db = getAdminFirestore();
    const execRef = db
      .collection('users')
      .doc(session.uid)
      .collection('executions')
      .doc(cleanId);
    const execSnap = await execRef.get();

    if (!execSnap.exists) {
      return jsonSecure(
        { error: 'Execution record not found.' },
        { status: 404, extraHeaders: rateLimitHeaders }
      );
    }

    const execData = execSnap.data() as WorkflowExecutionRecord & {
      checkpoint?: Partial<WorkflowExecutionCheckpoint>;
    };

    if (execData.uid !== session.uid) {
      void recordSecurityAuditLog({
        uid: session.uid,
        category: 'access_control',
        action: 'execution_ownership_denied',
        outcome: 'blocked',
        serviceId: 'sheets',
        resourceType: 'execution',
        resourceId: cleanId,
        summary: 'Blocked Sheets decision mutation because execution owner did not match authenticated session.',
      });
      return jsonSecure(
        { error: 'Permission denied.' },
        { status: 403, extraHeaders: rateLimitHeaders }
      );
    }

    if (
      execData.status === 'running' ||
      execData.status === 'queued' ||
      execData.status === 'succeeded'
    ) {
      return jsonSecure(
        {
          error:
            'Sheets change selections can only be updated while an execution is awaiting approval or paused.',
        },
        { status: 409, extraHeaders: rateLimitHeaders }
      );
    }

    const nowMs = Date.now();
    const checkpoint = execData.checkpoint ?? {};
    const mergedDecisions: Record<string, 'apply' | 'skip'> = {
      ...(execData.sheetsUserDecisions ?? {}),
      ...(checkpoint.sheetsUserDecisions ?? {}),
    };

    for (const item of parsed.data.decisions) {
      mergedDecisions[item.changeId] = item.action;
    }

    const basePreview = checkpoint.sheetsPreview ?? execData.sheetsPreview;
    const updatedPreview = basePreview
      ? {
          ...basePreview,
          cellChanges: basePreview.cellChanges.map((c) => {
            const dec = mergedDecisions[c.changeId];
            if (!dec || c.isFormula || c.isProtected || c.actionKind === 'noop') {
              return c;
            }
            return {
              ...c,
              selected: dec === 'apply',
            };
          }),
        }
      : undefined;

    if (updatedPreview) {
      updatedPreview.readyChangeCount = updatedPreview.cellChanges.filter(
        (c) =>
          !c.isFormula &&
          !c.isProtected &&
          c.actionKind !== 'noop' &&
          c.selected !== false
      ).length;
    }

    const batch = db.batch();
    batch.set(
      execRef,
      {
        sheetsUserDecisions: mergedDecisions,
        ...(updatedPreview ? { sheetsPreview: updatedPreview } : {}),
        checkpoint: {
          ...checkpoint,
          sheetsUserDecisions: mergedDecisions,
          ...(updatedPreview ? { sheetsPreview: updatedPreview } : {}),
          updatedAtMs: nowMs,
        },
        hasCheckpoint: true,
        updatedAtMs: nowMs,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (parsed.data.approveAndResume) {
      const tasksSnap = await db
        .collection('users')
        .doc(session.uid)
        .collection('approvalTasks')
        .where('workflowId', '==', execData.workflowId)
        .where('status', '==', 'pending')
        .limit(10)
        .get();
      for (const taskDoc of tasksSnap.docs) {
        const taskData = taskDoc.data() as { actionType?: string };
        if (taskData.actionType?.startsWith('sheets_')) {
          batch.update(taskDoc.ref, {
            status: 'approved',
            decidedAtMs: nowMs,
            decidedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }
    }

    await batch.commit();

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'workflow',
      action: 'sheets_decisions_saved',
      outcome: 'allowed',
      serviceId: 'sheets',
      resourceType: 'execution',
      resourceId: cleanId,
      summary: `Saved ${parsed.data.decisions.length} Sheets change selection(s) (resume=${Boolean(parsed.data.approveAndResume)}).`,
    });

    if (parsed.data.approveAndResume) {
      const resumed = await retryWorkflowExecution({
        uid: session.uid,
        executionId: cleanId,
      });
      return jsonSecure(
        {
          execution: resumed,
          decisionsSaved: parsed.data.decisions.length,
        },
        { status: 200, extraHeaders: rateLimitHeaders }
      );
    }

    const refreshed = await execRef.get();
    return jsonSecure(
      {
        execution: refreshed.data(),
        decisionsSaved: parsed.data.decisions.length,
      },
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
        error: sanitizeErrorMessage(
          err,
          'Failed to save Google Sheets change selections.'
        ),
      },
      { status: 500, extraHeaders: rateLimitHeaders }
    );
  }
}
