import { NextRequest } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';
import { getAdminFirestore } from '@/lib/server/firebase-admin';
import {
  BackendEngineError,
  retryWorkflowExecution,
} from '@/lib/server/engine/runner';
import {
  buildDriveCompletionNarrative,
  createEmptyDriveReport,
  parseClassificationFolderMapping,
  planDriveOperations,
} from '@/lib/server/engine/drive-automation';
import {
  parseDriveOrganizationRules,
  type DriveUserClarificationDecision,
} from '@/lib/engine/drive-types';
import type {
  WorkflowExecutionCheckpoint,
  WorkflowExecutionRecord,
} from '@/lib/server/engine/types';
import type { StructuredWorkflowSpec } from '@/lib/automations/planner-types';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  isValidResourceId,
  jsonSecure,
  requireApiSession,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';

export const runtime = 'nodejs';
export const maxDuration = 60;

const DriveDecisionItemSchema = z
  .object({
    fileId: z.string().trim().min(1).max(160),
    action: z.enum(['assign', 'skip']),
    category: z.string().trim().min(1).max(60).optional(),
    targetFolder: z.string().trim().min(1).max(160).optional(),
  })
  .strict();

const DriveDecisionBodySchema = z
  .object({
    decisions: z.array(DriveDecisionItemSchema).min(1).max(50),
    approveAndResume: z.boolean().optional(),
  })
  .strict();

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ executionId: string }> }
) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'api_write' });
  if (!auth.ok) return auth.response;
  const { session, rateLimitHeaders } = auth;

  const { executionId } = await context.params;
  const cleanId = typeof executionId === 'string' ? executionId.trim() : '';
  if (!isValidResourceId(cleanId)) {
    return jsonSecure(
      { error: 'Invalid executionId' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  let bodyRaw: unknown;
  try {
    bodyRaw = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON payload' },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  const parsed = DriveDecisionBodySchema.safeParse(bodyRaw);
  if (!parsed.success) {
    return jsonSecure(
      {
        error:
          parsed.error.issues[0]?.message ||
          'Invalid Drive classification decision payload.',
      },
      { status: 400, extraHeaders: rateLimitHeaders }
    );
  }

  try {
    const db = getAdminFirestore();
    const execRef = db
      .collection('users')
      .doc(session.uid)
      .collection('executions')
      .doc(cleanId);
    const execSnap = await execRef.get();

    if (!execSnap.exists) {
      return jsonSecure(
        { error: 'Execution record not found.' },
        { status: 404, extraHeaders: rateLimitHeaders }
      );
    }

    const execData = execSnap.data() as WorkflowExecutionRecord & {
      checkpoint?: Partial<WorkflowExecutionCheckpoint>;
    };

    if (execData.uid !== session.uid) {
      void recordSecurityAuditLog({
        uid: session.uid,
        category: 'access_control',
        action: 'execution_ownership_denied',
        outcome: 'blocked',
        serviceId: 'drive',
        resourceType: 'execution',
        resourceId: cleanId,
        summary: 'Blocked Drive decision mutation because execution owner did not match authenticated session.',
      });
      return jsonSecure(
        { error: 'Permission denied.' },
        { status: 403, extraHeaders: rateLimitHeaders }
      );
    }

    if (
      execData.status === 'running' ||
      execData.status === 'queued' ||
      execData.status === 'succeeded'
    ) {
      return jsonSecure(
        {
          error:
            'Clarification choices can only be updated while an execution is waiting for approval or paused on retry.',
        },
        { status: 409, extraHeaders: rateLimitHeaders }
      );
    }

    const workflowSnap = await db
      .collection('users')
      .doc(session.uid)
      .collection('workflows')
      .doc(execData.workflowId)
      .get();
    const workflowRaw = workflowSnap.exists
      ? (workflowSnap.data() as { workflowPlan?: StructuredWorkflowSpec })
      : {};
    const spec = workflowRaw.workflowPlan;
    const classifyCfg =
      spec?.orderedActions.find(
        (a) => a.actionType === 'drive_classify_documents'
      )?.config ?? {};
    const organizeCfg =
      spec?.orderedActions.find(
        (a) => a.actionType === 'drive_organize_or_rename_file'
      )?.config ?? {};

    const { folderMapping } = parseClassificationFolderMapping(
      classifyCfg.categories ?? organizeCfg.categories,
      classifyCfg.classificationFolders ?? organizeCfg.classificationFolders
    );

    const nowMs = Date.now();
    const checkpoint = execData.checkpoint ?? {};
    const mergedDecisions: Record<string, DriveUserClarificationDecision> = {
      ...(execData.driveUserDecisions ?? {}),
      ...(checkpoint.driveUserDecisions ?? {}),
    };

    for (const item of parsed.data.decisions) {
      const resolvedFolder =
        item.action === 'skip'
          ? undefined
          : item.targetFolder?.trim() ||
            (item.category
              ? folderMapping[item.category.trim().toLowerCase()] ||
                item.category.trim()
              : undefined);
      if (item.action === 'assign' && !resolvedFolder) {
        return jsonSecure(
          {
            error: `Please select a category or target folder for file ${item.fileId}.`,
          },
          { status: 400, extraHeaders: rateLimitHeaders }
        );
      }
      mergedDecisions[item.fileId] = {
        fileId: item.fileId,
        action: item.action,
        ...(item.category ? { category: item.category.trim().toLowerCase() } : {}),
        ...(resolvedFolder ? { targetFolder: resolvedFolder } : {}),
        decidedAtMs: nowMs,
      };
    }

    const driveFiles = checkpoint.driveFiles ?? [];
    const classifications =
      checkpoint.driveClassifications ??
      execData.driveClassifications ??
      execData.driveReport?.classifications ??
      [];
    const duplicateGroups =
      checkpoint.driveDuplicateGroups ??
      execData.driveReport?.duplicateGroups ??
      [];

    const updatedClassifications = classifications.map((cls) => {
      const decision = mergedDecisions[cls.fileId];
      if (!decision) return cls;
      if (decision.action === 'skip') {
        return {
          ...cls,
          uncertain: false,
          userSkipped: true,
        };
      }
      return {
        ...cls,
        uncertain: false,
        userSkipped: false,
        userSelectedCategory: decision.category,
        userSelectedFolder: decision.targetFolder,
        suggestedFolder: decision.targetFolder || cls.suggestedFolder,
      };
    });

    const updatedPlanned =
      driveFiles.length > 0
        ? planDriveOperations({
            files: driveFiles,
            rules: parseDriveOrganizationRules(organizeCfg.organizationRules),
            defaultTargetFolder:
              typeof organizeCfg.targetFolder === 'string'
                ? organizeCfg.targetFolder
                : undefined,
            namingPattern:
              typeof organizeCfg.namingPattern === 'string' &&
              organizeCfg.namingPattern.trim()
                ? organizeCfg.namingPattern.trim()
                : undefined,
            suggestions: checkpoint.driveSuggestions,
            classifications: updatedClassifications,
            duplicateGroups,
            userDecisions: mergedDecisions,
            folderMapping,
            askWhenUncertain: classifyCfg.askWhenUncertain !== false,
            skipDuplicates: organizeCfg.skipDuplicates !== false,
            respectOwnership: organizeCfg.respectOwnership !== false,
          })
        : (execData.drivePreview ?? []).map((op) => {
            const decision = mergedDecisions[op.fileId];
            if (!decision) return op;
            if (decision.action === 'skip') {
              return {
                ...op,
                actionKind: 'noop' as const,
                uncertain: false,
                userDecision: 'skip' as const,
                skipReason: 'Skipped by your selection.',
              };
            }
            return {
              ...op,
              actionKind: 'move' as const,
              uncertain: false,
              targetFolderName: decision.targetFolder || op.targetFolderName,
              classificationCategory:
                decision.category || op.classificationCategory,
              userDecision: 'assign' as const,
              userSelectedCategory: decision.category,
              userSelectedFolder: decision.targetFolder,
              skipReason: undefined,
            };
          });

    const baseReport = execData.driveReport ?? createEmptyDriveReport();
    const updatedReport = {
      ...baseReport,
      classifications: updatedClassifications,
      plannedOperations: updatedPlanned,
      uncertainCount: updatedPlanned.filter(
        (o) => o.actionKind === 'needs_clarification'
      ).length,
      duplicateSkippedCount: updatedPlanned.filter(
        (o) => o.actionKind === 'skip_duplicate'
      ).length,
      skippedPermissionCount: updatedPlanned.filter(
        (o) => o.actionKind === 'skip_permission'
      ).length,
    };
    updatedReport.completionSummary = buildDriveCompletionNarrative({
      report: updatedReport,
      status: 'awaiting_approval',
    });

    const batch = db.batch();
    batch.set(
      execRef,
      {
        driveUserDecisions: mergedDecisions,
        driveClassifications: updatedClassifications.slice(0, 50),
        drivePreview: updatedPlanned.slice(0, 50),
        driveReport: updatedReport,
        summary:
          updatedReport.completionSummary ||
          `Updated folder choices for ${parsed.data.decisions.length} file(s).`,
        checkpoint: {
          ...checkpoint,
          driveUserDecisions: mergedDecisions,
          driveClassifications: updatedClassifications.slice(0, 50),
          drivePlannedOperations: updatedPlanned.slice(0, 50),
          driveReport: updatedReport,
          updatedAtMs: nowMs,
        },
        hasCheckpoint: true,
        updatedAtMs: nowMs,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (parsed.data.approveAndResume) {
      const tasksSnap = await db
        .collection('users')
        .doc(session.uid)
        .collection('approvalTasks')
        .where('workflowId', '==', execData.workflowId)
        .where('status', '==', 'pending')
        .limit(10)
        .get();
      for (const taskDoc of tasksSnap.docs) {
        const taskData = taskDoc.data() as { actionType?: string };
        if (taskData.actionType === 'drive_organize_or_rename_file') {
          batch.update(taskDoc.ref, {
            status: 'approved',
            decidedAtMs: nowMs,
            decidedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
      }
    }

    await batch.commit();

    void recordSecurityAuditLog({
      uid: session.uid,
      category: 'workflow',
      action: 'drive_decisions_saved',
      outcome: 'allowed',
      serviceId: 'drive',
      resourceType: 'execution',
      resourceId: cleanId,
      summary: `Saved ${parsed.data.decisions.length} Drive folder decision(s) (resume=${Boolean(parsed.data.approveAndResume)}).`,
    });

    if (parsed.data.approveAndResume) {
      const resumed = await retryWorkflowExecution({
        uid: session.uid,
        executionId: cleanId,
      });
      return jsonSecure(
        {
          execution: resumed,
          decisionsSaved: parsed.data.decisions.length,
        },
        { status: 200, extraHeaders: rateLimitHeaders }
      );
    }

    const refreshed = await execRef.get();
    return jsonSecure(
      {
        execution: refreshed.data(),
        decisionsSaved: parsed.data.decisions.length,
      },
      { status: 200, extraHeaders: rateLimitHeaders }
    );
  } catch (err) {
    if (err instanceof BackendEngineError) {
      return jsonSecure(
        {
          error: sanitizeErrorMessage(err.message),
          code: err.code,
          diagnostics: err.diagnostics,
        },
        { status: err.status, extraHeaders: rateLimitHeaders }
      );
    }
    return jsonSecure(
      {
        error: sanitizeErrorMessage(
          err,
          'Failed to save Drive clarification decisions.'
        ),
      },
      { status: 500, extraHeaders: rateLimitHeaders }
    );
  }
}
