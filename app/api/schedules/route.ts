import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { SCHEDULE_MODES } from '@/lib/automations/workflow-catalogue';
import type { ExecutionScheduleConfig } from '@/lib/engine/schedule-types';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import {
  ScheduleServiceError,
  getSchedulerInfrastructureStatus,
  listUserSchedules,
  syncWorkflowScheduleToFirestore,
} from '@/lib/server/engine/scheduler';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

const ScheduleConfigPayloadSchema = z
  .object({
    mode: z.enum(SCHEDULE_MODES),
    timezone: z.string().trim().min(1).max(80),
    timeOfDay: z.string().trim().max(16).optional(),
    runAtIso: z.string().trim().max(64).optional(),
    minuteOfHour: z.number().int().min(0).max(59).optional(),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).optional(),
    dayOfMonth: z.number().int().min(1).max(31).optional(),
    customKind: z.enum(['interval', 'days_of_week', 'cron']).optional(),
    intervalValue: z.number().int().min(1).max(365).optional(),
    intervalUnit: z.enum(['minutes', 'hours', 'days']).optional(),
    cronExpression: z.string().trim().max(64).optional(),
  })
  .strict();

const SyncScheduleBodySchema = z
  .object({
    workflowId: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    config: ScheduleConfigPayloadSchema.optional(),
    activate: z.boolean().optional(),
  })
  .strict();

export async function GET(req: NextRequest) {
  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const diagnostics = await checkBackendEngineHealth();
  const schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);
  const firestoreSvc = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );

  if (!firestoreSvc || firestoreSvc.status !== 'configured') {
    return NextResponse.json(
      {
        configured: false,
        schedules: [],
        schedulerStatus,
      },
      { status: 200 }
    );
  }

  try {
    const schedules = await listUserSchedules(session.uid);
    return NextResponse.json(
      {
        configured: true,
        schedules,
        schedulerStatus,
      },
      { status: 200 }
    );
  } catch (err) {
    if (err instanceof ScheduleServiceError) {
      return NextResponse.json(
        {
          configured: err.status !== 503,
          error: err.message,
          code: err.code,
          schedules: [],
          schedulerStatus,
        },
        { status: err.status === 503 ? 200 : err.status }
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Could not load persistent schedules.',
      },
      { status: 500 }
    );
  }
}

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

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = SyncScheduleBodySchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return NextResponse.json(
      {
        error: issue
          ? `Invalid schedule payload (${issue.path.join('.')}: ${issue.message})`
          : 'Invalid schedule payload.',
      },
      { status: 400 }
    );
  }

  const diagnostics = await checkBackendEngineHealth();
  const schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);

  try {
    const result = await syncWorkflowScheduleToFirestore({
      uid: session.uid,
      workflowId: parsed.data.workflowId,
      overrideConfig: parsed.data.config as
        | Partial<ExecutionScheduleConfig>
        | undefined,
      activate: parsed.data.activate,
    });

    return NextResponse.json(
      {
        schedule: result.schedule,
        workflowStatus: result.workflowStatus,
        schedulerStatus,
      },
      { status: 200 }
    );
  } catch (err) {
    if (err instanceof ScheduleServiceError) {
      return NextResponse.json(
        { error: err.message, code: err.code, schedulerStatus },
        { status: err.status }
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Could not save persistent schedule.',
      },
      { status: 500 }
    );
  }
}
