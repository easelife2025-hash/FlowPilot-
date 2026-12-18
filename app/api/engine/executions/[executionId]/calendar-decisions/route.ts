import { NextRequest } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import { formatCleanActivitySummary } from '@/lib/engine/activity-summary';
import {
  BackendEngineError,
  retryWorkflowExecution,
} from '@/lib/server/engine/runner';
import {
  findSuitableSlotsForEmailRequest,
  formatIsoOffsetInTimeZone,
  formatLocalRangeLabel,
  generateSchedulingReplyDraftWithAI,
  queryCalendarFreeBusy,
  readCalendarEvents,
  zonedWallTimeToEpochMs,
} from '@/lib/server/engine/calendar-automation';
import {
  makeCalendarApiFetcher,
  saveOrUpdateGmailSchedulingDraft,
  sendApprovedGmailSchedulingReply,
} from '@/lib/server/engine/google-executor';
import { createFlowPilotNotification } from '@/lib/server/engine/sheets-reporting';
import type {
  CalendarPreviewPlan,
  CalendarSchedulingReplyDraft,
  CalendarUserDecision,
} from '@/lib/engine/calendar-types';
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

const CalendarDecisionBodySchema = z
  .object({
    decisions: z
      .array(
        z
          .object({
            opId: z.string().trim().min(1).max(160),
            action: z.enum(['apply', 'skip']),
            chosenSlotId: z.string().trim().min(1).max(120).optional(),
            confirmed: z.boolean().optional(),
            sendUpdates: z.enum(['all', 'externalOnly', 'none']).optional(),
            recurringScope: z.enum(['single_instance', 'series']).optional(),
          })
          .strict()
      )
      .max(50)
      .optional(),
    approveAndResume: z.boolean().optional(),
    clarifiedDateRange: z
      .object({
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      })
      .strict()
      .optional(),
    replyDraftAction: z.enum(['save_draft', 'approve_send', 'skip']).optional(),
    editedReplySubject: z.string().trim().min(1).max(300).optional(),
    editedReplyBody: z.string().trim().min(1).max(8000).optional(),
    confirmEventSlotId: z.string().trim().min(1).max(120).optional(),
  })
  .strict()
  .refine(
    (data) =>
      Boolean(
        (data.decisions && data.decisions.length > 0) ||
          data.clarifiedDateRange ||
          data.replyDraftAction ||
          data.confirmEventSlotId
      ),
    { message: 'Provide at least one calendar decision, date clarification, or reply action.' }
  );

function parseYmdWallDate(
  ymd: string,
  hour: number,
  minute: number,
  second: number,
  timeZone: string
): number {
  const [y, m, d] = ymd.split('-').map((n) => Number.parseInt(n, 10));
  return zonedWallTimeToEpochMs(
    { year: y, month: m, day: d, hour, minute, second },
    timeZone
  );
}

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

  const parsed = CalendarDecisionBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    return jsonSecure(
      {
        error:
          parsed.error.issues[0]?.message ||
          'Invalid Google Calendar approval selection payload.',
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
        serviceId: 'calendar',
        resourceType: 'execution',
        resourceId: cleanId,
        summary: 'Blocked Calendar decision mutation because execution owner did not match authenticated session.',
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
            'Calendar decisions can only be updated while an execution is awaiting approval or paused.',
        },
        { status: 409, extraHeaders: rateLimitHeaders }
      );
    }

    const nowMs = Date.now();
    const checkpoint = execData.checkpoint ?? {};
    const mergedDecisions: Record<string, CalendarUserDecision> = {
      ...(execData.calendarUserDecisions ?? {}),
      ...(checkpoint.calendarUserDecisions ?? {}),
    };

    for (const item of parsed.data.decisions ?? []) {
      mergedDecisions[item.opId] = {
        action: item.action,
        ...(item.chosenSlotId ? { chosenSlotId: item.chosenSlotId } : {}),
        ...(item.confirmed !== undefined ? { confirmed: item.confirmed } : {}),
        ...(item.sendUpdates ? { sendUpdates: item.sendUpdates } : {}),
        ...(item.recurringScope ? { recurringScope: item.recurringScope } : {}),
      };
    }

    const basePreview = checkpoint.calendarPreview ?? execData.calendarPreview;
    let updatedPreview: CalendarPreviewPlan | undefined = basePreview
      ? {
          ...basePreview,
          operations: basePreview.operations.map((op) => ({ ...op })),
        }
      : undefined;

    // 1. Apply any clarified date / date range against live Calendar FreeBusy & Events
    if (parsed.data.clarifiedDateRange && updatedPreview) {
      const tz = updatedPreview.timeZone || updatedPreview.preferences.timeZone;
      const startYmd = parsed.data.clarifiedDateRange.startDate;
      const endYmd =
        parsed.data.clarifiedDateRange.endDate &&
        parsed.data.clarifiedDateRange.endDate >= startYmd
          ? parsed.data.clarifiedDateRange.endDate
          : startYmd;

      const winStartMs = Math.max(
        nowMs,
        parseYmdWallDate(startYmd, 0, 0, 0, tz)
      );
      const winEndMs = Math.max(
        winStartMs + 3600_000,
        parseYmdWallDate(endYmd, 23, 59, 59, tz)
      );

      const override = {
        startIso: formatIsoOffsetInTimeZone(winStartMs, tz),
        endIso: formatIsoOffsetInTimeZone(winEndMs, tz),
        label: startYmd === endYmd ? startYmd : `${startYmd} to ${endYmd}`,
      };

      const apiFetch = makeCalendarApiFetcher(session.uid);
      const queryEndMs = Math.min(
        nowMs + 60 * 86_400_000,
        Math.max(
          winEndMs + 48 * 3600_000,
          nowMs + updatedPreview.preferences.lookaheadHours * 3600_000
        )
      );
      const timeMinIso = formatIsoOffsetInTimeZone(nowMs, tz);
      const timeMaxIso = formatIsoOffsetInTimeZone(queryEndMs, tz);

      const events = await readCalendarEvents(apiFetch, {
        calendarId: updatedPreview.calendarId,
        timeMinIso,
        timeMaxIso,
        timeZone: tz,
        singleEvents: true,
        maxEvents: 100,
      });
      const busyBlocks = await queryCalendarFreeBusy(apiFetch, {
        calendarIds: [updatedPreview.calendarId],
        timeMinIso,
        timeMaxIso,
        timeZone: tz,
      }).catch(() => []);

      const slotResult = findSuitableSlotsForEmailRequest({
        emailRequest: updatedPreview.emailSchedulingRequest,
        clarificationWindowOverride: override,
        prefs: updatedPreview.preferences,
        events,
        busyBlocks,
        nowMs,
        maxSlots: 3,
      });

      const regenerated = await generateSchedulingReplyDraftWithAI({
        workflowName: execData.workflowName,
        emailRequest: updatedPreview.emailSchedulingRequest,
        suggestedSlots: slotResult.slots,
        prefs: updatedPreview.preferences,
        clarificationNeeded: false,
      });

      let nextDraft: CalendarSchedulingReplyDraft = {
        draftId: updatedPreview.replyDraft?.draftId,
        to: regenerated.to,
        subject: regenerated.subject,
        bodyText: regenerated.bodyText,
        status: 'ready_for_approval',
        createdAtMs: nowMs,
        includesSlotsCount: slotResult.slots.length,
      };
      try {
        const savedDraft = await saveOrUpdateGmailSchedulingDraft({
          uid: session.uid,
          toAddress: regenerated.to,
          subject: regenerated.subject,
          bodyText: regenerated.bodyText,
          threadId: updatedPreview.emailSchedulingRequest?.threadId,
          existingDraftId: updatedPreview.replyDraft?.draftId,
        });
        nextDraft = {
          ...nextDraft,
          draftId: savedDraft.draftId,
          status: 'draft_saved_in_gmail',
        };
      } catch {
        // Keep ready_for_approval draft text in preview even if Gmail write fails
      }

      const firstSlot = slotResult.slots[0];
      updatedPreview = {
        ...updatedPreview,
        upcomingEvents: events.slice(0, 25),
        suggestedSlots: slotResult.slots,
        clarificationNeeded: false,
        clarificationPrompt: undefined,
        clarificationWindowOverride: override,
        replyDraft: nextDraft,
        ...(updatedPreview.emailSchedulingRequest
          ? {
              emailSchedulingRequest: {
                ...updatedPreview.emailSchedulingRequest,
                isDateAmbiguous: false,
                requestedDateText: override.label,
                rangeStartIso: override.startIso,
                rangeEndIso: override.endIso,
              },
            }
          : {}),
        ...(updatedPreview.availability
          ? {
              availability: {
                ...updatedPreview.availability,
                busyBlocks,
              },
            }
          : {}),
        warnings: slotResult.rangeNote ? [slotResult.rangeNote] : [],
        summary: `Clarified target window (${override.label}): found ${slotResult.slots.length} open option(s) in ${tz} and updated the reply draft — review and approve before sending.`,
        operations: updatedPreview.operations.map((op) =>
          op.kind === 'create'
            ? {
                ...op,
                ...(firstSlot
                  ? {
                      proposedStartIso: firstSlot.startIso,
                      proposedEndIso: firstSlot.endIso,
                      proposedLocalRangeLabel: firstSlot.localLabel,
                    }
                  : {}),
                availabilityChecked: true,
                availabilityStatus: firstSlot ? 'available' : 'unverified',
                availabilitySummary: firstSlot
                  ? `Found ${slotResult.slots.length} open slot(s) for ${override.label}. Select and confirm a slot before creating the event.`
                  : `No open slots found for ${override.label}.`,
                alternativeSlots: slotResult.slots,
                requiresTimeConfirmation: true,
                selected: false,
              }
            : op
        ),
      };
    }

    // 2. Apply per-operation user decisions
    if (updatedPreview) {
      updatedPreview = {
        ...updatedPreview,
        operations: updatedPreview.operations.map((op) => {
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
              updatedPreview!.suggestedSlots.find(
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
                confirmedSlotId: slot.slotId,
                availabilityStatus: 'available',
                availabilitySummary: `Selected verified free slot (${slot.localLabel}).`,
                conflictReasons: [],
              };
            }
          }

          return updatedOp;
        }),
      };
    }

    // 3. Handle reply draft edit, draft save, explicit send approval, or skip
    if (parsed.data.replyDraftAction && updatedPreview) {
      const existingDraft = updatedPreview.replyDraft;
      const targetEmail = checkpoint.gmailMessages?.find(
        (m) => m.id === updatedPreview?.emailSchedulingRequest?.messageId
      );
      const toAddr =
        existingDraft?.to ||
        updatedPreview.emailSchedulingRequest?.senderEmail ||
        '';
      const subject =
        parsed.data.editedReplySubject ??
        existingDraft?.subject ??
        `Re: ${updatedPreview.emailSchedulingRequest?.subject || 'Meeting request'}`;
      const bodyText =
        parsed.data.editedReplyBody ?? existingDraft?.bodyText ?? '';

      if (parsed.data.replyDraftAction === 'skip') {
        updatedPreview = {
          ...updatedPreview,
          replyDraft: {
            ...(existingDraft ?? {
              to: toAddr,
              subject,
              bodyText,
              createdAtMs: nowMs,
              includesSlotsCount: updatedPreview.suggestedSlots.length,
            }),
            to: toAddr,
            subject,
            bodyText,
            status: 'skipped',
          },
        };
      } else if (parsed.data.replyDraftAction === 'save_draft') {
        const saved = await saveOrUpdateGmailSchedulingDraft({
          uid: session.uid,
          toAddress: toAddr,
          subject,
          bodyText,
          threadId:
            targetEmail?.threadId ||
            updatedPreview.emailSchedulingRequest?.threadId,
          messageIdHeader: targetEmail?.messageIdHeader,
          referencesHeader: targetEmail?.referencesHeader,
          existingDraftId: existingDraft?.draftId,
        });
        updatedPreview = {
          ...updatedPreview,
          replyDraft: {
            draftId: saved.draftId,
            to: toAddr,
            subject,
            bodyText,
            status: 'draft_saved_in_gmail',
            createdAtMs: existingDraft?.createdAtMs ?? nowMs,
            includesSlotsCount: updatedPreview.suggestedSlots.length,
          },
        };
      } else if (parsed.data.replyDraftAction === 'approve_send') {
        if (updatedPreview.clarificationNeeded) {
          return jsonSecure(
            {
              error:
                'Clarify the ambiguous meeting date first before sending availability options.',
            },
            { status: 400, extraHeaders: rateLimitHeaders }
          );
        }
        const sent = await sendApprovedGmailSchedulingReply({
          uid: session.uid,
          workflowId: execData.workflowId,
          executionId: cleanId,
          targetMessageId:
            targetEmail?.id ||
            updatedPreview.emailSchedulingRequest?.messageId,
          threadId:
            targetEmail?.threadId ||
            updatedPreview.emailSchedulingRequest?.threadId,
          messageIdHeader: targetEmail?.messageIdHeader,
          referencesHeader: targetEmail?.referencesHeader,
          toAddress: toAddr,
          subject,
          bodyText,
          draftIdToDelete: existingDraft?.draftId,
        });
        updatedPreview = {
          ...updatedPreview,
          replyDraft: {
            draftId: existingDraft?.draftId,
            messageId: sent.sentMessageId,
            to: toAddr,
            subject,
            bodyText,
            status: 'sent',
            createdAtMs: existingDraft?.createdAtMs ?? nowMs,
            sentAtMs: sent.sentAtMs,
            includesSlotsCount: updatedPreview.suggestedSlots.length,
          },
          summary: `Reply sent to ${toAddr} with ${updatedPreview.suggestedSlots.length} available meeting option(s). Confirm the chosen meeting time below to create the Calendar event.`,
        };
        await createFlowPilotNotification({
          uid: session.uid,
          workflowId: execData.workflowId,
          workflowName: execData.workflowName,
          executionId: cleanId,
          kind: 'workflow_notice',
          title: `Meeting reply sent: ${execData.workflowName}`,
          message: `Sent ${updatedPreview.suggestedSlots.length} available meeting option(s) to ${toAddr}. Confirm the chosen slot whenever ready to create the calendar event.`,
          destinationSummary: toAddr,
        }).catch(() => undefined);
      }
    }

    // 4. Handle explicit confirmation of a chosen slot to create the calendar event
    const confirmSlotId = parsed.data.confirmEventSlotId;
    if (confirmSlotId && updatedPreview) {
      const targetOp = updatedPreview.operations.find((op) => op.kind === 'create');
      const slot =
        targetOp?.alternativeSlots.find((s) => s.slotId === confirmSlotId) ??
        updatedPreview.suggestedSlots.find((s) => s.slotId === confirmSlotId);

      if (!slot) {
        return jsonSecure(
          { error: 'Selected meeting time slot was not found in available options.' },
          { status: 400, extraHeaders: rateLimitHeaders }
        );
      }

      if (targetOp) {
        mergedDecisions[targetOp.opId] = {
          ...(mergedDecisions[targetOp.opId] ?? { action: 'apply' }),
          action: 'apply',
          chosenSlotId: slot.slotId,
          confirmed: true,
        };
      }

      updatedPreview = {
        ...updatedPreview,
        eventConfirmed: true,
        clarificationNeeded: false,
        suggestedSlots: updatedPreview.suggestedSlots.map((s) => ({
          ...s,
          selected: s.slotId === slot.slotId,
        })),
        operations: updatedPreview.operations.map((op) =>
          op.kind === 'create'
            ? {
                ...op,
                selected: true,
                confirmedSlotId: slot.slotId,
                proposedStartIso: slot.startIso,
                proposedEndIso: slot.endIso,
                proposedLocalRangeLabel: formatLocalRangeLabel(
                  slot.startMs,
                  slot.endMs,
                  op.timeZone
                ),
                availabilityStatus: 'available',
                availabilitySummary: `Confirmed meeting time: ${slot.localLabel}.`,
                conflictReasons: [],
              }
            : op
        ),
      };
    }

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

    const shouldResumeExecution = Boolean(
      parsed.data.approveAndResume || parsed.data.confirmEventSlotId
    );
    if (
      shouldResumeExecution &&
      updatedPreview?.clarificationNeeded
    ) {
      return jsonSecure(
        {
          error:
            'Please clarify the ambiguous meeting date before creating any calendar event.',
        },
        { status: 400, extraHeaders: rateLimitHeaders }
      );
    }

    const updatedShortSummary = formatCleanActivitySummary({
      ...execData,
      calendarPreview: updatedPreview ?? execData.calendarPreview,
    });

    const batch = db.batch();
    batch.set(
      execRef,
      {
        calendarUserDecisions: mergedDecisions,
        ...(updatedPreview ? { calendarPreview: updatedPreview } : {}),
        shortSummary: updatedShortSummary,
        ...(updatedPreview ? { summary: updatedPreview.summary } : {}),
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

    if (shouldResumeExecution) {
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

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'workflow',
      action:
        parsed.data.replyDraftAction === 'approve_send'
          ? 'calendar_reply_sent'
          : 'calendar_decisions_saved',
      outcome: 'allowed',
      serviceId: 'calendar',
      resourceType: 'execution',
      resourceId: cleanId,
      summary: `Saved Calendar approval update (resume=${shouldResumeExecution}).`,
    });

    if (shouldResumeExecution) {
      const resumed = await retryWorkflowExecution({
        uid: session.uid,
        executionId: cleanId,
      });
      return jsonSecure(
        {
          execution: resumed,
          decisionsSaved: parsed.data.decisions?.length ?? 0,
        },
        { status: 200, extraHeaders: rateLimitHeaders }
      );
    }

    const refreshed = await execRef.get();
    return jsonSecure(
      {
        execution: refreshed.data(),
        decisionsSaved: parsed.data.decisions?.length ?? 0,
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
          'Failed to save Google Calendar approval selections.'
        ),
      },
      { status: 500, extraHeaders: rateLimitHeaders }
    );
  }
}
