import { NextRequest, NextResponse } from 'next/server';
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

export const runtime = 'nodejs';
export const maxDuration = 60;

async function handleTriggerScan(req: NextRequest) {
  const caller = authenticateEngineCaller(req, {
    requireSameOriginForUserPost: true,
  });
  if (!caller.ok) {
    return NextResponse.json({ error: caller.error }, { status: caller.status });
  }

  const diagnostics = await checkBackendEngineHealth();
  const firestoreService = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );
  if (!firestoreService || firestoreService.status !== 'configured') {
    return NextResponse.json(
      {
        error:
          firestoreService?.summary ||
          'Backend persistent database (Firebase Admin Firestore) is not configured.',
        remediation: firestoreService?.remediation,
        code: 'BACKEND_SERVICE_UNCONFIGURED',
        diagnostics,
      },
      { status: 503 }
    );
  }

  let forceAllActive = false;
  let drainQueue = true;
  if (req.method === 'POST') {
    const body = (await req.json().catch(() => ({}))) as {
      forceAllActive?: unknown;
      drainQueue?: unknown;
    };
    forceAllActive = body.forceAllActive === true;
    drainQueue = body.drainQueue !== false;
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

    return NextResponse.json(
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
      { status: 200 }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return NextResponse.json(
        { error: err.message, code: err.code, diagnostics: err.diagnostics },
        { status: err.status }
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : 'Trigger scan failed.',
      },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  return handleTriggerScan(req);
}

export async function GET(req: NextRequest) {
  return handleTriggerScan(req);
}
