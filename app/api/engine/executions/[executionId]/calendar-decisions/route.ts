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
import { formatLocalRangeLabel } from '@/lib/server/engine/calendar-automation';
import type { CalendarUserDecision } from '@/lib/engine/calendar-types';
import type {
  WorkflowExecutionCheckpoint,
  WorkflowExecutionRecord,
} from '@/lib/server/engine/types';

export const runtime = 'nodejs';
export const maxDuration = 60;

const CalendarDecisionBodySchema = z.object({
  decisions: z
    .array(
      z.object({
        opId: z.string().trim().min(1).max(160),
        action: z.enum(['apply', 'skip']),
        chosenSlotId: z.string().trim().min(1).max(120).optional(),
        sendUpdates: z.enum(['all', 'externalOnly', 'none']).optional(),
        recurringScope: z.enum(['single_instance', 'series']).optional(),
      })
    )
    .min(1)
    .max(50),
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

  const parsed = CalendarDecisionBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          parsed.error.issues[0]?.message ||
          'Invalid Google Calendar approval selection payload.',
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
            'Calendar decisions can only be updated while an execution is awaiting approval or paused.',
        },
        { status: 409 }
      );
    }

    const nowMs = Date.now();
    const checkpoint = execData.checkpoint ?? {};
    const mergedDecisions: Record<string, CalendarUserDecision> = {
      ...(execData.calendarUserDecisions ?? {}),
      ...(checkpoint.calendarUserDecisions ?? {}),
    };

    for (const item of parsed.data.decisions) {
      mergedDecisions[item.opId] = {
        action: item.action,
        ...(item.chosenSlotId ? { chosenSlotId: item.chosenSlotId } : {}),
        ...(item.sendUpdates ? { sendUpdates: item.sendUpdates } : {}),
        ...(item.recurringScope ? { recurringScope: item.recurringScope } : {}),
      };
    }

    const basePreview = checkpoint.calendarPreview ?? execData.calendarPreview;
    const updatedPreview = basePreview
      ? {
          ...basePreview,
          operations: basePreview.operations.map((op) => {
            const dec = mergedDecisions[op.opId];
            if (!dec) return op;

            let updatedOp = {
              ...op,
              selected: dec.action === 'apply',
              ...(dec.sendUpdates ? { sendUpdates: dec.sendUpdates } : {}),
              ...(dec.recurringScope
                ? { recurringScope: dec.recurringScope }
                : {}),
            };

            if (dec.chosenSlotId) {
              const slot =
                op.alternativeSlots.find((s) => s.slotId === dec.chosenSlotId) ??
                basePreview.suggestedSlots.find(
                  (s) => s.slotId === dec.chosenSlotId
                );
              if (slot) {
                updatedOp = {
                  ...updatedOp,
                  proposedStartIso: slot.startIso,
                  proposedEndIso: slot.endIso,
                  proposedLocalRangeLabel: formatLocalRangeLabel(
                    slot.startMs,
                    slot.endMs,
                    op.timeZone
                  ),
                  availabilityStatus: 'available',
                  availabilitySummary: `Selected verified free slot (${slot.localLabel}).`,
                  conflictReasons: [],
                };
              }
            }

            return updatedOp;
          }),
        }
      : undefined;

    if (updatedPreview) {
      updatedPreview.readyOperationCount = updatedPreview.operations.filter(
        (op) =>
          op.selected &&
          (op.kind === 'cancel' ||
            op.kind === 'set_reminders' ||
            op.availabilityStatus === 'available')
      ).length;
      updatedPreview.blockedOperationCount =
        updatedPreview.operations.length - updatedPreview.readyOperationCount;
    }

    const batch = db.batch();
    batch.set(
      execRef,
      {
        calendarUserDecisions: mergedDecisions,
        ...(updatedPreview ? { calendarPreview: updatedPreview } : {}),
        checkpoint: {
          ...checkpoint,
          calendarUserDecisions: mergedDecisions,
          ...(updatedPreview ? { calendarPreview: updatedPreview } : {}),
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
        const taskData = taskDoc.data() as {
          actionType?: string;
          executionId?: string;
        };
        const matchesExecution =
          !taskData.executionId || taskData.executionId === cleanId;
        if (matchesExecution && taskData.actionType?.startsWith('calendar_')) {
          batch.update(taskDoc.ref, {
            status: 'approved',
            executionId: cleanId,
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
            : 'Failed to save Google Calendar approval selections.',
      },
      { status: 500 }
    );
  }
}
