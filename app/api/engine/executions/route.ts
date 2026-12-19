import { NextRequest } from 'next/server';
import { z } from 'zod';
import {
  checkBackendEngineHealth,
  getAdminFirestore,
} from '@/lib/server/firebase-admin';
import { getUserGmailSyncDiagnostics } from '@/lib/server/engine/gmail-watch';
import {
  BackendEngineError,
  listUserExecutionSummaries,
  listUserExecutionsWithLogs,
} from '@/lib/server/engine/runner';
import { getSchedulerInfrastructureStatus } from '@/lib/server/engine/scheduler';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  isValidResourceId,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';

const DeleteExecutionsBodySchema = z
  .object({
    mode: z.enum(['single', 'selected', 'all']).optional(),
    executionIds: z.array(z.string()).max(100).optional(),
    activityIds: z.array(z.string()).max(100).optional(),
  })
  .strict();

function sanitizeIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!isValidResourceId(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 100) break;
  }
  return out;
}

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  const sp = req.nextUrl.searchParams;
  const view = sp.get('view') === 'full' ? 'full' : 'summary';
  const includeSkipped =
    sp.get('includeSkipped') === '1' || sp.get('includeSkipped') === 'true';
  const includeDiagnostics = sp.get('includeDiagnostics') !== '0';

  const rawLimit = Number(sp.get('limit') || '10');
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
    : 10;

  const rawCursor = sp.get('cursor');
  const parsedCursor =
    rawCursor !== null && rawCursor.trim() !== '' ? Number(rawCursor) : NaN;
  const cursorQueuedAtMs =
    Number.isFinite(parsedCursor) && parsedCursor > 0
      ? parsedCursor
      : undefined;

  let diagnostics:
    | Awaited<ReturnType<typeof checkBackendEngineHealth>>
    | undefined;
  try {
    diagnostics = await checkBackendEngineHealth();
    if (includeDiagnostics) {
      const [gmailSync, schedulerStatus] = await Promise.all([
        getUserGmailSyncDiagnostics(session.uid).catch(() => undefined),
        getSchedulerInfrastructureStatus(diagnostics).catch(() => undefined),
      ]);
      if (gmailSync) diagnostics.gmailSync = gmailSync;
      diagnostics.schedulerStatus = schedulerStatus;
    }
    const firestoreService = diagnostics.services.find(
      (s) => s.id === 'firestore_admin'
    );

    if (!firestoreService || firestoreService.status !== 'configured') {
      return jsonSecure(
        {
          configured: false,
          diagnostics,
          executions: [],
          queueDepth: 0,
          nextCursor: null,
          hasMore: false,
        },
        { status: 200, extraHeaders: rateLimitHeaders }
      );
    }
    if (view === 'full') {
      const result = await listUserExecutionsWithLogs({
        uid: session.uid,
        limit: Math.min(15, limit),
      });
      return jsonSecure(
        {
          configured: true,
          diagnostics,
          executions: result.executions,
          queueDepth: result.queueDepth,
          nextCursor: null,
          hasMore: false,
        },
        { status: 200, extraHeaders: rateLimitHeaders }
      );
    }

    const result = await listUserExecutionSummaries({
      uid: session.uid,
      limit,
      cursorQueuedAtMs,
      includeSkipped,
      includeQueueDepth: includeDiagnostics,
    });

    return jsonSecure(
      {
        configured: true,
        ...(includeDiagnostics ? { diagnostics } : {}),
        executions: result.executions,
        queueDepth: result.queueDepth,
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
        skippedCount: result.skippedCount ?? 0,
      },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return jsonSecure(
        {
          configured: false,
          error: sanitizeErrorMessage(err.message),
          diagnostics: err.diagnostics ?? diagnostics,
          executions: [],
          queueDepth: 0,
          nextCursor: null,
          hasMore: false,
        },
        { status: 200, extraHeaders: rateLimitHeaders }
      );
    }
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not load execution records.'),
      },
      { status: 500, extraHeaders: rateLimitHeaders }
    );
  }
}

/**
 * Deletes visible execution and activity history records only.
 * NEVER deletes Google Drive files or internal duplicate-detection ledgers
 * (processedEmailAttachments, processedInvoices, idempotencyKeys).
 */
export async function DELETE(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON body' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const parsed = DeleteExecutionsBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Invalid history deletion request payload.' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const mode = parsed.data.mode ?? 'selected';
  const executionIds = sanitizeIds(parsed.data.executionIds);
  const activityIds = sanitizeIds(parsed.data.activityIds);

  if (mode !== 'all' && executionIds.length === 0 && activityIds.length === 0) {
    return jsonSecure(
      { error: 'Provide at least one execution or activity record ID to delete.' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  try {
    const db = getAdminFirestore();
    const userRef = db.collection('users').doc(session.uid);
    const refsToDelete: FirebaseFirestore.DocumentReference[] = [];

    if (mode === 'all') {
      const [execSnap, actSnap, queueSnap] = await Promise.all([
        userRef.collection('executions').limit(200).get(),
        userRef.collection('activity').limit(200).get(),
        userRef
          .collection('executionQueue')
          .where('status', 'in', ['completed', 'failed'])
          .limit(200)
          .get(),
      ]);

      for (const execDoc of execSnap.docs) {
        const data = execDoc.data();
        if (data.status === 'running' || data.status === 'queued') continue;
        const logsSnap = await execDoc.ref
          .collection('actionLogs')
          .limit(200)
          .get();
        for (const logDoc of logsSnap.docs) {
          refsToDelete.push(logDoc.ref);
        }
        refsToDelete.push(execDoc.ref);
      }

      for (const actDoc of actSnap.docs) {
        refsToDelete.push(actDoc.ref);
      }

      for (const queueDoc of queueSnap.docs) {
        refsToDelete.push(queueDoc.ref);
      }
    } else {
      const combinedIds = Array.from(new Set([...executionIds, ...activityIds]));

      for (const id of combinedIds) {
        const execRef = userRef.collection('executions').doc(id);
        const execSnap = await execRef.get();
        if (execSnap.exists) {
          const data = execSnap.data();
          if (data?.status !== 'running' && data?.status !== 'queued') {
            const logsSnap = await execRef
              .collection('actionLogs')
              .limit(200)
              .get();
            for (const logDoc of logsSnap.docs) {
              refsToDelete.push(logDoc.ref);
            }
            refsToDelete.push(execRef);
          }
        }

        const actRef = userRef.collection('activity').doc(id);
        const actSnap = await actRef.get();
        if (actSnap.exists) {
          refsToDelete.push(actRef);
        }
      }

      if (executionIds.length > 0) {
        for (let i = 0; i < executionIds.length; i += 10) {
          const chunk = executionIds.slice(i, i + 10);
          const qSnap = await userRef
            .collection('executionQueue')
            .where('executionId', 'in', chunk)
            .get();
          for (const qDoc of qSnap.docs) {
            const qStatus = qDoc.data()?.status;
            if (qStatus === 'completed' || qStatus === 'failed') {
              refsToDelete.push(qDoc.ref);
            }
          }
        }
      }
    }

    const uniqueRefs = Array.from(
      new Map(refsToDelete.map((ref) => [ref.path, ref])).values()
    );

    for (let i = 0; i < uniqueRefs.length; i += 400) {
      const batch = db.batch();
      for (const ref of uniqueRefs.slice(i, i + 400)) {
        batch.delete(ref);
      }
      await batch.commit();
    }

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'workflow',
      action: 'execution_history_deleted',
      outcome: 'allowed',
      resourceType: 'execution',
      summary: `Deleted ${uniqueRefs.length} visible history record(s) (mode=${mode}).`,
    });

    return jsonSecure(
      {
        ok: true,
        deletedCount: uniqueRefs.length,
        message:
          'Visible history deleted. Google Drive files and duplicate-prevention records remain intact.',
      },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not delete execution history.'),
      },
      { status: 500, extraHeaders: rateLimitHeaders }
    );
  }
}
