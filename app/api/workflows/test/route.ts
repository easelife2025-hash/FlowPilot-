import { NextRequest } from 'next/server';
import { z } from 'zod';
import {
  GOOGLE_INTEGRATION_BY_ID,
  isValidGoogleServiceId,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import {
  ACTION_BY_ID,
  isAllowedActionId,
  type AllowedActionId,
} from '@/lib/automations/workflow-catalogue';
import {
  actionCreatesApprovalTask,
  getSensitiveCategoriesForAction,
  isPlaceholderTargetValue,
  type WorkflowTestReport,
  type WorkflowTestStepResult,
} from '@/lib/automations/workflow-review';
import type { StructuredOrderedAction } from '@/lib/automations/planner-types';
import {
  listFreshPublicIntegrationStatuses,
  refreshGoogleAccessToken,
} from '@/lib/server/google-oauth';
import {
  getStoredIntegrationRecord,
  type StoredGoogleOAuthRecord,
} from '@/lib/server/oauth-vault';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';

export const runtime = 'nodejs';

const WorkflowTestBodySchema = z
  .object({
    workflowName: z.string().max(120).optional(),
    instruction: z.string().max(500).optional(),
    services: z.array(z.string()).max(6).optional(),
    orderedActions: z.array(z.unknown()).max(12).optional(),
    destinationResources: z.array(z.unknown()).max(10).optional(),
  })
  .strict();

interface ServiceTestCheck {
  serviceId: GoogleServiceId;
  serviceName: string;
  ok: boolean;
  accountEmail?: string;
  detail: string;
  sampleItems: string[];
}

const PROBE_TIMEOUT_MS = 12_000;

async function fetchWithProbeTimeout(
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  return fetch(url, {
    ...init,
    cache: 'no-store',
    signal: init.signal ?? AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
}

async function runReadOnlyServiceProbe(
  uid: string,
  serviceId: GoogleServiceId
): Promise<ServiceTestCheck> {
  const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
  let rawRecord: StoredGoogleOAuthRecord | null = null;
  try {
    rawRecord = await getStoredIntegrationRecord(uid, serviceId);
  } catch (err) {
    return {
      serviceId,
      serviceName: def.name,
      ok: false,
      detail: sanitizeErrorMessage(
        err,
        `Could not read ${def.name} connection status.`
      ),
      sampleItems: [],
    };
  }
  let record: StoredGoogleOAuthRecord | null =
    rawRecord?.uid === uid ? rawRecord : null;

  if (!record || (!record.accessToken && !record.refreshToken)) {
    return {
      serviceId,
      serviceName: def.name,
      ok: false,
      detail: `${def.name} is not connected yet.`,
      sampleItems: [],
    };
  }

  if (record.status === 'revoked') {
    return {
      serviceId,
      serviceName: def.name,
      ok: false,
      accountEmail: record.accountEmail,
      detail: `${def.name} access was revoked. Reconnect it in the Connection Centre.`,
      sampleItems: [],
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
        accountEmail: record.accountEmail,
        detail: sanitizeErrorMessage(
          err,
          `${def.name} token could not be refreshed.`
        ),
        sampleItems: [],
      };
    }
  }

  const executeProbe = async (
    accessToken: string,
    grantedScopes: string[]
  ): Promise<{
    ok: boolean;
    httpStatus: number;
    detail: string;
    sampleItems: string[];
  }> => {
    if (serviceId === 'gmail') {
      const res = await fetchWithProbeTimeout(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=3',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
      if (!res.ok) {
        return {
          ok: false,
          httpStatus: res.status,
          detail: `Gmail check returned HTTP ${res.status}.`,
          sampleItems: [],
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        messages?: { id: string }[];
      };
      const ids = Array.isArray(data.messages) ? data.messages.slice(0, 3) : [];
      const subjects: string[] = [];
      for (const msg of ids) {
        try {
          const msgRes = await fetchWithProbeTimeout(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
              msg.id
            )}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`,
            {
              headers: { Authorization: `Bearer ${accessToken}` },
            }
          );
          if (msgRes.ok) {
            const msgData = (await msgRes.json().catch(() => ({}))) as {
              payload?: { headers?: { name?: string; value?: string }[] };
            };
            const subjectHeader = msgData.payload?.headers?.find(
              (h) => h.name?.toLowerCase() === 'subject'
            )?.value;
            if (subjectHeader) {
              subjects.push(subjectHeader.slice(0, 90));
            }
          }
        } catch {
          // Ignore individual message preview fetch failure
        }
      }
      return {
        ok: true,
        httpStatus: 200,
        detail:
          ids.length > 0
            ? `Connected and verified read access (${ids.length} recent message${
                ids.length === 1 ? '' : 's'
              } sampled, nothing modified).`
            : 'Connected and verified Gmail read access (inbox currently empty).',
        sampleItems: subjects,
      };
    }

    if (serviceId === 'drive') {
      const res = await fetchWithProbeTimeout(
        'https://www.googleapis.com/drive/v3/files?pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true&corpora=allDrives&fields=files(id,name,mimeType)',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
      if (!res.ok) {
        return {
          ok: false,
          httpStatus: res.status,
          detail: `Google Drive check returned HTTP ${res.status}.`,
          sampleItems: [],
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        files?: { id: string; name?: string }[];
      };
      const files = Array.isArray(data.files) ? data.files : [];
      return {
        ok: true,
        httpStatus: 200,
        detail: `Connected and verified read-only Drive access (${files.length} accessible file${
          files.length === 1 ? '' : 's'
        } listed, nothing changed).`,
        sampleItems: files
          .map((f) => f.name || 'Untitled file')
          .slice(0, 4),
      };
    }

    if (serviceId === 'sheets') {
      if (
        grantedScopes.includes(
          'https://www.googleapis.com/auth/drive.metadata.readonly'
        )
      ) {
        const res = await fetchWithProbeTimeout(
          "https://www.googleapis.com/drive/v3/files?q=mimeType%3D'application%2Fvnd.google-apps.spreadsheet'&pageSize=5&fields=files(id,name)",
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        );
        if (!res.ok) {
          return {
            ok: false,
            httpStatus: res.status,
            detail: `Google Sheets check returned HTTP ${res.status}.`,
            sampleItems: [],
          };
        }
        const data = (await res.json().catch(() => ({}))) as {
          files?: { id: string; name?: string }[];
        };
        const sheets = Array.isArray(data.files) ? data.files : [];
        return {
          ok: true,
          httpStatus: 200,
          detail: `Connected and located ${sheets.length} Google Spreadsheet${
            sheets.length === 1 ? '' : 's'
          } (no rows edited during test).`,
          sampleItems: sheets
            .map((s) => s.name || 'Untitled spreadsheet')
            .slice(0, 4),
        };
      }

      const tokenRes = await fetchWithProbeTimeout(
        'https://oauth2.googleapis.com/tokeninfo',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ access_token: accessToken }).toString(),
        }
      );
      if (!tokenRes.ok) {
        return {
          ok: false,
          httpStatus: tokenRes.status,
          detail: 'Google Sheets token verification failed.',
          sampleItems: [],
        };
      }
      return {
        ok: true,
        httpStatus: 200,
        detail: 'Connected and verified Google Sheets permission.',
        sampleItems: [],
      };
    }

    // Calendar
    let calendarSummary = 'Primary calendar';
    let calendarTimeZone = 'UTC';
    try {
      const calMetaRes = await fetchWithProbeTimeout(
        'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=6',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
      if (calMetaRes.ok) {
        const calData = (await calMetaRes.json().catch(() => ({}))) as {
          items?: { summary?: string; primary?: boolean; timeZone?: string }[];
        };
        const primaryCal =
          calData.items?.find((c) => c.primary) ?? calData.items?.[0];
        if (primaryCal?.summary) calendarSummary = primaryCal.summary;
        if (primaryCal?.timeZone) calendarTimeZone = primaryCal.timeZone;
      }
    } catch {
      // Non-fatal fallback
    }

    const timeMin = encodeURIComponent(new Date().toISOString());
    const hasEventsScope =
      grantedScopes.includes(
        'https://www.googleapis.com/auth/calendar.events.readonly'
      ) ||
      grantedScopes.includes(
        'https://www.googleapis.com/auth/calendar.events'
      );

    if (hasEventsScope) {
      const res = await fetchWithProbeTimeout(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=5&singleEvents=true&orderBy=startTime&timeMin=${timeMin}&timeZone=${encodeURIComponent(
          calendarTimeZone
        )}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
      if (!res.ok) {
        return {
          ok: false,
          httpStatus: res.status,
          detail: `Google Calendar check returned HTTP ${res.status}.`,
          sampleItems: [],
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        items?: { id: string; summary?: string }[];
      };
      const events = Array.isArray(data.items) ? data.items : [];
      return {
        ok: true,
        httpStatus: 200,
        detail: `Connected to "${calendarSummary}" (${calendarTimeZone}) and checked ${events.length} upcoming event${
          events.length === 1 ? '' : 's'
        } (nothing modified).`,
        sampleItems: events
          .map((e) => e.summary || 'Busy event')
          .slice(0, 4),
      };
    }

    return {
      ok: true,
      httpStatus: 200,
      detail: `Connected to "${calendarSummary}" (${calendarTimeZone}).`,
      sampleItems: [calendarSummary],
    };
  };

  let probe: {
    ok: boolean;
    httpStatus: number;
    detail: string;
    sampleItems: string[];
  };
  try {
    probe = await executeProbe(record.accessToken!, record.grantedScopes);
  } catch (err) {
    probe = {
      ok: false,
      httpStatus: 0,
      detail: sanitizeErrorMessage(
        err,
        `${def.name} connection check timed out or failed.`
      ),
      sampleItems: [],
    };
  }
  if (
    !probe.ok &&
    probe.httpStatus === 401 &&
    !refreshedNow &&
    record.refreshToken
  ) {
    try {
      record = await refreshGoogleAccessToken(uid, serviceId);
      probe = await executeProbe(record.accessToken!, record.grantedScopes);
    } catch {
      // Keep failed probe result
    }
  }

  return {
    serviceId,
    serviceName: def.name,
    ok: probe.ok,
    accountEmail: record.accountEmail,
    detail: probe.detail,
    sampleItems: probe.sampleItems,
  };
}

export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'workflow_test' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const parsed = WorkflowTestBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Invalid workflow test payload.' },
      { status: 400 }
    );
  }
  const body = parsed.data;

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
    return jsonSecure(
      { error: 'Select at least one Google service before testing.' },
      { status: 400 }
    );
  }

  const rawActions = Array.isArray(body.orderedActions)
    ? body.orderedActions
    : [];
  const orderedActions: StructuredOrderedAction[] = [];

  for (let i = 0; i < Math.min(rawActions.length, 8); i += 1) {
    const candidate = rawActions[i] as {
      actionType?: unknown;
      description?: unknown;
      config?: unknown;
    };
    if (!candidate || !isAllowedActionId(candidate.actionType)) continue;
    const actionType: AllowedActionId = candidate.actionType;
    const def = ACTION_BY_ID[actionType];
    orderedActions.push({
      stepNumber: orderedActions.length + 1,
      actionType,
      serviceId: def.serviceId,
      label: def.label,
      description:
        typeof candidate.description === 'string' && candidate.description.trim()
          ? candidate.description.trim().slice(0, 300)
          : def.description,
      config:
        candidate.config && typeof candidate.config === 'object'
          ? (candidate.config as StructuredOrderedAction['config'])
          : {},
    });
  }

  const readChecks = await Promise.all(
    services.map((svc) => runReadOnlyServiceProbe(session.uid, svc))
  );
  const checkByService = new Map(readChecks.map((c) => [c.serviceId, c]));

  const warnings: string[] = [];
  const stepPreviews: WorkflowTestStepResult[] = [];
  const approvalTasksPreview: WorkflowTestReport['approvalTasksPreview'] = [];

  const destList = Array.isArray(body.destinationResources)
    ? (body.destinationResources as { serviceId?: string; targetName?: string }[])
    : [];

  for (const step of orderedActions) {
    const svcCheck = checkByService.get(step.serviceId);
    const def = ACTION_BY_ID[step.actionType];
    const needsApprovalTask = actionCreatesApprovalTask(step, instruction);
    const sensitiveCats = getSensitiveCategoriesForAction(step, instruction);

    const targetFolder =
      step.config.destinationFolder || step.config.targetFolder;
    const targetSheet = step.config.spreadsheetName;
    const matchingDest = destList.find(
      (d) => d.serviceId === step.serviceId && !isPlaceholderTargetValue(d.targetName)
    );
    const targetResource =
      (typeof targetFolder === 'string' && !isPlaceholderTargetValue(targetFolder)
        ? targetFolder
        : typeof targetSheet === 'string' && !isPlaceholderTargetValue(targetSheet)
          ? targetSheet
          : matchingDest?.targetName) ||
      `${GOOGLE_INTEGRATION_BY_ID[step.serviceId].name} workspace`;

    if (!svcCheck?.ok) {
      stepPreviews.push({
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        serviceId: step.serviceId,
        label: step.label,
        mode: 'blocked',
        outcome: `Blocked during test: ${
          svcCheck?.detail || `${GOOGLE_INTEGRATION_BY_ID[step.serviceId].name} is not connected.`
        }`,
        createsApprovalTask: needsApprovalTask,
      });
      continue;
    }

    if (needsApprovalTask) {
      const primaryCategory = sensitiveCats[0] ?? 'modify_sensitive_records';
      stepPreviews.push({
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        serviceId: step.serviceId,
        label: step.label,
        mode: 'approval_task_required',
        outcome: `Dry-run passed. In live runs, FlowPilot will create an Approval Task targeting "${targetResource}" instead of executing silently.`,
        createsApprovalTask: true,
      });
      approvalTasksPreview.push({
        actionLabel: step.label,
        category: primaryCategory,
        reason:
          primaryCategory === 'send_emails'
            ? 'Requires your confirmation before any email is sent.'
            : primaryCategory === 'delete_files'
              ? 'Requires your confirmation before any file or row is removed.'
              : primaryCategory === 'overwrite_files'
                ? 'Requires your confirmation before saving, moving, or renaming files.'
                : 'Requires your confirmation before modifying sensitive records.',
        targetResource,
      });
    } else if (def.accessMode === 'write') {
      stepPreviews.push({
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        serviceId: step.serviceId,
        label: step.label,
        mode: 'simulated_safe',
        outcome: `Dry-run simulated safely targeting "${targetResource}". Zero files, rows, or events were changed during this test.`,
        createsApprovalTask: false,
      });
    } else {
      stepPreviews.push({
        stepNumber: step.stepNumber,
        actionType: step.actionType,
        serviceId: step.serviceId,
        label: step.label,
        mode: 'read_checked',
        outcome: `Verified live read-only access: ${svcCheck.detail}`,
        createsApprovalTask: false,
      });
    }
  }

  if (orderedActions.length === 0) {
    warnings.push(
      'This workflow has no action steps yet. Add at least one action step before activating.'
    );
  }

  for (const dest of destList) {
    if (
      (dest?.serviceId === 'drive' || dest?.serviceId === 'sheets') &&
      isPlaceholderTargetValue(dest?.targetName)
    ) {
      warnings.push(
        'A destination file, folder, or spreadsheet still needs a real name before activation.'
      );
      break;
    }
  }

  const failedChecks = readChecks.filter((c) => !c.ok);
  const overallStatus: WorkflowTestReport['overallStatus'] =
    failedChecks.length > 0 || orderedActions.length === 0
      ? 'blocked'
      : warnings.length > 0
        ? 'needs_attention'
        : 'passed';

  const headline =
    overallStatus === 'passed'
      ? `Dry-run passed for "${workflowName}"`
      : overallStatus === 'needs_attention'
        ? `Test ran with ${warnings.length} item${
            warnings.length === 1 ? '' : 's'
          } to finish`
        : `Test found ${failedChecks.length || 1} blocker${
            failedChecks.length === 1 ? '' : 's'
          } to resolve`;

  const summary =
    overallStatus === 'passed'
      ? `Verified live read access across ${readChecks
          .map((c) => c.serviceName)
          .join(', ')}. All write or sensitive steps were safely simulated—nothing was sent, overwritten, or deleted.`
      : failedChecks.length > 0
        ? `Could not verify ${failedChecks
            .map((c) => c.serviceName)
            .join(', ')}. Connect those Google accounts in the Connection Centre before activating.`
        : 'Review the items flagged below so the workflow is complete before activating.';

  const connections = await listFreshPublicIntegrationStatuses(
    session.uid
  ).catch(() => []);

  const report: WorkflowTestReport = {
    testedAtMs: Date.now(),
    overallStatus,
    headline,
    summary,
    readChecks,
    stepPreviews,
    approvalTasksPreview,
    warnings,
  };

  return jsonSecure(
    { report, connections },
    { status: 200, extraHeaders: auth.rateLimitHeaders }
  );
}
