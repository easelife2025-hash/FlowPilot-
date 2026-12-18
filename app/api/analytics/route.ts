import { NextRequest, NextResponse } from 'next/server';
import {
  formatCleanActivitySummary,
  resolveEffectiveExecutionStatus,
} from '@/lib/engine/activity-summary';
import {
  classifyWorkflowAutomationType,
  mergeTimeEstimateConfigs,
  sanitizeTimeEstimateOverrides,
  type AnalyticsExecutionRecord,
  type PersistedTimeEstimateOverrides,
} from '@/lib/engine/dashboard-analytics';
import {
  buildReadableExecutionTimeline,
  summarizeExecutionActionCounts,
} from '@/lib/engine/execution-timeline';
import type { WorkflowExecutionRecord } from '@/lib/engine/types';
import {
  checkBackendEngineHealth,
  getAdminFirestore,
} from '@/lib/server/firebase-admin';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

const MAX_ANALYTICS_EXECUTIONS = 250;

export async function GET(req: NextRequest) {
  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const diagnostics = await checkBackendEngineHealth();
  const firestoreService = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );

  if (!firestoreService || firestoreService.status !== 'configured') {
    return NextResponse.json(
      {
        configured: false,
        executions: [],
        totalFetched: 0,
        truncated: false,
        timeEstimates: null,
      },
      { status: 200 }
    );
  }

  try {
    const db = getAdminFirestore();
    const userRef = db.collection('users').doc(session.uid);

    const [execSnap, configSnap] = await Promise.all([
      userRef
        .collection('executions')
        .orderBy('queuedAtMs', 'desc')
        .limit(MAX_ANALYTICS_EXECUTIONS + 1)
        .get(),
      userRef.collection('analyticsConfig').doc('timeEstimates').get(),
    ]);

    const truncated = execSnap.docs.length > MAX_ANALYTICS_EXECUTIONS;
    const docsToMap = truncated
      ? execSnap.docs.slice(0, MAX_ANALYTICS_EXECUTIONS)
      : execSnap.docs;

    const executions: AnalyticsExecutionRecord[] = docsToMap.map((docSnap) => {
      const raw = docSnap.data() as WorkflowExecutionRecord & {
        checkpoint?: {
          sheetsAutomatedReport?: WorkflowExecutionRecord['sheetsAutomatedReport'];
          sheetsStructureAlert?: WorkflowExecutionRecord['sheetsStructureAlert'];
          calendarPreview?: WorkflowExecutionRecord['calendarPreview'];
          calendarReport?: WorkflowExecutionRecord['calendarReport'];
          attachmentFilingResults?: WorkflowExecutionRecord['attachmentFilingResults'];
          savedDriveFiles?: WorkflowExecutionRecord['savedDriveFiles'];
          skippedDuplicates?: WorkflowExecutionRecord['skippedDuplicates'];
          extractedRecords?: Record<string, string>[];
          spreadsheetTitle?: string;
          gmailMessages?: {
            id: string;
            from?: string;
            subject?: string;
            attachments?: { filename: string; mimeType?: string }[];
          }[];
        };
      };

      const {
        checkpoint,
        drivePreview,
        driveClassifications,
        driveReport,
        sheetsPreview,
        sheetsSummaryReport,
        sheetsAutomatedReport,
        sheetsStructureAlert,
        sheetsComparison,
        calendarPreview,
        calendarReport,
        attachmentFilingResults,
        savedDriveFiles,
        skippedDuplicates,
        stages,
        branchDecisions,
        actionLogs,
        ...lightweight
      } = raw;

      const resolvedAlert =
        sheetsStructureAlert ?? checkpoint?.sheetsStructureAlert;
      const resolvedAutomatedReport =
        sheetsAutomatedReport ?? checkpoint?.sheetsAutomatedReport;
      const resolvedCalendarPreview =
        calendarPreview ?? checkpoint?.calendarPreview;
      const resolvedCalendarReport =
        calendarReport ?? checkpoint?.calendarReport;
      const resolvedAttachmentResults =
        attachmentFilingResults ?? checkpoint?.attachmentFilingResults;

      const enriched: WorkflowExecutionRecord = {
        ...raw,
        savedDriveFiles: savedDriveFiles ?? checkpoint?.savedDriveFiles,
        skippedDuplicates: skippedDuplicates ?? checkpoint?.skippedDuplicates,
        attachmentFilingResults: resolvedAttachmentResults,
        sheetsAutomatedReport: resolvedAutomatedReport,
        sheetsStructureAlert: resolvedAlert,
        calendarPreview: resolvedCalendarPreview,
        calendarReport: resolvedCalendarReport,
      };

      const effectiveStatus = resolveEffectiveExecutionStatus(enriched);
      const resolvedTimeline = buildReadableExecutionTimeline(
        {
          ...enriched,
          status: effectiveStatus,
        },
        {
          extractedRecords: checkpoint?.extractedRecords,
          spreadsheetTitle: checkpoint?.spreadsheetTitle,
          gmailMessages: checkpoint?.gmailMessages,
        }
      );
      const actionCounts = summarizeExecutionActionCounts(
        { ...enriched, status: effectiveStatus },
        resolvedTimeline
      );
      const shortSummary = formatCleanActivitySummary({
        ...enriched,
        status: effectiveStatus,
      });
      const automationType = classifyWorkflowAutomationType(enriched);

      return {
        ...lightweight,
        status: effectiveStatus,
        shortSummary,
        automationType,
        ...(actionCounts.durationMs !== null
          ? { durationMs: actionCounts.durationMs }
          : {}),
        completedActionCount: actionCounts.completedCount,
        failedActionCount: actionCounts.failedCount,
        pendingApprovalCount: actionCounts.pendingApprovalCount,
        timeline: resolvedTimeline.slice(0, 8),
        hasCheckpoint: Boolean(raw.hasCheckpoint || checkpoint),
        hasDetails: true,
        branchDecisions: [],
      };
    });

    const configData = configSnap.exists
      ? (configSnap.data() as { overrides?: unknown })
      : null;
    const overrides = sanitizeTimeEstimateOverrides(configData?.overrides);

    return NextResponse.json(
      {
        configured: true,
        executions,
        totalFetched: executions.length,
        truncated,
        timeEstimates: overrides,
      },
      { status: 200 }
    );
  } catch (err) {
    return NextResponse.json(
      {
        configured: false,
        executions: [],
        totalFetched: 0,
        truncated: false,
        timeEstimates: null,
        error:
          err instanceof Error
            ? err.message
            : 'Could not load automation analytics.',
      },
      { status: 200 }
    );
  }
}

export async function PUT(req: NextRequest) {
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

  let body: { overrides?: unknown; reset?: unknown };
  try {
    body = (await req.json()) as { overrides?: unknown; reset?: unknown };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const overrides: PersistedTimeEstimateOverrides =
    body.reset === true ? {} : sanitizeTimeEstimateOverrides(body.overrides);

  const diagnostics = await checkBackendEngineHealth();
  const firestoreService = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );

  if (!firestoreService || firestoreService.status !== 'configured') {
    return NextResponse.json(
      {
        ok: true,
        savedRemote: false,
        overrides,
        resolved: mergeTimeEstimateConfigs(overrides),
      },
      { status: 200 }
    );
  }

  try {
    const db = getAdminFirestore();
    const docRef = db
      .collection('users')
      .doc(session.uid)
      .collection('analyticsConfig')
      .doc('timeEstimates');

    await docRef.set({
      id: 'timeEstimates',
      uid: session.uid,
      overrides,
      updatedAtMs: Date.now(),
    });

    return NextResponse.json(
      {
        ok: true,
        savedRemote: true,
        overrides,
        resolved: mergeTimeEstimateConfigs(overrides),
      },
      { status: 200 }
    );
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'Could not save time estimate configuration.',
      },
      { status: 500 }
    );
  }
}
