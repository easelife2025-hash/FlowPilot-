import { NextRequest, NextResponse } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import {
  BackendEngineError,
  retryWorkflowExecution,
} from '@/lib/server/engine/runner';
import type {
  WorkflowExecutionCheckpoint,
  WorkflowExecutionRecord,
} from '@/lib/server/engine/types';

export const runtime = 'nodejs';
export const maxDuration = 60;

const SheetsDecisionBodySchema = z.object({
  decisions: z
    .array(
      z.object({
        changeId: z.string().trim().min(1).max(160),
        action: z.enum(['apply', 'skip']),
      })
    )
    .min(1)
    .max(2500),
  approveAndResume: z.boolean().optional(),
});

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

  let bodyRaw: unknown;
  try {
    bodyRaw = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  const parsed = SheetsDecisionBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          parsed.error.issues[0]?.message ||
          'Invalid Sheets change selection payload.',
      },
      { status: 400 }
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
      return NextResponse.json(
        { error: 'Execution record not found.' },
        { status: 404 }
      );
    }

    const execData = execSnap.data() as WorkflowExecutionRecord & {
      checkpoint?: Partial<WorkflowExecutionCheckpoint>;
    };

    if (execData.uid !== session.uid) {
      return NextResponse.json({ error: 'Permission denied.' }, { status: 403 });
    }

    if (
      execData.status === 'running' ||
      execData.status === 'queued' ||
      execData.status === 'succeeded'
    ) {
      return NextResponse.json(
        {
          error:
            'Sheets change selections can only be updated while an execution is awaiting approval or paused.',
        },
        { status: 409 }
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

    if (parsed.data.approveAndResume) {
      const resumed = await retryWorkflowExecution({
        uid: session.uid,
        executionId: cleanId,
      });
      return NextResponse.json(
        {
          execution: resumed,
          decisionsSaved: parsed.data.decisions.length,
        },
        { status: 200 }
      );
    }

    const refreshed = await execRef.get();
    return NextResponse.json(
      {
        execution: refreshed.data(),
        decisionsSaved: parsed.data.decisions.length,
      },
      { status: 200 }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return NextResponse.json(
        { error: err.message, code: err.code, diagnostics: err.diagnostics },
        { status: err.status }
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Failed to save Google Sheets change selections.',
      },
      { status: 500 }
    );
  }
}
