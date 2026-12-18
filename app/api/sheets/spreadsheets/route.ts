import { NextRequest } from 'next/server';
import { hasSatisfiedGoogleScope } from '@/lib/integrations/google/catalog';
import { getStoredIntegrationRecord } from '@/lib/server/oauth-vault';
import {
  GoogleExecutorError,
  makeSheetsApiFetcher,
} from '@/lib/server/engine/google-executor';
import {
  extractSpreadsheetIdFromInput,
  getSpreadsheetMetadata,
  listUserSpreadsheets,
  listUserSheetsAuditLogs,
  readWorksheetDataPaginated,
  recordSheetsAuditLog,
} from '@/lib/server/engine/sheets-automation';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  const record = await getStoredIntegrationRecord(session.uid, 'sheets');
  const grantedScopes = record?.grantedScopes ?? [];
  const connected = record?.status === 'connected';
  const canRead =
    connected &&
    hasSatisfiedGoogleScope(
      grantedScopes,
      'https://www.googleapis.com/auth/spreadsheets.readonly'
    );
  const canWrite =
    connected &&
    hasSatisfiedGoogleScope(
      grantedScopes,
      'https://www.googleapis.com/auth/spreadsheets'
    );
  const canBrowse =
    connected &&
    hasSatisfiedGoogleScope(
      grantedScopes,
      'https://www.googleapis.com/auth/drive.metadata.readonly'
    );

  const capabilities = {
    connected,
    accountEmail: record?.accountEmail,
    canRead,
    canWrite,
    canBrowse,
    grantedScopes,
  };

  const url = req.nextUrl;
  const logsOnly = url.searchParams.get('logs') === '1';
  if (logsOnly) {
    const auditLogs = await listUserSheetsAuditLogs(session.uid, 30);
    return jsonSecure(
      { capabilities, auditLogs },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  }

  const rawSpreadsheetId = url.searchParams.get('spreadsheetId')?.trim();
  const spreadsheetId = rawSpreadsheetId
    ? extractSpreadsheetIdFromInput(rawSpreadsheetId)
    : '';
  const sheetTab = url.searchParams.get('sheetTab')?.trim() || undefined;
  const startRowParam = Number.parseInt(
    url.searchParams.get('startRow') || '2',
    10
  );
  const maxRowsParam = Number.parseInt(
    url.searchParams.get('maxRows') || '250',
    10
  );

  if (spreadsheetId) {
    if (!canRead) {
      return jsonSecure(
        {
          error:
            'Google Sheets read permission is not connected yet. Connect Google Sheets in Connections to inspect spreadsheets.',
          capabilities,
        },
        { status: 403, extraHeaders: rateLimitHeaders }
      );
    }

    try {
      const apiFetch = makeSheetsApiFetcher(session.uid, [
        'https://www.googleapis.com/auth/spreadsheets.readonly',
      ]);
      const metadata = await getSpreadsheetMetadata(apiFetch, spreadsheetId);
      const activeTab = sheetTab || metadata.sheets[0]?.title;
      const { matrix } = await readWorksheetDataPaginated(apiFetch, {
        spreadsheetId: metadata.spreadsheetId,
        sheetTab: activeTab,
        startRow: Number.isFinite(startRowParam) ? startRowParam : 2,
        maxRows: Number.isFinite(maxRowsParam) ? maxRowsParam : 250,
        metadata,
      });

      return jsonSecure(
        {
          capabilities,
          metadata,
          matrix,
        },
        { status: 200, extraHeaders: rateLimitHeaders }
      );
    } catch (err) {
      const msg = sanitizeErrorMessage(
        err,
        'Failed to read spreadsheet metadata and rows.'
      );
      await recordSheetsAuditLog({
        uid: session.uid,
        source: 'workbench',
        operationType: 'read',
        spreadsheetId,
        spreadsheetTitle: spreadsheetId,
        sheetTab: sheetTab || 'Sheet1',
        status: 'failed',
        cellsModified: 0,
        rowsAppended: 0,
        skippedFormulas: 0,
        skippedProtected: 0,
        skippedDuplicates: 0,
        summary: `Failed to inspect spreadsheet "${spreadsheetId}".`,
        errorDetail: msg,
      });
      const status = err instanceof GoogleExecutorError ? err.httpStatus : 500;
      return jsonSecure(
        { error: msg, capabilities },
        { status, extraHeaders: rateLimitHeaders }
      );
    }
  }

  if (!canRead) {
    const auditLogs = await listUserSheetsAuditLogs(session.uid, 20);
    return jsonSecure(
      {
        capabilities,
        spreadsheets: [],
        nextPageToken: null,
        auditLogs,
      },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  }

  if (!canBrowse) {
    const auditLogs = await listUserSheetsAuditLogs(session.uid, 20);
    return jsonSecure(
      {
        capabilities,
        spreadsheets: [],
        nextPageToken: null,
        browseUnavailableReason:
          'Drive file browsing permission was not granted for Sheets. Grant "View spreadsheet list & titles" in Connections, or paste any Google Spreadsheet URL or ID directly.',
        auditLogs,
      },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  }

  try {
    const pageToken = url.searchParams.get('pageToken')?.trim() || undefined;
    const query = url.searchParams.get('q')?.trim() || undefined;
    const pageSizeParam = Number.parseInt(
      url.searchParams.get('pageSize') || '25',
      10
    );

    const apiFetch = makeSheetsApiFetcher(session.uid, [
      'https://www.googleapis.com/auth/drive.metadata.readonly',
    ]);
    const listRes = await listUserSpreadsheets(apiFetch, {
      pageToken,
      query,
      pageSize: Number.isFinite(pageSizeParam) ? pageSizeParam : 25,
    });
    const auditLogs = await listUserSheetsAuditLogs(session.uid, 20);

    return jsonSecure(
      {
        capabilities,
        spreadsheets: listRes.spreadsheets,
        nextPageToken: listRes.nextPageToken,
        auditLogs,
      },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    const msg = sanitizeErrorMessage(
      err,
      'Unable to list your Google Spreadsheets.'
    );
    const status = err instanceof GoogleExecutorError ? err.httpStatus : 500;
    return jsonSecure(
      { error: msg, capabilities },
      { status, extraHeaders: rateLimitHeaders }
    );
  }
}
