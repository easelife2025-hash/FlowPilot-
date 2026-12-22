import { NextRequest } from 'next/server';
import { z } from 'zod';
import { checkBackendEngineHealth } from '@/lib/server/firebase-admin';
import { authenticateEngineCaller } from '@/lib/server/engine/worker-auth';
import {
  BackendEngineError,
  claimAndProcessQueue,
} from '@/lib/server/engine/runner';
import { recordSchedulerWorkerHeartbeat } from '@/lib/server/engine/scheduler';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { enforceRateLimit, jsonSecure } from '@/lib/server/request-security';

export const runtime = 'nodejs';
export const maxDuration = 60;

const WorkerBodySchema = z
  .object({
    maxJobs: z.number().finite().int().min(1).max(20).optional(),
  })
  .strict();

async function handleWorkerPoll(req: NextRequest) {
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

  let maxJobs = 10;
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
      const parsed = WorkerBodySchema.safeParse(rawJson);
      if (!parsed.success) {
        return jsonSecure(
          { error: 'Invalid worker request payload.' },
          { status: 400, extraHeaders: rate.headers }
        );
      }
      if (parsed.data.maxJobs !== undefined) {
        maxJobs = parsed.data.maxJobs;
      }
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

    return jsonSecure(
      {
        mode: caller.mode,
        workerId: processed.workerId,
        claimedCount: processed.claimedCount,
        executions: processed.executions,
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
        error: sanitizeErrorMessage(err, 'Queue worker run failed.'),
      },
      { status: 500, extraHeaders: rate.headers }
    );
  }
}

export async function POST(req: NextRequest) {
  return handleWorkerPoll(req);
}

export async function GET(req: NextRequest) {
  return handleWorkerPoll(req);
}
