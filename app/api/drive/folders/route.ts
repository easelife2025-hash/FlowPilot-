import { NextRequest } from 'next/server';
import { hasSatisfiedGoogleScope } from '@/lib/integrations/google/catalog';
import { getStoredIntegrationRecord } from '@/lib/server/oauth-vault';
import {
  GoogleExecutorError,
  makeDriveApiFetcher,
} from '@/lib/server/engine/google-executor';
import { listExistingDriveFoldersWithPaths } from '@/lib/server/engine/drive-automation';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

export const runtime = 'nodejs';
export const maxDuration = 30;

export async function GET(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_read' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  const rawRecord = await getStoredIntegrationRecord(session.uid, 'drive');
  const record = rawRecord?.uid === session.uid ? rawRecord : null;
  const grantedScopes = record?.grantedScopes ?? [];
  const connected = record?.status === 'connected';
  const canBrowse =
    connected &&
    (hasSatisfiedGoogleScope(
      grantedScopes,
      'https://www.googleapis.com/auth/drive.metadata.readonly'
    ) ||
      hasSatisfiedGoogleScope(
        grantedScopes,
        'https://www.googleapis.com/auth/drive.readonly'
      ) ||
      hasSatisfiedGoogleScope(
        grantedScopes,
        'https://www.googleapis.com/auth/drive.file'
      ) ||
      hasSatisfiedGoogleScope(
        grantedScopes,
        'https://www.googleapis.com/auth/drive'
      ));

  if (!connected) {
    return jsonSecure(
      {
        connected: false,
        canBrowse: false,
        accountEmail: record?.accountEmail ?? null,
        folders: [],
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  }

  if (!canBrowse) {
    return jsonSecure(
      {
        connected: true,
        canBrowse: false,
        accountEmail: record?.accountEmail ?? null,
        folders: [],
        error:
          'Google Drive folder browsing needs permission in Connection Centre. FlowPilot can still auto-create folders when saving files.',
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  }

  try {
    const browseScopes = grantedScopes.filter((s) =>
      s.toLowerCase().includes('/auth/drive')
    );
    const apiFetch = makeDriveApiFetcher(
      session.uid,
      browseScopes.length > 0
        ? [browseScopes[0]]
        : ['https://www.googleapis.com/auth/drive.metadata.readonly']
    );
    const folders = await listExistingDriveFoldersWithPaths(apiFetch, {
      includeSharedDrives: true,
      maxFolders: 100,
      requiredScopes:
        browseScopes.length > 0
          ? [browseScopes[0]]
          : ['https://www.googleapis.com/auth/drive.metadata.readonly'],
    });

    return jsonSecure(
      {
        connected: true,
        canBrowse: true,
        accountEmail: record?.accountEmail ?? null,
        folders: folders
          .map((f) => ({
            id: f.id,
            name: f.name,
            fullPath: f.fullPath,
            driveName: f.driveName ?? null,
          }))
          .sort((a, b) => a.fullPath.localeCompare(b.fullPath)),
      },
      { status: 200, extraHeaders: auth.rateLimitHeaders }
    );
  } catch (err) {
    const status = err instanceof GoogleExecutorError ? err.httpStatus : 500;
    return jsonSecure(
      {
        connected: true,
        canBrowse,
        accountEmail: record?.accountEmail ?? null,
        folders: [],
        error: sanitizeErrorMessage(err, 'Could not load Google Drive folders.'),
      },
      { status, extraHeaders: auth.rateLimitHeaders }
    );
  }
}
