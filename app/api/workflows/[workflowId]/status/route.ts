import { NextRequest } from 'next/server';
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
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  isValidResourceId,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';

const UpdateWorkflowStatusSchema = z
  .object({
    status: z.enum(['active', 'paused']),
  })
  .strict();

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ workflowId: string }> }
) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  const { workflowId } = await context.params;
  if (!isValidResourceId(workflowId)) {
    return jsonSecure(
      { error: 'Invalid workflow identifier.' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON body' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const parsed = UpdateWorkflowStatusSchema.safeParse(body);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Status must be "active" or "paused".' },
      { status: 400, extraHeaders: rateLimitHeaders }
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
      return jsonSecure(
        { error: 'Workflow not found.' },
        { status: 404, extraHeaders: rateLimitHeaders }
      );
    }

    const rawWorkflow = wfSnap.data() as Record<string, unknown>;
    if (rawWorkflow.uid !== session.uid) {
      void recordSecurityAuditLog({
        uid: session.uid,
        category: 'access_control',
        action: 'workflow_ownership_denied',
        outcome: 'blocked',
        resourceType: 'workflow',
        resourceId: workflowId,
        summary: 'Blocked workflow status mutation because stored owner did not match authenticated session.',
      });
      return jsonSecure(
        { error: 'Permission denied.' },
        { status: 403, extraHeaders: rateLimitHeaders }
      );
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
        return jsonSecure(
          {
            error:
              completeness.blockingIssues[0]?.message ||
              'Complete workflow configuration and approvals before resuming.',
            code: 'INCOMPLETE_WORKFLOW',
          },
          { status: 409, extraHeaders: rateLimitHeaders }
        );
      }

      if (!connectionCheck.allConnected) {
        return jsonSecure(
          {
            error:
              completeness.blockingIssues[0]?.message ||
              'Reconnect required Google Workspace services and permissions before resuming.',
            code: 'GOOGLE_PERMISSIONS_MISSING',
          },
          { status: 409, extraHeaders: rateLimitHeaders }
        );
      }
    }

    const schedulerStatus = await getSchedulerInfrastructureStatus(diagnostics);
    const result = await mutateUserSchedule({
      uid: session.uid,
      scheduleId: workflowId,
      action: targetStatus === 'active' ? 'resume' : 'pause',
    });

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'workflow',
      action: 'workflow_status_updated',
      outcome: 'allowed',
      resourceType: 'workflow',
      resourceId: workflowId,
      summary: `Updated workflow status to "${result.workflowStatus}".`,
    });

    return jsonSecure(
      {
        workflowStatus: result.workflowStatus,
        schedule: result.schedule,
        schedulerStatus,
      },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    if (err instanceof ScheduleServiceError) {
      return jsonSecure(
        { error: sanitizeErrorMessage(err.message), code: err.code },
        { status: err.status, extraHeaders: rateLimitHeaders }
      );
    }
    return jsonSecure(
      {
        error: sanitizeErrorMessage(err, 'Could not update workflow status.'),
      },
      { status: 500, extraHeaders: rateLimitHeaders }
    );
  }
}
