import { NextRequest } from 'next/server';
import { z } from 'zod';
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
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';

const MAX_ANALYTICS_EXECUTIONS = 250;

const UpdateAnalyticsBodySchema = z
  .object({
    overrides: z.record(z.string(), z.unknown()).optional(),
    reset: z.boolean().optional(),
  })
  .strict();

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  const diagnostics = await checkBackendEngineHealth();
  const firestoreService = diagnostics.services.find(
    (s) => s.id === 'firestore_admin'
  );

  if (!firestoreService || firestoreService.status !== 'configured') {
    return jsonSecure(
      {
        configured: false,
        executions: [],
        totalFetched: 0,
        truncated: false,
        timeEstimates: null,
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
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

    return jsonSecure(
      {
        configured: true,
        executions,
        totalFetched: executions.length,
        truncated,
        timeEstimates: overrides,
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    return jsonSecure(
      {
        configured: false,
        executions: [],
        totalFetched: 0,
        truncated: false,
        timeEstimates: null,
        error: sanitizeErrorMessage(err, 'Could not load automation analytics.'),
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  }
}

export async function PUT(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = UpdateAnalyticsBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Invalid time estimate payload.' },
      { status: 400 }
    );
  }

  const overrides: PersistedTimeEstimateOverrides =
    parsed.data.reset === true
      ? {}
      : sanitizeTimeEstimateOverrides(parsed.data.overrides);

  try {
    const diagnostics = await checkBackendEngineHealth();
    const firestoreService = diagnostics.services.find(
      (s) => s.id === 'firestore_admin'
    );

    if (!firestoreService || firestoreService.status !== 'configured') {
      return jsonSecure(
        {
          ok: true,
          savedRemote: false,
          overrides,
          resolved: mergeTimeEstimateConfigs(overrides),
        },
        { status: 200, extraHeaders: auth.rateLimitHeaders }
      );
    }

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

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'workflow',
      action: 'analytics_estimates_updated',
      outcome: 'allowed',
      resourceType: 'analytics_config',
      resourceId: 'timeEstimates',
      summary:
        parsed.data.reset === true
          ? 'Reset estimated time-saved configuration to defaults.'
          : 'Updated estimated time-saved configuration.',
    });

    return jsonSecure(
      {
        ok: true,
        savedRemote: true,
        overrides,
        resolved: mergeTimeEstimateConfigs(overrides),
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    return jsonSecure(
      {
        error: sanitizeErrorMessage(
          err,
          'Could not save time estimate configuration.'
        ),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
