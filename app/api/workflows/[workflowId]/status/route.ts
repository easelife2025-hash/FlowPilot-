import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { StructuredWorkflowSpec } from '@/lib/automations/planner-types';
import {
  buildStructuredSpecFromWorkflowData,
  evaluateWorkflowCompleteness,
  type SensitiveApprovalCategory,
} from '@/lib/automations/workflow-review';
import { evaluateGoogleAccountConnections } from '@/lib/server/workflow-schema-validator';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';
import { listFreshPublicIntegrationStatuses } from '@/lib/server/google-oauth';
import { checkBackendEngineHealth, getAdminFirestore } from '@/lib/server/firebase-admin';
import {
  ScheduleServiceError,
  getSchedulerInfrastructureStatus,
  mutateUserSchedule,
} from '@/lib/server/engine/scheduler';
import {
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
  verifySessionToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

const UpdateWorkflowStatusSchema = z
  .object({
    status: z.enum(['active', 'paused']),
  })
  .strict();

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ workflowId: string }> }
) {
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

  const { workflowId } = await context.params;
  if (!workflowId || !SAFE_ID_REGEX.test(workflowId)) {
    return NextResponse.json(
      { error: 'Invalid workflow identifier.' },
      { status: 400 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const parsed = UpdateWorkflowStatusSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Status must be "active" or "paused".' },
      { status: 400 }
    );
  }

  const targetStatus = parsed.data.status;

  try {
    const diagnostics = await checkBackendEngineHealth();
    const db = getAdminFirestore();
    const wfRef = db
      .collection('users')
      .doc(session.uid)
      .collection('workflows')
      .doc(workflowId);
    const wfSnap = await wfRef.get();

    if (!wfSnap.exists) {
      return NextResponse.json(
        { error: 'Workflow not found.' },
        { status: 404 }
      );
    }

    const rawWorkflow = wfSnap.data() as Record<string, unknown>;
    if (rawWorkflow.uid !== session.uid) {
      return NextResponse.json({ error: 'Permission denied.' }, { status: 403 });
    }

    if (targetStatus === 'active') {
      const services = Array.isArray(rawWorkflow.services)
        ? (rawWorkflow.services as GoogleServiceId[])
        : [];
      const approvedSensitiveCategories = Array.isArray(
        rawWorkflow.approvedSensitiveCategories
      )
        ? (rawWorkflow.approvedSensitiveCategories as SensitiveApprovalCategory[])
        : [];
      const spec = buildStructuredSpecFromWorkflowData({
        id: workflowId,
        name: String(rawWorkflow.name ?? 'Workflow'),
        instruction: String(rawWorkflow.instruction ?? ''),
        services,
        triggerType:
          typeof rawWorkflow.triggerType === 'string'
            ? rawWorkflow.triggerType
            : undefined,
        riskLevel:
          rawWorkflow.riskLevel === 'low' ||
          rawWorkflow.riskLevel === 'medium' ||
          rawWorkflow.riskLevel === 'high'
            ? rawWorkflow.riskLevel
            : undefined,
        scheduleLabel:
          typeof rawWorkflow.scheduleLabel === 'string'
            ? rawWorkflow.scheduleLabel
            : undefined,
        workflowPlan:
          rawWorkflow.workflowPlan && typeof rawWorkflow.workflowPlan === 'object'
            ? (rawWorkflow.workflowPlan as StructuredWorkflowSpec)
            : undefined,
      });

      const publicConnections = await listFreshPublicIntegrationStatuses(session.uid);
      const connectionCheck = evaluateGoogleAccountConnections(
        spec,
        publicConnections
      );
      const missingScopesByService: Partial<Record<GoogleServiceId, string[]>> = {};
      for (const svcId of spec.requiredGoogleIntegrations) {
        const missing = connectionCheck.services[svcId]?.missingScopes;
        if (missing && missing.length > 0) {
          missingScopesByService[svcId] = missing;
        }
      }

      const completeness = evaluateWorkflowCompleteness(
        spec,
        publicConnections,
        approvedSensitiveCategories,
        missingScopesByService
      );

      if (!completeness.isStructureComplete) {
        return NextResponse.json(
          {
            error:
              completeness.blockingIssues[0]?.message ||
              'Complete workflow configuration and approvals before resuming.',
            code: 'INCOMPLETE_WORKFLOW',
          },
          { status: 409 }
        );
      }

      if (!connectionCheck.allConnected) {
        return NextResponse.json(
          {
            error:
              completeness.blockingIssues[0]?.message ||
              'Reconnect required Google Workspace services and permissions before resuming.',
            code: 'GOOGLE_PERMISSIONS_MISSING',
          },
          { status: 409 }
        );
      }
    }

    const schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);
    const result = await mutateUserSchedule({
      uid: session.uid,
      scheduleId: workflowId,
      action: targetStatus === 'active' ? 'resume' : 'pause',
    });

    return NextResponse.json(
      {
        workflowStatus: result.workflowStatus,
        schedule: result.schedule,
        schedulerStatus,
      },
      { status: 200 }
    );
  } catch (err) {
    if (err instanceof ScheduleServiceError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : 'Could not update workflow status.',
      },
      { status: 500 }
    );
  }
}
