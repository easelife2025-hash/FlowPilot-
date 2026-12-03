import { NextRequest, NextResponse } from 'next/server';
import {
  GOOGLE_INTEGRATION_BY_ID,
  isValidGoogleServiceId,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import { refreshGoogleAccessToken } from '@/lib/server/google-oauth';
import {
  getStoredIntegrationRecord,
  listPublicIntegrationStatuses,
  upsertStoredIntegrationRecord,
  type StoredGoogleOAuthRecord,
} from '@/lib/server/oauth-vault';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';
import {
  actionCreatesApprovalTask,
  getSensitiveCategoriesForAction,
  isPlaceholderTargetValue,
  type SensitiveApprovalCategory,
} from '@/lib/automations/workflow-review';
import {
  ACTION_BY_ID,
  isAllowedActionId,
} from '@/lib/automations/workflow-catalogue';
import type { StructuredOrderedAction } from '@/lib/automations/planner-types';

export const runtime = 'nodejs';

interface ServiceExecutionCheck {
  serviceId: GoogleServiceId;
  serviceName: string;
  ok: boolean;
  tasksInspected: number;
  phrase?: string;
  error?: string;
}

async function runRealGoogleServiceCheck(
  uid: string,
  serviceId: GoogleServiceId
): Promise<ServiceExecutionCheck> {
  const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
  let record: StoredGoogleOAuthRecord | null = await getStoredIntegrationRecord(
    uid,
    serviceId
  );

  if (!record || (!record.accessToken && !record.refreshToken)) {
    return {
      serviceId,
      serviceName: def.name,
      ok: false,
      tasksInspected: 0,
      error: `${def.name} is not connected`,
    };
  }

  if (record.status === 'revoked') {
    return {
      serviceId,
      serviceName: def.name,
      ok: false,
      tasksInspected: 0,
      error: `${def.name} access was revoked`,
    };
  }

  const now = Date.now();
  let refreshedNow = false;

  if (
    !record.accessToken ||
    typeof record.expiresAt !== 'number' ||
    record.expiresAt - now <= 60_000
  ) {
    try {
      record = await refreshGoogleAccessToken(uid, serviceId);
      refreshedNow = true;
    } catch (err) {
      return {
        serviceId,
        serviceName: def.name,
        ok: false,
        tasksInspected: 0,
        error:
          err instanceof Error
            ? err.message
            : `${def.name} token refresh failed`,
      };
    }
  }

  const performQuery = async (
    accessToken: string,
    grantedScopes: string[]
  ): Promise<{
    ok: boolean;
    httpStatus: number;
    tasksInspected: number;
    phrase?: string;
    error?: string;
  }> => {
    if (serviceId === 'gmail') {
      const res = await fetch(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=5',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: 'no-store',
        }
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        };
        return {
          ok: false,
          httpStatus: res.status,
          tasksInspected: 0,
          error: body.error?.message || `Gmail returned status ${res.status}`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        messages?: { id: string }[];
      };
      const count = Array.isArray(data.messages) ? data.messages.length : 0;
      return {
        ok: true,
        httpStatus: 200,
        tasksInspected: count,
        phrase:
          count === 1
            ? 'checked 1 recent Gmail message'
            : `checked ${count} recent Gmail messages`,
      };
    }

    if (serviceId === 'drive') {
      const res = await fetch(
        'https://www.googleapis.com/drive/v3/files?pageSize=5&fields=files(id,name)',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: 'no-store',
        }
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        };
        return {
          ok: false,
          httpStatus: res.status,
          tasksInspected: 0,
          error:
            body.error?.message || `Google Drive returned status ${res.status}`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        files?: { id: string }[];
      };
      const count = Array.isArray(data.files) ? data.files.length : 0;
      return {
        ok: true,
        httpStatus: 200,
        tasksInspected: count,
        phrase:
          count === 1
            ? 'inspected 1 Drive file'
            : `inspected ${count} Drive files`,
      };
    }

    if (serviceId === 'sheets') {
      if (
        grantedScopes.includes(
          'https://www.googleapis.com/auth/drive.metadata.readonly'
        )
      ) {
        const res = await fetch(
          "https://www.googleapis.com/drive/v3/files?q=mimeType%3D'application%2Fvnd.google-apps.spreadsheet'&pageSize=5&fields=files(id,name)",
          {
            headers: { Authorization: `Bearer ${accessToken}` },
            cache: 'no-store',
          }
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as {
            error?: { message?: string };
          };
          return {
            ok: false,
            httpStatus: res.status,
            tasksInspected: 0,
            error:
              body.error?.message ||
              `Google Sheets returned status ${res.status}`,
          };
        }
        const data = (await res.json().catch(() => ({}))) as {
          files?: { id: string }[];
        };
        const count = Array.isArray(data.files) ? data.files.length : 0;
        return {
          ok: true,
          httpStatus: 200,
          tasksInspected: count,
          phrase:
            count === 1
              ? 'checked 1 Google Sheet'
              : `checked ${count} Google Sheets`,
        };
      }

      const tokenRes = await fetch('https://oauth2.googleapis.com/tokeninfo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ access_token: accessToken }).toString(),
        cache: 'no-store',
      });
      if (!tokenRes.ok) {
        return {
          ok: false,
          httpStatus: tokenRes.status,
          tasksInspected: 0,
          error: 'Google Sheets token verification failed',
        };
      }
      return {
        ok: true,
        httpStatus: 200,
        tasksInspected: 1,
        phrase: 'verified Google Sheets access',
      };
    }

    // Calendar
    const timeMin = encodeURIComponent(new Date().toISOString());
    const hasEventsScope =
      grantedScopes.includes(
        'https://www.googleapis.com/auth/calendar.events.readonly'
      ) ||
      grantedScopes.includes(
        'https://www.googleapis.com/auth/calendar.events'
      );

    if (hasEventsScope) {
      const res = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=5&singleEvents=true&orderBy=startTime&timeMin=${timeMin}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: 'no-store',
        }
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        };
        return {
          ok: false,
          httpStatus: res.status,
          tasksInspected: 0,
          error:
            body.error?.message ||
            `Google Calendar returned status ${res.status}`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        items?: { id: string }[];
      };
      const count = Array.isArray(data.items) ? data.items.length : 0;
      return {
        ok: true,
        httpStatus: 200,
        tasksInspected: count,
        phrase:
          count === 1
            ? 'reviewed 1 upcoming Calendar event'
            : `reviewed ${count} upcoming Calendar events`,
      };
    }

    const calListRes = await fetch(
      'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=5',
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
      }
    );
    if (!calListRes.ok) {
      return {
        ok: false,
        httpStatus: calListRes.status,
        tasksInspected: 0,
        error: `Google Calendar returned status ${calListRes.status}`,
      };
    }
    const calData = (await calListRes.json().catch(() => ({}))) as {
      items?: { id: string }[];
    };
    const count = Array.isArray(calData.items) ? calData.items.length : 0;
    return {
      ok: true,
      httpStatus: 200,
      tasksInspected: count,
      phrase:
        count === 1
          ? 'checked 1 Google Calendar'
          : `checked ${count} Google Calendars`,
    };
  };

  let outcome = await performQuery(record.accessToken!, record.grantedScopes);

  if (
    !outcome.ok &&
    outcome.httpStatus === 401 &&
    !refreshedNow &&
    record.refreshToken
  ) {
    try {
      record = await refreshGoogleAccessToken(uid, serviceId);
      outcome = await performQuery(record.accessToken!, record.grantedScopes);
    } catch (err) {
      return {
        serviceId,
        serviceName: def.name,
        ok: false,
        tasksInspected: 0,
        error:
          err instanceof Error
            ? err.message
            : `${def.name} token refresh failed`,
      };
    }
  }

  const checkTime = Date.now();
  if (outcome.ok) {
    await upsertStoredIntegrationRecord(uid, {
      ...record,
      status: 'connected',
      lastCheckedAt: checkTime,
      lastCheckStatus: 'ok',
      lastError: null,
      updatedAt: checkTime,
    });
    return {
      serviceId,
      serviceName: def.name,
      ok: true,
      tasksInspected: outcome.tasksInspected,
      phrase: outcome.phrase,
    };
  }

  const nextStatus = outcome.httpStatus === 401 ? 'revoked' : 'failed';
  await upsertStoredIntegrationRecord(uid, {
    ...record,
    status: nextStatus,
    accessToken: outcome.httpStatus === 401 ? undefined : record.accessToken,
    refreshToken: outcome.httpStatus === 401 ? undefined : record.refreshToken,
    lastCheckStatus: 'failed',
    lastError: outcome.error || `${def.name} check failed`,
    updatedAt: checkTime,
  });

  return {
    serviceId,
    serviceName: def.name,
    ok: false,
    tasksInspected: 0,
    error: outcome.error || `${def.name} check failed`,
  };
}

function joinNaturalList(items: string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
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

  let body: {
    workflowId?: unknown;
    workflowName?: unknown;
    services?: unknown;
    instruction?: unknown;
    status?: unknown;
    orderedActions?: unknown;
    destinationResources?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (body.status === 'draft') {
    return NextResponse.json(
      {
        error:
          'This workflow is saved as a draft. Review, approve, and activate it before running.',
      },
      { status: 409 }
    );
  }

  if (body.status === 'paused') {
    return NextResponse.json(
      {
        error:
          'This workflow is currently paused. Resume or activate it before running.',
      },
      { status: 409 }
    );
  }

  const workflowName =
    typeof body.workflowName === 'string' && body.workflowName.trim()
      ? body.workflowName.trim().slice(0, 120)
      : 'Automation';
  const instruction =
    typeof body.instruction === 'string'
      ? body.instruction.trim().slice(0, 500)
      : '';

  const rawServices = Array.isArray(body.services) ? body.services : [];
  const services = Array.from(
    new Set(rawServices.filter(isValidGoogleServiceId))
  ).slice(0, 4);

  if (services.length === 0) {
    return NextResponse.json(
      {
        error:
          'This workflow is incomplete: at least one Google Workspace service is required before running.',
      },
      { status: 409 }
    );
  }

  if (Array.isArray(body.orderedActions) && body.orderedActions.length === 0) {
    return NextResponse.json(
      {
        error:
          'This workflow is incomplete: add at least one action step in the review screen before running.',
      },
      { status: 409 }
    );
  }

  const destList = Array.isArray(body.destinationResources)
    ? (body.destinationResources as { serviceId?: string; targetName?: string }[])
    : [];
  const parsedActions: StructuredOrderedAction[] = [];
  if (Array.isArray(body.orderedActions)) {
    for (const item of body.orderedActions.slice(0, 8)) {
      const candidate = item as {
        actionType?: unknown;
        description?: unknown;
        config?: unknown;
      };
      if (!candidate || !isAllowedActionId(candidate.actionType)) continue;
      const def = ACTION_BY_ID[candidate.actionType];
      parsedActions.push({
        stepNumber: parsedActions.length + 1,
        actionType: candidate.actionType,
        serviceId: def.serviceId,
        label: def.label,
        description:
          typeof candidate.description === 'string' &&
          candidate.description.trim()
            ? candidate.description.trim().slice(0, 300)
            : def.description,
        config:
          candidate.config && typeof candidate.config === 'object'
            ? (candidate.config as StructuredOrderedAction['config'])
            : {},
      });
    }
  }

  const checks = await Promise.all(
    services.map((serviceId) => runRealGoogleServiceCheck(session.uid, serviceId))
  );

  const succeededChecks = checks.filter((c) => c.ok);
  const failedChecks = checks.filter((c) => !c.ok);
  const tasksProcessed = checks.reduce((sum, c) => sum + c.tasksInspected, 0);

  // Never silently execute sending emails, overwriting files, deleting files, or modifying sensitive records:
  // queue explicit Approval Tasks instead when those actions are present and services passed inspection.
  const pendingApprovalTasks: {
    actionType: string;
    actionLabel: string;
    serviceId: GoogleServiceId;
    category: SensitiveApprovalCategory;
    summary: string;
    targetResource: string;
  }[] = [];

  const allOk = failedChecks.length === 0;
  if (allOk && parsedActions.length > 0) {
    for (const step of parsedActions) {
      if (!actionCreatesApprovalTask(step, instruction)) continue;
      const cats = getSensitiveCategoriesForAction(step, instruction);
      const category: SensitiveApprovalCategory =
        cats[0] ?? 'modify_sensitive_records';

      const targetFromCfg =
        typeof step.config.destinationFolder === 'string' &&
        !isPlaceholderTargetValue(step.config.destinationFolder)
          ? step.config.destinationFolder
          : typeof step.config.targetFolder === 'string' &&
              !isPlaceholderTargetValue(step.config.targetFolder)
            ? step.config.targetFolder
            : typeof step.config.spreadsheetName === 'string' &&
                !isPlaceholderTargetValue(step.config.spreadsheetName)
              ? step.config.spreadsheetName
              : typeof step.config.calendarName === 'string' &&
                  !isPlaceholderTargetValue(step.config.calendarName)
                ? step.config.calendarName
                : undefined;

      const matchingDest = destList.find(
        (d) =>
          d.serviceId === step.serviceId &&
          !isPlaceholderTargetValue(d.targetName)
      );
      const targetResource =
        targetFromCfg ||
        matchingDest?.targetName ||
        `${GOOGLE_INTEGRATION_BY_ID[step.serviceId].name} workspace`;

      pendingApprovalTasks.push({
        actionType: step.actionType,
        actionLabel: step.label,
        serviceId: step.serviceId,
        category,
        summary: `Approval needed for "${step.label}" targeting ${targetResource}. Confirm before applying this change.`,
        targetResource,
      });
    }
  }

  let summary: string;
  let errorDetail: string | undefined;

  if (allOk) {
    const phrases = succeededChecks
      .map((c) => c.phrase)
      .filter((p): p is string => Boolean(p));
    summary = `${workflowName} ran cleanly and ${joinNaturalList(phrases)}.`;
    if (pendingApprovalTasks.length > 0) {
      summary += ` Created ${pendingApprovalTasks.length} approval ${
        pendingApprovalTasks.length === 1 ? 'task' : 'tasks'
      } for your confirmation instead of changing sensitive items silently.`;
    }
  } else {
    const failureReasons = failedChecks
      .map((c) => c.error || `${c.serviceName} failed`)
      .slice(0, 2);
    errorDetail = failureReasons.join(' · ');
    summary = `${workflowName} failed because ${joinNaturalList(failureReasons)}.`;
  }

  const latestConnections = await listPublicIntegrationStatuses(session.uid);

  return NextResponse.json(
    {
      status: allOk ? 'succeeded' : 'failed',
      summary,
      tasksProcessed,
      errorDetail,
      pendingApprovalTasks,
      executedAtMs: Date.now(),
      connections: latestConnections,
    },
    { status: 200 }
  );
}
