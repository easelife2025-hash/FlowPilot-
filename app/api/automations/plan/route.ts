import { NextRequest } from 'next/server';
import { z } from 'zod';
import { listPublicIntegrationStatuses } from '@/lib/server/oauth-vault';
import {
  GeminiPlannerError,
  planAutomationWithGemini,
} from '@/lib/server/automation-planner';
import type { PlanAutomationRequestMessage } from '@/lib/automations/planner-types';
import { safeLogError, sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

const MAX_MESSAGES = 16;
const MAX_MESSAGE_LENGTH = 2000;

export const maxDuration = 35;

const PlanBodySchema = z
  .object({
    messages: z
      .array(
        z.object({
          role: z.enum(['user', 'assistant']),
          text: z.string(),
        })
      )
      .min(1)
      .max(32),
  })
  .strict();

export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'ai_plan' });
  if (!auth.ok) return auth.response;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON request body.' },
      { status: 400 }
    );
  }

  const parsed = PlanBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Enter an automation instruction before sending.' },
      { status: 400 }
    );
  }

  const sanitizedMessages: PlanAutomationRequestMessage[] = [];
  for (const entry of parsed.data.messages.slice(-MAX_MESSAGES)) {
    const cleanText = entry.text.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!cleanText) continue;
    sanitizedMessages.push({ role: entry.role, text: cleanText });
  }

  if (
    sanitizedMessages.length === 0 ||
    sanitizedMessages[sanitizedMessages.length - 1].role !== 'user'
  ) {
    return jsonSecure(
      { error: 'Please enter a valid instruction message.' },
      { status: 400 }
    );
  }

  try {
    const integrationStatuses = await listPublicIntegrationStatuses(
      auth.session.uid
    );

    const plan = await planAutomationWithGemini({
      messages: sanitizedMessages,
      integrationStatuses,
    });

    return jsonSecure(plan, {
      status: 200,
      extraHeaders: auth.rateLimitHeaders,
    });
  } catch (error) {
    if (error instanceof GeminiPlannerError) {
      const retryable =
        error.status === 429 ||
        error.status === 502 ||
        error.status === 503 ||
        error.status === 504;

      return jsonSecure(
        {
          error: sanitizeErrorMessage(error, 'Planner request failed.'),
          code: error.code,
          retryable,
          issues: error.issues,
        },
        { status: error.status, extraHeaders: auth.rateLimitHeaders }
      );
    }

    safeLogError('planner', 'PLANNER_ROUTE_UNHANDLED_ERROR', error);

    return jsonSecure(
      {
        error:
          'Our AI planner is experiencing heavy traffic right now. Please try again in a few seconds.',
        code: 'SERVICE_UNAVAILABLE',
        retryable: true,
      },
      { status: 503, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
