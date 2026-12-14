import fs from 'node:fs';
import path from 'node:path';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { isValidGoogleServiceId, type GoogleServiceId } from '@/lib/integrations/google/catalog';
import { buildStructuredSpecFromWorkflowData } from '@/lib/automations/workflow-review';
import type {
  SafeConfigMap,
  StructuredWorkflowSpec,
} from '@/lib/automations/planner-types';
import {
  buildExecutionScheduleSpecFromConfig,
  computeNextRunAtMs,
  computeScheduledSlotKey,
  extractScheduleConfigFromSpec,
  normalizeScheduleConfig,
  validateScheduleConfig,
} from '@/lib/engine/schedule-calculator';
import type {
  ExecutionScheduleConfig,
  ScheduleLifecycleStatus,
  SchedulerInfrastructureStatus,
  WorkflowScheduleRecord,
} from '@/lib/engine/schedule-types';
import type { BackendEngineDiagnostics } from '@/lib/engine/types';
import {
  buildFirestoreQuotaRemediation,
  checkBackendEngineHealth,
  getAdminFirestore,
  isAdminFirestoreCredentialError,
  isAdminFirestorePermissionError,
  isAdminFirestoreQuotaError,
  markAdminFirestoreQuotaExceeded,
} from '@/lib/server/firebase-admin';

const SCHEDULER_RUNTIME_COLLECTION = 'systemRuntime';
const SCHEDULER_RUNTIME_DOC = 'schedulerState';

export class ScheduleServiceError extends Error {
  status: number;
  code: string;

  constructor(message: string, status = 400, code = 'SCHEDULE_ERROR') {
    super(message);
    this.name = 'ScheduleServiceError';
    this.status = status;
    this.code = code;
  }
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v !== undefined) {
          out[k] = stripUndefinedDeep(v);
        }
      }
      return out as T;
    }
  }
  return value;
}

function tsToMs(value: unknown): number | undefined {
  if (value instanceof Timestamp) return value.toMillis();
  if (
    value &&
    typeof value === 'object' &&
    'toMillis' in value &&
    typeof (value as { toMillis?: unknown }).toMillis === 'function'
  ) {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

function readVercelCronSchedule(): string | null {
  try {
    const vercelPath = path.join(process.cwd(), 'vercel.json');
    if (!fs.existsSync(vercelPath)) return null;
    const raw = fs.readFileSync(vercelPath, 'utf8');
    const parsed = JSON.parse(raw) as {
      crons?: { path?: string; schedule?: string }[];
    };
    const match = (parsed.crons ?? []).find(
      (c) => c.path === '/api/engine/triggers' && typeof c.schedule === 'string'
    );
    return match?.schedule ?? null;
  } catch {
    return null;
  }
}

async function getSchedulerDb(): Promise<Firestore> {
  try {
    return getAdminFirestore();
  } catch (err) {
    throw new ScheduleServiceError(
      err instanceof Error
        ? err.message
        : 'Persistent scheduler database is not configured.',
      503,
      'BACKEND_UNCONFIGURED'
    );
  }
}

async function rethrowFirestoreError(err: unknown): Promise<never> {
  if (err instanceof ScheduleServiceError) throw err;
  if (isAdminFirestoreQuotaError(err)) {
    markAdminFirestoreQuotaExceeded();
    throw new ScheduleServiceError(
      `Firestore daily quota exceeded. ${buildFirestoreQuotaRemediation()}`,
      429,
      'FIRESTORE_QUOTA_EXCEEDED'
    );
  }
  if (
    isAdminFirestorePermissionError(err) ||
    isAdminFirestoreCredentialError(err)
  ) {
    throw new ScheduleServiceError(
      'Server-side Firestore access is not configured or lacks IAM permissions.',
      503,
      isAdminFirestorePermissionError(err)
        ? 'FIRESTORE_PERMISSION_DENIED'
        : 'FIRESTORE_UNCONFIGURED'
    );
  }
  throw err;
}

export async function recordSchedulerWorkerHeartbeat(params: {
  mode: 'worker' | 'user';
  scannedCount: number;
  enqueuedCount: number;
  processedCount: number;
}): Promise<void> {
  try {
    const db = getAdminFirestore();
    const nowMs = Date.now();
    await db
      .collection(SCHEDULER_RUNTIME_COLLECTION)
      .doc(SCHEDULER_RUNTIME_DOC)
      .set(
        stripUndefinedDeep({
          lastWorkerHeartbeatMs: nowMs,
          lastHeartbeatMode: params.mode,
          lastScannedCount: params.scannedCount,
          lastEnqueuedCount: params.enqueuedCount,
          lastProcessedCount: params.processedCount,
          updatedAtMs: nowMs,
        }),
        { merge: true }
      );
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
    }
    // Non-fatal: heartbeat failure never blocks execution
  }
}

export async function getSchedulerInfrastructureStatus(
  existingDiagnostics?: BackendEngineDiagnostics
): Promise<SchedulerInfrastructureStatus> {
  const diagnostics = existingDiagnostics ?? (await checkBackendEngineHealth());
  const firestoreSvc = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );
  const firestoreOk = firestoreSvc?.status === 'configured';
  const missingServices = diagnostics.services.filter(
    (s) => s.status !== 'configured'
  );
  const missingRequirements = missingServices.map((s) => s.summary);

  const configuredCronSchedule = readVercelCronSchedule();
  const cronConfigured = Boolean(configuredCronSchedule);

  let lastWorkerHeartbeatMs: number | undefined;
  let lastHeartbeatMode: 'worker' | 'user' | undefined;

  if (firestoreOk) {
    try {
      const db = getAdminFirestore();
      const snap = await db
        .collection(SCHEDULER_RUNTIME_COLLECTION)
        .doc(SCHEDULER_RUNTIME_DOC)
        .get();
      if (snap.exists) {
        const data = snap.data() as {
          lastWorkerHeartbeatMs?: unknown;
          lastHeartbeatMode?: unknown;
        };
        if (
          typeof data.lastWorkerHeartbeatMs === 'number' &&
          Number.isFinite(data.lastWorkerHeartbeatMs)
        ) {
          lastWorkerHeartbeatMs = data.lastWorkerHeartbeatMs;
        }
        if (
          data.lastHeartbeatMode === 'worker' ||
          data.lastHeartbeatMode === 'user'
        ) {
          lastHeartbeatMode = data.lastHeartbeatMode;
        }
      }
    } catch {
      // Ignore heartbeat read errors when reporting availability
    }
  }

  const nowMs = Date.now();
  const recentWorkerBeat =
    typeof lastWorkerHeartbeatMs === 'number' &&
    lastHeartbeatMode === 'worker' &&
    nowMs - lastWorkerHeartbeatMs < 35 * 60 * 1000;

  if (!diagnostics.autonomousWorkerReady) {
    const remediationParts = missingServices
      .map((s) => s.remediation)
      .filter((r): r is string => Boolean(r));
    if (!cronConfigured) {
      remediationParts.push(
        'Configure Cloud Scheduler or Cron to call GET/POST /api/engine/triggers with Authorization: Bearer <FLOWPILOT_WORKER_SECRET>.'
      );
    }

    return {
      enabled: false,
      state: !firestoreOk ? 'unavailable' : 'not_enabled',
      headline: 'Scheduled execution is not yet enabled',
      detail: !firestoreOk
        ? 'Persistent backend storage is currently unavailable, so server-side schedules cannot execute automatically.'
        : 'Server-side autonomous scheduler credentials are incomplete. Schedules can be saved, but automatic background execution requires all backend worker secrets to be configured.',
      remediation: remediationParts.join(' '),
      missingRequirements,
      cronConfigured,
      workerSchedulerActive: false,
      ...(lastWorkerHeartbeatMs !== undefined ? { lastWorkerHeartbeatMs } : {}),
      ...(lastHeartbeatMode ? { lastHeartbeatMode } : {}),
    };
  }

  const cadenceNote =
    configuredCronSchedule === '0 6 * * *'
      ? ' Built-in vercel.json cron triggers once daily at 06:00 UTC; for hourly, minute-interval, or exact local-time schedules, point Cloud Scheduler or an external cron at POST /api/engine/triggers every 1–5 minutes with Authorization: Bearer <FLOWPILOT_WORKER_SECRET>.'
      : configuredCronSchedule
        ? ` Cron configured (${configuredCronSchedule}).`
        : '';

  return {
    enabled: true,
    state: 'enabled',
    headline: 'Server-side scheduler is enabled',
    detail: recentWorkerBeat
      ? `Persistent job queue and worker scheduler are active (last worker heartbeat ${new Date(lastWorkerHeartbeatMs!).toLocaleString()}).${cadenceNote}`
      : `Server-side scheduler and persistent queue are armed and ready for autonomous worker triggers.${cadenceNote}`,
    missingRequirements: [],
    cronConfigured,
    workerSchedulerActive: recentWorkerBeat,
    ...(lastWorkerHeartbeatMs !== undefined ? { lastWorkerHeartbeatMs } : {}),
    ...(lastHeartbeatMode ? { lastHeartbeatMode } : {}),
  };
}

function buildScheduleRecordFromWorkflowData(params: {
  uid: string;
  workflowId: string;
  rawWorkflow: Record<string, unknown>;
  existingSchedule?: Partial<WorkflowScheduleRecord>;
  overrideConfig?: ExecutionScheduleConfig;
  nowMs?: number;
}): {
  record: WorkflowScheduleRecord;
  spec: StructuredWorkflowSpec;
  scheduleSpec: ReturnType<typeof buildExecutionScheduleSpecFromConfig>;
} {
  const nowMs = params.nowMs ?? Date.now();
  const raw = params.rawWorkflow;
  const workflowName =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : 'Untitled automation';
  const services: GoogleServiceId[] = Array.isArray(raw.services)
    ? Array.from(new Set(raw.services.filter(isValidGoogleServiceId))).slice(
        0,
        4
      )
    : [];
  const workflowStatus =
    raw.status === 'active'
      ? 'active'
      : raw.status === 'paused'
        ? 'paused'
        : 'draft';

  const spec = buildStructuredSpecFromWorkflowData({
    id: params.workflowId,
    name: workflowName,
    instruction: typeof raw.instruction === 'string' ? raw.instruction : '',
    services,
    triggerType:
      typeof raw.triggerType === 'string' ? raw.triggerType : undefined,
    riskLevel:
      raw.riskLevel === 'low' ||
      raw.riskLevel === 'medium' ||
      raw.riskLevel === 'high'
        ? raw.riskLevel
        : undefined,
    scheduleLabel:
      typeof raw.scheduleLabel === 'string' ? raw.scheduleLabel : undefined,
    workflowPlan:
      raw.workflowPlan && typeof raw.workflowPlan === 'object'
        ? (raw.workflowPlan as StructuredWorkflowSpec)
        : undefined,
  });

  const existing = params.existingSchedule;
  const config = params.overrideConfig
    ? normalizeScheduleConfig(
        params.overrideConfig,
        params.overrideConfig.timezone
      )
    : extractScheduleConfigFromSpec(
        spec,
        existing?.config?.timezone || 'UTC'
      );

  const scheduleSpec = buildExecutionScheduleSpecFromConfig(config);
  const lastExecutionAtMs =
    existing?.lastRunAtMs ?? tsToMs(raw.lastExecutionAt);

  let status: ScheduleLifecycleStatus;
  if (
    !params.overrideConfig &&
    existing?.status === 'cancelled' &&
    workflowStatus !== 'active'
  ) {
    status = 'cancelled';
  } else if (
    !params.overrideConfig &&
    existing?.status === 'completed' &&
    config.mode === 'once' &&
    workflowStatus !== 'active'
  ) {
    status = 'completed';
  } else if (workflowStatus === 'active') {
    if (
      !params.overrideConfig &&
      existing?.status === 'completed' &&
      config.mode === 'once'
    ) {
      status = 'completed';
    } else {
      status = 'active';
    }
  } else {
    status = 'paused';
  }

  let nextRunAtMs: number | null = null;
  if (status === 'active' && config.mode !== 'event_driven') {
    const computed = computeNextRunAtMs(config, nowMs);
    if (config.mode === 'once') {
      // Prevent backfilled one-time workflows that already ran after their target time from re-running
      if (
        !params.overrideConfig &&
        !existing &&
        computed !== null &&
        lastExecutionAtMs !== undefined &&
        lastExecutionAtMs >= computed
      ) {
        status = 'completed';
        nextRunAtMs = null;
      } else {
        nextRunAtMs = computed;
      }
    } else {
      nextRunAtMs = computed;
    }
  }

  const createdAtMs =
    existing?.createdAtMs ?? tsToMs(raw.createdAt) ?? nowMs;

  const record: WorkflowScheduleRecord = {
    id: params.workflowId,
    uid: params.uid,
    workflowId: params.workflowId,
    workflowName: workflowName.slice(0, 120),
    services,
    triggerType: spec.triggerType,
    status,
    config,
    intervalLabel: scheduleSpec.intervalLabel,
    frequencySummary: scheduleSpec.frequencySummary,
    nextRunAtMs,
    ...(existing?.lastScheduledSlotKey
      ? { lastScheduledSlotKey: existing.lastScheduledSlotKey }
      : {}),
    ...(existing?.lastTriggeredAtMs
      ? { lastTriggeredAtMs: existing.lastTriggeredAtMs }
      : {}),
    ...(lastExecutionAtMs !== undefined
      ? { lastRunAtMs: lastExecutionAtMs }
      : {}),
    ...(existing?.lastExecutionId
      ? { lastExecutionId: existing.lastExecutionId }
      : typeof raw.lastExecutionId === 'string'
        ? { lastExecutionId: raw.lastExecutionId }
        : {}),
    ...(existing?.lastExecutionStatus
      ? { lastExecutionStatus: existing.lastExecutionStatus }
      : typeof raw.lastExecutionStatus === 'string'
        ? {
            lastExecutionStatus: raw.lastExecutionStatus as WorkflowScheduleRecord['lastExecutionStatus'],
          }
        : {}),
    ...(existing?.lastExecutionSummary
      ? { lastExecutionSummary: existing.lastExecutionSummary }
      : typeof raw.lastExecutionSummary === 'string'
        ? { lastExecutionSummary: raw.lastExecutionSummary }
        : {}),
    runCount: typeof existing?.runCount === 'number' ? existing.runCount : 0,
    createdAtMs,
    updatedAtMs: nowMs,
  };

  return { record, spec, scheduleSpec };
}

function buildUpdatedWorkflowPlan(
  spec: StructuredWorkflowSpec,
  scheduleSpec: ReturnType<typeof buildExecutionScheduleSpecFromConfig>
): StructuredWorkflowSpec {
  const nextTriggerConfig: SafeConfigMap = {
    ...(spec.triggerConfig ?? {}),
    timeZone: scheduleSpec.timezone ?? 'UTC',
    timezoneHint: scheduleSpec.timezone ?? 'UTC',
  };
  if (scheduleSpec.mode !== 'event_driven') {
    nextTriggerConfig.scheduleMode = scheduleSpec.mode;
  }
  if (scheduleSpec.timeOfDay) {
    nextTriggerConfig.timeOfDay = scheduleSpec.timeOfDay;
  }
  if (scheduleSpec.runAtIso) {
    nextTriggerConfig.runAtIso = scheduleSpec.runAtIso;
  }
  if (typeof scheduleSpec.minuteOfHour === 'number') {
    nextTriggerConfig.minuteOfHour = scheduleSpec.minuteOfHour;
  }
  if (scheduleSpec.daysOfWeek) {
    nextTriggerConfig.daysOfWeek = scheduleSpec.daysOfWeek.map(String);
  }
  if (typeof scheduleSpec.dayOfMonth === 'number') {
    nextTriggerConfig.dayOfMonth = scheduleSpec.dayOfMonth;
  }
  if (typeof scheduleSpec.intervalValue === 'number') {
    nextTriggerConfig.intervalValue = scheduleSpec.intervalValue;
  }
  if (scheduleSpec.intervalUnit) {
    nextTriggerConfig.intervalUnit = scheduleSpec.intervalUnit;
  }
  if (scheduleSpec.cronExpression) {
    nextTriggerConfig.cronExpression = scheduleSpec.cronExpression;
  }

  return stripUndefinedDeep({
    ...spec,
    triggerConfig: nextTriggerConfig,
    executionSchedule: scheduleSpec,
  });
}

export async function syncWorkflowScheduleToFirestore(params: {
  uid: string;
  workflowId: string;
  overrideConfig?: Partial<ExecutionScheduleConfig>;
  activate?: boolean;
  nowMs?: number;
}): Promise<{
  schedule: WorkflowScheduleRecord;
  workflowStatus: 'draft' | 'active' | 'paused';
}> {
  if (!params.uid || !/^[a-zA-Z0-9_-]{1,128}$/.test(params.workflowId)) {
    throw new ScheduleServiceError('Invalid workflow identifier.', 400);
  }

  const db = await getSchedulerDb();
  const nowMs = params.nowMs ?? Date.now();
  const userRef = db.collection('users').doc(params.uid);
  const workflowRef = userRef.collection('workflows').doc(params.workflowId);
  const scheduleRef = userRef.collection('schedules').doc(params.workflowId);

  try {
    const [wfSnap, schedSnap] = await Promise.all([
      workflowRef.get(),
      scheduleRef.get(),
    ]);

    if (!wfSnap.exists) {
      throw new ScheduleServiceError('Workflow not found.', 404, 'NOT_FOUND');
    }

    const rawWorkflow = wfSnap.data() as Record<string, unknown>;
    if (rawWorkflow.uid !== params.uid) {
      throw new ScheduleServiceError('Permission denied.', 403, 'FORBIDDEN');
    }

    const existingSchedule = schedSnap.exists
      ? (schedSnap.data() as Partial<WorkflowScheduleRecord>)
      : undefined;

    let validatedConfig: ExecutionScheduleConfig | undefined;
    if (params.overrideConfig) {
      const check = validateScheduleConfig(params.overrideConfig, {
        allowPastOnceMs: params.activate !== true && rawWorkflow.status !== 'active',
        nowMs,
      });
      if (!check.ok) {
        throw new ScheduleServiceError(check.error, 400, 'INVALID_SCHEDULE');
      }
      validatedConfig = check.config;
    }

    const nextWorkflowStatus: 'draft' | 'active' | 'paused' =
      params.activate === true
        ? 'active'
        : params.activate === false
          ? rawWorkflow.status === 'draft'
            ? 'draft'
            : 'paused'
          : rawWorkflow.status === 'active'
            ? 'active'
            : rawWorkflow.status === 'paused'
              ? 'paused'
              : 'draft';

    const effectiveRaw = {
      ...rawWorkflow,
      status: nextWorkflowStatus,
    };

    const { record, spec, scheduleSpec } = buildScheduleRecordFromWorkflowData({
      uid: params.uid,
      workflowId: params.workflowId,
      rawWorkflow: effectiveRaw,
      existingSchedule,
      overrideConfig: validatedConfig,
      nowMs,
    });

    if (
      nextWorkflowStatus === 'active' &&
      record.config.mode !== 'event_driven'
    ) {
      const activeCheck = validateScheduleConfig(record.config, {
        allowPastOnceMs: false,
        nowMs,
      });
      if (!activeCheck.ok) {
        throw new ScheduleServiceError(activeCheck.error, 400, 'INVALID_SCHEDULE');
      }
    }

    const updatedPlan = buildUpdatedWorkflowPlan(spec, scheduleSpec);
    const batch = db.batch();

    batch.set(scheduleRef, {
      ...stripUndefinedDeep(record),
      createdAt: existingSchedule
        ? Timestamp.fromMillis(record.createdAtMs)
        : FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    batch.set(
      workflowRef,
      {
        status: nextWorkflowStatus,
        scheduleLabel: scheduleSpec.intervalLabel,
        workflowPlan: updatedPlan,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    await batch.commit();

    return {
      schedule: record,
      workflowStatus: nextWorkflowStatus,
    };
  } catch (err) {
    await rethrowFirestoreError(err);
    throw err;
  }
}

export async function backfillAndReconcileUserSchedules(
  uid: string,
  nowMs = Date.now()
): Promise<WorkflowScheduleRecord[]> {
  const db = await getSchedulerDb();
  const userRef = db.collection('users').doc(uid);

  try {
    const [wfSnap, schedSnap] = await Promise.all([
      userRef.collection('workflows').limit(60).get(),
      userRef.collection('schedules').limit(80).get(),
    ]);

    const scheduleById = new Map<string, WorkflowScheduleRecord>();
    for (const d of schedSnap.docs) {
      scheduleById.set(d.id, d.data() as WorkflowScheduleRecord);
    }

    const batch = db.batch();
    let pendingWrites = 0;

    for (const wfDoc of wfSnap.docs) {
      const raw = wfDoc.data() as Record<string, unknown>;
      if (raw.uid !== uid) continue;
      const wfId = wfDoc.id;
      const existing = scheduleById.get(wfId);

      const wfStatus =
        raw.status === 'active'
          ? 'active'
          : raw.status === 'paused'
            ? 'paused'
            : 'draft';

      // Reconcile if missing or if workflow/schedule drifted out of sync
      const needsSync =
        !existing ||
        (wfStatus === 'active' &&
          existing.status !== 'active' &&
          existing.status !== 'completed') ||
        (wfStatus !== 'active' && existing.status === 'active');

      if (needsSync && pendingWrites < 40) {
        const { record } = buildScheduleRecordFromWorkflowData({
          uid,
          workflowId: wfId,
          rawWorkflow: raw,
          existingSchedule: existing,
          nowMs,
        });
        scheduleById.set(wfId, record);
        batch.set(
          userRef.collection('schedules').doc(wfId),
          {
            ...stripUndefinedDeep(record),
            createdAt: Timestamp.fromMillis(record.createdAtMs),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        pendingWrites += 1;
      }
    }

    if (pendingWrites > 0) {
      await batch.commit();
    }

    return Array.from(scheduleById.values()).sort((a, b) => {
      // Active scheduled next-runs first, then by updatedAtMs desc
      const aActive = a.status === 'active' && a.nextRunAtMs !== null;
      const bActive = b.status === 'active' && b.nextRunAtMs !== null;
      if (aActive && bActive) {
        return (a.nextRunAtMs ?? 0) - (b.nextRunAtMs ?? 0);
      }
      if (aActive !== bActive) return aActive ? -1 : 1;
      return (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
    });
  } catch (err) {
    await rethrowFirestoreError(err);
    throw err;
  }
}

export async function listUserSchedules(
  uid: string
): Promise<WorkflowScheduleRecord[]> {
  return backfillAndReconcileUserSchedules(uid);
}

export async function mutateUserSchedule(params: {
  uid: string;
  scheduleId: string;
  action: 'pause' | 'resume' | 'cancel' | 'edit';
  config?: Partial<ExecutionScheduleConfig>;
}): Promise<{
  schedule: WorkflowScheduleRecord;
  workflowStatus: 'draft' | 'active' | 'paused';
}> {
  if (
    !params.uid ||
    !params.scheduleId ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(params.scheduleId)
  ) {
    throw new ScheduleServiceError('Invalid schedule identifier.', 400);
  }

  const db = await getSchedulerDb();
  const nowMs = Date.now();
  const userRef = db.collection('users').doc(params.uid);
  const workflowRef = userRef.collection('workflows').doc(params.scheduleId);
  const scheduleRef = userRef.collection('schedules').doc(params.scheduleId);

  try {
    const [wfSnap, schedSnap] = await Promise.all([
      workflowRef.get(),
      scheduleRef.get(),
    ]);

    if (!wfSnap.exists) {
      throw new ScheduleServiceError(
        'Associated workflow was not found.',
        404,
        'NOT_FOUND'
      );
    }

    const rawWorkflow = wfSnap.data() as Record<string, unknown>;
    if (rawWorkflow.uid !== params.uid) {
      throw new ScheduleServiceError('Permission denied.', 403, 'FORBIDDEN');
    }

    const existingSchedule = schedSnap.exists
      ? (schedSnap.data() as WorkflowScheduleRecord)
      : buildScheduleRecordFromWorkflowData({
          uid: params.uid,
          workflowId: params.scheduleId,
          rawWorkflow,
          nowMs,
        }).record;

    let nextConfig = existingSchedule.config;
    if (params.config) {
      const check = validateScheduleConfig(params.config, {
        allowPastOnceMs: params.action === 'pause' || params.action === 'cancel',
        nowMs,
      });
      if (!check.ok) {
        throw new ScheduleServiceError(check.error, 400, 'INVALID_SCHEDULE');
      }
      nextConfig = check.config;
    } else if (params.action === 'edit') {
      throw new ScheduleServiceError(
        'Provide a valid schedule configuration when editing.',
        400,
        'INVALID_SCHEDULE'
      );
    }

    if (params.action === 'resume') {
      const resumeCheck = validateScheduleConfig(nextConfig, {
        allowPastOnceMs: false,
        nowMs,
      });
      if (!resumeCheck.ok) {
        throw new ScheduleServiceError(
          resumeCheck.error,
          400,
          'INVALID_SCHEDULE'
        );
      }
      nextConfig = resumeCheck.config;
    }

    const scheduleSpec = buildExecutionScheduleSpecFromConfig(nextConfig);
    const currentSpec = buildStructuredSpecFromWorkflowData({
      id: params.scheduleId,
      name: String(rawWorkflow.name ?? existingSchedule.workflowName),
      instruction: String(rawWorkflow.instruction ?? ''),
      services: existingSchedule.services,
      triggerType:
        typeof rawWorkflow.triggerType === 'string'
          ? rawWorkflow.triggerType
          : existingSchedule.triggerType,
      riskLevel:
        rawWorkflow.riskLevel === 'low' ||
        rawWorkflow.riskLevel === 'medium' ||
        rawWorkflow.riskLevel === 'high'
          ? rawWorkflow.riskLevel
          : undefined,
      scheduleLabel: scheduleSpec.intervalLabel,
      workflowPlan:
        rawWorkflow.workflowPlan && typeof rawWorkflow.workflowPlan === 'object'
          ? (rawWorkflow.workflowPlan as StructuredWorkflowSpec)
          : undefined,
    });

    const updatedPlan = buildUpdatedWorkflowPlan(currentSpec, scheduleSpec);

    let nextScheduleStatus: ScheduleLifecycleStatus = existingSchedule.status;
    let nextWorkflowStatus: 'draft' | 'active' | 'paused' =
      rawWorkflow.status === 'active'
        ? 'active'
        : rawWorkflow.status === 'paused'
          ? 'paused'
          : 'draft';

    if (params.action === 'pause') {
      nextScheduleStatus = 'paused';
      if (nextWorkflowStatus === 'active') {
        nextWorkflowStatus = 'paused';
      }
    } else if (params.action === 'cancel') {
      nextScheduleStatus = 'cancelled';
      if (nextWorkflowStatus === 'active') {
        nextWorkflowStatus = 'paused';
      }
    } else if (params.action === 'resume') {
      nextScheduleStatus = 'active';
      nextWorkflowStatus = 'active';
    } else if (params.action === 'edit') {
      // Editing a completed/cancelled schedule with a valid new config moves it cleanly to paused (unless workflow is active)
      if (
        existingSchedule.status === 'completed' ||
        existingSchedule.status === 'cancelled'
      ) {
        nextScheduleStatus =
          nextWorkflowStatus === 'active' ? 'active' : 'paused';
      }
    }

    const nextRunAtMs =
      nextScheduleStatus === 'active' && nextConfig.mode !== 'event_driven'
        ? computeNextRunAtMs(nextConfig, nowMs)
        : null;

    if (
      params.action === 'resume' &&
      nextConfig.mode !== 'event_driven' &&
      nextRunAtMs === null
    ) {
      throw new ScheduleServiceError(
        'Could not determine a future run time for this schedule.',
        400,
        'INVALID_SCHEDULE'
      );
    }

    // If edited to a brand-new slot or resumed on a one-time run, clear previous slot key when future changed
    const clearSlotKey =
      params.action === 'edit' &&
      nextConfig.mode === 'once' &&
      params.config?.runAtIso !== existingSchedule.config.runAtIso;

    const updatedSchedule: WorkflowScheduleRecord = {
      ...existingSchedule,
      workflowName: String(
        rawWorkflow.name ?? existingSchedule.workflowName
      ).slice(0, 120),
      status: nextScheduleStatus,
      config: nextConfig,
      intervalLabel: scheduleSpec.intervalLabel,
      frequencySummary: scheduleSpec.frequencySummary,
      nextRunAtMs,
      ...(clearSlotKey ? { lastScheduledSlotKey: undefined } : {}),
      updatedAtMs: nowMs,
    };

    const batch = db.batch();
    batch.set(scheduleRef, {
      ...stripUndefinedDeep(updatedSchedule),
      createdAt: Timestamp.fromMillis(existingSchedule.createdAtMs || nowMs),
      updatedAt: FieldValue.serverTimestamp(),
    });
    batch.set(
      workflowRef,
      {
        status: nextWorkflowStatus,
        scheduleLabel: scheduleSpec.intervalLabel,
        workflowPlan: updatedPlan,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    await batch.commit();

    return {
      schedule: updatedSchedule,
      workflowStatus: nextWorkflowStatus,
    };
  } catch (err) {
    await rethrowFirestoreError(err);
    throw err;
  }
}

export interface ClaimedDueSchedule {
  schedule: WorkflowScheduleRecord;
  claimedForMs: number;
  slotKey: string;
}

/**
 * Ensures any active scheduled workflow lacking a `/schedules/{wfId}` document
 * has one provisioned, then atomically claims due schedules inside Firestore transactions
 * so concurrent workers or cron retries never double-trigger the same schedule slot.
 */
export async function claimDuePersistentSchedules(params: {
  uid?: string;
  nowMs?: number;
  maxClaim?: number;
}): Promise<{
  scannedCount: number;
  duplicateSkippedCount: number;
  claimed: ClaimedDueSchedule[];
}> {
  const db = await getSchedulerDb();
  const nowMs = params.nowMs ?? Date.now();
  const maxClaim = Math.max(1, Math.min(25, params.maxClaim ?? 10));

  try {
    // Backfill missing schedule documents for active workflows first
    if (params.uid) {
      await backfillAndReconcileUserSchedules(params.uid, nowMs);
    } else {
      const activeWfSnap = await db
        .collectionGroup('workflows')
        .where('status', '==', 'active')
        .limit(50)
        .get();
      const missingChecks = await Promise.all(
        activeWfSnap.docs.map(async (wfDoc) => {
          const raw = wfDoc.data() as Record<string, unknown>;
          const docUid = typeof raw.uid === 'string' ? raw.uid : '';
          if (!docUid) return null;
          const schedRef = db
            .collection('users')
            .doc(docUid)
            .collection('schedules')
            .doc(wfDoc.id);
          const schedSnap = await schedRef.get();
          if (schedSnap.exists) return null;
          const { record } = buildScheduleRecordFromWorkflowData({
            uid: docUid,
            workflowId: wfDoc.id,
            rawWorkflow: raw,
            nowMs,
          });
          return { schedRef, record };
        })
      );
      const toCreate = missingChecks.filter(
        (item): item is { schedRef: FirebaseFirestore.DocumentReference; record: WorkflowScheduleRecord } =>
          item !== null
      );
      if (toCreate.length > 0) {
        const batch = db.batch();
        for (const item of toCreate.slice(0, 30)) {
          batch.set(item.schedRef, {
            ...stripUndefinedDeep(item.record),
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
        await batch.commit();
      }
    }

    // Query active schedules (single-field query to avoid composite indexes)
    const activeSchedSnap = params.uid
      ? await db
          .collection('users')
          .doc(params.uid)
          .collection('schedules')
          .where('status', '==', 'active')
          .get()
      : await db
          .collectionGroup('schedules')
          .where('status', '==', 'active')
          .limit(100)
          .get();

    const dueCandidates = activeSchedSnap.docs
      .map((docSnap) => ({
        ref: docSnap.ref,
        data: docSnap.data() as WorkflowScheduleRecord,
      }))
      .filter((item) => {
        if (params.uid && item.data.uid !== params.uid) return false;
        if (!item.data.config || item.data.config.mode === 'event_driven') {
          return false;
        }
        return (
          typeof item.data.nextRunAtMs === 'number' &&
          Number.isFinite(item.data.nextRunAtMs) &&
          item.data.nextRunAtMs <= nowMs
        );
      })
      .sort((a, b) => (a.data.nextRunAtMs ?? 0) - (b.data.nextRunAtMs ?? 0));

    const claimed: ClaimedDueSchedule[] = [];
    let duplicateSkippedCount = 0;

    for (const candidate of dueCandidates) {
      if (claimed.length >= maxClaim) break;

      const result = await db.runTransaction(async (tx) => {
        const freshSched = await tx.get(candidate.ref);
        if (!freshSched.exists) {
          return { kind: 'skip' as const };
        }
        const sched = freshSched.data() as WorkflowScheduleRecord;
        const wfRef = db
          .collection('users')
          .doc(sched.uid)
          .collection('workflows')
          .doc(sched.workflowId);
        const freshWf = await tx.get(wfRef);

        const txNow = Date.now();
        if (!freshWf.exists || freshWf.data()?.status !== 'active') {
          tx.set(
            candidate.ref,
            {
              status: 'paused',
              nextRunAtMs: null,
              updatedAtMs: txNow,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return { kind: 'skip' as const };
        }

        if (
          sched.status !== 'active' ||
          !sched.config ||
          sched.config.mode === 'event_driven' ||
          typeof sched.nextRunAtMs !== 'number' ||
          sched.nextRunAtMs > txNow
        ) {
          return { kind: 'skip' as const };
        }

        const claimedForMs = sched.nextRunAtMs;
        const slotKey = computeScheduledSlotKey(sched.config, claimedForMs);

        if (sched.lastScheduledSlotKey === slotKey) {
          // Duplicate slot guard: advance pointer cleanly without enqueueing again
          const advancedNextRun =
            sched.config.mode === 'once'
              ? null
              : computeNextRunAtMs(
                  sched.config,
                  Math.max(claimedForMs, txNow)
                );
          tx.set(
            candidate.ref,
            {
              status: sched.config.mode === 'once' ? 'completed' : 'active',
              nextRunAtMs: advancedNextRun,
              updatedAtMs: txNow,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return { kind: 'duplicate' as const };
        }

        const nextStatus: ScheduleLifecycleStatus =
          sched.config.mode === 'once' ? 'completed' : 'active';
        const nextRunAtMs =
          sched.config.mode === 'once'
            ? null
            : computeNextRunAtMs(sched.config, Math.max(claimedForMs, txNow));

        tx.set(
          candidate.ref,
          {
            status: nextStatus,
            nextRunAtMs,
            lastScheduledSlotKey: slotKey,
            lastTriggeredAtMs: txNow,
            updatedAtMs: txNow,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        const updatedRecord: WorkflowScheduleRecord = {
          ...sched,
          status: nextStatus,
          nextRunAtMs,
          lastScheduledSlotKey: slotKey,
          lastTriggeredAtMs: txNow,
          updatedAtMs: txNow,
        };

        return {
          kind: 'claimed' as const,
          schedule: updatedRecord,
          claimedForMs,
          slotKey,
        };
      });

      if (result.kind === 'duplicate') {
        duplicateSkippedCount += 1;
      } else if (result.kind === 'claimed') {
        claimed.push({
          schedule: result.schedule,
          claimedForMs: result.claimedForMs,
          slotKey: result.slotKey,
        });
      }
    }

    return {
      scannedCount: activeSchedSnap.size,
      duplicateSkippedCount,
      claimed,
    };
  } catch (err) {
    await rethrowFirestoreError(err);
    throw err;
  }
}

export async function recordScheduledRunOutcome(params: {
  uid: string;
  scheduleId: string;
  executionId: string;
  status:
    | 'queued'
    | 'running'
    | 'awaiting_approval'
    | 'succeeded'
    | 'failed'
    | 'skipped';
  summary: string;
  completedAtMs?: number;
}): Promise<void> {
  try {
    const db = getAdminFirestore();
    const nowMs = params.completedAtMs ?? Date.now();
    const userRef = db.collection('users').doc(params.uid);
    const scheduleRef = userRef.collection('schedules').doc(params.scheduleId);
    const workflowRef = userRef.collection('workflows').doc(params.scheduleId);

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(scheduleRef);
      if (!snap.exists) return;
      const prev = snap.data() as WorkflowScheduleRecord;
      const alreadyCounted = prev.lastExecutionId === params.executionId;
      const isTerminalOutcome =
        params.status === 'succeeded' ||
        params.status === 'skipped' ||
        params.status === 'failed';

      const nextRunCount =
        !alreadyCounted && isTerminalOutcome
          ? (prev.runCount ?? 0) + 1
          : prev.runCount ?? 0;

      tx.set(
        scheduleRef,
        {
          lastRunAtMs: nowMs,
          lastExecutionId: params.executionId,
          lastExecutionStatus: params.status,
          lastExecutionSummary: params.summary.slice(0, 220),
          runCount: nextRunCount,
          updatedAtMs: nowMs,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      // Once a one-time scheduled workflow completes its run, pause the parent workflow cleanly
      if (
        prev.config?.mode === 'once' &&
        (params.status === 'succeeded' ||
          params.status === 'skipped' ||
          params.status === 'failed')
      ) {
        tx.set(
          workflowRef,
          {
            status: 'paused',
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    });
  } catch (err) {
    if (isAdminFirestoreQuotaError(err)) {
      markAdminFirestoreQuotaExceeded();
    }
    // Non-fatal: do not mask execution completion if schedule stats update fails
  }
}
