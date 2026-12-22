import { NextRequest } from 'next/server';
import { z } from 'zod';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import { authenticateEngineCaller } from '@/lib/server/engine/worker-auth';
import {
  BackendEngineError,
  claimAndProcessQueue,
  processDueWorkflowTriggers,
} from '@/lib/server/engine/runner';
import {
  getSchedulerInfrastructureStatus,
  recordSchedulerWorkerHeartbeat,
} from '@/lib/server/engine/scheduler';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { enforceRateLimit, jsonSecure } from '@/lib/server/request-security';

export const runtime = 'nodejs';
export const maxDuration = 60;

const TriggerScanBodySchema = z
  .object({
    forceAllActive: z.boolean().optional(),
    drainQueue: z.boolean().optional(),
  })
  .strict();

async function handleTriggerScan(req: NextRequest) {
  const caller = authenticateEngineCaller(req, {
    requireSameOriginForUserPost: true,
  });
  if (!caller.ok) {
    return jsonSecure({ error: caller.error }, { status: caller.status });
  }
  if (req.method === 'GET' && caller.mode !== 'worker') {
    return jsonSecure(
      { error: 'Method not allowed for interactive requests. Use POST.' },
      { status: 405, headers: { Allow: 'POST' } }
    );
  }

  const rate = enforceRateLimit(
    req,
    caller.mode === 'user' ? 'workflow_run' : 'api_write',
    caller.mode === 'user' ? caller.uid : 'worker'
  );
  if (!rate.allowed) return rate.response;

  const diagnostics = await checkBackendEngineHealth();
  const firestoreService = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );
  if (!firestoreService || firestoreService.status !== 'configured') {
    return jsonSecure(
      {
        error:
          firestoreService?.summary ||
          'Backend persistent database (Firebase Admin Firestore) is not configured.',
        remediation: firestoreService?.remediation,
        code: 'BACKEND_SERVICE_UNCONFIGURED',
        diagnostics,
      },
      { status: 503, extraHeaders: rate.headers }
    );
  }

  let forceAllActive = false;
  let drainQueue = true;
  if (req.method === 'POST') {
    const rawText = await req.text().catch(() => '');
    if (rawText.trim()) {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
      } catch {
        return jsonSecure(
          { error: 'Invalid JSON body' },
          { status: 400, extraHeaders: rate.headers }
        );
      }
      const parsed = TriggerScanBodySchema.safeParse(rawJson);
      if (!parsed.success) {
        return jsonSecure(
          { error: 'Invalid trigger scan request payload.' },
          { status: 400, extraHeaders: rate.headers }
        );
      }
      forceAllActive = parsed.data.forceAllActive === true;
      drainQueue = parsed.data.drainQueue !== false;
    }
  }

  try {
    const uidScope = caller.mode === 'user' ? caller.uid : undefined;
    const triggerResult = await processDueWorkflowTriggers({
      uid: uidScope,
      forceAllActive,
      maxEnqueue: 10,
    });

    const workerResult = drainQueue
      ? await claimAndProcessQueue({
          uid: uidScope,
          maxJobs: 10,
        })
      : { workerId: 'enqueue_only', claimedCount: 0, executions: [] };

    await recordSchedulerWorkerHeartbeat({
      mode: caller.mode,
      scannedCount: triggerResult.scannedCount,
      enqueuedCount: triggerResult.enqueuedCount,
      processedCount: workerResult.claimedCount,
    });
    const schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);

    return jsonSecure(
      {
        mode: caller.mode,
        schedulerStatus,
        triggers: triggerResult,
        worker: {
          workerId: workerResult.workerId,
          claimedCount: workerResult.claimedCount,
          executions: workerResult.executions,
        },
      },
      { status: 200, extraHeaders: rate.headers }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return jsonSecure(
        {
          error: sanitizeErrorMessage(err.message),
          code: err.code,
          diagnostics: err.diagnostics,
        },
        { status: err.status, extraHeaders: rate.headers }
      );
    }
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Trigger scan failed.'),
      },
      { status: 500, extraHeaders: rate.headers }
    );
  }
}

export async function POST(req: NextRequest) {
  return handleTriggerScan(req);
}

export async function GET(req: NextRequest) {
  return handleTriggerScan(req);
}
