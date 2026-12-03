import { NextRequest, NextResponse } from 'next/server';
import { getServerSession, verifySameOriginRequest } from '@/lib/server/session';
import { listPublicIntegrationStatuses } from '@/lib/server/oauth-vault';
import { GOOGLE_SERVICE_IDS } from '@/lib/integrations/google/catalog';
import {
  GeminiPlannerError,
  planAutomationWithGemini,
} from '@/lib/server/automation-planner';
import type { PlanAutomationRequestMessage } from '@/lib/automations/planner-types';

const MAX_MESSAGES = 16;
const MAX_MESSAGE_LENGTH = 2000;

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
    const statuses = await listPublicIntegrationStatuses(session.uid);
    const connectedServices = GOOGLE_SERVICE_IDS.filter(
      (id) => statuses[id]?.status === 'connected'
    );

    const plan = await planAutomationWithGemini({
      messages: sanitizedMessages,
      connectedServices,
    });

    return NextResponse.json(plan);
  } catch (error) {
    if (error instanceof GeminiPlannerError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }

    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : 'Unexpected error while planning automation.',
      },
      { status: 500 }
    );
  }
}
