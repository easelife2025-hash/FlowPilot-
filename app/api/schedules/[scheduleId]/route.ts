import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { SCHEDULE_MODES } from '@/lib/automations/workflow-catalogue';
import type { ExecutionScheduleConfig } from '@/lib/engine/schedule-types';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import {
  ScheduleServiceError,
  getSchedulerInfrastructureStatus,
  mutateUserSchedule,
} from '@/lib/server/engine/scheduler';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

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

const MutateScheduleSchema = z
  .object({
    action: z.enum(['pause', 'resume', 'cancel', 'edit']),
    config: ScheduleConfigPayloadSchema.optional(),
  })
  .strict();

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ scheduleId: string }> }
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

  const { scheduleId } = await context.params;
  if (!scheduleId || !SAFE_ID_REGEX.test(scheduleId)) {
    return NextResponse.json(
      { error: 'Invalid schedule identifier.' },
      { status: 400 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = MutateScheduleSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return NextResponse.json(
      {
        error: issue
          ? `Invalid schedule update (${issue.path.join('.')}: ${issue.message})`
          : 'Invalid schedule update.',
      },
      { status: 400 }
    );
  }

  const diagnostics = await checkBackendEngineHealth();
  const schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);

  try {
    const result = await mutateUserSchedule({
      uid: session.uid,
      scheduleId,
      action: parsed.data.action,
      config: parsed.data.config as
        | Partial<ExecutionScheduleConfig>
        | undefined,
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
          err instanceof Error ? err.message : 'Could not update schedule.',
      },
      { status: 500 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ scheduleId: string }> }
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

  const { scheduleId } = await context.params;
  if (!scheduleId || !SAFE_ID_REGEX.test(scheduleId)) {
    return NextResponse.json(
      { error: 'Invalid schedule identifier.' },
      { status: 400 }
    );
  }

  const diagnostics = await checkBackendEngineHealth();
  const schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);

  try {
    const result = await mutateUserSchedule({
      uid: session.uid,
      scheduleId,
      action: 'cancel',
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
          err instanceof Error ? err.message : 'Could not cancel schedule.',
      },
      { status: 500 }
    );
  }
}
