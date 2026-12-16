import { NextRequest, NextResponse } from 'next/server';
import {
  GOOGLE_INTEGRATION_BY_ID,
  GOOGLE_SERVICE_IDS,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import { verifyServiceConnection } from '@/lib/server/google-oauth';
import {
  listStoredIntegrationRecords,
  toPublicIntegrationStatus,
} from '@/lib/server/oauth-vault';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

export interface CheckAllServiceResultItem {
  serviceId: GoogleServiceId;
  name: string;
  outcome: 'passed' | 'failed' | 'not_connected';
  ok: boolean;
  message: string;
  integration: PublicGoogleIntegrationStatus;
}

export async function POST(req: NextRequest) {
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

  const storedMap = await listStoredIntegrationRecords(session.uid);

  const results: CheckAllServiceResultItem[] = await Promise.all(
    GOOGLE_SERVICE_IDS.map(async (serviceId) => {
      const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
      const existing = storedMap[serviceId];

      if (!existing || (!existing.accessToken && !existing.refreshToken)) {
        const integration = toPublicIntegrationStatus(serviceId, existing);
        return {
          serviceId,
          name: def.name,
          outcome: 'not_connected',
          ok: false,
          message: `${def.name} is not connected yet.`,
          integration,
        };
      }

      try {
        const integration = await verifyServiceConnection(
          session.uid,
          serviceId
        );
        return {
          serviceId,
          name: def.name,
          outcome: 'passed',
          ok: true,
          message: `${def.name} responded normally${integration.accountEmail ? ` (${integration.accountEmail})` : ''}.`,
          integration,
        };
      } catch (error) {
        const refreshedMap = await listStoredIntegrationRecords(session.uid);
        const integration = toPublicIntegrationStatus(
          serviceId,
          refreshedMap[serviceId]
        );
        const message =
          error instanceof Error
            ? error.message
            : `${def.name} connection check failed.`;
        return {
          serviceId,
          name: def.name,
          outcome: 'failed',
          ok: false,
          message,
          integration,
        };
      }
    })
  );

  const connections = results.reduce(
    (acc, item) => {
      acc[item.serviceId] = item.integration;
      return acc;
    },
    {} as Record<GoogleServiceId, PublicGoogleIntegrationStatus>
  );

  const passedCount = results.filter((r) => r.outcome === 'passed').length;
  const failedCount = results.filter((r) => r.outcome === 'failed').length;
  const notConnectedCount = results.filter(
    (r) => r.outcome === 'not_connected'
  ).length;
  const checkedCount = passedCount + failedCount;

  return NextResponse.json(
    {
      ok: checkedCount > 0 && failedCount === 0,
      checkedCount,
      passedCount,
      failedCount,
      notConnectedCount,
      results,
      connections,
    },
    { status: 200 }
  );
}
