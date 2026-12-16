import { NextRequest, NextResponse } from 'next/server';
import { hasSatisfiedGoogleScope } from '@/lib/integrations/google/catalog';
import { getStoredIntegrationRecord } from '@/lib/server/oauth-vault';
import { SESSION_COOKIE_NAME, verifySessionToken } from '@/lib/server/session';
import {
  GoogleExecutorError,
  makeDriveApiFetcher,
} from '@/lib/server/engine/google-executor';
import { listExistingDriveFoldersWithPaths } from '@/lib/server/engine/drive-automation';

export const runtime = 'nodejs';
export const maxDuration = 30;

export async function GET(req: NextRequest) {
  const session = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const record = await getStoredIntegrationRecord(session.uid, 'drive');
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
    return NextResponse.json(
      {
        connected: false,
        canBrowse: false,
        accountEmail: record?.accountEmail ?? null,
        folders: [],
      },
      { status: 200 }
    );
  }

  if (!canBrowse) {
    return NextResponse.json(
      {
        connected: true,
        canBrowse: false,
        accountEmail: record?.accountEmail ?? null,
        folders: [],
        error:
          'Google Drive folder browsing needs permission in Connection Centre. FlowPilot can still auto-create folders when saving files.',
      },
      { status: 200 }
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

    return NextResponse.json(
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
      { status: 200 }
    );
  } catch (err) {
    const status = err instanceof GoogleExecutorError ? err.httpStatus : 500;
    return NextResponse.json(
      {
        connected: true,
        canBrowse,
        accountEmail: record?.accountEmail ?? null,
        folders: [],
        error:
          err instanceof Error
            ? err.message
            : 'Could not load Google Drive folders.',
      },
      { status }
    );
  }
}
