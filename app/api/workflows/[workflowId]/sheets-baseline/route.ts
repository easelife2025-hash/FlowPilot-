import { NextRequest } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import { makeSheetsApiFetcher } from '@/lib/server/engine/google-executor';
import {
  extractSpreadsheetIdFromInput,
  getSpreadsheetMetadata,
  listUserSpreadsheets,
  readWorksheetDataPaginated,
} from '@/lib/server/engine/sheets-automation';
import {
  identifyRelevantSheetColumns,
  loadSheetStructureBaseline,
  normalizeHeaderName,
  saveSheetStructureBaseline,
} from '@/lib/server/engine/sheets-reporting';
import { buildStructuredSpecFromWorkflowData } from '@/lib/automations/workflow-review';
import type { StructuredWorkflowSpec } from '@/lib/automations/planner-types';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  isValidResourceId,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';

const BaselineBodySchema = z
  .object({
    resumeWorkflow: z.boolean().optional(),
    sheetTab: z.string().trim().max(120).optional(),
    spreadsheetId: z.string().trim().max(260).optional(),
  })
  .strict();

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ workflowId: string }> }
) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  const { workflowId } = await context.params;
  if (!isValidResourceId(workflowId)) {
    return jsonSecure(
      { error: 'Invalid workflow identifier.' },
      { status: 400 }
    );
  }

  let rawBody: unknown = {};
  try {
    const text = await req.text();
    rawBody = text.trim() ? JSON.parse(text) : {};
  } catch {
    return jsonSecure({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = BaselineBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Invalid spreadsheet baseline request payload.' },
      { status: 400 }
    );
  }
  const body = parsed.data;

  try {
    const db = getAdminFirestore();
    const workflowRef = db
      .collection('users')
      .doc(session.uid)
      .collection('workflows')
      .doc(workflowId);
    const workflowSnap = await workflowRef.get();
    if (!workflowSnap.exists) {
      return jsonSecure(
        { error: 'Workflow not found.' },
        { status: 404, extraHeaders: auth.rateLimitHeaders }
      );
    }

    const raw = workflowSnap.data() as Record<string, unknown>;
    if (raw.uid !== session.uid) {
      void recordSecurityAuditLog({
        uid: session.uid,
        category: 'access_control',
        action: 'workflow_ownership_denied',
        outcome: 'blocked',
        resourceType: 'workflow',
        resourceId: workflowId,
        summary: 'Blocked sheets baseline update due to ownership mismatch.',
      });
      return jsonSecure(
        { error: 'Permission denied.' },
        { status: 403, extraHeaders: auth.rateLimitHeaders }
      );
    }

    const spec = buildStructuredSpecFromWorkflowData({
      id: workflowId,
      name: String(raw.name ?? ''),
      instruction: String(raw.instruction ?? ''),
      services: Array.isArray(raw.services)
        ? (raw.services as StructuredWorkflowSpec['requiredGoogleIntegrations'])
        : ['sheets'],
      triggerType: typeof raw.triggerType === 'string' ? raw.triggerType : undefined,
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

    const reportAction = spec.orderedActions.find(
      (a) => a.actionType === 'sheets_generate_summary_report'
    );
    const existingBaseline = await loadSheetStructureBaseline(
      session.uid,
      workflowId
    );

    const readScopes = ['https://www.googleapis.com/auth/spreadsheets.readonly'];
    const apiFetch = makeSheetsApiFetcher(session.uid, readScopes);

    let spreadsheetId =
      typeof body.spreadsheetId === 'string' && body.spreadsheetId.trim()
        ? extractSpreadsheetIdFromInput(body.spreadsheetId)
        : existingBaseline?.spreadsheetId ||
          (typeof reportAction?.config?.spreadsheetId === 'string' &&
          reportAction.config.spreadsheetId.trim()
            ? extractSpreadsheetIdFromInput(reportAction.config.spreadsheetId)
            : '');

    if (!spreadsheetId) {
      const targetName =
        typeof reportAction?.config?.spreadsheetName === 'string' &&
        reportAction.config.spreadsheetName.trim()
          ? reportAction.config.spreadsheetName.trim()
          : spec.destinationResources.find((d) => d.serviceId === 'sheets')
              ?.targetName || '';
      if (targetName) {
        const listRes = await listUserSpreadsheets(apiFetch, {
          query: targetName,
        });
        const match =
          listRes.spreadsheets.find(
            (f) => f.name.toLowerCase() === targetName.toLowerCase()
          ) || listRes.spreadsheets[0];
        if (match?.id) {
          spreadsheetId = match.id;
        }
      }
    }

    if (!spreadsheetId) {
      return jsonSecure(
        {
          error:
            'Could not locate the target Google Spreadsheet to refresh its column baseline.',
        },
        { status: 400, extraHeaders: auth.rateLimitHeaders }
      );
    }

    const requestedTab =
      typeof body.sheetTab === 'string' && body.sheetTab.trim()
        ? body.sheetTab.trim()
        : existingBaseline?.sheetTab ||
          (typeof reportAction?.config?.sheetTab === 'string' &&
          reportAction.config.sheetTab.trim()
            ? reportAction.config.sheetTab.trim()
            : undefined);

    const metadata = await getSpreadsheetMetadata(
      apiFetch,
      spreadsheetId,
      readScopes
    );
    const { matrix } = await readWorksheetDataPaginated(apiFetch, {
      spreadsheetId: metadata.spreadsheetId,
      sheetTab: requestedTab,
      maxRows: 50,
      metadata,
      requiredScopes: readScopes,
    });

    const mapping = await identifyRelevantSheetColumns({
      matrix,
      config: reportAction?.config ?? {},
      instruction: spec.instructionSummary,
      useAi: false,
    });

    const updatedBaseline = {
      workflowId,
      spreadsheetId: matrix.spreadsheetId,
      spreadsheetTitle: matrix.spreadsheetTitle,
      sheetTab: matrix.sheetTab,
      headers: matrix.headers,
      normalizedHeaders: matrix.headers.map(normalizeHeaderName),
      criticalColumns: {
        ...(mapping.dateColumn ? { dateColumn: mapping.dateColumn } : {}),
        ...(mapping.revenueColumn ? { revenueColumn: mapping.revenueColumn } : {}),
        ...(mapping.orderIdColumn ? { orderIdColumn: mapping.orderIdColumn } : {}),
        ...(mapping.categoryColumn ? { categoryColumn: mapping.categoryColumn } : {}),
      },
      updatedAtMs: Date.now(),
    };

    await saveSheetStructureBaseline(session.uid, updatedBaseline);

    const shouldResume = body.resumeWorkflow !== false;
    if (shouldResume && raw.status === 'paused') {
      await workflowRef.set(
        {
          status: 'active',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return jsonSecure(
      {
        ok: true,
        baseline: updatedBaseline,
        resumed: shouldResume && raw.status === 'paused',
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    return jsonSecure(
      {
        error: sanitizeErrorMessage(
          err,
          'Could not accept updated spreadsheet structure.'
        ),
      },
      { status: 500, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
