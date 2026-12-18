'use client';

import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Timestamp,
} from 'firebase/firestore';
import {
  isValidGoogleServiceId,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import type { StructuredWorkflowSpec } from '@/lib/automations/planner-types';
import type { SensitiveApprovalCategory, WorkflowApprovalTask } from '@/lib/automations/workflow-review';
import { normalizeConditionalLogic } from '@/lib/engine/condition-validator';
import {
  getFirebaseDb,
  handleFirestoreError,
  isFirestoreOfflineError,
  isFirestoreQuotaError,
  OperationType,
} from './client';

export type WorkflowStatus = 'draft' | 'active' | 'paused';
export type WorkflowExecutionStatus =
  | 'succeeded'
  | 'failed'
  | 'awaiting_approval';

export interface WorkflowItem {
  uid: string;
  id: string;
  name: string;
  instruction: string;
  services: GoogleServiceId[];
  status: WorkflowStatus;
  triggerType?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  scheduleLabel?: string;
  workflowPlan?: StructuredWorkflowSpec;
  approvedSensitiveCategories?: SensitiveApprovalCategory[];
  approvedAtMs?: number;
  lastExecutionAtMs?: number;
  lastExecutionStatus?: WorkflowExecutionStatus;
  lastExecutionSummary?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WorkflowActivityItem {
  uid: string;
  id: string;
  workflowId: string;
  workflowName: string;
  services: GoogleServiceId[];
  status: WorkflowExecutionStatus;
  summary: string;
  tasksProcessed: number;
  errorDetail?: string;
  executedAtMs: number;
}

export interface AutomationOverviewStats {
  activeAutomations: number;
  totalSuccessfulExecutions: number;
  failedExecutions: number;
  tasksProcessed: number;
}

export interface LoadDashboardDataResult {
  workflows: WorkflowItem[];
  activity: WorkflowActivityItem[];
  approvalTasks: WorkflowApprovalTask[];
  permissionError: boolean;
  offlineError: boolean;
  error: string | null;
}

const VALID_SENSITIVE_CATEGORIES: ReadonlySet<SensitiveApprovalCategory> =
  new Set([
    'send_emails',
    'overwrite_files',
    'delete_files',
    'modify_sensitive_records',
  ]);

function sanitizeSensitiveCategories(
  raw: unknown
): SensitiveApprovalCategory[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw.filter(
    (item): item is SensitiveApprovalCategory =>
      typeof item === 'string' &&
      VALID_SENSITIVE_CATEGORIES.has(item as SensitiveApprovalCategory)
  );
  return Array.from(new Set(cleaned)).slice(0, 4);
}

function sanitizeWorkflowPlanForStorage(
  plan: StructuredWorkflowSpec | undefined
): StructuredWorkflowSpec | undefined {
  if (!plan || typeof plan !== 'object') return undefined;
  return {
    id: String(plan.id || 'plan').slice(0, 128),
    workflowName: String(plan.workflowName || 'Automation').slice(0, 120),
    description: String(plan.description || plan.instructionSummary || 'Automation workflow').slice(0, 500),
    instructionSummary: String(plan.instructionSummary || plan.description || 'Automation workflow').slice(0, 500),
    triggerType: plan.triggerType,
    triggerLabel: String(plan.triggerLabel || 'Trigger').slice(0, 140),
    triggerConfig: plan.triggerConfig && typeof plan.triggerConfig === 'object' ? plan.triggerConfig : {},
    requiredGoogleIntegrations: sanitizeServices(plan.requiredGoogleIntegrations ?? []),
    conditions: Array.isArray(plan.conditions)
      ? plan.conditions.map((c) => String(c).slice(0, 240)).slice(0, 8)
      : ['Matches configured workflow trigger rules.'],
    orderedActions:
      Array.isArray(plan.orderedActions) && plan.orderedActions.length > 0
        ? plan.orderedActions.slice(0, 8).map((step, idx) => ({
            stepNumber: idx + 1,
            actionType: step.actionType,
            serviceId: step.serviceId,
            label: String(step.label || 'Action').slice(0, 120),
            description: String(step.description || 'Action step').slice(0, 300),
            config: step.config && typeof step.config === 'object' ? step.config : {},
            ...(step.branch === 'then' || step.branch === 'else'
              ? { branch: step.branch }
              : {}),
            ...(typeof step.conditionRuleId === 'string' &&
            step.conditionRuleId.trim().length > 0
              ? { conditionRuleId: step.conditionRuleId.trim().slice(0, 64) }
              : {}),
          }))
        : [],
    inputData:
      Array.isArray(plan.inputData) && plan.inputData.length > 0
        ? plan.inputData.map((d) => String(d).slice(0, 180)).slice(0, 10)
        : ['Matching Google Workspace items.'],
    destinationResources:
      Array.isArray(plan.destinationResources) && plan.destinationResources.length > 0
        ? plan.destinationResources.slice(0, 6).map((d) => ({
            serviceId: d.serviceId,
            resourceType: String(d.resourceType || 'Workspace resource').slice(0, 80),
            targetName: String(d.targetName || 'Selected during workflow setup').slice(0, 140),
            detail: String(d.detail || 'Accessed by workflow.').slice(0, 240),
          }))
        : [],
    executionSchedule: {
      mode: plan.executionSchedule?.mode ?? 'event_driven',
      intervalLabel: String(plan.executionSchedule?.intervalLabel || 'On trigger').slice(0, 80),
      frequencySummary: String(plan.executionSchedule?.frequencySummary || 'Runs when triggered.').slice(0, 180),
      ...(typeof plan.executionSchedule?.timezone === 'string' &&
      plan.executionSchedule.timezone.trim()
        ? { timezone: plan.executionSchedule.timezone.trim().slice(0, 80) }
        : {}),
      ...(typeof plan.executionSchedule?.timeOfDay === 'string' &&
      plan.executionSchedule.timeOfDay.trim()
        ? { timeOfDay: plan.executionSchedule.timeOfDay.trim().slice(0, 20) }
        : {}),
      ...(typeof plan.executionSchedule?.runAtIso === 'string' &&
      plan.executionSchedule.runAtIso.trim()
        ? { runAtIso: plan.executionSchedule.runAtIso.trim().slice(0, 40) }
        : {}),
      ...(typeof plan.executionSchedule?.minuteOfHour === 'number' &&
      Number.isFinite(plan.executionSchedule.minuteOfHour)
        ? {
            minuteOfHour: Math.max(
              0,
              Math.min(59, Math.round(plan.executionSchedule.minuteOfHour))
            ),
          }
        : {}),
      ...(Array.isArray(plan.executionSchedule?.daysOfWeek) &&
      plan.executionSchedule.daysOfWeek.length > 0
        ? {
            daysOfWeek: plan.executionSchedule.daysOfWeek
              .map((d) => Number(d))
              .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
              .slice(0, 7),
          }
        : {}),
      ...(typeof plan.executionSchedule?.dayOfMonth === 'number' &&
      Number.isFinite(plan.executionSchedule.dayOfMonth)
        ? {
            dayOfMonth: Math.max(
              1,
              Math.min(31, Math.round(plan.executionSchedule.dayOfMonth))
            ),
          }
        : {}),
      ...(plan.executionSchedule?.customKind
        ? { customKind: plan.executionSchedule.customKind }
        : {}),
      ...(typeof plan.executionSchedule?.intervalValue === 'number' &&
      Number.isFinite(plan.executionSchedule.intervalValue)
        ? {
            intervalValue: Math.max(
              1,
              Math.min(365, Math.round(plan.executionSchedule.intervalValue))
            ),
          }
        : {}),
      ...(plan.executionSchedule?.intervalUnit
        ? { intervalUnit: plan.executionSchedule.intervalUnit }
        : {}),
      ...(typeof plan.executionSchedule?.cronExpression === 'string' &&
      plan.executionSchedule.cronExpression.trim()
        ? {
            cronExpression: plan.executionSchedule.cronExpression
              .trim()
              .slice(0, 64),
          }
        : {}),
    },
    approvalRequirements: {
      requiresExplicitActivation: true,
      requiresHumanReviewBeforeExecution: Boolean(
        plan.approvalRequirements?.requiresHumanReviewBeforeExecution
      ),
      requiredApprovalSteps:
        Array.isArray(plan.approvalRequirements?.requiredApprovalSteps) &&
        plan.approvalRequirements.requiredApprovalSteps.length > 0
          ? plan.approvalRequirements.requiredApprovalSteps
              .map((s) => String(s).slice(0, 220))
              .slice(0, 8)
          : ['Explicit user approval and activation required before running.'],
      permissions: Array.isArray(plan.approvalRequirements?.permissions)
        ? plan.approvalRequirements.permissions.slice(0, 4)
        : [],
    },
    riskClassification: {
      level: plan.riskClassification?.level ?? 'low',
      summary: String(
        plan.riskClassification?.summary || 'Review actions and target destinations.'
      ).slice(0, 260),
      factors:
        Array.isArray(plan.riskClassification?.factors) &&
        plan.riskClassification.factors.length > 0
          ? plan.riskClassification.factors.map((f) => String(f).slice(0, 220)).slice(0, 6)
          : ['Only items matching your conditions are processed.'],
    },
    ...(plan.duplicateHandling
      ? {
          duplicateHandling: {
            enabled: Boolean(plan.duplicateHandling.enabled),
            matchBy: plan.duplicateHandling.matchBy || 'message_and_checksum',
            skipSilent: Boolean(plan.duplicateHandling.skipSilent),
            summary: String(
              plan.duplicateHandling.summary ||
                'Skip previously processed items automatically.'
            ).slice(0, 240),
          },
        }
      : {}),
    ...(plan.errorHandling
      ? {
          errorHandling: {
            maxRetries: Math.max(
              0,
              Math.min(5, Number(plan.errorHandling.maxRetries ?? 2))
            ),
            fallbackBehavior:
              plan.errorHandling.fallbackBehavior || 'fallback_folder',
            ...(typeof plan.errorHandling.fallbackFolderName === 'string' &&
            plan.errorHandling.fallbackFolderName.trim()
              ? {
                  fallbackFolderName: plan.errorHandling.fallbackFolderName
                    .trim()
                    .slice(0, 140),
                }
              : {}),
            notifyOnFailure: Boolean(plan.errorHandling.notifyOnFailure),
            summary: String(
              plan.errorHandling.summary ||
                'Retry transient failures and preserve completed checkpoints.'
            ).slice(0, 240),
          },
        }
      : {}),
    ...(typeof plan.additionalInstructions === 'string' &&
    plan.additionalInstructions.trim().length > 0
      ? {
          additionalInstructions: plan.additionalInstructions
            .trim()
            .slice(0, 1000),
        }
      : {}),
    ...(Array.isArray(plan.unsupportedNotes) &&
    plan.unsupportedNotes.length > 0
      ? {
          unsupportedNotes: plan.unsupportedNotes
            .map((n) => String(n).trim().slice(0, 260))
            .filter(Boolean)
            .slice(0, 8),
        }
      : {}),
    ...(() => {
      const normalizedLogic = normalizeConditionalLogic(
        plan.conditionLogic,
        Array.isArray(plan.orderedActions) ? plan.orderedActions.length : 8
      );
      return normalizedLogic ? { conditionLogic: normalizedLogic } : {};
    })(),
  };
}

function timestampToMs(value: unknown): number {
  if (
    value &&
    typeof value === 'object' &&
    'toMillis' in value &&
    typeof (value as Timestamp).toMillis === 'function'
  ) {
    return (value as Timestamp).toMillis();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return Date.now();
}

function isPermissionDeniedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('Missing or insufficient permissions') ||
    message.includes('permission-denied')
  );
}

function sanitizeServices(services: GoogleServiceId[]): GoogleServiceId[] {
  return Array.from(new Set(services.filter(isValidGoogleServiceId))).slice(0, 4);
}

function parseWorkflowDoc(
  raw: Record<string, unknown>,
  fallbackUid: string,
  docId: string
): WorkflowItem {
  const services = Array.isArray(raw.services)
    ? sanitizeServices(raw.services as GoogleServiceId[])
    : [];
  const parsedStatus: WorkflowStatus =
    raw.status === 'draft'
      ? 'draft'
      : raw.status === 'paused'
        ? 'paused'
        : 'active';

  const rawPlan =
    raw.workflowPlan && typeof raw.workflowPlan === 'object'
      ? (raw.workflowPlan as StructuredWorkflowSpec)
      : undefined;

  return {
    uid: String(raw.uid ?? fallbackUid),
    id: String(raw.id ?? docId),
    name: String(raw.name ?? 'Untitled workflow'),
    instruction: String(raw.instruction ?? ''),
    services,
    status: parsedStatus,
    triggerType:
      typeof raw.triggerType === 'string' ? raw.triggerType : undefined,
    riskLevel:
      raw.riskLevel === 'low' ||
      raw.riskLevel === 'medium' ||
      raw.riskLevel === 'high'
        ? raw.riskLevel
        : undefined,
    scheduleLabel:
      typeof raw.scheduleLabel === 'string' ? raw.scheduleLabel : undefined,
    workflowPlan: rawPlan,
    approvedSensitiveCategories: sanitizeSensitiveCategories(
      raw.approvedSensitiveCategories
    ),
    approvedAtMs: raw.approvedAt ? timestampToMs(raw.approvedAt) : undefined,
    lastExecutionAtMs: raw.lastExecutionAt
      ? timestampToMs(raw.lastExecutionAt)
      : undefined,
    lastExecutionStatus:
      raw.lastExecutionStatus === 'succeeded' ||
      raw.lastExecutionStatus === 'failed' ||
      raw.lastExecutionStatus === 'awaiting_approval'
        ? raw.lastExecutionStatus
        : undefined,
    lastExecutionSummary:
      typeof raw.lastExecutionSummary === 'string'
        ? raw.lastExecutionSummary
        : undefined,
    createdAtMs: timestampToMs(raw.createdAt),
    updatedAtMs: timestampToMs(raw.updatedAt),
  };
}

function parseApprovalTaskDoc(
  raw: Record<string, unknown>,
  fallbackUid: string,
  docId: string
): WorkflowApprovalTask {
  const rawCategory = String(raw.category ?? 'modify_sensitive_records');
  const category: SensitiveApprovalCategory =
    VALID_SENSITIVE_CATEGORIES.has(rawCategory as SensitiveApprovalCategory)
      ? (rawCategory as SensitiveApprovalCategory)
      : 'modify_sensitive_records';
  const rawService = String(raw.serviceId ?? 'gmail');
  const serviceId: GoogleServiceId = isValidGoogleServiceId(rawService)
    ? rawService
    : 'gmail';

  return {
    uid: String(raw.uid ?? fallbackUid),
    id: String(raw.id ?? docId),
    workflowId: String(raw.workflowId ?? ''),
    executionId:
      typeof raw.executionId === 'string' && raw.executionId.trim()
        ? raw.executionId.trim()
        : undefined,
    workflowName: String(raw.workflowName ?? 'Workflow'),
    actionType: String(raw.actionType ?? 'gmail_create_draft'),
    actionLabel: String(raw.actionLabel ?? 'Action requiring approval'),
    serviceId,
    category,
    summary: String(raw.summary ?? ''),
    targetResource: String(raw.targetResource ?? 'Google Workspace'),
    status:
      raw.status === 'approved'
        ? 'approved'
        : raw.status === 'rejected'
          ? 'rejected'
          : 'pending',
    createdAtMs: timestampToMs(raw.createdAt),
    updatedAtMs: timestampToMs(raw.updatedAt),
    decidedAtMs: raw.decidedAt ? timestampToMs(raw.decidedAt) : undefined,
  };
}

export function computeAutomationOverview(
  workflows: WorkflowItem[],
  activity: WorkflowActivityItem[]
): AutomationOverviewStats {
  let activeAutomations = 0;
  for (const wf of workflows) {
    if (wf.status === 'active') {
      activeAutomations += 1;
    }
  }

  let totalSuccessfulExecutions = 0;
  let failedExecutions = 0;
  let tasksProcessed = 0;

  for (const entry of activity) {
    if (entry.status === 'succeeded') {
      totalSuccessfulExecutions += 1;
    } else if (entry.status === 'failed') {
      failedExecutions += 1;
    }
    if (typeof entry.tasksProcessed === 'number' && entry.tasksProcessed > 0) {
      tasksProcessed += entry.tasksProcessed;
    }
  }

  return {
    activeAutomations,
    totalSuccessfulExecutions,
    failedExecutions,
    tasksProcessed,
  };
}

export async function listUserWorkflowsAndActivity(
  uid: string
): Promise<LoadDashboardDataResult> {
  const db = getFirebaseDb();
  const workflowsPath = `users/${uid}/workflows`;
  const activityPath = `users/${uid}/activity`;

  try {
    const [wfSnap, actSnap] = await Promise.all([
      getDocs(
        query(
          collection(db, 'users', uid, 'workflows'),
          where('uid', '==', uid),
          limit(100)
        )
      ),
      getDocs(
        query(
          collection(db, 'users', uid, 'activity'),
          where('uid', '==', uid),
          limit(100)
        )
      ),
    ]);

    const workflows: WorkflowItem[] = [];
    wfSnap.forEach((docSnap) => {
      workflows.push(
        parseWorkflowDoc(
          docSnap.data() as Record<string, unknown>,
          uid,
          docSnap.id
        )
      );
    });
    workflows.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const activity: WorkflowActivityItem[] = [];
    actSnap.forEach((docSnap) => {
      const raw = docSnap.data() as Record<string, unknown>;
      const services = Array.isArray(raw.services)
        ? sanitizeServices(raw.services as GoogleServiceId[])
        : [];
      const rawSummaryText = String(raw.summary ?? '');
      const parsedStatus: WorkflowExecutionStatus =
        raw.status === 'failed'
          ? 'failed'
          : raw.status === 'awaiting_approval' ||
              /waiting for your approval|needs approval|prepared for your approval/i.test(
                rawSummaryText
              )
            ? 'awaiting_approval'
            : 'succeeded';
      activity.push({
        uid: String(raw.uid ?? uid),
        id: String(raw.id ?? docSnap.id),
        workflowId: String(raw.workflowId ?? ''),
        workflowName: String(raw.workflowName ?? 'Workflow'),
        services,
        status: parsedStatus,
        summary: rawSummaryText,
        tasksProcessed:
          typeof raw.tasksProcessed === 'number' ? raw.tasksProcessed : 0,
        errorDetail:
          typeof raw.errorDetail === 'string' ? raw.errorDetail : undefined,
        executedAtMs: timestampToMs(raw.executedAt),
      });
    });
    activity.sort((a, b) => b.executedAtMs - a.executedAtMs);

    // Load approvalTasks independently so older rulesets without approvalTasks don't block workflows/activity
    let approvalTasks: WorkflowApprovalTask[] = [];
    let approvalRulesNotice = false;
    try {
      const taskSnap = await getDocs(
        query(
          collection(db, 'users', uid, 'approvalTasks'),
          where('uid', '==', uid),
          limit(100)
        )
      );
      taskSnap.forEach((docSnap) => {
        approvalTasks.push(
          parseApprovalTaskDoc(
            docSnap.data() as Record<string, unknown>,
            uid,
            docSnap.id
          )
        );
      });
      approvalTasks.sort((a, b) => b.createdAtMs - a.createdAtMs);
    } catch (taskErr) {
      if (isPermissionDeniedError(taskErr)) {
        approvalRulesNotice = true;
        approvalTasks = [];
      }
    }

    return {
      workflows,
      activity,
      approvalTasks,
      permissionError: approvalRulesNotice,
      offlineError: false,
      error: null,
    };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      console.warn(
        `Firestore read denied on ${workflowsPath} / ${activityPath}. Publish updated firestore.rules in Firebase Console.`
      );
      return {
        workflows: [],
        activity: [],
        approvalTasks: [],
        permissionError: true,
        offlineError: false,
        error:
          'Firestore security rules for workflows and activity have not been published to flowpilot-7f0de yet.',
      };
    }

    if (isFirestoreOfflineError(error)) {
      return {
        workflows: [],
        activity: [],
        approvalTasks: [],
        permissionError: false,
        offlineError: true,
        error:
          'Unable to reach Firestore while offline. Check your connection and retry.',
      };
    }

    if (isFirestoreQuotaError(error)) {
      return {
        workflows: [],
        activity: [],
        approvalTasks: [],
        permissionError: false,
        offlineError: false,
        error:
          'Firestore free-tier daily quota exceeded (resets daily at midnight Pacific).',
      };
    }

    handleFirestoreError(error, OperationType.LIST, workflowsPath);
  }
}

export async function getUserWorkflowById(
  uid: string,
  workflowId: string
): Promise<{
  workflow: WorkflowItem | null;
  approvalTasks: WorkflowApprovalTask[];
  permissionError: boolean;
  error: string | null;
}> {
  const db = getFirebaseDb();
  const path = `users/${uid}/workflows/${workflowId}`;

  try {
    const snap = await getDoc(doc(db, 'users', uid, 'workflows', workflowId));
    if (!snap.exists()) {
      return {
        workflow: null,
        approvalTasks: [],
        permissionError: false,
        error: 'This workflow could not be found in your workspace.',
      };
    }

    const workflow = parseWorkflowDoc(
      snap.data() as Record<string, unknown>,
      uid,
      snap.id
    );

    let approvalTasks: WorkflowApprovalTask[] = [];
    let permissionError = false;
    try {
      const taskSnap = await getDocs(
        query(
          collection(db, 'users', uid, 'approvalTasks'),
          where('uid', '==', uid),
          where('workflowId', '==', workflowId)
        )
      );
      taskSnap.forEach((d) => {
        approvalTasks.push(
          parseApprovalTaskDoc(d.data() as Record<string, unknown>, uid, d.id)
        );
      });
      approvalTasks.sort((a, b) => b.createdAtMs - a.createdAtMs);
    } catch (taskErr) {
      if (isPermissionDeniedError(taskErr)) {
        permissionError = true;
        approvalTasks = [];
      }
    }

    return { workflow, approvalTasks, permissionError, error: null };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      return {
        workflow: null,
        approvalTasks: [],
        permissionError: true,
        error:
          'Publish the updated firestore.rules in Firebase Console to open saved workflow drafts.',
      };
    }
    if (isFirestoreOfflineError(error)) {
      return {
        workflow: null,
        approvalTasks: [],
        permissionError: false,
        error: 'Unable to load this workflow while offline.',
      };
    }
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function createUserWorkflow(
  uid: string,
  input: {
    name: string;
    instruction: string;
    services: GoogleServiceId[];
    status?: WorkflowStatus;
    triggerType?: string;
    riskLevel?: 'low' | 'medium' | 'high';
    scheduleLabel?: string;
    workflowPlan?: StructuredWorkflowSpec;
    approvedSensitiveCategories?: SensitiveApprovalCategory[];
  }
): Promise<{
  workflow: WorkflowItem | null;
  permissionError: boolean;
  error: string | null;
}> {
  const cleanName = input.name.trim().slice(0, 120);
  const cleanInstruction = input.instruction.trim().slice(0, 500);
  const cleanServices = sanitizeServices(input.services);
  const initialStatus: WorkflowStatus =
    input.status === 'draft'
      ? 'draft'
      : input.status === 'paused'
        ? 'paused'
        : 'active';
  const cleanTriggerType = input.triggerType?.trim().slice(0, 80);
  const cleanRiskLevel =
    input.riskLevel === 'low' ||
    input.riskLevel === 'medium' ||
    input.riskLevel === 'high'
      ? input.riskLevel
      : undefined;
  const cleanScheduleLabel = input.scheduleLabel?.trim().slice(0, 80);
  const cleanPlan = sanitizeWorkflowPlanForStorage(input.workflowPlan);
  const cleanApprovedCats = sanitizeSensitiveCategories(
    input.approvedSensitiveCategories
  );

  if (cleanName.length < 2) {
    return {
      workflow: null,
      permissionError: false,
      error: 'Enter an automation name with at least 2 characters.',
    };
  }
  if (cleanInstruction.length < 2) {
    return {
      workflow: null,
      permissionError: false,
      error: 'Describe what this automation should do.',
    };
  }
  if (cleanServices.length === 0) {
    return {
      workflow: null,
      permissionError: false,
      error: 'Select at least one Google Workspace service.',
    };
  }

  const db = getFirebaseDb();
  const docRef = doc(collection(db, 'users', uid, 'workflows'));
  const path = `users/${uid}/workflows/${docRef.id}`;
  const nowMs = Date.now();

  const fullPayload: Record<string, unknown> = {
    uid,
    id: docRef.id,
    name: cleanName,
    instruction: cleanInstruction,
    services: cleanServices,
    status: initialStatus,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (cleanTriggerType) fullPayload.triggerType = cleanTriggerType;
  if (cleanRiskLevel) fullPayload.riskLevel = cleanRiskLevel;
  if (cleanScheduleLabel) fullPayload.scheduleLabel = cleanScheduleLabel;
  if (cleanPlan) fullPayload.workflowPlan = cleanPlan;
  if (cleanApprovedCats && cleanApprovedCats.length > 0) {
    fullPayload.approvedSensitiveCategories = cleanApprovedCats;
  }
  if (initialStatus === 'active') {
    fullPayload.approvedAt = serverTimestamp();
  }

  try {
    await setDoc(docRef, fullPayload);

    return {
      workflow: {
        uid,
        id: docRef.id,
        name: cleanName,
        instruction: cleanInstruction,
        services: cleanServices,
        status: initialStatus,
        triggerType: cleanTriggerType,
        riskLevel: cleanRiskLevel,
        scheduleLabel: cleanScheduleLabel,
        workflowPlan: cleanPlan,
        approvedSensitiveCategories: cleanApprovedCats,
        approvedAtMs: initialStatus === 'active' ? nowMs : undefined,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      permissionError: false,
      error: null,
    };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      // Fallback compatibility if Firebase Console still runs an older ruleset
      const legacyStatus: WorkflowStatus =
        initialStatus === 'active' ? 'active' : 'paused';
      try {
        await setDoc(docRef, {
          uid,
          id: docRef.id,
          name: cleanName,
          instruction: cleanInstruction,
          services: cleanServices,
          status: legacyStatus,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return {
          workflow: {
            uid,
            id: docRef.id,
            name: cleanName,
            instruction: cleanInstruction,
            services: cleanServices,
            status: legacyStatus,
            workflowPlan: cleanPlan,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          },
          permissionError: true,
          error: null,
        };
      } catch {
        // Fall through to permission notice
      }

      return {
        workflow: null,
        permissionError: true,
        error:
          'Publish the updated firestore.rules in Firebase Console to save automations.',
      };
    }
    if (isFirestoreOfflineError(error)) {
      return {
        workflow: null,
        permissionError: false,
        error: 'You appear to be offline. Reconnect to save this automation.',
      };
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateUserWorkflow(
  uid: string,
  workflowId: string,
  updates: {
    name?: string;
    instruction?: string;
    services?: GoogleServiceId[];
    status?: WorkflowStatus;
    triggerType?: string;
    riskLevel?: 'low' | 'medium' | 'high';
    scheduleLabel?: string;
    workflowPlan?: StructuredWorkflowSpec;
    approvedSensitiveCategories?: SensitiveApprovalCategory[];
  }
): Promise<{ ok: boolean; permissionError: boolean; error: string | null }> {
  const db = getFirebaseDb();
  const path = `users/${uid}/workflows/${workflowId}`;

  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (typeof updates.name === 'string') {
    const cleanName = updates.name.trim().slice(0, 120);
    if (cleanName.length < 2) {
      return {
        ok: false,
        permissionError: false,
        error: 'Enter an automation name with at least 2 characters.',
      };
    }
    payload.name = cleanName;
  }
  if (typeof updates.instruction === 'string') {
    const cleanInstruction = updates.instruction.trim().slice(0, 500);
    if (cleanInstruction.length < 2) {
      return {
        ok: false,
        permissionError: false,
        error: 'Describe what this automation should do.',
      };
    }
    payload.instruction = cleanInstruction;
  }
  if (Array.isArray(updates.services)) {
    const cleanServices = sanitizeServices(updates.services);
    if (cleanServices.length === 0) {
      return {
        ok: false,
        permissionError: false,
        error: 'Select at least one Google Workspace service.',
      };
    }
    payload.services = cleanServices;
  }
  if (updates.status) {
    payload.status = updates.status;
    if (updates.status === 'active') {
      payload.approvedAt = serverTimestamp();
    }
  }
  if (typeof updates.triggerType === 'string' && updates.triggerType.trim()) {
    payload.triggerType = updates.triggerType.trim().slice(0, 80);
  }
  if (
    updates.riskLevel === 'low' ||
    updates.riskLevel === 'medium' ||
    updates.riskLevel === 'high'
  ) {
    payload.riskLevel = updates.riskLevel;
  }
  if (typeof updates.scheduleLabel === 'string') {
    payload.scheduleLabel = updates.scheduleLabel.trim().slice(0, 80);
  }
  const cleanPlan = sanitizeWorkflowPlanForStorage(updates.workflowPlan);
  if (cleanPlan) {
    payload.workflowPlan = cleanPlan;
  }
  const cleanApprovedCats = sanitizeSensitiveCategories(
    updates.approvedSensitiveCategories
  );
  if (cleanApprovedCats) {
    payload.approvedSensitiveCategories = cleanApprovedCats;
  }

  try {
    await updateDoc(doc(db, 'users', uid, 'workflows', workflowId), payload);
    return { ok: true, permissionError: false, error: null };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      // Fallback compatibility if Console still runs older rules without workflowPlan/approvedAt
      const minimalPayload: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };
      if (payload.name) minimalPayload.name = payload.name;
      if (payload.instruction) minimalPayload.instruction = payload.instruction;
      if (payload.services) minimalPayload.services = payload.services;
      if (payload.status) {
        minimalPayload.status =
          payload.status === 'active' ? 'active' : 'paused';
      }
      try {
        await updateDoc(
          doc(db, 'users', uid, 'workflows', workflowId),
          minimalPayload
        );
        return { ok: true, permissionError: true, error: null };
      } catch {
        return {
          ok: false,
          permissionError: true,
          error:
            'Publish the updated firestore.rules in Firebase Console to update automations.',
        };
      }
    }
    if (isFirestoreOfflineError(error)) {
      return {
        ok: false,
        permissionError: false,
        error: 'Unable to update workflow while offline.',
      };
    }
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateUserWorkflowStatus(
  uid: string,
  workflowId: string,
  status: WorkflowStatus
): Promise<{ ok: boolean; permissionError: boolean; error: string | null }> {
  return updateUserWorkflow(uid, workflowId, { status });
}

export async function deleteUserWorkflow(
  uid: string,
  workflowId: string
): Promise<{ ok: boolean; permissionError: boolean; error: string | null }> {
  const db = getFirebaseDb();
  const path = `users/${uid}/workflows/${workflowId}`;

  try {
    await deleteDoc(doc(db, 'users', uid, 'workflows', workflowId));
    return { ok: true, permissionError: false, error: null };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      return {
        ok: false,
        permissionError: true,
        error:
          'Publish the updated firestore.rules in Firebase Console to delete automations.',
      };
    }
    if (isFirestoreOfflineError(error)) {
      return {
        ok: false,
        permissionError: false,
        error: 'Unable to delete workflow while offline.',
      };
    }
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function createApprovalTasksForWorkflow(
  uid: string,
  workflow: { id: string; name: string },
  tasks: {
    actionType: string;
    actionLabel: string;
    serviceId: GoogleServiceId;
    category: SensitiveApprovalCategory;
    summary: string;
    targetResource: string;
  }[]
): Promise<{
  created: WorkflowApprovalTask[];
  permissionError: boolean;
  error: string | null;
}> {
  if (tasks.length === 0) {
    return { created: [], permissionError: false, error: null };
  }

  const db = getFirebaseDb();
  const created: WorkflowApprovalTask[] = [];
  const nowMs = Date.now();

  try {
    for (const item of tasks.slice(0, 6)) {
      const taskRef = doc(collection(db, 'users', uid, 'approvalTasks'));
      const cleanSummary = item.summary.trim().slice(0, 400);
      const cleanTarget = item.targetResource.trim().slice(0, 160);
      const cleanActionLabel = item.actionLabel.trim().slice(0, 140);

      await setDoc(taskRef, {
        uid,
        id: taskRef.id,
        workflowId: workflow.id,
        workflowName: workflow.name.trim().slice(0, 120),
        actionType: item.actionType.trim().slice(0, 80),
        actionLabel: cleanActionLabel,
        serviceId: item.serviceId,
        category: item.category,
        summary: cleanSummary,
        targetResource: cleanTarget,
        status: 'pending',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      created.push({
        uid,
        id: taskRef.id,
        workflowId: workflow.id,
        workflowName: workflow.name,
        actionType: item.actionType,
        actionLabel: cleanActionLabel,
        serviceId: item.serviceId,
        category: item.category,
        summary: cleanSummary,
        targetResource: cleanTarget,
        status: 'pending',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });
    }

    return { created, permissionError: false, error: null };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      return {
        created: [],
        permissionError: true,
        error:
          'Publish the updated firestore.rules in Firebase Console to persist approval tasks.',
      };
    }
    if (isFirestoreOfflineError(error)) {
      return {
        created: [],
        permissionError: false,
        error: 'Unable to create approval tasks while offline.',
      };
    }
    handleFirestoreError(
      error,
      OperationType.CREATE,
      `users/${uid}/approvalTasks`
    );
  }
}

export async function decideApprovalTask(
  uid: string,
  taskId: string,
  decision: 'approved' | 'rejected'
): Promise<{ ok: boolean; permissionError: boolean; error: string | null }> {
  const db = getFirebaseDb();
  const path = `users/${uid}/approvalTasks/${taskId}`;

  try {
    await updateDoc(doc(db, 'users', uid, 'approvalTasks', taskId), {
      status: decision,
      decidedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return { ok: true, permissionError: false, error: null };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      return {
        ok: false,
        permissionError: true,
        error:
          'Publish the updated firestore.rules in Firebase Console to update approval tasks.',
      };
    }
    if (isFirestoreOfflineError(error)) {
      return {
        ok: false,
        permissionError: false,
        error: 'Unable to update approval task while offline.',
      };
    }
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function recordWorkflowExecution(
  uid: string,
  workflow: WorkflowItem,
  result: {
    status: WorkflowExecutionStatus;
    summary: string;
    tasksProcessed: number;
    errorDetail?: string;
  }
): Promise<{
  activityItem: WorkflowActivityItem | null;
  permissionError: boolean;
  error: string | null;
}> {
  const db = getFirebaseDb();
  const actDocRef = doc(collection(db, 'users', uid, 'activity'));
  const actPath = `users/${uid}/activity/${actDocRef.id}`;
  const cleanSummary = result.summary.trim().slice(0, 400);
  const cleanWorkflowSummary = cleanSummary.slice(0, 300);
  const cleanTasks = Math.max(0, Math.min(10000, Math.round(result.tasksProcessed)));
  const cleanError = result.errorDetail?.trim().slice(0, 400);
  const nowMs = Date.now();

  const activityPayload: Record<string, unknown> = {
    uid,
    id: actDocRef.id,
    workflowId: workflow.id,
    workflowName: workflow.name.slice(0, 120),
    services: sanitizeServices(workflow.services),
    status: result.status,
    summary: cleanSummary.length >= 2 ? cleanSummary : 'Execution completed.',
    tasksProcessed: cleanTasks,
    executedAt: serverTimestamp(),
  };
  if (cleanError) {
    activityPayload.errorDetail = cleanError;
  }

  try {
    await Promise.all([
      setDoc(actDocRef, activityPayload),
      updateDoc(doc(db, 'users', uid, 'workflows', workflow.id), {
        lastExecutionAt: serverTimestamp(),
        lastExecutionStatus: result.status,
        lastExecutionSummary: cleanWorkflowSummary,
        updatedAt: serverTimestamp(),
      }),
    ]);

    return {
      activityItem: {
        uid,
        id: actDocRef.id,
        workflowId: workflow.id,
        workflowName: workflow.name,
        services: sanitizeServices(workflow.services),
        status: result.status,
        summary: String(activityPayload.summary),
        tasksProcessed: cleanTasks,
        errorDetail: cleanError,
        executedAtMs: nowMs,
      },
      permissionError: false,
      error: null,
    };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      return {
        activityItem: null,
        permissionError: true,
        error:
          'Publish the updated firestore.rules in Firebase Console to record execution history.',
      };
    }
    if (isFirestoreOfflineError(error)) {
      return {
        activityItem: null,
        permissionError: false,
        error: 'Execution ran, but history could not be saved while offline.',
      };
    }
    handleFirestoreError(error, OperationType.WRITE, actPath);
  }
}
