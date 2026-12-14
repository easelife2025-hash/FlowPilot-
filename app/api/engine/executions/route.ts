import { NextRequest, NextResponse } from 'next/server';
import {
  checkBackendEngineHealth,
  getAdminFirestore,
} from '@/lib/server/firebase-admin';
import { getUserGmailSyncDiagnostics } from '@/lib/server/engine/gmail-watch';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';
import {
  BackendEngineError,
  listUserExecutionSummaries,
  listUserExecutionsWithLogs,
} from '@/lib/server/engine/runner';
import { getSchedulerInfrastructureStatus } from '@/lib/server/engine/scheduler';

export const runtime = 'nodejs';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

function sanitizeIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !SAFE_ID_REGEX.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 100) break;
  }
  return out;
}

export async function GET(req: NextRequest) {
  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const sp = req.nextUrl.searchParams;
  const view = sp.get('view') === 'full' ? 'full' : 'summary';
  const includeSkipped =
    sp.get('includeSkipped') === '1' || sp.get('includeSkipped') === 'true';
  const includeDiagnostics = sp.get('includeDiagnostics') !== '0';

  const rawLimit = Number(sp.get('limit') || '10');
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(30, Math.floor(rawLimit)))
    : 10;

  const rawCursor = sp.get('cursor');
  const parsedCursor =
    rawCursor !== null && rawCursor.trim() !== '' ? Number(rawCursor) : NaN;
  const cursorQueuedAtMs =
    Number.isFinite(parsedCursor) && parsedCursor > 0
      ? parsedCursor
      : undefined;

  const diagnostics = await checkBackendEngineHealth();
  if (includeDiagnostics) {
    const [gmailSync, schedulerStatus] = await Promise.all([
      getUserGmailSyncDiagnostics(session.uid),
      getSchedulerInfrastructureStatus(diagnostics).catch(() => undefined),
    ]);
    diagnostics.gmailSync = gmailSync;
    diagnostics.schedulerStatus = schedulerStatus;
  }
  const firestoreService = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );

  if (!firestoreService || firestoreService.status !== 'configured') {
    return NextResponse.json(
      {
        configured: false,
        diagnostics,
        executions: [],
        queueDepth: 0,
        nextCursor: null,
        hasMore: false,
      },
      { status: 200 }
    );
  }

  try {
    if (view === 'full') {
      const result = await listUserExecutionsWithLogs({
        uid: session.uid,
        limit: Math.min(15, limit),
      });
      return NextResponse.json(
        {
          configured: true,
          diagnostics,
          executions: result.executions,
          queueDepth: result.queueDepth,
          nextCursor: null,
          hasMore: false,
        },
        { status: 200 }
      );
    }

    const result = await listUserExecutionSummaries({
      uid: session.uid,
      limit,
      cursorQueuedAtMs,
      includeSkipped,
      includeQueueDepth: includeDiagnostics,
    });

    return NextResponse.json(
      {
        configured: true,
        ...(includeDiagnostics ? { diagnostics } : {}),
        executions: result.executions,
        queueDepth: result.queueDepth,
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
        skippedCount: result.skippedCount ?? 0,
      },
      { status: 200 }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return NextResponse.json(
        {
          configured: false,
          error: err.message,
          diagnostics: err.diagnostics ?? diagnostics,
          executions: [],
          queueDepth: 0,
          nextCursor: null,
          hasMore: false,
        },
        { status: 200 }
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Could not load execution records.',
      },
      { status: 500 }
    );
  }
}

/**
 * Deletes visible execution and activity history records only.
 * NEVER deletes Google Drive files or internal duplicate-detection ledgers
 * (processedEmailAttachments, processedInvoices, idempotencyKeys).
 */
export async function DELETE(req: NextRequest) {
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

  let body: {
    mode?: unknown;
    executionIds?: unknown;
    activityIds?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const mode =
    body.mode === 'single' || body.mode === 'selected' || body.mode === 'all'
      ? body.mode
      : 'selected';

  const executionIds = sanitizeIds(body.executionIds);
  const activityIds = sanitizeIds(body.activityIds);

  if (mode !== 'all' && executionIds.length === 0 && activityIds.length === 0) {
    return NextResponse.json(
      { error: 'Provide at least one execution or activity record ID to delete.' },
      { status: 400 }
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
        // Never remove actively running or queued jobs during Clear All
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

    // Deduplicate document references by path and delete in safe Firestore batches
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

    return NextResponse.json(
      {
        ok: true,
        deletedCount: uniqueRefs.length,
        message:
          'Visible history deleted. Google Drive files and duplicate-prevention records remain intact.',
      },
      { status: 200 }
    );
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Could not delete execution history.',
      },
      { status: 500 }
    );
  }
}
