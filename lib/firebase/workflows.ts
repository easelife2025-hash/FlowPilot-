'use client';

import {
  collection,
  deleteDoc,
  doc,
  getDocs,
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
import {
  getFirebaseDb,
  handleFirestoreError,
  isFirestoreOfflineError,
  OperationType,
} from './client';

export type WorkflowStatus = 'draft' | 'active' | 'paused';
export type WorkflowExecutionStatus = 'succeeded' | 'failed';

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
  permissionError: boolean;
  offlineError: boolean;
  error: string | null;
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
      getDocs(query(collection(db, 'users', uid, 'workflows'), where('uid', '==', uid))),
      getDocs(query(collection(db, 'users', uid, 'activity'), where('uid', '==', uid))),
    ]);

    const workflows: WorkflowItem[] = [];
    wfSnap.forEach((docSnap) => {
      const raw = docSnap.data() as Record<string, unknown>;
      const services = Array.isArray(raw.services)
        ? sanitizeServices(raw.services as GoogleServiceId[])
        : [];
      const parsedStatus: WorkflowStatus =
        raw.status === 'draft'
          ? 'draft'
          : raw.status === 'paused'
            ? 'paused'
            : 'active';

      workflows.push({
        uid: String(raw.uid ?? uid),
        id: String(raw.id ?? docSnap.id),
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
        lastExecutionAtMs: raw.lastExecutionAt
          ? timestampToMs(raw.lastExecutionAt)
          : undefined,
        lastExecutionStatus:
          raw.lastExecutionStatus === 'succeeded' ||
          raw.lastExecutionStatus === 'failed'
            ? raw.lastExecutionStatus
            : undefined,
        lastExecutionSummary:
          typeof raw.lastExecutionSummary === 'string'
            ? raw.lastExecutionSummary
            : undefined,
        createdAtMs: timestampToMs(raw.createdAt),
        updatedAtMs: timestampToMs(raw.updatedAt),
      });
    });

    workflows.sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const activity: WorkflowActivityItem[] = [];
    actSnap.forEach((docSnap) => {
      const raw = docSnap.data() as Record<string, unknown>;
      const services = Array.isArray(raw.services)
        ? sanitizeServices(raw.services as GoogleServiceId[])
        : [];
      activity.push({
        uid: String(raw.uid ?? uid),
        id: String(raw.id ?? docSnap.id),
        workflowId: String(raw.workflowId ?? ''),
        workflowName: String(raw.workflowName ?? 'Workflow'),
        services,
        status: raw.status === 'failed' ? 'failed' : 'succeeded',
        summary: String(raw.summary ?? ''),
        tasksProcessed:
          typeof raw.tasksProcessed === 'number' ? raw.tasksProcessed : 0,
        errorDetail:
          typeof raw.errorDetail === 'string' ? raw.errorDetail : undefined,
        executedAtMs: timestampToMs(raw.executedAt),
      });
    });

    activity.sort((a, b) => b.executedAtMs - a.executedAtMs);

    return {
      workflows,
      activity,
      permissionError: false,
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
        permissionError: false,
        offlineError: true,
        error: 'Unable to reach Firestore while offline. Check your connection and retry.',
      };
    }

    handleFirestoreError(error, OperationType.LIST, workflowsPath);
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
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      permissionError: false,
      error: null,
    };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      // Fallback compatibility if Firebase Console still runs the previous ruleset (paused/active only)
      if (initialStatus === 'draft' || cleanTriggerType || cleanRiskLevel || cleanScheduleLabel) {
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
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            },
            permissionError: true,
            error: null,
          };
        } catch {
          // Fall through to permission notice below
        }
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
  }

  try {
    await updateDoc(doc(db, 'users', uid, 'workflows', workflowId), payload);
    return { ok: true, permissionError: false, error: null };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      return {
        ok: false,
        permissionError: true,
        error:
          'Publish the updated firestore.rules in Firebase Console to update automations.',
      };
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
