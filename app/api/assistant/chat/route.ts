import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { z } from 'zod';
import type { AssistantStreamEvent } from '@/lib/assistant/types';
import { executeAssistantPlan } from '@/lib/server/assistant/executor';
import {
  deriveConversationTitle,
  recordAssistantExecution,
  upsertAssistantConversationTurn,
} from '@/lib/server/assistant/history-store';
import {
  applyIntelligentAssistantDefaults,
  planAssistantRequest,
  sanitizeAssistantSteps,
} from '@/lib/server/assistant/planner';
import { reportServerError } from '@/lib/server/error-monitor';
import { withTimeout } from '@/lib/server/firebase-admin';
import { listFreshPublicIntegrationStatuses } from '@/lib/server/google-oauth';
import { listPublicIntegrationStatuses } from '@/lib/server/oauth-vault';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  jsonSecure,
  requireApiSession,
  STANDARD_SECURITY_HEADERS,
} from '@/lib/server/request-security';

export const runtime = 'nodejs';
export const maxDuration = 60;

const HistoryItemSchema = z
  .object({
    role: z.enum(['user', 'assistant']),
    text: z.string().max(1200),
  })
  .strict();

const ChatRequestSchema = z
  .object({
    mode: z.literal('chat'),
    message: z.string().trim().min(2).max(2000),
    history: z.array(HistoryItemSchema).max(12).optional(),
    timeZone: z.string().trim().max(80).optional(),
    turnId: z.string().trim().regex(/^[a-zA-Z0-9_-]{4,80}$/).optional(),
    conversationId: z.string().trim().regex(/^[a-zA-Z0-9_-]{2,100}$/).optional(),
  })
  .strict();

const ApproveStepSchema = z
  .object({
    stepNumber: z.number().int().min(1).max(10),
    actionType: z.string().trim().min(1).max(80),
    label: z.string().trim().max(120).optional(),
    description: z.string().trim().max(240).optional(),
    targetResource: z.string().trim().max(160).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const ApproveRequestSchema = z
  .object({
    mode: z.literal('approve'),
    turnId: z.string().trim().regex(/^[a-zA-Z0-9_-]{4,80}$/),
    originalPrompt: z.string().trim().min(1).max(2000),
    approvedStepNumbers: z.array(z.number().int().min(1).max(10)).min(1).max(5),
    steps: z.array(ApproveStepSchema).min(1).max(5),
    timeZone: z.string().trim().max(80).optional(),
    conversationId: z.string().trim().regex(/^[a-zA-Z0-9_-]{2,100}$/).optional(),
  })
  .strict();

const RequestBodySchema = z.discriminatedUnion('mode', [
  ChatRequestSchema,
  ApproveRequestSchema,
]);

export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'ai_plan' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON body.' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const parsed = RequestBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Invalid AI Assistant request payload.' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const body = parsed.data;
  const timeZone = body.timeZone || 'UTC';
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const emit = (event: AssistantStreamEvent) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // Client disconnected mid-stream
        }
      };

      try {
        emit({ type: 'status', message: 'Checking authorized Google connections...' });
        let connections;
        try {
          connections = await withTimeout(
            listFreshPublicIntegrationStatuses(session.uid, {
              listTimeoutMs: 6_500,
              refreshTimeoutMs: 8_000,
            }),
            10_000,
            'assistant_connection_check'
          );
        } catch {
          // If live OAuth refresh stalled past budget, fall back briefly to local/cached
          // vault records so the user is never left hanging indefinitely.
          connections = await withTimeout(
            listPublicIntegrationStatuses(session.uid),
            2_500,
            'assistant_cached_connections'
          ).catch(() => {
            throw new Error(
              'Checking your Google connections timed out. Please check your connection and try again.'
            );
          });
        }

        if (body.mode === 'approve') {
          const revalidatedSteps = applyIntelligentAssistantDefaults(
            sanitizeAssistantSteps(body.steps, { preserveStepNumbers: true }),
            body.originalPrompt
          );
          const allowedApproved = body.approvedStepNumbers.filter((num) =>
            revalidatedSteps.some((s) => s.stepNumber === num)
          );
          if (revalidatedSteps.length === 0 || allowedApproved.length === 0) {
            emit({
              type: 'error',
              message: 'No valid approved backend actions were found to execute.',
            });
            return;
          }

          // Execute explicitly approved steps plus any preceding non-sensitive
          // read-only steps so extracted data flows into the approved action.
          const stepsToRun = revalidatedSteps.filter(
            (s) =>
              allowedApproved.includes(s.stepNumber) ||
              (s.accessMode === 'read' && !s.requiresApproval)
          );

          emit({
            type: 'status',
            message: 'Executing approved actions via FlowPilot engine...',
          });

          const conversationId =
            body.conversationId || `conv_${crypto.randomUUID().slice(0, 12)}`;
          emit({
            type: 'conversation',
            conversationId,
            title: deriveConversationTitle(body.originalPrompt),
          });

          const execution = await executeAssistantPlan({
            uid: session.uid,
            turnId: body.turnId,
            originalPrompt: body.originalPrompt,
            steps: stepsToRun,
            connections,
            timeZone,
            senderDisplayName: session.displayName || undefined,
            approvedStepNumbers: allowedApproved,
            callbacks: {
              onStep: (step) => emit({ type: 'step', step }),
              onStage: (stage) => emit({ type: 'stage', stage }),
            },
          });

          if (execution.results.length > 0) {
            emit({ type: 'results', results: execution.results });
          }
          if (execution.approvals.length > 0) {
            emit({ type: 'approval', approvals: execution.approvals });
          }
          emit({ type: 'breakdown', breakdown: execution.breakdown });
          emit({
            type: 'verification',
            requirements: execution.requirements,
            outcome: execution.outcome,
          });

          const { record: execRecord, deduplicatedFromExisting } =
            await recordAssistantExecution({
              uid: session.uid,
              conversationId,
              turnId: body.turnId,
              requestedPrompt: body.originalPrompt,
              status: execution.status,
              summary: execution.summary,
              stages: execution.stages,
              breakdown: execution.breakdown,
              requirements: execution.requirements,
              outcome: execution.outcome,
            });

          await upsertAssistantConversationTurn({
            uid: session.uid,
            conversationId,
            turnId: body.turnId,
            userText: body.originalPrompt,
            assistantMessage: {
              id: `asst_${body.turnId}`,
              role: 'assistant',
              text: execution.summary,
              createdAtMs: Date.now(),
              conversationId,
              turnId: body.turnId,
              executionId: execRecord.id,
              status: execution.status,
              steps: execution.steps,
              stages: execution.stages,
              breakdown: execution.breakdown,
              results: execution.results,
              approvals: execution.approvals,
              requirements: execution.requirements,
              outcome: execution.outcome,
              originalPrompt: body.originalPrompt,
              deduplicatedFromExisting,
              occurrenceCount: execRecord.occurrenceCount,
            },
          });

          emit({
            type: 'done',
            status: execution.status,
            summary: execution.summary,
            executionId: execRecord.id,
            conversationId,
            deduplicatedFromExisting,
            occurrenceCount: execRecord.occurrenceCount,
          });
          return;
        }

        // mode === 'chat'
        const turnId = body.turnId || `t_${crypto.randomUUID().slice(0, 12)}`;
        const conversationId =
          body.conversationId || `conv_${crypto.randomUUID().slice(0, 12)}`;
        emit({
          type: 'conversation',
          conversationId,
          title: deriveConversationTitle(body.message),
        });
        emit({ type: 'status', message: 'Understanding your request with Gemini...' });

        const plan = await planAssistantRequest({
          message: body.message,
          history: body.history ?? [],
          connections,
          timeZone,
        });

        const runnableSteps = plan.sheetsEnhancement?.enabled
          ? plan.steps.filter((s) => s.serviceId !== 'sheets')
          : plan.steps;

        emit({
          type: 'plan',
          turnId,
          text: plan.assistantReply,
          requiredServices: plan.requiredServices,
          missingServices: plan.missingServices,
          clarificationQuestions: plan.clarificationQuestions,
          plannedSteps: runnableSteps,
          steps: runnableSteps.map((s) => ({
            stepNumber: s.stepNumber,
            actionType: s.actionType,
            serviceId: s.serviceId,
            label: s.label,
            accessMode: s.accessMode,
            status: 'pending',
          })),
          ...(plan.sheetsEnhancement
            ? { sheetsEnhancement: plan.sheetsEnhancement }
            : {}),
        });

        if (plan.intent !== 'execute' || (runnableSteps.length === 0 && !plan.sheetsEnhancement?.enabled)) {
          const nonExecStatus = plan.missingServices.length > 0 ? 'blocked' : 'completed';
          await upsertAssistantConversationTurn({
            uid: session.uid,
            conversationId,
            turnId,
            userText: body.message,
            assistantMessage: {
              id: `asst_${turnId}`,
              role: 'assistant',
              text: plan.assistantReply,
              createdAtMs: Date.now(),
              conversationId,
              turnId,
              status: nonExecStatus,
              requiredServices: plan.requiredServices,
              missingServices: plan.missingServices,
              clarificationQuestions: plan.clarificationQuestions,
              originalPrompt: body.message,
            },
          });
          emit({
            type: 'done',
            status: nonExecStatus,
            summary: plan.assistantReply,
            conversationId,
          });
          return;
        }

        const execution = await executeAssistantPlan({
          uid: session.uid,
          turnId,
          originalPrompt: body.message,
          steps: runnableSteps,
          connections,
          timeZone,
          senderDisplayName: session.displayName || undefined,
          requirements: plan.requirements,
          sheetsEnhancement: plan.sheetsEnhancement,
          callbacks: {
            onStep: (step) => emit({ type: 'step', step }),
            onStage: (stage) => emit({ type: 'stage', stage }),
          },
        });

        if (execution.results.length > 0) {
          emit({ type: 'results', results: execution.results });
        }
        if (execution.approvals.length > 0) {
          emit({ type: 'approval', approvals: execution.approvals });
        }
        emit({ type: 'breakdown', breakdown: execution.breakdown });
        emit({
          type: 'verification',
          requirements: execution.requirements,
          outcome: execution.outcome,
        });

        const { record: execRecord, deduplicatedFromExisting } =
          await recordAssistantExecution({
            uid: session.uid,
            conversationId,
            turnId,
            requestedPrompt: body.message,
            status: execution.status,
            summary: execution.summary,
            stages: execution.stages,
            breakdown: execution.breakdown,
            requirements: execution.requirements,
            outcome: execution.outcome,
          });

        await upsertAssistantConversationTurn({
          uid: session.uid,
          conversationId,
          turnId,
          userText: body.message,
          assistantMessage: {
            id: `asst_${turnId}`,
            role: 'assistant',
            text: execution.summary,
            createdAtMs: Date.now(),
            conversationId,
            turnId,
            executionId: execRecord.id,
            status: execution.status,
            requiredServices: plan.requiredServices,
            missingServices: plan.missingServices,
            clarificationQuestions: plan.clarificationQuestions,
            steps: execution.steps,
            stages: execution.stages,
            breakdown: execution.breakdown,
            results: execution.results,
            approvals: execution.approvals,
            requirements: execution.requirements,
            outcome: execution.outcome,
            originalPrompt: body.message,
            deduplicatedFromExisting,
            occurrenceCount: execRecord.occurrenceCount,
          },
        });

        emit({
          type: 'done',
          status: execution.status,
          summary: execution.summary,
          executionId: execRecord.id,
          conversationId,
          deduplicatedFromExisting,
          occurrenceCount: execRecord.occurrenceCount,
        });
      } catch (err) {
        const message = sanitizeErrorMessage(
          err,
          'Could not complete your request right now. Please try again.'
        );
        void reportServerError({
          source: 'server',
          scope: 'ai_assistant_chat',
          message,
        });
        emit({ type: 'error', message });
      } finally {
        try {
          controller.close();
        } catch {
          // Stream already closed
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...STANDARD_SECURITY_HEADERS,
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...rateLimitHeaders,
    },
  });
}
