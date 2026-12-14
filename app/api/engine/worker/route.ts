import { NextRequest, NextResponse } from 'next/server';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import { authenticateEngineCaller } from '@/lib/server/engine/worker-auth';
import {
  BackendEngineError,
  claimAndProcessQueue,
} from '@/lib/server/engine/runner';
import { recordSchedulerWorkerHeartbeat } from '@/lib/server/engine/scheduler';

export const runtime = 'nodejs';
export const maxDuration = 60;

async function handleWorkerPoll(req: NextRequest) {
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

  let maxJobs = 10;
  if (req.method === 'POST') {
    const body = (await req.json().catch(() => ({}))) as { maxJobs?: unknown };
    if (typeof body.maxJobs === 'number' && Number.isFinite(body.maxJobs)) {
      maxJobs = Math.max(1, Math.min(20, Math.round(body.maxJobs)));
    }
  }

  try {
    const uidScope = caller.mode === 'user' ? caller.uid : undefined;
    const processed = await claimAndProcessQueue({
      uid: uidScope,
      maxJobs,
    });

    if (caller.mode === 'worker') {
      await recordSchedulerWorkerHeartbeat({
        mode: 'worker',
        scannedCount: 0,
        enqueuedCount: 0,
        processedCount: processed.claimedCount,
      });
    }

    return NextResponse.json(
      {
        mode: caller.mode,
        workerId: processed.workerId,
        claimedCount: processed.claimedCount,
        executions: processed.executions,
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
          err instanceof Error ? err.message : 'Queue worker run failed.',
      },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  return handleWorkerPoll(req);
}

export async function GET(req: NextRequest) {
  return handleWorkerPoll(req);
}
