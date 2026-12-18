import { NextRequest } from 'next/server';
import { z } from 'zod';
import { hasSatisfiedGoogleScope } from '@/lib/integrations/google/catalog';
import { getStoredIntegrationRecord } from '@/lib/server/oauth-vault';
import {
  GoogleExecutorError,
  makeSheetsApiFetcher,
} from '@/lib/server/engine/google-executor';
import {
  applyApprovedSheetsPlan,
  computeSheetsPlanHash,
  listUserSheetsAuditLogs,
} from '@/lib/server/engine/sheets-automation';
import type { SheetsPreviewPlan } from '@/lib/engine/sheets-types';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';
export const maxDuration = 60;

const PlannedCellChangeSchema = z
  .object({
    changeId: z.string().min(1).max(160),
    a1Notation: z.string().min(1).max(200),
    sheetTab: z.string().min(1).max(120),
    rowNumber: z.number().int().min(1),
    colIndex: z.number().int().min(0),
    columnHeader: z.string().max(200),
    currentValue: z.string(),
    currentFormula: z.string().optional(),
    proposedValue: z.string(),
    isFormula: z.boolean(),
    isProtected: z.boolean(),
    actionKind: z.enum([
      'update',
      'clean',
      'standardize_date',
      'standardize_number',
      'calculate',
      'dedupe_flag',
      'skip_formula',
      'skip_protected',
      'noop',
    ]),
    reason: z.string().max(400),
    selected: z.boolean().optional(),
  })
  .strict();

const AppendRowSchema = z
  .object({
    rowId: z.string().min(1).max(80),
    values: z.array(z.string().max(5000)).max(100),
    duplicateStatus: z.enum(['unique', 'duplicate_skipped']),
    duplicateReason: z.string().max(300).optional(),
  })
  .strict();

const SheetsApplyBodySchema = z
  .object({
    confirmApply: z.literal(true),
    plan: z
      .object({
        planId: z.string().min(1).max(120),
        planHash: z.string().min(1).max(120),
        operationType: z.enum([
          'read',
          'append_rows',
          'update_cells',
          'detect_duplicates',
          'identify_missing',
          'clean_data',
          'standardize_formats',
          'generate_calculations',
          'create_summary',
          'compare_sheets',
        ]),
        spreadsheetId: z.string().min(1).max(200),
        spreadsheetTitle: z.string().min(1).max(250),
        sheetTab: z.string().min(1).max(120),
        cellChanges: z.array(PlannedCellChangeSchema).max(2500),
        appendedRows: z.array(AppendRowSchema).max(500),
        summaryTabPreview: z
          .object({
            tabName: z.string().min(1).max(100),
            rows: z
              .array(z.array(z.union([z.string(), z.number()])).max(40))
              .max(500),
          })
          .strict()
          .optional(),
        skippedFormulaCount: z.number().int().min(0),
        skippedProtectedCount: z.number().int().min(0),
        skippedDuplicateCount: z.number().int().min(0),
        readyChangeCount: z.number().int().min(0),
        warnings: z.array(z.string()).max(50),
        summary: z.string().max(1000),
        createdAtMs: z.number(),
      })
      .strict(),
    approvedChangeIds: z.array(z.string().min(1).max(160)).max(2500).optional(),
    approvedRowIds: z.array(z.string().min(1).max(80)).max(500).optional(),
    writeSummaryTab: z.boolean().optional(),
  })
  .strict();

export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  let bodyRaw: unknown;
  try {
    bodyRaw = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON payload' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const parsed = SheetsApplyBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    return jsonSecure(
      {
        error:
          parsed.error.issues[0]?.message ||
          'Explicit preview confirmation is required before modifying Sheets.',
      },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const record = await getStoredIntegrationRecord(session.uid, 'sheets');
  const grantedScopes = record?.grantedScopes ?? [];
  if (
    record?.status !== 'connected' ||
    !hasSatisfiedGoogleScope(
      grantedScopes,
      'https://www.googleapis.com/auth/spreadsheets'
    )
  ) {
    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'google_api',
      action: 'sheets_write_blocked',
      outcome: 'blocked',
      serviceId: 'sheets',
      summary: 'Blocked Sheets apply request due to missing spreadsheets write permission.',
    });
    return jsonSecure(
      {
        error:
          'Google Sheets write permission is not granted. Open Connections to authorize "Read & write spreadsheets" before applying changes.',
      },
      { status: 403, extraHeaders: rateLimitHeaders }
    );
  }

  const submittedPlan = parsed.data.plan as SheetsPreviewPlan;
  const expectedHash = computeSheetsPlanHash({
    operationType: submittedPlan.operationType,
    spreadsheetId: submittedPlan.spreadsheetId,
    spreadsheetTitle: submittedPlan.spreadsheetTitle,
    sheetTab: submittedPlan.sheetTab,
    cellChanges: submittedPlan.cellChanges,
    appendedRows: submittedPlan.appendedRows,
    summaryTabPreview: submittedPlan.summaryTabPreview,
    skippedFormulaCount: submittedPlan.skippedFormulaCount,
    skippedProtectedCount: submittedPlan.skippedProtectedCount,
    skippedDuplicateCount: submittedPlan.skippedDuplicateCount,
    readyChangeCount: submittedPlan.readyChangeCount,
    warnings: submittedPlan.warnings,
    summary: submittedPlan.summary,
  });

  if (expectedHash !== submittedPlan.planHash) {
    return jsonSecure(
      {
        error:
          'Preview plan hash mismatch. Please re-generate the preview before applying.',
      },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  try {
    const apiFetch = makeSheetsApiFetcher(session.uid, [
      'https://www.googleapis.com/auth/spreadsheets',
    ]);
    const result = await applyApprovedSheetsPlan({
      uid: session.uid,
      apiFetch,
      plan: submittedPlan,
      approvedChangeIds: parsed.data.approvedChangeIds,
      approvedRowIds: parsed.data.approvedRowIds,
      writeSummaryTab: parsed.data.writeSummaryTab,
      source: 'workbench',
    });

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'google_api',
      action: 'sheets_plan_applied',
      outcome: 'allowed',
      serviceId: 'sheets',
      resourceType: 'spreadsheet',
      resourceId: submittedPlan.spreadsheetId.slice(0, 128),
      summary: `Applied approved Sheets "${submittedPlan.operationType}" plan.`,
    });

    const auditLogs = await listUserSheetsAuditLogs(session.uid, 20);
    return jsonSecure(
      { result, auditLogs },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    const msg = sanitizeErrorMessage(err, 'Failed to apply Sheets changes.');
    const status = err instanceof GoogleExecutorError ? err.httpStatus : 500;
    const auditLogs = await listUserSheetsAuditLogs(session.uid, 20);
    return jsonSecure(
      { error: msg, auditLogs },
      { status, extraHeaders: rateLimitHeaders }
    );
  }
}
