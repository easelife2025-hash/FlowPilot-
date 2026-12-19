import { NextRequest } from 'next/server';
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
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  jsonSecure,
  requireApiSession,
  SAFE_RESOURCE_ID_REGEX,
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

const SyncScheduleBodySchema = z
  .object({
    workflowId: z.string().trim().regex(SAFE_RESOURCE_ID_REGEX),
    config: ScheduleConfigPayloadSchema.optional(),
    activate: z.boolean().optional(),
  })
  .strict();

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  let schedulerStatus: Awaited<
    ReturnType<typeof getSchedulerInfrastructureStatus>
  > | undefined;
  try {
    const diagnostics = await checkBackendEngineHealth();
    schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);
    const firestoreSvc = diagnostics.services.find(
      (s) => s.id === 'firestore_admin'
    );

    if (!firestoreSvc || firestoreSvc.status !== 'configured') {
      return jsonSecure(
        {
          configured: false,
          schedules: [],
          schedulerStatus,
        },
        { status: 200, extraHeaders: auth.rateLimitHeaders }
      );
    }

    const schedules = await listUserSchedules(session.uid);
    return jsonSecure(
      {
        configured: true,
        schedules,
        schedulerStatus,
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    if (err instanceof ScheduleServiceError) {
      return jsonSecure(
        {
          configured: err.status !== 503,
          error: sanitizeErrorMessage(err, 'Could not load persistent schedules.'),
          code: err.code,
          schedules: [],
          schedulerStatus,
        },
        {
          status: err.status === 503 ? 200 : err.status,
          extraHeaders: auth.rateLimitHeaders,
        }
      );
    }
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not load persistent schedules.'),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}

export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonSecure({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = SyncScheduleBodySchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return jsonSecure(
      {
        error: issue
          ? `Invalid schedule payload (${issue.path.join('.')}: ${issue.message})`
          : 'Invalid schedule payload.',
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

    const result = await syncWorkflowScheduleToFirestore({
      uid: session.uid,
      workflowId: parsed.data.workflowId,
      overrideConfig: parsed.data.config as
        | Partial<ExecutionScheduleConfig>
        | undefined,
      activate: parsed.data.activate,
    });

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'schedule',
      action: 'schedule_synced',
      outcome: 'allowed',
      resourceType: 'workflow_schedule',
      resourceId: parsed.data.workflowId,
      summary: `Synchronized schedule for workflow (${result.workflowStatus}).`,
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
          error: sanitizeErrorMessage(err, 'Could not save persistent schedule.'),
          code: err.code,
          schedulerStatus,
        },
        { status: err.status, extraHeaders: auth.rateLimitHeaders }
      );
    }
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not save persistent schedule.'),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
