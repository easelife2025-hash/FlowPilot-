import { NextRequest } from 'next/server';
import { z } from 'zod';
import { hasSatisfiedGoogleScope } from '@/lib/integrations/google/catalog';
import { getStoredIntegrationRecord } from '@/lib/server/oauth-vault';
import {
  GoogleExecutorError,
  makeSheetsApiFetcher,
} from '@/lib/server/engine/google-executor';
import {
  compareWorksheets,
  detectSheetDuplicates,
  extractSpreadsheetIdFromInput,
  generateSheetSummaryReport,
  identifyMissingValues,
  planAppendRows,
  planCleanInconsistentData,
  planSheetCalculations,
  planSelectedCellUpdates,
  planStandardizeDatesAndNumbers,
  readWorksheetDataPaginated,
  recordSheetsAuditLog,
} from '@/lib/server/engine/sheets-automation';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

export const runtime = 'nodejs';
export const maxDuration = 60;

const SheetsPreviewBodySchema = z
  .object({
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
    spreadsheetId: z.string().trim().min(1).max(400),
    sheetTab: z.string().trim().max(120).optional(),
    startRow: z.number().int().min(2).max(100_000).optional(),
    maxRows: z.number().int().min(1).max(2500).optional(),
    keyColumns: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    requiredColumns: z
      .array(z.string().trim().min(1).max(100))
      .max(30)
      .optional(),
    targetColumns: z
      .array(z.string().trim().min(1).max(100))
      .max(30)
      .optional(),
    flagInColumnName: z.string().trim().max(80).optional(),
    normalizeEmails: z.boolean().optional(),
    normalizeBooleans: z.boolean().optional(),
    dateColumns: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    numberColumns: z
      .array(z.string().trim().min(1).max(100))
      .max(20)
      .optional(),
    dateFormat: z.enum(['YYYY-MM-DD', 'MM/DD/YYYY', 'DD/MM/YYYY']).optional(),
    numberFormat: z
      .enum([
        'plain_decimal',
        'fixed_2',
        'currency_usd',
        'currency_inr',
        'integer',
      ])
      .optional(),
    dayFirst: z.boolean().optional(),
    edits: z
      .array(
        z
          .object({
            a1Notation: z.string().trim().min(1).max(160),
            newValue: z.string().max(10_000),
          })
          .strict()
      )
      .max(200)
      .optional(),
    newRows: z
      .array(
        z.union([
          z.array(z.string().max(5000)).max(60),
          z.record(
            z.string().max(120),
            z.union([z.string().max(5000), z.number(), z.boolean()])
          ),
        ])
      )
      .max(200)
      .optional(),
    calcMode: z.enum(['summary_footer', 'row_formula']).optional(),
    calcOperations: z
      .array(z.enum(['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNTA']))
      .max(5)
      .optional(),
    rowFormulaTemplate: z.string().trim().max(400).optional(),
    rowFormulaColumnName: z.string().trim().max(80).optional(),
    groupBy: z.string().trim().max(100).optional(),
    summaryTabName: z.string().trim().max(80).optional(),
    compareSpreadsheetId: z.string().trim().max(400).optional(),
    compareSheetTab: z.string().trim().max(120).optional(),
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

  const parsed = SheetsPreviewBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    return jsonSecure(
      {
        error:
          parsed.error.issues[0]?.message || 'Invalid Sheets preview request.',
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
      'https://www.googleapis.com/auth/spreadsheets.readonly'
    )
  ) {
    return jsonSecure(
      {
        error:
          'Google Sheets read permission is required. Connect Google Sheets in Connections first.',
      },
      { status: 403, extraHeaders: rateLimitHeaders }
    );
  }

  const input = parsed.data;
  const spreadsheetId = extractSpreadsheetIdFromInput(input.spreadsheetId);
  const apiFetch = makeSheetsApiFetcher(session.uid, [
    'https://www.googleapis.com/auth/spreadsheets.readonly',
  ]);

  try {
    const { metadata, matrix } = await readWorksheetDataPaginated(apiFetch, {
      spreadsheetId,
      sheetTab: input.sheetTab,
      startRow: input.startRow ?? 2,
      maxRows: input.maxRows ?? 1000,
    });

    if (input.operationType === 'read') {
      return jsonSecure(
        { metadata, matrix },
        { status: 200, extraHeaders: rateLimitHeaders }
      );
    }

    let preview;

    switch (input.operationType) {
      case 'append_rows': {
        preview = planAppendRows({
          matrix,
          newRows: input.newRows ?? [],
          dedupeColumns: input.keyColumns,
        });
        break;
      }
      case 'update_cells': {
        preview = planSelectedCellUpdates({
          matrix,
          edits: input.edits ?? [],
          protectedRanges: metadata.protectedRanges,
        });
        break;
      }
      case 'detect_duplicates': {
        preview = detectSheetDuplicates({
          matrix,
          keyColumns: input.keyColumns,
          flagInColumnName: input.flagInColumnName,
          protectedRanges: metadata.protectedRanges,
        }).preview;
        break;
      }
      case 'identify_missing': {
        preview = identifyMissingValues({
          matrix,
          requiredColumns: input.requiredColumns,
        }).preview;
        break;
      }
      case 'clean_data': {
        preview = planCleanInconsistentData({
          matrix,
          targetColumns: input.targetColumns,
          normalizeEmails: input.normalizeEmails,
          normalizeBooleans: input.normalizeBooleans,
          protectedRanges: metadata.protectedRanges,
        });
        break;
      }
      case 'standardize_formats': {
        preview = planStandardizeDatesAndNumbers({
          matrix,
          dateColumns: input.dateColumns,
          numberColumns: input.numberColumns,
          dateFormat: input.dateFormat,
          numberFormat: input.numberFormat,
          dayFirst: input.dayFirst,
          protectedRanges: metadata.protectedRanges,
        });
        break;
      }
      case 'generate_calculations': {
        preview = planSheetCalculations({
          matrix,
          mode: input.calcMode,
          targetColumns: input.targetColumns,
          operations: input.calcOperations,
          rowFormulaTemplate: input.rowFormulaTemplate,
          rowFormulaColumnName: input.rowFormulaColumnName,
          protectedRanges: metadata.protectedRanges,
        });
        break;
      }
      case 'create_summary': {
        preview = generateSheetSummaryReport({
          matrix,
          groupBy: input.groupBy,
          summaryTabName: input.summaryTabName,
        }).preview;
        break;
      }
      case 'compare_sheets': {
        const rightSpreadsheetId = input.compareSpreadsheetId
          ? extractSpreadsheetIdFromInput(input.compareSpreadsheetId)
          : spreadsheetId;
        const rightRead = await readWorksheetDataPaginated(apiFetch, {
          spreadsheetId: rightSpreadsheetId,
          sheetTab: input.compareSheetTab,
          startRow: 2,
          maxRows: input.maxRows ?? 1000,
        });
        preview = compareWorksheets({
          left: matrix,
          right: rightRead.matrix,
          keyColumns: input.keyColumns,
        }).preview;
        break;
      }
    }

    await recordSheetsAuditLog({
      uid: session.uid,
      source: 'workbench',
      operationType: input.operationType,
      spreadsheetId: metadata.spreadsheetId,
      spreadsheetTitle: metadata.title,
      sheetTab: matrix.sheetTab,
      status: 'previewed',
      cellsModified: 0,
      rowsAppended: 0,
      skippedFormulas: preview.skippedFormulaCount,
      skippedProtected: preview.skippedProtectedCount,
      skippedDuplicates: preview.skippedDuplicateCount,
      summary: preview.summary,
    });

    return jsonSecure(
      { metadata, matrix, preview },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    const msg = sanitizeErrorMessage(err, 'Failed to preview Sheets operation.');
    await recordSheetsAuditLog({
      uid: session.uid,
      source: 'workbench',
      operationType: input.operationType,
      spreadsheetId,
      spreadsheetTitle: spreadsheetId,
      sheetTab: input.sheetTab || 'Sheet1',
      status: 'failed',
      cellsModified: 0,
      rowsAppended: 0,
      skippedFormulas: 0,
      skippedProtected: 0,
      skippedDuplicates: 0,
      summary: `Preview failed for ${input.operationType}.`,
      errorDetail: msg,
    });
    const status = err instanceof GoogleExecutorError ? err.httpStatus : 500;
    return jsonSecure(
      { error: msg },
      { status, extraHeaders: rateLimitHeaders }
    );
  }
}
