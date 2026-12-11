import { NextRequest, NextResponse } from 'next/server';
import { getServerSession, verifySameOriginRequest } from '@/lib/server/session';
import { listPublicIntegrationStatuses } from '@/lib/server/oauth-vault';
import {
  GeminiPlannerError,
  planAutomationWithGemini,
} from '@/lib/server/automation-planner';
import type { PlanAutomationRequestMessage } from '@/lib/automations/planner-types';

const MAX_MESSAGES = 16;
const MAX_MESSAGE_LENGTH = 2000;

export const maxDuration = 35;

export async function POST(req: NextRequest) {
  if (!verifySameOriginRequest(req)) {
    return NextResponse.json(
      { error: 'Invalid request origin.' },
      { status: 403 }
    );
  }

  const session = await getServerSession();
  if (!session) {
    return NextResponse.json(
      { error: 'Authentication required. Please sign in again.' },
      { status: 401 }
    );
  }

  let body: { messages?: unknown };
  try {
    body = (await req.json()) as { messages?: unknown };
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON request body.' },
      { status: 400 }
    );
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return NextResponse.json(
      { error: 'Enter an automation instruction before sending.' },
      { status: 400 }
    );
  }

  const sanitizedMessages: PlanAutomationRequestMessage[] = [];
  for (const entry of body.messages.slice(-MAX_MESSAGES)) {
    if (!entry || typeof entry !== 'object') continue;
    const role = (entry as { role?: unknown }).role;
    const text = (entry as { text?: unknown }).text;
    if (
      (role !== 'user' && role !== 'assistant') ||
      typeof text !== 'string'
    ) {
      continue;
    }
    const cleanText = text.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!cleanText) continue;
    sanitizedMessages.push({ role, text: cleanText });
  }

  if (
    sanitizedMessages.length === 0 ||
    sanitizedMessages[sanitizedMessages.length - 1].role !== 'user'
  ) {
    return NextResponse.json(
      { error: 'Please enter a valid instruction message.' },
      { status: 400 }
    );
  }

  try {
    const integrationStatuses = await listPublicIntegrationStatuses(session.uid);

    const plan = await planAutomationWithGemini({
      messages: sanitizedMessages,
      integrationStatuses,
    });

    return NextResponse.json(plan);
  } catch (error) {
    if (error instanceof GeminiPlannerError) {
      const retryable =
        error.status === 429 ||
        error.status === 502 ||
        error.status === 503 ||
        error.status === 504;

      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          retryable,
          issues: error.issues,
        },
        { status: error.status }
      );
    }

    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'ERROR',
        event: 'PLANNER_ROUTE_UNHANDLED_ERROR',
        error: error instanceof Error ? error.message : String(error),
      })
    );

    return NextResponse.json(
      {
        error:
          'Our AI planner is experiencing heavy traffic right now. Please try again in a few seconds.',
        code: 'SERVICE_UNAVAILABLE',
        retryable: true,
      },
      { status: 503 }
    );
  }
}
