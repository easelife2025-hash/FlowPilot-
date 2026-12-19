import { NextRequest } from 'next/server';
import { z } from 'zod';
import { SCHEDULE_MODES } from '@/lib/automations/workflow-catalogue';
import type { ExecutionScheduleConfig } from '@/lib/engine/schedule-types';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import {
  ScheduleServiceError,
  getSchedulerInfrastructureStatus,
  mutateUserSchedule,
} from '@/lib/server/engine/scheduler';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  isValidResourceId,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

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
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  const { scheduleId } = await context.params;
  if (!isValidResourceId(scheduleId)) {
    return jsonSecure(
      { error: 'Invalid schedule identifier.' },
      { status: 400 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonSecure({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = MutateScheduleSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return jsonSecure(
      {
        error: issue
          ? `Invalid schedule update (${issue.path.join('.')}: ${issue.message})`
          : 'Invalid schedule update.',
      },
      { status: 400 }
    );
  }

  let schedulerStatus: Awaited<
    ReturnType<typeof getSchedulerInfrastructureStatus>
  > | undefined;
  try {
    const diagnostics = await checkBackendEngineHealth();
    schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);

    const result = await mutateUserSchedule({
      uid: session.uid,
      scheduleId,
      action: parsed.data.action,
      config: parsed.data.config as
        | Partial<ExecutionScheduleConfig>
        | undefined,
    });

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'schedule',
      action: `schedule_${parsed.data.action}`,
      outcome: 'allowed',
      resourceType: 'workflow_schedule',
      resourceId: scheduleId,
      summary: `Applied schedule action "${parsed.data.action}".`,
    });

    return jsonSecure(
      {
        schedule: result.schedule,
        workflowStatus: result.workflowStatus,
        schedulerStatus,
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    if (err instanceof ScheduleServiceError) {
      return jsonSecure(
        {
          error: sanitizeErrorMessage(err, 'Could not update schedule.'),
          code: err.code,
          schedulerStatus,
        },
        { status: err.status, extraHeaders: auth.rateLimitHeaders }
      );
    }
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not update schedule.'),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ scheduleId: string }> }
) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  const { scheduleId } = await context.params;
  if (!isValidResourceId(scheduleId)) {
    return jsonSecure(
      { error: 'Invalid schedule identifier.' },
      { status: 400 }
    );
  }

  let schedulerStatus: Awaited<
    ReturnType<typeof getSchedulerInfrastructureStatus>
  > | undefined;
  try {
    const diagnostics = await checkBackendEngineHealth();
    schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);

    const result = await mutateUserSchedule({
      uid: session.uid,
      scheduleId,
      action: 'cancel',
    });

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'schedule',
      action: 'schedule_cancel',
      outcome: 'allowed',
      resourceType: 'workflow_schedule',
      resourceId: scheduleId,
      summary: 'Cancelled workflow schedule.',
    });

    return jsonSecure(
      {
        schedule: result.schedule,
        workflowStatus: result.workflowStatus,
        schedulerStatus,
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    if (err instanceof ScheduleServiceError) {
      return jsonSecure(
        {
          error: sanitizeErrorMessage(err, 'Could not cancel schedule.'),
          code: err.code,
          schedulerStatus,
        },
        { status: err.status, extraHeaders: auth.rateLimitHeaders }
      );
    }
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not cancel schedule.'),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
