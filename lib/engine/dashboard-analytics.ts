import type { StructuredWorkflowSpec } from '@/lib/automations/planner-types';
import type { SensitiveApprovalCategory } from '@/lib/automations/workflow-review';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';
import { resolveEffectiveExecutionStatus } from './activity-summary';
import {
  matchesDateRangeFilter,
  matchesServiceFilter,
  type ActivityDateRangePreset,
  type ActivityServiceFilter,
} from './execution-timeline';
import type { WorkflowExecutionRecord } from './types';

export type AutomationTypeId =
  | 'invoice_processing'
  | 'gmail_reply_draft'
  | 'drive_file_filing'
  | 'sheets_data_sync'
  | 'sheets_reporting'
  | 'calendar_scheduling'
  | 'general_automation';

export type TimeEstimateUnit = 'per_task' | 'per_run';
export type TimeEstimateBasis = 'estimated' | 'measured_baseline';

export interface AutomationTimeEstimateConfig {
  typeId: AutomationTypeId;
  label: string;
  description: string;
  unit: TimeEstimateUnit;
  unitLabel: string;
  minutesPerUnit: number;
  defaultMinutesPerUnit: number;
  timingBasis: TimeEstimateBasis;
}

export type AutomationTimeEstimateMap = Record<
  AutomationTypeId,
  AutomationTimeEstimateConfig
>;

export interface PersistedTimeEstimateEntry {
  minutesPerUnit: number;
  timingBasis: TimeEstimateBasis;
}

export type PersistedTimeEstimateOverrides = Partial<
  Record<AutomationTypeId, PersistedTimeEstimateEntry>
>;

export const AUTOMATION_TYPE_ORDER: AutomationTypeId[] = [
  'invoice_processing',
  'gmail_reply_draft',
  'drive_file_filing',
  'sheets_data_sync',
  'sheets_reporting',
  'calendar_scheduling',
  'general_automation',
];

export const DEFAULT_TIME_ESTIMATES: AutomationTimeEstimateMap = {
  invoice_processing: {
    typeId: 'invoice_processing',
    label: 'Invoice & Receipt Processing',
    description:
      'Extracting invoice fields, filing attachments to Drive, and logging rows in Sheets',
    unit: 'per_task',
    unitLabel: 'invoice',
    minutesPerUnit: 4.5,
    defaultMinutesPerUnit: 4.5,
    timingBasis: 'estimated',
  },
  gmail_reply_draft: {
    typeId: 'gmail_reply_draft',
    label: 'Email Triage & Replies',
    description:
      'Scanning inbox threads, drafting replies, and flagging follow-ups',
    unit: 'per_task',
    unitLabel: 'email',
    minutesPerUnit: 2.5,
    defaultMinutesPerUnit: 2.5,
    timingBasis: 'estimated',
  },
  drive_file_filing: {
    typeId: 'drive_file_filing',
    label: 'Drive Filing & Organisation',
    description:
      'Routing attachments, classifying documents, and renaming or moving files',
    unit: 'per_task',
    unitLabel: 'file',
    minutesPerUnit: 2.0,
    defaultMinutesPerUnit: 2.0,
    timingBasis: 'estimated',
  },
  sheets_data_sync: {
    typeId: 'sheets_data_sync',
    label: 'Spreadsheet Updates & Cleanup',
    description:
      'Appending records, updating cells, and removing duplicate entries',
    unit: 'per_task',
    unitLabel: 'row',
    minutesPerUnit: 1.5,
    defaultMinutesPerUnit: 1.5,
    timingBasis: 'estimated',
  },
  sheets_reporting: {
    typeId: 'sheets_reporting',
    label: 'Automated Spreadsheet Reports',
    description:
      'Calculating summary KPIs, comparing ranges, and delivering report digests',
    unit: 'per_run',
    unitLabel: 'report run',
    minutesPerUnit: 8.0,
    defaultMinutesPerUnit: 8.0,
    timingBasis: 'estimated',
  },
  calendar_scheduling: {
    typeId: 'calendar_scheduling',
    label: 'Calendar Scheduling & Conflicts',
    description:
      'Checking open slots, detecting conflicts, and creating or updating events',
    unit: 'per_task',
    unitLabel: 'event',
    minutesPerUnit: 3.5,
    defaultMinutesPerUnit: 3.5,
    timingBasis: 'estimated',
  },
  general_automation: {
    typeId: 'general_automation',
    label: 'General Workflow Automations',
    description: 'Other multi-step Google Workspace actions',
    unit: 'per_task',
    unitLabel: 'task',
    minutesPerUnit: 2.0,
    defaultMinutesPerUnit: 2.0,
    timingBasis: 'estimated',
  },
};

export interface AnalyticsWorkflowInput {
  id: string;
  uid?: string;
  name: string;
  instruction?: string;
  services: GoogleServiceId[];
  status: 'draft' | 'active' | 'paused';
  triggerType?: string;
  workflowPlan?: StructuredWorkflowSpec;
}

export interface AnalyticsActivityInput {
  id: string;
  uid: string;
  workflowId: string;
  workflowName: string;
  services: GoogleServiceId[];
  status: 'succeeded' | 'failed' | 'awaiting_approval';
  summary: string;
  tasksProcessed: number;
  errorDetail?: string;
  executedAtMs: number;
}

export interface AnalyticsApprovalTaskInput {
  id: string;
  workflowId: string;
  executionId?: string;
  serviceId: GoogleServiceId;
  category?: SensitiveApprovalCategory;
  status: 'pending' | 'approved' | 'rejected';
  createdAtMs: number;
}

export interface AnalyticsExecutionRecord extends WorkflowExecutionRecord {
  automationType?: AutomationTypeId;
}

export interface DashboardAnalyticsFilters {
  datePreset: ActivityDateRangePreset;
  fromDate?: string;
  toDate?: string;
  service: ActivityServiceFilter;
}

export interface AutomationTypeBreakdown {
  typeId: AutomationTypeId;
  label: string;
  unit: TimeEstimateUnit;
  unitLabel: string;
  timingBasis: TimeEstimateBasis;
  minutesPerUnit: number;
  successfulRuns: number;
  unitsCounted: number;
  estimatedMinutesSaved: number;
}

export interface WeeklyExecutionDaySummary {
  dateKey: string;
  shortLabel: string;
  fullLabel: string;
  total: number;
  succeeded: number;
  failed: number;
  awaitingApproval: number;
  running: number;
  tasksCompleted: number;
}

export interface DashboardAnalyticsSummary {
  activeWorkflows: number;
  totalWorkflows: number;
  totalExecutions: number;
  successfulExecutions: number;
  failedExecutions: number;
  awaitingApprovalExecutions: number;
  runningExecutions: number;
  skippedChecksCount: number;
  pendingApprovals: number;
  tasksCompleted: number;
  observedSuccessRatePct: number | null;
  estimatedMinutesSaved: number;
  isEstimatedTimeSaved: boolean;
  timeSavedBasisLabel: string;
  measuredRuntimeMs: number;
  measuredRuntimeCount: number;
  breakdown: AutomationTypeBreakdown[];
  weeklySummary: WeeklyExecutionDaySummary[];
  weeklyTotals: {
    totalExecutions: number;
    successfulExecutions: number;
    failedExecutions: number;
    awaitingApprovalExecutions: number;
    tasksCompleted: number;
    windowLabel: string;
  };
  filteredExecutions: AnalyticsExecutionRecord[];
}

export function mergeTimeEstimateConfigs(
  overrides?: PersistedTimeEstimateOverrides | null
): AutomationTimeEstimateMap {
  const result = {} as AutomationTimeEstimateMap;
  for (const typeId of AUTOMATION_TYPE_ORDER) {
    const base = DEFAULT_TIME_ESTIMATES[typeId];
    const override = overrides?.[typeId];
    const validMinutes =
      override &&
      typeof override.minutesPerUnit === 'number' &&
      Number.isFinite(override.minutesPerUnit)
        ? Math.max(0, Math.min(180, Math.round(override.minutesPerUnit * 10) / 10))
        : base.minutesPerUnit;
    const validBasis: TimeEstimateBasis =
      override?.timingBasis === 'measured_baseline'
        ? 'measured_baseline'
        : 'estimated';

    result[typeId] = {
      ...base,
      minutesPerUnit: validMinutes,
      timingBasis: validBasis,
    };
  }
  return result;
}

export function sanitizeTimeEstimateOverrides(
  raw: unknown
): PersistedTimeEstimateOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: PersistedTimeEstimateOverrides = {};
  const record = raw as Record<string, unknown>;
  for (const typeId of AUTOMATION_TYPE_ORDER) {
    const entry = record[typeId];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const rawMin = Number(obj.minutesPerUnit);
    if (!Number.isFinite(rawMin)) continue;
    const minutesPerUnit = Math.max(0, Math.min(180, Math.round(rawMin * 10) / 10));
    const timingBasis: TimeEstimateBasis =
      obj.timingBasis === 'measured_baseline'
        ? 'measured_baseline'
        : 'estimated';
    out[typeId] = { minutesPerUnit, timingBasis };
  }
  return out;
}

export function isValidAutomationTypeId(val: unknown): val is AutomationTypeId {
  return (
    typeof val === 'string' &&
    (AUTOMATION_TYPE_ORDER as string[]).includes(val)
  );
}

export function classifyWorkflowAutomationType(
  exec: Pick<
    AnalyticsExecutionRecord,
    | 'automationType'
    | 'workflowName'
    | 'triggerType'
    | 'summary'
    | 'shortSummary'
    | 'services'
    | 'actionLogs'
    | 'drivePreview'
    | 'driveReport'
    | 'sheetsPreview'
    | 'sheetsSummaryReport'
    | 'sheetsAutomatedReport'
    | 'sheetsComparison'
    | 'calendarPreview'
    | 'calendarReport'
    | 'attachmentFilingResults'
    | 'savedDriveFiles'
    | 'skippedDuplicates'
  >,
  workflow?: AnalyticsWorkflowInput
): AutomationTypeId {
  if (isValidAutomationTypeId(exec.automationType)) {
    return exec.automationType;
  }

  const actionTypes = new Set<string>();
  for (const log of exec.actionLogs ?? []) {
    if (log.actionType) actionTypes.add(log.actionType);
  }
  for (const step of workflow?.workflowPlan?.orderedActions ?? []) {
    if (step.actionType) actionTypes.add(step.actionType);
  }

  const text = `${exec.workflowName} ${exec.shortSummary ?? ''} ${
    exec.summary ?? ''
  } ${exec.triggerType ?? ''} ${workflow?.instruction ?? ''}`.toLowerCase();

  const hasExplicitReportSignals =
    Boolean(exec.sheetsAutomatedReport) ||
    Boolean(exec.sheetsSummaryReport) ||
    Boolean(exec.sheetsComparison) ||
    actionTypes.has('sheets_generate_summary_report') ||
    actionTypes.has('sheets_compare_data');

  if (hasExplicitReportSignals) {
    return 'sheets_reporting';
  }

  const hasInvoiceSignals =
    (exec.skippedDuplicates?.length ?? 0) > 0 ||
    /\binvoice|receipt|expense|billing|bill\b/.test(text) ||
    (actionTypes.has('gmail_extract_fields') &&
      (actionTypes.has('sheets_append_row') ||
        actionTypes.has('drive_save_attachment')));

  if (hasInvoiceSignals) {
    return 'invoice_processing';
  }

  const hasReportKeywordSignals =
    /\bsummary report|automated report|weekly report|monthly report|kpi report|sales report\b/.test(
      text
    );

  if (hasReportKeywordSignals) {
    return 'sheets_reporting';
  }

  const services = new Set<GoogleServiceId>(
    exec.services?.length ? exec.services : workflow?.services ?? []
  );

  const hasCalendarSignals =
    services.has('calendar') ||
    Boolean(exec.calendarPreview) ||
    Boolean(exec.calendarReport) ||
    Array.from(actionTypes).some((a) => a.startsWith('calendar_'));

  if (hasCalendarSignals) {
    return 'calendar_scheduling';
  }

  const hasDriveSignals =
    Boolean(exec.driveReport) ||
    Boolean(exec.drivePreview?.length) ||
    Boolean(exec.savedDriveFiles?.length) ||
    Boolean(exec.attachmentFilingResults?.length) ||
    actionTypes.has('drive_save_attachment') ||
    actionTypes.has('drive_organize_or_rename_file') ||
    (services.has('drive') && !services.has('sheets'));

  if (hasDriveSignals) {
    return 'drive_file_filing';
  }

  const hasSheetsSignals =
    services.has('sheets') ||
    Boolean(exec.sheetsPreview) ||
    Array.from(actionTypes).some((a) => a.startsWith('sheets_'));

  if (hasSheetsSignals) {
    return 'sheets_data_sync';
  }

  const hasGmailSignals =
    services.has('gmail') ||
    Array.from(actionTypes).some((a) => a.startsWith('gmail_'));

  if (hasGmailSignals) {
    return 'gmail_reply_draft';
  }

  return 'general_automation';
}

export function activityToFallbackExecution(
  entry: AnalyticsActivityInput,
  workflow?: AnalyticsWorkflowInput
): AnalyticsExecutionRecord {
  const effectiveStatus = resolveEffectiveExecutionStatus({
    status: entry.status,
    summary: entry.summary,
    errorDetail: entry.errorDetail,
  });

  const record: AnalyticsExecutionRecord = {
    id: entry.id,
    uid: entry.uid,
    workflowId: entry.workflowId,
    workflowName: entry.workflowName,
    queueItemId: entry.id,
    triggerType: workflow?.triggerType || 'automation',
    triggerSource: 'manual_run',
    triggerFingerprint: entry.id,
    services:
      entry.services.length > 0 ? entry.services : workflow?.services ?? [],
    status: effectiveStatus,
    attemptCount: 1,
    maxAttempts: 3,
    retryable: effectiveStatus === 'failed',
    summary: entry.summary,
    errorDetail: entry.errorDetail,
    tasksProcessed: Math.max(0, Number(entry.tasksProcessed) || 0),
    stepsTotal: 1,
    stepsSucceeded: effectiveStatus === 'succeeded' ? 1 : 0,
    stepsSkipped: 0,
    branchDecisions: [],
    queuedAtMs: entry.executedAtMs,
    completedAtMs: entry.executedAtMs,
    updatedAtMs: entry.executedAtMs,
  };
  record.automationType = classifyWorkflowAutomationType(record, workflow);
  return record;
}

/**
 * Merges full engine execution records with legacy activity entries without double-counting
 * shared IDs (`users/{uid}/activity/{id}` shares the same ID as `users/{uid}/executions/{id}`).
 */
export function mergeExecutionsWithActivityFallback(
  executions: AnalyticsExecutionRecord[],
  activity: AnalyticsActivityInput[],
  workflows: AnalyticsWorkflowInput[] = []
): AnalyticsExecutionRecord[] {
  const workflowById = new Map(workflows.map((wf) => [wf.id, wf]));
  const byId = new Map<string, AnalyticsExecutionRecord>();

  for (const exec of executions) {
    if (!exec || !exec.id) continue;
    const effective = resolveEffectiveExecutionStatus(exec);
    const wf = workflowById.get(exec.workflowId);
    const normalized: AnalyticsExecutionRecord = {
      ...exec,
      status: effective,
      automationType: classifyWorkflowAutomationType(exec, wf),
    };
    byId.set(exec.id, normalized);
  }

  for (const entry of activity) {
    if (!entry || !entry.id || byId.has(entry.id)) continue;
    const wf = workflowById.get(entry.workflowId);
    byId.set(entry.id, activityToFallbackExecution(entry, wf));
  }

  return Array.from(byId.values()).sort((a, b) => {
    const tA = a.startedAtMs ?? a.queuedAtMs ?? a.completedAtMs ?? a.updatedAtMs ?? 0;
    const tB = b.startedAtMs ?? b.queuedAtMs ?? b.completedAtMs ?? b.updatedAtMs ?? 0;
    return tB - tA;
  });
}

function getExecutionTimestampMs(exec: WorkflowExecutionRecord): number {
  return (
    exec.startedAtMs ??
    exec.queuedAtMs ??
    exec.completedAtMs ??
    exec.updatedAtMs ??
    0
  );
}

function getExecutionDurationMs(exec: WorkflowExecutionRecord): number | null {
  if (
    typeof exec.durationMs === 'number' &&
    Number.isFinite(exec.durationMs) &&
    exec.durationMs >= 0
  ) {
    return exec.durationMs;
  }
  if (
    typeof exec.startedAtMs === 'number' &&
    typeof exec.completedAtMs === 'number' &&
    Number.isFinite(exec.startedAtMs) &&
    Number.isFinite(exec.completedAtMs) &&
    exec.completedAtMs >= exec.startedAtMs
  ) {
    return exec.completedAtMs - exec.startedAtMs;
  }
  return null;
}

function matchesApprovalTaskDateFilter(
  createdAtMs: number,
  filters: DashboardAnalyticsFilters,
  nowMs?: number
): boolean {
  if (filters.datePreset === 'all') return true;
  return matchesDateRangeFilter(
    { queuedAtMs: createdAtMs, updatedAtMs: createdAtMs } as WorkflowExecutionRecord,
    filters.datePreset,
    {
      fromDate: filters.fromDate,
      toDate: filters.toDate,
      nowMs,
    }
  );
}

function toLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function resolveWeeklyWindowEndDate(
  filters: DashboardAnalyticsFilters,
  nowMs: number
): Date {
  if (
    filters.datePreset === 'custom' &&
    filters.toDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(filters.toDate)
  ) {
    const [y, m, d] = filters.toDate.split('-').map(Number);
    return new Date(y, m - 1, d, 12, 0, 0, 0);
  }
  const now = new Date(nowMs);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0, 0);
}

export function formatMinutesDuration(totalMinutes: number): string {
  if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) return '0m';
  const roundedTenths = Math.round(totalMinutes * 10) / 10;
  if (roundedTenths < 60) {
    return Number.isInteger(roundedTenths)
      ? `${roundedTenths}m`
      : `${roundedTenths.toFixed(1)}m`;
  }
  const wholeMinutes = Math.round(roundedTenths);
  const hours = Math.floor(wholeMinutes / 60);
  const mins = wholeMinutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export function computeDashboardAnalytics(params: {
  workflows: AnalyticsWorkflowInput[];
  executions: AnalyticsExecutionRecord[];
  activity?: AnalyticsActivityInput[];
  approvalTasks?: AnalyticsApprovalTaskInput[];
  filters: DashboardAnalyticsFilters;
  timeEstimates?: AutomationTimeEstimateMap | null;
  nowMs?: number;
}): DashboardAnalyticsSummary {
  const nowMs = params.nowMs ?? Date.now();
  const estimateMap = params.timeEstimates ?? DEFAULT_TIME_ESTIMATES;
  const { workflows, filters } = params;

  const serviceMatchingWorkflows = workflows.filter((wf) =>
    filters.service === 'all' ? true : wf.services.includes(filters.service)
  );
  const activeWorkflows = serviceMatchingWorkflows.filter(
    (wf) => wf.status === 'active'
  ).length;

  const merged = mergeExecutionsWithActivityFallback(
    params.executions,
    params.activity ?? [],
    workflows
  );

  // Respect service + date filters across all merged executions
  const dateAndServiceMatched = merged.filter((exec) => {
    if (!matchesServiceFilter(exec, filters.service)) return false;
    if (
      !matchesDateRangeFilter(exec, filters.datePreset, {
        fromDate: filters.fromDate,
        toDate: filters.toDate,
        nowMs,
      })
    ) {
      return false;
    }
    return true;
  });

  // Separate silent no-op skipped checks from actual workflow executions
  const skippedChecksCount = dateAndServiceMatched.filter(
    (exec) => exec.status === 'skipped'
  ).length;
  const filteredExecutions = dateAndServiceMatched.filter(
    (exec) => exec.status !== 'skipped'
  );

  let successfulExecutions = 0;
  let failedExecutions = 0;
  let awaitingApprovalExecutions = 0;
  let runningExecutions = 0;
  let tasksCompleted = 0;
  let measuredRuntimeMs = 0;
  let measuredRuntimeCount = 0;

  const breakdownAccum = new Map<
    AutomationTypeId,
    {
      successfulRuns: number;
      unitsCounted: number;
      estimatedMinutesSaved: number;
    }
  >();

  for (const typeId of AUTOMATION_TYPE_ORDER) {
    breakdownAccum.set(typeId, {
      successfulRuns: 0,
      unitsCounted: 0,
      estimatedMinutesSaved: 0,
    });
  }

  for (const exec of filteredExecutions) {
    const effective = resolveEffectiveExecutionStatus(exec);
    if (effective === 'succeeded') {
      successfulExecutions += 1;
    } else if (effective === 'failed') {
      failedExecutions += 1;
    } else if (effective === 'awaiting_approval') {
      awaitingApprovalExecutions += 1;
    } else if (effective === 'running' || effective === 'queued') {
      runningExecutions += 1;
    }

    const safeTasks =
      typeof exec.tasksProcessed === 'number' &&
      Number.isFinite(exec.tasksProcessed) &&
      exec.tasksProcessed > 0
        ? Math.floor(exec.tasksProcessed)
        : 0;

    if (effective === 'succeeded') {
      tasksCompleted += safeTasks;
    }

    const runDuration = getExecutionDurationMs(exec);
    if (
      runDuration !== null &&
      (effective === 'succeeded' || effective === 'failed')
    ) {
      measuredRuntimeMs += runDuration;
      measuredRuntimeCount += 1;
    }

    // Time saved is ONLY credited for genuinely succeeded runs (never failed or skipped)
    if (effective === 'succeeded') {
      const wf = workflows.find((w) => w.id === exec.workflowId);
      const typeId = classifyWorkflowAutomationType(exec, wf);
      const config = estimateMap[typeId];
      const units = config.unit === 'per_run' ? 1 : safeTasks;
      const saved =
        Math.round(units * config.minutesPerUnit * 10) / 10;

      const cur = breakdownAccum.get(typeId)!;
      cur.successfulRuns += 1;
      cur.unitsCounted += units;
      cur.estimatedMinutesSaved =
        Math.round((cur.estimatedMinutesSaved + saved) * 10) / 10;
    }
  }

  const totalExecutions = filteredExecutions.length;

  // Deduplicate pending approvals across approvalTasks and awaiting_approval executions
  const filteredPendingTasks = (params.approvalTasks ?? []).filter((task) => {
    if (task.status !== 'pending') return false;
    if (filters.service !== 'all' && task.serviceId !== filters.service) {
      return false;
    }
    return matchesApprovalTaskDateFilter(task.createdAtMs, filters, nowMs);
  });

  const taskCoveredExecIds = new Set<string>();
  for (const t of filteredPendingTasks) {
    if (t.executionId) taskCoveredExecIds.add(t.executionId);
  }

  const uncoveredAwaitingExecs = filteredExecutions.filter((exec) => {
    if (resolveEffectiveExecutionStatus(exec) !== 'awaiting_approval') {
      return false;
    }
    if (taskCoveredExecIds.has(exec.id)) return false;
    if (
      filteredPendingTasks.some(
        (t) => !t.executionId && t.workflowId === exec.workflowId
      )
    ) {
      return false;
    }
    return true;
  }).length;

  const pendingApprovals =
    filteredPendingTasks.length + uncoveredAwaitingExecs;

  const finishedCount = successfulExecutions + failedExecutions;
  const observedSuccessRatePct =
    finishedCount > 0
      ? Math.round((successfulExecutions / finishedCount) * 1000) / 10
      : null;

  const breakdown: AutomationTypeBreakdown[] = [];
  let estimatedMinutesSaved = 0;
  let contributingTypesCount = 0;
  let contributingMeasuredTypesCount = 0;

  for (const typeId of AUTOMATION_TYPE_ORDER) {
    const acc = breakdownAccum.get(typeId)!;
    const cfg = estimateMap[typeId];
    estimatedMinutesSaved =
      Math.round((estimatedMinutesSaved + acc.estimatedMinutesSaved) * 10) / 10;
    if (acc.estimatedMinutesSaved > 0) {
      contributingTypesCount += 1;
      if (cfg.timingBasis === 'measured_baseline') {
        contributingMeasuredTypesCount += 1;
      }
    }
    breakdown.push({
      typeId,
      label: cfg.label,
      unit: cfg.unit,
      unitLabel: cfg.unitLabel,
      timingBasis: cfg.timingBasis,
      minutesPerUnit: cfg.minutesPerUnit,
      successfulRuns: acc.successfulRuns,
      unitsCounted: acc.unitsCounted,
      estimatedMinutesSaved: acc.estimatedMinutesSaved,
    });
  }

  const isEstimatedTimeSaved =
    contributingTypesCount === 0 ||
    contributingMeasuredTypesCount < contributingTypesCount;

  const timeSavedBasisLabel =
    contributingTypesCount === 0
      ? 'Estimated (not measured)'
      : isEstimatedTimeSaved
        ? 'Estimated (not measured)'
        : 'Estimated from entered manual benchmarks';

  // Weekly Execution Summary (7-day rolling window anchored to today or custom toDate, respecting service filter)
  const endDate = resolveWeeklyWindowEndDate(filters, nowMs);
  const weeklyDays: WeeklyExecutionDaySummary[] = [];
  const dayByKey = new Map<string, WeeklyExecutionDaySummary>();

  for (let offset = 6; offset >= 0; offset -= 1) {
    const d = new Date(
      endDate.getFullYear(),
      endDate.getMonth(),
      endDate.getDate() - offset,
      12,
      0,
      0,
      0
    );
    const key = toLocalDateKey(d.getTime());
    const entry: WeeklyExecutionDaySummary = {
      dateKey: key,
      shortLabel: d.toLocaleDateString(undefined, { weekday: 'short' }),
      fullLabel: d.toLocaleDateString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
      }),
      total: 0,
      succeeded: 0,
      failed: 0,
      awaitingApproval: 0,
      running: 0,
      tasksCompleted: 0,
    };
    weeklyDays.push(entry);
    dayByKey.set(key, entry);
  }

  // Service-filtered non-skipped executions falling in the 7-day window
  for (const exec of merged) {
    if (exec.status === 'skipped') continue;
    if (!matchesServiceFilter(exec, filters.service)) continue;
    const ts = getExecutionTimestampMs(exec);
    if (!ts) continue;
    const bucket = dayByKey.get(toLocalDateKey(ts));
    if (!bucket) continue;

    const effective = resolveEffectiveExecutionStatus(exec);
    bucket.total += 1;
    if (effective === 'succeeded') {
      bucket.succeeded += 1;
      const tasks =
        typeof exec.tasksProcessed === 'number' && exec.tasksProcessed > 0
          ? Math.floor(exec.tasksProcessed)
          : 0;
      bucket.tasksCompleted += tasks;
    } else if (effective === 'failed') {
      bucket.failed += 1;
    } else if (effective === 'awaiting_approval') {
      bucket.awaitingApproval += 1;
    } else if (effective === 'running' || effective === 'queued') {
      bucket.running += 1;
    }
  }

  const weeklyTotals = {
    totalExecutions: weeklyDays.reduce((acc, d) => acc + d.total, 0),
    successfulExecutions: weeklyDays.reduce((acc, d) => acc + d.succeeded, 0),
    failedExecutions: weeklyDays.reduce((acc, d) => acc + d.failed, 0),
    awaitingApprovalExecutions: weeklyDays.reduce(
      (acc, d) => acc + d.awaitingApproval,
      0
    ),
    tasksCompleted: weeklyDays.reduce((acc, d) => acc + d.tasksCompleted, 0),
    windowLabel: `${weeklyDays[0]?.fullLabel ?? ''} – ${
      weeklyDays[weeklyDays.length - 1]?.fullLabel ?? ''
    }`,
  };

  return {
    activeWorkflows,
    totalWorkflows: serviceMatchingWorkflows.length,
    totalExecutions,
    successfulExecutions,
    failedExecutions,
    awaitingApprovalExecutions,
    runningExecutions,
    skippedChecksCount,
    pendingApprovals,
    tasksCompleted,
    observedSuccessRatePct,
    estimatedMinutesSaved,
    isEstimatedTimeSaved,
    timeSavedBasisLabel,
    measuredRuntimeMs,
    measuredRuntimeCount,
    breakdown,
    weeklySummary: weeklyDays,
    weeklyTotals,
    filteredExecutions,
  };
}
