'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bell,
  BookOpen,
  CalendarClock,
  Check,
  CheckCircle2,
  ClipboardCheck,
  FileSpreadsheet,
  History,
  Home,
  KeyRound,
  Layers,
  Link2,
  MailCheck,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserCheck,
  Workflow as WorkflowIcon,
  XCircle,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { cn } from '@/lib/utils';
import {
  CRISP_SPRING,
  MODAL_SPRING,
  SNAPPY_SPRING,
  TouchCheckbox,
} from '@/components/ui/MotionPrimitives';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { PWAInstallButton } from '@/components/pwa/PWAInstallButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import { Surface } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import { ListRow } from '@/components/ui/ListRow';
import { EmptyState, ListRowSkeleton } from '@/components/ui/EmptyState';
import { AutomationLibraryBrowser } from '@/components/library/AutomationLibraryBrowser';
import {
  GOOGLE_INTEGRATIONS,
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleConnectionStatus,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  fetchGoogleConnectionCentreState,
  type GoogleConnectionCentreState,
} from '@/lib/integrations/google/oauth-client';
import {
  decideApprovalTask,
  deleteUserWorkflow,
  listUserWorkflowsAndActivity,
  type WorkflowActivityItem,
  type WorkflowItem,
} from '@/lib/firebase/workflows';
import {
  buildStructuredSpecFromWorkflowData,
  evaluateWorkflowCompleteness,
  type WorkflowApprovalTask,
} from '@/lib/automations/workflow-review';
import type {
  BackendEngineDiagnostics,
  FlowPilotNotificationRecord,
  WorkflowExecutionRecord,
} from '@/lib/engine/types';
import type {
  ExecutionScheduleConfig,
  SchedulerInfrastructureStatus,
  WorkflowScheduleRecord,
} from '@/lib/engine/schedule-types';
import { formatScheduledDateTime } from '@/lib/engine/schedule-calculator';
import { useHydrated } from '@/hooks/useHydrated';
import {
  BackendDiagnosticsCard,
  ExecutionRunsPanel,
} from './ExecutionRunsPanel';
import { ExecutionDetailModal } from './ExecutionDetailModal';
import { SchedulesPanel } from './SchedulesPanel';
import { AutomationAnalyticsSection } from './AutomationAnalyticsSection';
import { WeeklyExecutionSummary } from './WeeklyExecutionSummary';
import {
  formatCleanActivitySummary,
  formatExecutionDateTime,
  formatExecutionDuration,
  resolveEffectiveExecutionStatus,
} from '@/lib/engine/activity-summary';
import {
  buildReadableExecutionTimeline,
  type ActivityStatusFilter,
} from '@/lib/engine/execution-timeline';
import {
  DEFAULT_TIME_ESTIMATES,
  computeDashboardAnalytics,
  mergeTimeEstimateConfigs,
  sanitizeTimeEstimateOverrides,
  type AnalyticsExecutionRecord,
  type AutomationTimeEstimateMap,
  type DashboardAnalyticsFilters,
  type PersistedTimeEstimateOverrides,
} from '@/lib/engine/dashboard-analytics';
import {
  DrivePlannedOperationsList,
  type DriveDecisionSubmissionItem,
} from './DriveExecutionPreview';
import {
  SheetsExecutionPreviewSection,
  type SheetsDecisionSubmissionItem,
} from './SheetsExecutionPreview';
import {
  CalendarExecutionPreviewSection,
  type CalendarDecisionExtraPayload,
  type CalendarDecisionSubmissionItem,
} from './CalendarExecutionPreview';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { formatUserFriendlyError } from '@/lib/ui/user-friendly-error';
import type { ServerSession } from '@/lib/server/session';

export type DashboardTab = 'home' | 'automations' | 'activity' | 'settings';

const NAV_ITEMS: {
  id: DashboardTab;
  label: string;
  Icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: 'home', label: 'Home', Icon: Home },
  { id: 'automations', label: 'Automations', Icon: WorkflowIcon },
  { id: 'activity', label: 'Activity', Icon: Activity },
  { id: 'settings', label: 'Settings', Icon: Settings },
];

const TAB_TITLES: Record<DashboardTab, string> = {
  home: 'Home',
  automations: 'Automations',
  activity: 'Activity',
  settings: 'Settings',
};

function formatRelativeTime(timestampMs?: number, hydrated = false): string {
  if (!timestampMs) return 'Not run yet';
  if (!hydrated) return 'Recently';
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(timestampMs).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}

function getServiceConnectionDisplay(status: GoogleConnectionStatus): {
  label: string;
  toneClass: string;
  muted: boolean;
} {
  switch (status) {
    case 'connected':
      return { label: 'Connected', toneClass: 'text-sage', muted: false };
    case 'expired':
      return { label: 'Token expired', toneClass: 'text-accent', muted: false };
    case 'revoked':
      return { label: 'Access revoked', toneClass: 'text-danger', muted: true };
    case 'failed':
      return { label: 'Connection failed', toneClass: 'text-danger', muted: true };
    default:
      return { label: 'Not connected', toneClass: 'text-ink-muted', muted: true };
  }
}

function formatServiceNames(services: GoogleServiceId[]): string {
  return services
    .map((id) => GOOGLE_INTEGRATION_BY_ID[id]?.name ?? id)
    .join(', ');
}

export function DashboardClient({
  initialSession,
  initialTab = 'home',
  initialConnectionsState,
}: {
  initialSession: ServerSession;
  initialTab?: DashboardTab;
  initialConnectionsState: GoogleConnectionCentreState;
}) {
  const router = useRouter();
  const { user, profile, firestorePermissionWarning } = useAuth();
  const hydrated = useHydrated();
  const uid = user?.uid || initialSession.uid;

  const [activeTab, setActiveTab] = React.useState<DashboardTab>(initialTab);
  const [promptInput, setPromptInput] = React.useState('');

  const [connectionsState, setConnectionsState] =
    React.useState<GoogleConnectionCentreState>(initialConnectionsState);
  const [connectionsError, setConnectionsError] = React.useState<string | null>(
    null
  );

  const [workflows, setWorkflows] = React.useState<WorkflowItem[]>([]);
  const [activity, setActivity] = React.useState<WorkflowActivityItem[]>([]);
  const [approvalTasks, setApprovalTasks] = React.useState<
    WorkflowApprovalTask[]
  >([]);
  const [busyTaskIds, setBusyTaskIds] = React.useState<Record<string, boolean>>(
    {}
  );
  const [dataLoading, setDataLoading] = React.useState(true);
  const [dataError, setDataError] = React.useState<string | null>(null);
  const [rulesNotice, setRulesNotice] = React.useState(false);

  const [workflowFilter, setWorkflowFilter] = React.useState<
    'all' | 'active' | 'draft' | 'paused'
  >('all');
  const [automationsView, setAutomationsView] = React.useState<
    'workflows' | 'schedules' | 'library'
  >('workflows');
  const [schedules, setSchedules] = React.useState<WorkflowScheduleRecord[]>(
    []
  );
  const [schedulesLoading, setSchedulesLoading] = React.useState(false);
  const [schedulerStatus, setSchedulerStatus] =
    React.useState<SchedulerInfrastructureStatus | null>(null);
  const [busyWorkflowIds, setBusyWorkflowIds] = React.useState<
    Record<string, string>
  >({});
  const [actionFeedback, setActionFeedback] = React.useState<{
    tone: 'success' | 'error' | 'info' | 'neutral';
    message: string;
  } | null>(null);
  const [engineDiagnostics, setEngineDiagnostics] =
    React.useState<BackendEngineDiagnostics | null>(null);
  const [engineExecutions, setEngineExecutions] = React.useState<
    WorkflowExecutionRecord[]
  >([]);
  const [engineQueueDepth, setEngineQueueDepth] = React.useState(0);
  const [engineNextCursor, setEngineNextCursor] = React.useState<number | null>(
    null
  );
  const [engineHasMore, setEngineHasMore] = React.useState(false);
  const [engineSkippedCount, setEngineSkippedCount] = React.useState(0);
  const [engineLoading, setEngineLoading] = React.useState(false);
  const [loadingMoreExecutions, setLoadingMoreExecutions] =
    React.useState(false);
  const [includeSkippedExecutions, setIncludeSkippedExecutions] =
    React.useState(false);
  const [activityStatusFilter, setActivityStatusFilter] =
    React.useState<ActivityStatusFilter>('all');
  const [showSystemDiagnostics, setShowSystemDiagnostics] =
    React.useState(false);
  const [analyticsExecutions, setAnalyticsExecutions] = React.useState<
    AnalyticsExecutionRecord[]
  >([]);
  const [analyticsFilters, setAnalyticsFilters] =
    React.useState<DashboardAnalyticsFilters>({
      datePreset: 'all',
      fromDate: '',
      toDate: '',
      service: 'all',
    });
  const [timeEstimates, setTimeEstimates] =
    React.useState<AutomationTimeEstimateMap>(DEFAULT_TIME_ESTIMATES);
  const [savingTimeEstimates, setSavingTimeEstimates] = React.useState(false);
  const [timeEstimatesNotice, setTimeEstimatesNotice] = React.useState<
    string | null
  >(null);
  const [detailExecution, setDetailExecution] = React.useState<{
    record: WorkflowExecutionRecord;
    fallbackOnly?: boolean;
  } | null>(null);
  const [triggerScanning, setTriggerScanning] = React.useState(false);
  const [retryingExecIds, setRetryingExecIds] = React.useState<
    Record<string, boolean>
  >({});
  const [busyDecisionExecIds, setBusyDecisionExecIds] = React.useState<
    Record<string, boolean>
  >({});
  const [selectedActivityIds, setSelectedActivityIds] = React.useState<
    Record<string, boolean>
  >({});
  const [busyDeleteExecIds, setBusyDeleteExecIds] = React.useState<
    Record<string, boolean>
  >({});
  const [deletingHistory, setDeletingHistory] = React.useState(false);
  const [pendingDeleteConfirm, setPendingDeleteConfirm] = React.useState<{
    mode: 'single' | 'selected' | 'all';
    executionIds: string[];
    activityIds: string[];
    title: string;
    description: string;
  } | null>(null);
  const [notifications, setNotifications] = React.useState<
    FlowPilotNotificationRecord[]
  >([]);

  const fetchSchedulesData = React.useCallback(async () => {
    try {
      const res = await fetch('/api/schedules', { cache: 'no-store' });
      if (!res.ok) return null;
      return (await res.json().catch(() => ({}))) as {
        schedules?: WorkflowScheduleRecord[];
        schedulerStatus?: SchedulerInfrastructureStatus;
      };
    } catch {
      return null;
    }
  }, []);

  const fetchSchedulesSnapshot = React.useCallback(async () => {
    setSchedulesLoading(true);
    try {
      const data = await fetchSchedulesData();
      if (data) {
        if (Array.isArray(data.schedules)) {
          setSchedules(data.schedules);
        }
        if (data.schedulerStatus) {
          setSchedulerStatus(data.schedulerStatus);
        }
      }
      return data;
    } finally {
      setSchedulesLoading(false);
    }
  }, [fetchSchedulesData]);

  const scheduleByWorkflowId = React.useMemo(
    () => new Map(schedules.map((s) => [s.workflowId, s])),
    [schedules]
  );

  const hasTimedActiveSchedules = React.useMemo(
    () =>
      schedules.some(
        (s) => s.status === 'active' && s.config.mode !== 'event_driven'
      ),
    [schedules]
  );

  const fetchNotificationsData = React.useCallback(async (): Promise<
    FlowPilotNotificationRecord[] | null
  > => {
    try {
      const res = await fetch('/api/notifications?limit=15', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = (await res.json().catch(() => ({}))) as {
        notifications?: FlowPilotNotificationRecord[];
      };
      return Array.isArray(data.notifications) ? data.notifications : null;
    } catch {
      // Non-blocking notification fetch
      return null;
    }
  }, []);

  const fetchNotificationsSnapshot = React.useCallback(async () => {
    const items = await fetchNotificationsData();
    if (items) {
      setNotifications(items);
    }
  }, [fetchNotificationsData]);

  const handleDismissNotification = React.useCallback(
    async (notificationId?: string) => {
      let previous: FlowPilotNotificationRecord[] = [];
      setNotifications((prev) => {
        previous = prev;
        return notificationId
          ? prev.map((n) => (n.id === notificationId ? { ...n, read: true } : n))
          : prev.map((n) => ({ ...n, read: true }));
      });
      try {
        const res = await fetch('/api/notifications', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify(
            notificationId ? { notificationIds: [notificationId] } : {}
          ),
        });
        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          setNotifications(previous);
          setActionFeedback({
            tone: 'error',
            message: payload.error || 'Could not mark notification as read.',
          });
        }
      } catch (err) {
        setNotifications(previous);
        setActionFeedback({
          tone: 'error',
          message: formatUserFriendlyError(
            err,
            'Network error while updating notifications.'
          ),
        });
      }
    },
    []
  );

  const fetchAnalyticsData = React.useCallback(async () => {
    try {
      const res = await fetch('/api/analytics', { cache: 'no-store' });
      if (!res.ok) return null;
      return (await res.json().catch(() => ({}))) as {
        configured?: boolean;
        executions?: AnalyticsExecutionRecord[];
        timeEstimates?: PersistedTimeEstimateOverrides | null;
      };
    } catch {
      return null;
    }
  }, []);

  const fetchEngineSnapshot = React.useCallback(
    async (opts?: {
      limit?: number;
      cursor?: number | null;
      includeSkipped?: boolean;
      includeDiagnostics?: boolean;
    }) => {
      const qs = new URLSearchParams();
      qs.set('view', 'summary');
      qs.set('limit', String(opts?.limit ?? 25));
      if (opts?.cursor && Number.isFinite(opts.cursor)) {
        qs.set('cursor', String(opts.cursor));
      }
      if (opts?.includeSkipped ?? includeSkippedExecutions) {
        qs.set('includeSkipped', '1');
      }
      if (opts?.includeDiagnostics === false) {
        qs.set('includeDiagnostics', '0');
      }
      const res = await fetch(`/api/engine/executions?${qs.toString()}`, {
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        diagnostics?: BackendEngineDiagnostics;
        executions?: WorkflowExecutionRecord[];
        queueDepth?: number;
        nextCursor?: number | null;
        hasMore?: boolean;
        skippedCount?: number;
      };
      if (!res.ok) {
        throw new Error(
          data.error || `Could not load execution status (HTTP ${res.status}).`
        );
      }
      return data;
    },
    [includeSkippedExecutions]
  );

  const engineExecCountRef = React.useRef(0);
  React.useEffect(() => {
    engineExecCountRef.current = engineExecutions.length;
  }, [engineExecutions.length]);

  const mergeFirstPageExecutions = React.useCallback(
    (freshPage: WorkflowExecutionRecord[], preserveOlderPages: boolean) => {
      if (!preserveOlderPages) {
        setEngineExecutions(freshPage);
        return;
      }
      setEngineExecutions((prev) => {
        if (prev.length <= freshPage.length) return freshPage;
        const freshMap = new Map(freshPage.map((item) => [item.id, item]));
        const freshIds = new Set(freshPage.map((item) => item.id));
        const olderTail = prev.filter((item) => !freshIds.has(item.id));
        const mergedHead = freshPage.map((item) => freshMap.get(item.id) ?? item);
        return [...mergedHead, ...olderTail];
      });
    },
    []
  );

  const loadEngineState = React.useCallback(
    async (opts?: { includeSkipped?: boolean; resetPages?: boolean }) => {
      setEngineLoading(true);
      try {
        const data = await fetchEngineSnapshot({
          limit: 25,
          includeSkipped: opts?.includeSkipped,
        });
        if (data.diagnostics) {
          setEngineDiagnostics(data.diagnostics);
        }
        if (Array.isArray(data.executions)) {
          if (opts?.resetPages) {
            setEngineExecutions(data.executions);
            setEngineNextCursor(data.nextCursor ?? null);
            setEngineHasMore(Boolean(data.hasMore));
          } else {
            const wasSinglePage = engineExecCountRef.current <= data.executions.length;
            mergeFirstPageExecutions(data.executions, true);
            if (wasSinglePage) {
              setEngineNextCursor(data.nextCursor ?? null);
              setEngineHasMore(Boolean(data.hasMore));
            }
          }
        }
        if (typeof data.queueDepth === 'number') {
          setEngineQueueDepth(data.queueDepth);
        }
        if (typeof data.skippedCount === 'number') {
          setEngineSkippedCount(data.skippedCount);
        }
        void fetchAnalyticsData().then((analyticsRes) => {
          if (analyticsRes && Array.isArray(analyticsRes.executions)) {
            setAnalyticsExecutions(analyticsRes.executions);
          }
        });
      } catch {
        // Non-blocking UI refresh
      } finally {
        setEngineLoading(false);
      }
    },
    [fetchAnalyticsData, fetchEngineSnapshot, mergeFirstPageExecutions]
  );

  const handleLoadMoreExecutions = React.useCallback(async () => {
    if (loadingMoreExecutions || !engineHasMore || !engineNextCursor) return;
    setLoadingMoreExecutions(true);
    try {
      const data = await fetchEngineSnapshot({
        limit: 10,
        cursor: engineNextCursor,
        includeSkipped: includeSkippedExecutions,
        includeDiagnostics: false,
      });
      if (Array.isArray(data.executions)) {
        setEngineExecutions((prev) => {
          const existingIds = new Set(prev.map((item) => item.id));
          const appended = data.executions!.filter(
            (item) => !existingIds.has(item.id)
          );
          return [...prev, ...appended];
        });
      }
      setEngineNextCursor(data.nextCursor ?? null);
      setEngineHasMore(Boolean(data.hasMore));
      if (typeof data.skippedCount === 'number') {
        setEngineSkippedCount((prev) => prev + data.skippedCount!);
      }
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message: formatUserFriendlyError(
          err,
          'Could not load more executions. Please try again.'
        ),
      });
    } finally {
      setLoadingMoreExecutions(false);
    }
  }, [
    loadingMoreExecutions,
    engineHasMore,
    engineNextCursor,
    fetchEngineSnapshot,
    includeSkippedExecutions,
  ]);

  const handleToggleShowSkipped = React.useCallback(async () => {
    const nextValue = !includeSkippedExecutions;
    setIncludeSkippedExecutions(nextValue);
    await loadEngineState({ includeSkipped: nextValue, resetPages: true });
  }, [includeSkippedExecutions, loadEngineState]);

  const displayName =
    user?.displayName || profile?.displayName || initialSession.displayName;
  const email = user?.email || initialSession.email;
  const primaryGoal = profile?.primaryGoal || initialSession.primaryGoal;
  const isEmailVerified = user ? user.emailVerified : initialSession.emailVerified;
  const providerLabel =
    initialSession.signInProvider === 'google.com' ||
    user?.providerData.some((p) => p.providerId === 'google.com')
      ? 'Google Sign-In'
      : 'Email & Password';

  // Initial load of Firestore workflows, activity, analytics, and live OAuth statuses
  React.useEffect(() => {
    let cancelled = false;

    Promise.all([
      listUserWorkflowsAndActivity(uid),
      fetchGoogleConnectionCentreState().catch((err) => ({
        error:
          err instanceof Error
            ? err.message
            : 'Could not refresh Google Workspace connection statuses.',
      })),
      fetchEngineSnapshot().catch(() => null),
      fetchNotificationsData().catch(() => null),
      fetchSchedulesData().catch(() => null),
      fetchAnalyticsData().catch(() => null),
    ])
      .then(([wfRes, connRes, engineRes, notifRes, schedRes, analyticsRes]) => {
        if (cancelled) return;

        setWorkflows(wfRes.workflows);
        setActivity(wfRes.activity);
        setApprovalTasks(wfRes.approvalTasks);
        setRulesNotice(wfRes.permissionError);
        setDataError(wfRes.permissionError ? null : wfRes.error);

        if ('connections' in connRes) {
          setConnectionsState(connRes);
          setConnectionsError(null);
        } else {
          setConnectionsError(connRes.error);
        }

        if (engineRes) {
          if (engineRes.diagnostics) {
            setEngineDiagnostics(engineRes.diagnostics);
            if (engineRes.diagnostics.schedulerStatus) {
              setSchedulerStatus(engineRes.diagnostics.schedulerStatus);
            }
          }
          if (Array.isArray(engineRes.executions)) {
            setEngineExecutions(engineRes.executions);
          }
          if (typeof engineRes.queueDepth === 'number') {
            setEngineQueueDepth(engineRes.queueDepth);
          }
          setEngineNextCursor(engineRes.nextCursor ?? null);
          setEngineHasMore(Boolean(engineRes.hasMore));
          if (typeof engineRes.skippedCount === 'number') {
            setEngineSkippedCount(engineRes.skippedCount);
          }
        }

        if (notifRes) {
          setNotifications(notifRes);
        }

        if (schedRes) {
          if (Array.isArray(schedRes.schedules)) {
            setSchedules(schedRes.schedules);
          }
          if (schedRes.schedulerStatus) {
            setSchedulerStatus(schedRes.schedulerStatus);
          }
        }

        if (analyticsRes && Array.isArray(analyticsRes.executions)) {
          setAnalyticsExecutions(analyticsRes.executions);
        }

        let localOverrides: PersistedTimeEstimateOverrides | null = null;
        try {
          const rawLocal = window.localStorage.getItem(
            `flowpilot_time_estimates_${uid}`
          );
          if (rawLocal) {
            localOverrides = sanitizeTimeEstimateOverrides(JSON.parse(rawLocal));
          }
        } catch {
          // Ignore localStorage parse failures
        }
        const serverOverrides =
          analyticsRes?.timeEstimates &&
          Object.keys(analyticsRes.timeEstimates).length > 0
            ? sanitizeTimeEstimateOverrides(analyticsRes.timeEstimates)
            : null;
        setTimeEstimates(
          mergeTimeEstimateConfigs(serverOverrides ?? localOverrides)
        );
      })
      .finally(() => {
        if (!cancelled) {
          setDataLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    uid,
    fetchAnalyticsData,
    fetchEngineSnapshot,
    fetchNotificationsData,
    fetchSchedulesData,
  ]);

  const hasActiveEngineWork = React.useMemo(
    () =>
      engineQueueDepth > 0 ||
      engineExecutions.some(
        (exec) => exec.status === 'running' || exec.status === 'queued'
      ),
    [engineQueueDepth, engineExecutions]
  );

  // Fast live polling while executions are running or queued so users see progress immediately
  React.useEffect(() => {
    if (activeTab !== 'activity' || !hasActiveEngineWork) return;
    let cancelled = false;
    let inFlight = false;

    const pollRunningExecutions = async () => {
      if (
        cancelled ||
        inFlight ||
        (typeof document !== 'undefined' &&
          document.visibilityState === 'hidden')
      ) {
        return;
      }
      inFlight = true;
      try {
        const data = await fetchEngineSnapshot();
        if (cancelled) return;
        if (data.diagnostics) {
          setEngineDiagnostics(data.diagnostics);
        }
        if (Array.isArray(data.executions)) {
          mergeFirstPageExecutions(data.executions, true);
        }
        if (typeof data.queueDepth === 'number') {
          setEngineQueueDepth(data.queueDepth);
        }
        if (typeof data.skippedCount === 'number') {
          setEngineSkippedCount(data.skippedCount);
        }

        const stillActive =
          (typeof data.queueDepth === 'number' && data.queueDepth > 0) ||
          (Array.isArray(data.executions) &&
            data.executions.some(
              (exec) => exec.status === 'running' || exec.status === 'queued'
            ));

        if (!stillActive) {
          const wfRes = await listUserWorkflowsAndActivity(uid).catch(
            () => null
          );
          if (!cancelled && wfRes) {
            setWorkflows(wfRes.workflows);
            setActivity(wfRes.activity);
            setApprovalTasks(wfRes.approvalTasks);
          }
        }
      } catch {
        // Ignore transient poll errors; next tick will retry
      } finally {
        inFlight = false;
      }
    };

    const intervalId = window.setInterval(pollRunningExecutions, 900);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [activeTab, hasActiveEngineWork, fetchEngineSnapshot, mergeFirstPageExecutions, uid]);

  const retryWorkerInFlightRef = React.useRef(false);
  const triggerScanningRef = React.useRef(false);
  const runningWorkflowIdsRef = React.useRef<Set<string>>(new Set());
  const retryingExecIdsRef = React.useRef<Set<string>>(new Set());
  const busyDecisionExecIdsRef = React.useRef<Set<string>>(new Set());
  const nextQueuedRetryAtMs = React.useMemo(() => {
    let earliest: number | null = null;
    for (const exec of engineExecutions) {
      if (exec.status !== 'queued') continue;
      const targetMs =
        typeof exec.nextRetryAtMs === 'number'
          ? exec.nextRetryAtMs
          : exec.queuedAtMs;
      if (earliest === null || targetMs < earliest) {
        earliest = targetMs;
      }
    }
    return earliest;
  }, [engineExecutions]);

  // Trigger backend queue worker in foreground as soon as a backoff retry becomes due
  React.useEffect(() => {
    if (nextQueuedRetryAtMs === null) return;
    let cancelled = false;

    const triggerDueRetryWorker = async () => {
      if (
        cancelled ||
        retryWorkerInFlightRef.current ||
        (typeof document !== 'undefined' &&
          document.visibilityState === 'hidden')
      ) {
        return;
      }
      retryWorkerInFlightRef.current = true;
      try {
        const res = await fetch('/api/engine/worker', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({ maxJobs: 3 }),
        });
        if (!res.ok || cancelled) return;
        const [wfRes] = await Promise.all([
          listUserWorkflowsAndActivity(uid).catch(() => null),
          loadEngineState().catch(() => undefined),
          fetchNotificationsSnapshot().catch(() => undefined),
          fetchSchedulesSnapshot().catch(() => undefined),
        ]);
        if (!cancelled && wfRes) {
          setWorkflows(wfRes.workflows);
          setActivity(wfRes.activity);
          setApprovalTasks(wfRes.approvalTasks);
        }
      } catch {
        // Non-blocking retry worker ping
      } finally {
        retryWorkerInFlightRef.current = false;
      }
    };

    const delayMs = Math.max(250, nextQueuedRetryAtMs - Date.now() + 250);
    const timerId = window.setTimeout(
      triggerDueRetryWorker,
      Math.min(delayMs, 310_000)
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [
    nextQueuedRetryAtMs,
    uid,
    loadEngineState,
    fetchNotificationsSnapshot,
    fetchSchedulesSnapshot,
  ]);

  const hasActiveGmailOrEventWorkflow = React.useMemo(
    () =>
      workflows.some(
        (wf) =>
          wf.status === 'active' &&
          ((wf.triggerType?.startsWith('gmail_') ?? false) ||
            (wf.triggerType?.startsWith('drive_') ?? false) ||
            wf.services.includes('gmail'))
      ),
    [workflows]
  );

  // Foreground trigger check every 45s while tab is visible so newly arrived emails trigger fast even without Pub/Sub
  React.useEffect(() => {
    if (!hasActiveGmailOrEventWorkflow) return;
    let cancelled = false;
    let inFlight = false;

    const checkIncomingTriggers = async () => {
      if (
        cancelled ||
        inFlight ||
        (typeof document !== 'undefined' &&
          document.visibilityState === 'hidden')
      ) {
        return;
      }
      inFlight = true;
      try {
        const res = await fetch('/api/engine/triggers', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({
            forceAllActive: false,
            drainQueue: true,
          }),
        });
        if (!res.ok || cancelled) return;
        const data = (await res.json().catch(() => ({}))) as {
          enqueuedCount?: number;
          claimedCount?: number;
        };
        if (
          !cancelled &&
          ((data.enqueuedCount ?? 0) > 0 || (data.claimedCount ?? 0) > 0)
        ) {
          const [wfRes] = await Promise.all([
            listUserWorkflowsAndActivity(uid).catch(() => null),
            loadEngineState().catch(() => undefined),
            fetchNotificationsSnapshot().catch(() => undefined),
          ]);
          if (!cancelled && wfRes) {
            setWorkflows(wfRes.workflows);
            setActivity(wfRes.activity);
            setApprovalTasks(wfRes.approvalTasks);
          }
        }
      } catch {
        // Non-blocking background check
      } finally {
        inFlight = false;
      }
    };

    const intervalId = window.setInterval(checkIncomingTriggers, 45_000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [
    hasActiveGmailOrEventWorkflow,
    uid,
    loadEngineState,
    fetchNotificationsSnapshot,
  ]);

  const handleConfirmDeleteHistory = async () => {
    if (!pendingDeleteConfirm || deletingHistory) return;
    const reqPayload = pendingDeleteConfirm;
    setDeletingHistory(true);
    setActionFeedback(null);

    if (reqPayload.executionIds.length > 0) {
      setBusyDeleteExecIds((prev) => {
        const next = { ...prev };
        for (const id of reqPayload.executionIds) next[id] = true;
        return next;
      });
    }

    try {
      const res = await fetch('/api/engine/executions', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          mode: reqPayload.mode,
          executionIds: reqPayload.executionIds,
          activityIds: reqPayload.activityIds,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        deletedCount?: number;
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        setActionFeedback({
          tone: 'error',
          message: data.error || 'Could not remove selected history.',
        });
        return;
      }

      if (reqPayload.mode === 'all') {
        setActivity([]);
        setSelectedActivityIds({});
        setEngineExecutions((prev) =>
          prev.filter(
            (item) => item.status === 'running' || item.status === 'queued'
          )
        );
        setAnalyticsExecutions((prev) =>
          prev.filter(
            (item) => item.status === 'running' || item.status === 'queued'
          )
        );
        setEngineNextCursor(null);
        setEngineHasMore(false);
        setEngineSkippedCount(0);
        setDetailExecution(null);
      } else {
        const removedSet = new Set([
          ...reqPayload.executionIds,
          ...reqPayload.activityIds,
        ]);
        setActivity((prev) => prev.filter((item) => !removedSet.has(item.id)));
        setEngineExecutions((prev) =>
          prev.filter((item) => !removedSet.has(item.id))
        );
        setAnalyticsExecutions((prev) =>
          prev.filter((item) => !removedSet.has(item.id))
        );
        setSelectedActivityIds((prev) => {
          const next = { ...prev };
          for (const id of removedSet) delete next[id];
          return next;
        });
        setDetailExecution((prev) =>
          prev && removedSet.has(prev.record.id) ? null : prev
        );
      }

      setPendingDeleteConfirm(null);
      setActionFeedback({
        tone: 'info',
        message:
          data.message ||
          'History entries removed. Your Drive files and duplicate-prevention memory were not touched.',
      });
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Network error while removing history.',
      });
    } finally {
      setDeletingHistory(false);
      if (reqPayload.executionIds.length > 0) {
        setBusyDeleteExecIds((prev) => {
          const next = { ...prev };
          for (const id of reqPayload.executionIds) delete next[id];
          return next;
        });
      }
    }
  };

  const handleRetryLoad = async () => {
    setDataLoading(true);
    setDataError(null);
    setConnectionsError(null);

    try {
      const [wfRes, connRes] = await Promise.all([
        listUserWorkflowsAndActivity(uid),
        fetchGoogleConnectionCentreState().catch((err) => ({
          error:
            err instanceof Error
              ? err.message
              : 'Could not refresh Google Workspace connection statuses.',
        })),
        loadEngineState(),
        fetchSchedulesSnapshot(),
      ]);

      setWorkflows(wfRes.workflows);
      setActivity(wfRes.activity);
      setApprovalTasks(wfRes.approvalTasks);
      setRulesNotice(wfRes.permissionError);
      setDataError(wfRes.permissionError ? null : wfRes.error);

      if ('connections' in connRes) {
        setConnectionsState(connRes);
        setConnectionsError(null);
      } else {
        setConnectionsError(connRes.error);
      }
    } finally {
      setDataLoading(false);
    }
  };

  const handleSelectTab = (tab: DashboardTab) => {
    setActiveTab(tab);
    if (typeof window !== 'undefined') {
      const url = tab === 'home' ? '/dashboard' : `/dashboard?tab=${tab}`;
      window.history.replaceState(null, '', url);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const openCreateStudio = (seedText = '') => {
    const cleaned = seedText.trim();
    if (cleaned) {
      router.push(`/create?prompt=${encodeURIComponent(cleaned)}`);
    } else {
      router.push('/create');
    }
  };

  const handlePromptSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    openCreateStudio(promptInput);
  };

  const handleToggleWorkflowStatus = async (workflow: WorkflowItem) => {
    // Drafts must always go through the Workflow Review & Approval screen before activation
    if (workflow.status === 'draft') {
      router.push(`/workflows/${workflow.id}/review`);
      return;
    }

    const nextStatus = workflow.status === 'active' ? 'paused' : 'active';

    // Never resume/activate an incomplete or unapproved workflow without review
    if (nextStatus === 'active') {
      const spec = buildStructuredSpecFromWorkflowData({
        id: workflow.id,
        name: workflow.name,
        instruction: workflow.instruction,
        services: workflow.services,
        triggerType: workflow.triggerType,
        riskLevel: workflow.riskLevel,
        scheduleLabel: workflow.scheduleLabel,
        workflowPlan: workflow.workflowPlan,
      });
      const completeness = evaluateWorkflowCompleteness(
        spec,
        connectionsState.connections,
        workflow.approvedSensitiveCategories ?? []
      );
      if (!completeness.canActivate) {
        setActionFeedback({
          tone: 'info',
          message:
            completeness.blockingIssues[0]?.message ||
            'Review and complete required approvals before activating this workflow.',
        });
        router.push(`/workflows/${workflow.id}/review`);
        return;
      }
    }

    setBusyWorkflowIds((prev) => ({ ...prev, [workflow.id]: 'toggling' }));
    setActionFeedback(null);

    try {
      const res = await fetch(
        `/api/workflows/${encodeURIComponent(workflow.id)}/status`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({ status: nextStatus }),
        }
      );

      const payload = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        workflowStatus?: 'active' | 'paused' | 'draft';
        schedule?: WorkflowScheduleRecord;
        schedulerStatus?: SchedulerInfrastructureStatus;
      };

      if (payload.schedulerStatus) {
        setSchedulerStatus(payload.schedulerStatus);
      }

      if (!res.ok) {
        setActionFeedback({
          tone:
            payload.code === 'INCOMPLETE_WORKFLOW' ||
            payload.code === 'GOOGLE_PERMISSIONS_MISSING'
              ? 'info'
              : 'error',
          message: payload.error || 'Could not update workflow status.',
        });
        if (payload.code === 'INCOMPLETE_WORKFLOW') {
          router.push(`/workflows/${workflow.id}/review`);
        }
        return;
      }

      const resolvedStatus = payload.workflowStatus ?? nextStatus;
      setWorkflows((prev) =>
        prev.map((item) =>
          item.id === workflow.id
            ? { ...item, status: resolvedStatus, updatedAtMs: Date.now() }
            : item
        )
      );

      if (payload.schedule) {
        setSchedules((prev) => {
          const exists = prev.some((s) => s.id === payload.schedule!.id);
          return exists
            ? prev.map((s) =>
                s.id === payload.schedule!.id ? payload.schedule! : s
              )
            : [payload.schedule!, ...prev];
        });
      }

      setActionFeedback({
        tone: 'info',
        message:
          resolvedStatus === 'paused'
            ? `"${workflow.name}" paused. Scheduled triggers are suspended until you resume.`
            : `"${workflow.name}" resumed and ready to run.`,
      });
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Network error while updating workflow status.',
      });
    } finally {
      setBusyWorkflowIds((prev) => {
        const copy = { ...prev };
        delete copy[workflow.id];
        return copy;
      });
    }
  };

  const handleMutateSchedule = React.useCallback(
    async (
      scheduleId: string,
      action: 'pause' | 'resume' | 'cancel' | 'edit',
      config?: ExecutionScheduleConfig
    ): Promise<{ ok: boolean; error?: string }> => {
      try {
        const res = await fetch(
          `/api/schedules/${encodeURIComponent(scheduleId)}`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'FlowPilot',
            },
            body: JSON.stringify({
              action,
              ...(config ? { config } : {}),
            }),
          }
        );
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          schedule?: WorkflowScheduleRecord;
          workflowStatus?: 'draft' | 'active' | 'paused';
          schedulerStatus?: SchedulerInfrastructureStatus;
        };
        if (data.schedulerStatus) {
          setSchedulerStatus(data.schedulerStatus);
        }
        if (!res.ok || !data.schedule) {
          return {
            ok: false,
            error: data.error || 'Could not update schedule.',
          };
        }

        setSchedules((prev) => {
          const exists = prev.some((s) => s.id === data.schedule!.id);
          return exists
            ? prev.map((s) =>
                s.id === data.schedule!.id ? data.schedule! : s
              )
            : [data.schedule!, ...prev];
        });

        setWorkflows((prev) =>
          prev.map((wf) =>
            wf.id === data.schedule!.workflowId
              ? {
                  ...wf,
                  ...(data.workflowStatus
                    ? { status: data.workflowStatus }
                    : {}),
                  scheduleLabel: data.schedule!.intervalLabel,
                  updatedAtMs: Date.now(),
                }
              : wf
          )
        );
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Network error while updating schedule.',
        };
      }
    },
    []
  );

  const handleDeleteWorkflow = async (workflow: WorkflowItem) => {
    setBusyWorkflowIds((prev) => ({ ...prev, [workflow.id]: 'deleting' }));
    setActionFeedback(null);

    const res = await deleteUserWorkflow(uid, workflow.id);
    setBusyWorkflowIds((prev) => {
      const copy = { ...prev };
      delete copy[workflow.id];
      return copy;
    });

    if (!res.ok) {
      if (res.permissionError) setRulesNotice(true);
      setActionFeedback({
        tone: 'error',
        message: res.error || 'Could not delete workflow.',
      });
      return;
    }

    fetch(`/api/schedules/${encodeURIComponent(workflow.id)}`, {
      method: 'DELETE',
      headers: { 'X-Requested-With': 'FlowPilot' },
    }).catch(() => {});

    setWorkflows((prev) => prev.filter((item) => item.id !== workflow.id));
    setSchedules((prev) => prev.filter((item) => item.workflowId !== workflow.id));
    setActionFeedback({
      tone: 'info',
      message: `Removed "${workflow.name}".`,
    });
  };

  const handleRunWorkflowNow = async (workflow: WorkflowItem) => {
    if (workflow.status !== 'active') {
      setActionFeedback({
        tone: 'info',
        message: `"${workflow.name}" is ${workflow.status}. Review, approve, and activate it before running.`,
      });
      return;
    }

    if (runningWorkflowIdsRef.current.has(workflow.id)) return;
    runningWorkflowIdsRef.current.add(workflow.id);
    setBusyWorkflowIds((prev) => ({ ...prev, [workflow.id]: 'running' }));
    setActionFeedback(null);

    // Poll backend execution stages in real time while the interactive run executes
    let livePollActive = true;
    const livePollTimer = window.setInterval(async () => {
      if (!livePollActive) return;
      try {
        const snap = await fetchEngineSnapshot();
        if (!livePollActive) return;
        if (Array.isArray(snap.executions)) {
          mergeFirstPageExecutions(snap.executions, true);
        }
        if (typeof snap.queueDepth === 'number') {
          setEngineQueueDepth(snap.queueDepth);
        }
      } catch {
        // Ignore transient poll errors during active execution
      }
    }, 900);

    try {
      // Never send workflow instructions, actions, or status from the browser;
      // the backend loads the authoritative workflow record from Firestore.
      const res = await fetch('/api/workflows/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          workflowId: workflow.id,
        }),
      });

      const payload = (await res.json().catch(() => ({}))) as {
        executionId?: string;
        status?: string;
        duplicateSkipped?: boolean;
        summary?: string;
        remediation?: string;
        error?: string;
        diagnostics?: BackendEngineDiagnostics;
        connections?: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
      };

      if (payload.diagnostics) {
        setEngineDiagnostics(payload.diagnostics);
      }

      if (payload.connections) {
        setConnectionsState((prev) => ({
          ...prev,
          connections: payload.connections!,
        }));
      }

      if (!res.ok || !payload.summary) {
        const msg = [payload.error, payload.remediation]
          .filter(Boolean)
          .join(' ');
        setActionFeedback({
          tone: payload.duplicateSkipped ? 'info' : 'error',
          message: msg || 'Could not execute automation on the backend.',
        });
        return;
      }

      const [wfRes] = await Promise.all([
        listUserWorkflowsAndActivity(uid).catch(() => null),
        loadEngineState(),
        fetchNotificationsSnapshot(),
        fetchSchedulesSnapshot(),
      ]);
      if (wfRes) {
        setWorkflows(wfRes.workflows);
        setActivity(wfRes.activity);
        setApprovalTasks(wfRes.approvalTasks);
      }

      setActionFeedback({
        tone:
          payload.status === 'failed'
            ? 'error'
            : payload.duplicateSkipped ||
                payload.status === 'awaiting_approval' ||
                payload.status === 'queued'
              ? 'info'
              : payload.status === 'skipped'
                ? 'neutral'
                : 'success',
        message: payload.summary,
      });
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message: formatUserFriendlyError(
          err,
          'Network error while contacting backend execution engine.'
        ),
      });
    } finally {
      livePollActive = false;
      window.clearInterval(livePollTimer);
      runningWorkflowIdsRef.current.delete(workflow.id);
      setBusyWorkflowIds((prev) => {
        const copy = { ...prev };
        delete copy[workflow.id];
        return copy;
      });
    }
  };

  const handleRunDueTriggers = async () => {
    if (triggerScanningRef.current) return;
    triggerScanningRef.current = true;
    setTriggerScanning(true);
    setActionFeedback(null);
    try {
      const res = await fetch('/api/engine/triggers', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({ forceAllActive: true, drainQueue: true }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        remediation?: string;
        diagnostics?: BackendEngineDiagnostics;
        triggers?: {
          scannedCount?: number;
          enqueuedCount?: number;
          duplicateSkippedCount?: number;
        };
        worker?: {
          claimedCount?: number;
        };
      };
      if (data.diagnostics) {
        setEngineDiagnostics(data.diagnostics);
      }
      if (!res.ok) {
        setActionFeedback({
          tone: 'error',
          message:
            [data.error, data.remediation].filter(Boolean).join(' ') ||
            'Could not process triggers.',
        });
        return;
      }

      const [wfRes] = await Promise.all([
        listUserWorkflowsAndActivity(uid).catch(() => null),
        loadEngineState(),
        fetchNotificationsSnapshot(),
        fetchSchedulesSnapshot(),
      ]);
      if (wfRes) {
        setWorkflows(wfRes.workflows);
        setActivity(wfRes.activity);
        setApprovalTasks(wfRes.approvalTasks);
      }

      setActionFeedback({
        tone: 'success',
        message: `Scanned ${data.triggers?.scannedCount ?? 0} active workflow(s), enqueued ${data.triggers?.enqueuedCount ?? 0}, executed ${data.worker?.claimedCount ?? 0}.`,
      });
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message: formatUserFriendlyError(
          err,
          'Network error while scanning active triggers.'
        ),
      });
    } finally {
      triggerScanningRef.current = false;
      setTriggerScanning(false);
    }
  };

  const handleRetryExecution = async (
    executionId: string,
    options?: { resumeWorkflow?: boolean }
  ) => {
    if (retryingExecIdsRef.current.has(executionId)) return;
    retryingExecIdsRef.current.add(executionId);
    setRetryingExecIds((prev) => ({ ...prev, [executionId]: true }));
    setActionFeedback(null);
    try {
      const res = await fetch(
        `/api/engine/executions/${encodeURIComponent(executionId)}/retry`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({
            resumeWorkflow: Boolean(options?.resumeWorkflow),
          }),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
        execution?: WorkflowExecutionRecord;
      };
      if (!res.ok || !data.execution) {
        setActionFeedback({
          tone: data.code === 'WORKFLOW_PAUSED' ? 'info' : 'error',
          message: data.error || 'Could not retry execution.',
        });
        return;
      }

      const [wfRes] = await Promise.all([
        listUserWorkflowsAndActivity(uid).catch(() => null),
        loadEngineState(),
        fetchNotificationsSnapshot(),
        fetchSchedulesSnapshot(),
      ]);
      if (wfRes) {
        setWorkflows(wfRes.workflows);
        setActivity(wfRes.activity);
        setApprovalTasks(wfRes.approvalTasks);
      }
      setDetailExecution((prev) =>
        prev && prev.record.id === executionId && data.execution
          ? { record: data.execution, fallbackOnly: false }
          : prev
      );

      setActionFeedback({
        tone:
          data.execution.status === 'failed'
            ? 'error'
            : data.execution.status === 'queued'
              ? 'info'
              : 'success',
        message: data.execution.summary,
      });
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message: formatUserFriendlyError(
          err,
          'Network error while retrying execution.'
        ),
      });
    } finally {
      retryingExecIdsRef.current.delete(executionId);
      setRetryingExecIds((prev) => {
        const next = { ...prev };
        delete next[executionId];
        return next;
      });
    }
  };

  const handleSubmitDriveDecisions = async (
    executionId: string,
    decisions: DriveDecisionSubmissionItem[],
    approveAndResume: boolean
  ) => {
    if (busyDecisionExecIdsRef.current.has(executionId)) return;
    busyDecisionExecIdsRef.current.add(executionId);
    setBusyDecisionExecIds((prev) => ({ ...prev, [executionId]: true }));
    setActionFeedback(null);
    try {
      const res = await fetch(
        `/api/engine/executions/${encodeURIComponent(
          executionId
        )}/drive-decisions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({ decisions, approveAndResume }),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        execution?: WorkflowExecutionRecord;
      };
      if (!res.ok || !data.execution) {
        setActionFeedback({
          tone: 'error',
          message:
            data.error || 'Could not save Google Drive folder selections.',
        });
        return;
      }

      const [wfRes] = await Promise.all([
        listUserWorkflowsAndActivity(uid).catch(() => null),
        loadEngineState(),
      ]);
      if (wfRes) {
        setWorkflows(wfRes.workflows);
        setActivity(wfRes.activity);
        setApprovalTasks(wfRes.approvalTasks);
      }
      setDetailExecution((prev) =>
        prev && prev.record.id === executionId && data.execution
          ? { record: data.execution, fallbackOnly: false }
          : prev
      );

      setActionFeedback({
        tone:
          data.execution.status === 'failed'
            ? 'error'
            : data.execution.status === 'awaiting_approval'
              ? 'info'
              : 'success',
        message:
          data.execution.summary ||
          'Saved your Google Drive destination choices.',
      });
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message: formatUserFriendlyError(
          err,
          'Network error while saving Google Drive selections.'
        ),
      });
    } finally {
      busyDecisionExecIdsRef.current.delete(executionId);
      setBusyDecisionExecIds((prev) => {
        const next = { ...prev };
        delete next[executionId];
        return next;
      });
    }
  };

  const handleSubmitSheetsDecisions = async (
    executionId: string,
    decisions: SheetsDecisionSubmissionItem[],
    approveAndResume: boolean
  ) => {
    if (busyDecisionExecIdsRef.current.has(executionId)) return;
    busyDecisionExecIdsRef.current.add(executionId);
    setBusyDecisionExecIds((prev) => ({ ...prev, [executionId]: true }));
    setActionFeedback(null);
    try {
      const res = await fetch(
        `/api/engine/executions/${encodeURIComponent(
          executionId
        )}/sheets-decisions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({ decisions, approveAndResume }),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        execution?: WorkflowExecutionRecord;
      };
      if (!res.ok || !data.execution) {
        setActionFeedback({
          tone: 'error',
          message:
            data.error || 'Could not save Google Sheets cell selections.',
        });
        return;
      }

      const [wfRes] = await Promise.all([
        listUserWorkflowsAndActivity(uid).catch(() => null),
        loadEngineState(),
      ]);
      if (wfRes) {
        setWorkflows(wfRes.workflows);
        setActivity(wfRes.activity);
        setApprovalTasks(wfRes.approvalTasks);
      }
      setDetailExecution((prev) =>
        prev && prev.record.id === executionId && data.execution
          ? { record: data.execution, fallbackOnly: false }
          : prev
      );

      setActionFeedback({
        tone:
          data.execution.status === 'failed'
            ? 'error'
            : data.execution.status === 'awaiting_approval'
              ? 'info'
              : 'success',
        message:
          data.execution.summary ||
          'Saved your Google Sheets change selections.',
      });
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message: formatUserFriendlyError(
          err,
          'Network error while saving Google Sheets selections.'
        ),
      });
    } finally {
      busyDecisionExecIdsRef.current.delete(executionId);
      setBusyDecisionExecIds((prev) => {
        const next = { ...prev };
        delete next[executionId];
        return next;
      });
    }
  };

  const handleSubmitCalendarDecisions = async (
    executionId: string,
    decisions: CalendarDecisionSubmissionItem[],
    approveAndResume: boolean,
    extra?: CalendarDecisionExtraPayload
  ) => {
    if (busyDecisionExecIdsRef.current.has(executionId)) return;
    busyDecisionExecIdsRef.current.add(executionId);
    setBusyDecisionExecIds((prev) => ({ ...prev, [executionId]: true }));
    setActionFeedback(null);
    try {
      const res = await fetch(
        `/api/engine/executions/${encodeURIComponent(
          executionId
        )}/calendar-decisions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({
            ...(decisions.length > 0 ? { decisions } : {}),
            approveAndResume,
            ...(extra ?? {}),
          }),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        execution?: WorkflowExecutionRecord;
      };
      if (!res.ok || !data.execution) {
        setActionFeedback({
          tone: 'error',
          message:
            data.error || 'Could not save Google Calendar decisions.',
        });
        return;
      }

      const [wfRes] = await Promise.all([
        listUserWorkflowsAndActivity(uid).catch(() => null),
        loadEngineState(),
      ]);
      if (wfRes) {
        setWorkflows(wfRes.workflows);
        setActivity(wfRes.activity);
        setApprovalTasks(wfRes.approvalTasks);
      }
      setDetailExecution((prev) =>
        prev && prev.record.id === executionId && data.execution
          ? { record: data.execution, fallbackOnly: false }
          : prev
      );

      setActionFeedback({
        tone:
          data.execution.status === 'failed'
            ? 'error'
            : data.execution.status === 'awaiting_approval'
              ? 'info'
              : 'success',
        message:
          data.execution.summary ||
          'Saved your Google Calendar selections.',
      });
    } catch (err) {
      setActionFeedback({
        tone: 'error',
        message: formatUserFriendlyError(
          err,
          'Network error while saving Google Calendar decisions.'
        ),
      });
    } finally {
      busyDecisionExecIdsRef.current.delete(executionId);
      setBusyDecisionExecIds((prev) => {
        const next = { ...prev };
        delete next[executionId];
        return next;
      });
    }
  };

  const handleDecideApprovalTask = async (
    taskId: string,
    decision: 'approved' | 'rejected'
  ) => {
    const decidedTask = approvalTasks.find((t) => t.id === taskId);
    setBusyTaskIds((prev) => ({ ...prev, [taskId]: true }));
    setActionFeedback(null);
    const res = await decideApprovalTask(uid, taskId, decision);
    setBusyTaskIds((prev) => {
      const next = { ...prev };
      delete next[taskId];
      return next;
    });

    if (!res.ok) {
      if (res.permissionError) setRulesNotice(true);
      setActionFeedback({
        tone: 'error',
        message: res.error || 'Could not update approval task.',
      });
      return;
    }

    setApprovalTasks((prev) =>
      prev.map((t) =>
        t.id === taskId
          ? { ...t, status: decision, decidedAtMs: Date.now() }
          : t
      )
    );

    if (decision === 'approved' && decidedTask) {
      const waitingExec =
        (decidedTask.executionId
          ? engineExecutions.find(
              (e) =>
                e.id === decidedTask.executionId &&
                e.status === 'awaiting_approval' &&
                e.retryable
            )
          : undefined) ??
        engineExecutions.find(
          (e) =>
            e.workflowId === decidedTask.workflowId &&
            e.status === 'awaiting_approval' &&
            e.retryable
        );
      if (waitingExec) {
        setActionFeedback({
          tone: 'info',
          message: 'Approval recorded. Resuming waiting workflow execution...',
        });
        await handleRetryExecution(waitingExec.id);
        return;
      }
    }

    setActionFeedback({
      tone: decision === 'approved' ? 'success' : 'info',
      message:
        decision === 'approved'
          ? 'Approval task confirmed.'
          : 'Approval task declined — that action will not run.',
    });
  };

  const pendingApprovalTasks = React.useMemo(
    () => approvalTasks.filter((t) => t.status === 'pending'),
    [approvalTasks]
  );

  const handleSaveTimeEstimates = React.useCallback(
    async (
      overrides: PersistedTimeEstimateOverrides,
      opts?: { reset?: boolean }
    ) => {
      setSavingTimeEstimates(true);
      setTimeEstimatesNotice(null);
      const cleanOverrides = opts?.reset
        ? {}
        : sanitizeTimeEstimateOverrides(overrides);
      const nextMap = mergeTimeEstimateConfigs(cleanOverrides);
      setTimeEstimates(nextMap);

      try {
        if (opts?.reset) {
          window.localStorage.removeItem(`flowpilot_time_estimates_${uid}`);
        } else {
          window.localStorage.setItem(
            `flowpilot_time_estimates_${uid}`,
            JSON.stringify(cleanOverrides)
          );
        }
      } catch {
        // Ignore localStorage failures
      }

      try {
        const res = await fetch('/api/analytics', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({
            overrides: cleanOverrides,
            reset: Boolean(opts?.reset),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          savedRemote?: boolean;
          error?: string;
        };
        if (!res.ok) {
          setTimeEstimatesNotice(
            data.error ||
              'Saved on this browser (could not sync to cloud settings).'
          );
          return;
        }
        setTimeEstimatesNotice(
          opts?.reset
            ? 'Reset to default estimates.'
            : data.savedRemote
              ? 'Time estimates saved.'
              : 'Time estimates saved on this browser.'
        );
      } catch {
        setTimeEstimatesNotice('Time estimates saved on this browser.');
      } finally {
        setSavingTimeEstimates(false);
      }
    },
    [uid]
  );

  const combinedAnalyticsExecutions = React.useMemo(() => {
    const byId = new Map<string, AnalyticsExecutionRecord>();
    for (const exec of analyticsExecutions) {
      if (exec?.id) byId.set(exec.id, exec);
    }
    for (const exec of engineExecutions) {
      if (!exec?.id) continue;
      const existing = byId.get(exec.id);
      byId.set(exec.id, {
        ...(existing ?? {}),
        ...exec,
        automationType: existing?.automationType,
      });
    }
    return Array.from(byId.values());
  }, [analyticsExecutions, engineExecutions]);

  const analyticsSummary = React.useMemo(
    () =>
      computeDashboardAnalytics({
        workflows,
        executions: combinedAnalyticsExecutions,
        activity,
        approvalTasks,
        filters: analyticsFilters,
        timeEstimates,
        nowMs: hydrated ? undefined : (initialSession.iat ? initialSession.iat * 1000 : 1734500000000),
      }),
    [
      workflows,
      combinedAnalyticsExecutions,
      activity,
      approvalTasks,
      analyticsFilters,
      timeEstimates,
      hydrated,
      initialSession.iat,
    ]
  );

  const recentTimelineExecutions = React.useMemo(
    () => analyticsSummary.filteredExecutions.slice(0, 6),
    [analyticsSummary.filteredExecutions]
  );
  const homeWorkflows = React.useMemo(() => {
    const active = workflows.filter((w) => w.status === 'active');
    return (active.length > 0 ? active : workflows).slice(0, 4);
  }, [workflows]);

  const filteredWorkflows = React.useMemo(() => {
    if (workflowFilter === 'all') return workflows;
    return workflows.filter((w) => w.status === workflowFilter);
  }, [workflows, workflowFilter]);

  const workflowStatusesMap = React.useMemo(() => {
    const map: Record<string, 'active' | 'paused' | 'draft'> = {};
    for (const wf of workflows) {
      map[wf.id] = wf.status;
    }
    return map;
  }, [workflows]);

  const togglingWorkflowIdsMap = React.useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const [id, state] of Object.entries(busyWorkflowIds)) {
      if (state === 'toggling') map[id] = true;
    }
    return map;
  }, [busyWorkflowIds]);

  return (
    <div className="min-h-dvh bg-canvas text-ink flex flex-col md:flex-row">
      {/* Desktop Sidebar Rail */}
      <aside className="hidden md:flex md:w-60 lg:w-64 md:flex-col md:fixed md:inset-y-0 md:left-0 bg-surface border-r border-border z-30">
        <div className="flex h-14 items-center px-5 border-b border-border">
          <FlowPilotLogo variant="nav" />
        </div>

        <nav className="flex-1 px-3 py-5 space-y-1" aria-label="Primary">
          {NAV_ITEMS.map(({ id, label, Icon }) => {
            const selected = activeTab === id;
            return (
              <motion.button
                key={id}
                type="button"
                onClick={() => handleSelectTab(id)}
                aria-current={selected ? 'page' : undefined}
                whileTap={{ scale: 0.97 }}
                transition={SNAPPY_SPRING}
                className={cn(
                  'relative flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold whitespace-nowrap transition-colors touch-manipulation cursor-pointer',
                  selected
                    ? 'text-accent'
                    : 'text-ink-secondary hover:bg-surface-subtle hover:text-ink'
                )}
              >
                {selected && (
                  <motion.span
                    layoutId="desktop-nav-active"
                    transition={CRISP_SPRING}
                    aria-hidden="true"
                    className="absolute inset-0 rounded-lg bg-surface-accent"
                  />
                )}
                <Icon
                  className="relative z-10 h-[18px] w-[18px] shrink-0"
                  aria-hidden="true"
                />
                <span className="relative z-10">{label}</span>
              </motion.button>
            );
          })}

          <div className="pt-4 mt-4 border-t border-border space-y-1">
            <Link
              href="/assistant"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink active:scale-[0.98] whitespace-nowrap transition-[background-color,color,transform] duration-150 touch-manipulation"
            >
              <MessageSquare className="h-[18px] w-[18px] shrink-0 text-accent" aria-hidden="true" />
              <span>AI Assistant</span>
            </Link>
            <Link
              href="/create"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink active:scale-[0.98] whitespace-nowrap transition-[background-color,color,transform] duration-150 touch-manipulation"
            >
              <Sparkles className="h-[18px] w-[18px] shrink-0 text-accent" aria-hidden="true" />
              <span>Create with AI</span>
            </Link>
            <Link
              href="/library"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink active:scale-[0.98] whitespace-nowrap transition-[background-color,color,transform] duration-150 touch-manipulation"
            >
              <BookOpen className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Library</span>
            </Link>
            <Link
              href="/connections"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink active:scale-[0.98] whitespace-nowrap transition-[background-color,color,transform] duration-150 touch-manipulation"
            >
              <Link2 className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Connections</span>
            </Link>
            <Link
              href="/sheets"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink active:scale-[0.98] whitespace-nowrap transition-[background-color,color,transform] duration-150 touch-manipulation"
            >
              <FileSpreadsheet className="h-[18px] w-[18px] shrink-0 text-sage" aria-hidden="true" />
              <span>Sheets Studio</span>
            </Link>
            <Link
              href="/foundation"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink active:scale-[0.98] whitespace-nowrap transition-[background-color,color,transform] duration-150 touch-manipulation"
            >
              <Layers className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Design System</span>
            </Link>
          </div>
        </nav>

        <div className="border-t border-border p-4 space-y-3">
          <div className="min-w-0">
            <p className="truncate text-[13px] font-semibold text-ink">
              {displayName}
            </p>
            <p className="truncate text-[12px] text-ink-muted">{email}</p>
          </div>
          <LogoutButton fullWidth size="sm" />
        </div>
      </aside>

      {/* Mobile Sticky Top Header (48px) */}
      <header className="sticky top-0 z-30 flex h-12 items-center justify-between gap-4 border-b border-border bg-canvas/95 backdrop-blur-md px-4 md:hidden">
        <FlowPilotLogo variant="nav" />
        <div className="flex items-center gap-1">
          <Link
            href="/assistant"
            className="inline-flex min-h-[44px] items-center gap-1.5 px-2 rounded-lg text-[13px] font-semibold text-ink-secondary hover:text-ink active:scale-[0.96] transition-[color,transform] duration-150 touch-manipulation whitespace-nowrap"
          >
            <MessageSquare className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            <span>Assistant</span>
          </Link>
          <Link
            href="/sheets"
            aria-label="Sheets Studio"
            className="inline-flex min-h-[44px] items-center gap-1.5 px-2 rounded-lg text-[13px] font-semibold text-ink-secondary hover:text-ink active:scale-[0.96] transition-[color,transform] duration-150 touch-manipulation whitespace-nowrap"
          >
            <FileSpreadsheet className="h-4 w-4 text-sage" aria-hidden="true" />
            <span className="hidden sm:inline">Sheets</span>
          </Link>
          <Link
            href="/connections"
            aria-label="Connections"
            className="inline-flex min-h-[44px] items-center gap-1.5 px-2 -mr-2 rounded-lg text-[13px] font-semibold text-ink-secondary hover:text-ink active:scale-[0.96] transition-[color,transform] duration-150 touch-manipulation whitespace-nowrap"
          >
            <Link2 className="h-4 w-4 text-accent" aria-hidden="true" />
            <span className="hidden sm:inline">Connections</span>
          </Link>
        </div>
      </header>

        {/* Main Content */}
        <div className="flex-1 flex flex-col md:pl-60 lg:pl-64 min-w-0">
          <header className="hidden md:flex sticky top-0 z-20 h-14 items-center justify-between gap-8 border-b border-border bg-canvas/95 backdrop-blur-md px-6 lg:px-10">
            <div className="min-w-0 flex items-center gap-3">
              <h1 className="text-[15px] font-semibold text-ink truncate">
                {TAB_TITLES[activeTab]}
              </h1>
              <span className="text-border-strong" aria-hidden="true">
                /
              </span>
              <p className="text-[13px] text-ink-muted truncate">{email}</p>
            </div>
            <div className="flex items-center gap-2.5">
              <Button
                variant="primary"
                size="sm"
                leftIcon={<Plus className="h-4 w-4" />}
                onClick={() => openCreateStudio('')}
              >
                Create automation
              </Button>
            </div>
          </header>

          <main className="flex-1 w-full max-w-5xl mx-auto px-4 sm:px-6 lg:px-10 pt-5 pb-24 md:py-8 space-y-6">
            {!isEmailVerified && (
              <AuthAlert
                tone="info"
                title="Verify your email address"
                message={`Confirm ${email} to unlock email-triggered automations and recovery notifications.`}
                action={
                  <Link
                    href="/verify-email"
                    className="inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-80"
                  >
                    <MailCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Verify Email Now</span>
                  </Link>
                }
              />
            )}

            {(firestorePermissionWarning || rulesNotice) && (
              <AuthAlert
                tone="info"
                title="Publish updated Firestore rules"
                message="Publish the latest firestore.rules in your Firebase Console (flowpilot-7f0de) so workflows and execution activity persist across sessions."
              />
            )}

            {actionFeedback && (
              <AuthAlert
                tone={actionFeedback.tone}
                message={actionFeedback.message}
              />
            )}

            {notifications.some((n) => !n.read) && (
              <div className="space-y-2">
                {notifications
                  .filter((n) => !n.read)
                  .slice(0, 3)
                  .map((ntf) => (
                    <AuthAlert
                      key={ntf.id}
                      tone={
                        ntf.kind === 'sheets_structure_changed' ||
                        ntf.kind === 'workflow_failed'
                          ? 'error'
                          : ntf.kind === 'workflow_paused' ||
                              ntf.kind === 'calendar_approval_needed'
                            ? 'info'
                            : 'success'
                      }
                      title={ntf.title}
                      message={
                        ntf.destinationSummary
                          ? `${ntf.message} (${ntf.destinationSummary})`
                          : ntf.message
                      }
                      action={
                        <div className="flex flex-wrap items-center gap-3">
                          {ntf.executionId && (
                            <button
                              type="button"
                              onClick={() => {
                                const found = engineExecutions.find(
                                  (e) => e.id === ntf.executionId
                                );
                                const isFailureNtf =
                                  ntf.kind === 'sheets_structure_changed' ||
                                  ntf.kind === 'workflow_failed' ||
                                  ntf.kind === 'workflow_paused';
                                setDetailExecution({
                                  record:
                                    found ??
                                    ({
                                      id: ntf.executionId!,
                                      uid,
                                      workflowId: ntf.workflowId,
                                      workflowName: ntf.workflowName,
                                      queueItemId: '',
                                      triggerType: 'scheduled_interval',
                                      triggerSource: 'scheduled_trigger',
                                      triggerFingerprint: '',
                                      services: ['sheets'],
                                      status: isFailureNtf ? 'failed' : 'succeeded',
                                      attemptCount: 1,
                                      maxAttempts: 3,
                                      retryable: isFailureNtf,
                                      workflowPausedOnFailure:
                                        ntf.kind === 'workflow_paused',
                                      summary: ntf.message,
                                      tasksProcessed: 0,
                                      stepsTotal: 1,
                                      stepsSucceeded: isFailureNtf ? 0 : 1,
                                      stepsSkipped: 0,
                                      branchDecisions: [],
                                      queuedAtMs: ntf.createdAtMs,
                                      updatedAtMs: ntf.createdAtMs,
                                    } as WorkflowExecutionRecord),
                                });
                                void handleDismissNotification(ntf.id);
                              }}
                              className="inline-flex items-center gap-1 font-semibold underline underline-offset-4 hover:opacity-80 cursor-pointer"
                            >
                              <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>
                                {ntf.kind === 'sheets_structure_changed'
                                  ? 'Review structure'
                                  : ntf.kind === 'workflow_failed' ||
                                      ntf.kind === 'workflow_paused'
                                    ? 'Inspect failure'
                                    : 'View report'}
                              </span>
                            </button>
                          )}
                          {(ntf.kind === 'workflow_failed' ||
                            ntf.kind === 'workflow_paused') &&
                            ntf.executionId && (
                              <button
                                type="button"
                                disabled={Boolean(
                                  retryingExecIds[ntf.executionId]
                                )}
                                onClick={() => {
                                  const wfPaused =
                                    ntf.kind === 'workflow_paused' ||
                                    workflowStatusesMap[ntf.workflowId] ===
                                      'paused';
                                  void handleRetryExecution(ntf.executionId!, {
                                    resumeWorkflow: wfPaused,
                                  });
                                  void handleDismissNotification(ntf.id);
                                }}
                                className="inline-flex items-center gap-1 font-semibold underline underline-offset-4 hover:opacity-80 cursor-pointer disabled:opacity-50"
                              >
                                <RotateCcw
                                  className="h-3.5 w-3.5"
                                  aria-hidden="true"
                                />
                                <span>
                                  {ntf.kind === 'workflow_paused' ||
                                  workflowStatusesMap[ntf.workflowId] === 'paused'
                                    ? 'Resume & retry'
                                    : 'Retry'}
                                </span>
                              </button>
                            )}
                          {(ntf.kind === 'workflow_failed' ||
                            ntf.kind === 'workflow_paused') &&
                            /(authori[sz]ation|oauth|permission|reconnect|expired|revoked|scope)/i.test(
                              `${ntf.title} ${ntf.message}`
                            ) && (
                              <Link
                                href="/connections"
                                className="inline-flex items-center gap-1 font-semibold underline underline-offset-4 hover:opacity-80"
                              >
                                <Link2
                                  className="h-3.5 w-3.5"
                                  aria-hidden="true"
                                />
                                <span>Reconnect</span>
                              </Link>
                            )}
                          <button
                            type="button"
                            onClick={() => void handleDismissNotification(ntf.id)}
                            className="text-[12px] font-medium opacity-80 hover:opacity-100 cursor-pointer"
                          >
                            Dismiss
                          </button>
                        </div>
                      }
                    />
                  ))}
              </div>
            )}

            {dataError && (
              <AuthAlert
                tone="error"
                title="Unable to load dashboard data"
                message={dataError}
                action={
                  <button
                    type="button"
                    onClick={handleRetryLoad}
                    className="inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-80"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Retry</span>
                  </button>
                }
              />
            )}

            <ErrorBoundary
              key={activeTab}
              title={`Could not display the ${TAB_TITLES[activeTab]} view`}
              description="Your workflows, history, and Google connections are unaffected. Try reloading this section or switch tabs."
              onReset={() => void handleRetryLoad()}
            >
            <AnimatePresence mode="wait" initial={false}>
            {activeTab === 'home' && (
              <motion.div
                key="home"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
                className="space-y-7"
              >
                {/* 1. Greeting section */}
                <section className="space-y-1">
                  <p className="text-[12px] font-medium text-ink-muted truncate">
                    {email}
                    {primaryGoal ? ` · ${primaryGoal}` : ''}
                  </p>
                  <h2 className="text-[26px] sm:text-[30px] font-bold tracking-[-0.025em] leading-[1.15] text-ink">
                    Welcome back, {displayName}.
                  </h2>
                </section>

                {/* 2. Main action */}
                <section aria-label="Create new automation">
                  <Surface tone="paper" padding="md">
                    <form
                      onSubmit={handlePromptSubmit}
                      className="flex flex-col sm:flex-row sm:items-center gap-2.5"
                    >
                      <div className="relative flex-1 min-w-0">
                        <Sparkles
                          className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-accent"
                          aria-hidden="true"
                        />
                        <input
                          type="text"
                          value={promptInput}
                          onChange={(e) => setPromptInput(e.target.value)}
                          placeholder="What would you like to automate?"
                          aria-label="What would you like to automate?"
                          className="w-full min-h-[48px] rounded-xl border border-border-strong bg-canvas pl-10 pr-3.5 text-[15px] text-ink placeholder:text-ink-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent transition-colors"
                        />
                      </div>
                      <Button
                        type="submit"
                        variant="primary"
                        size="lg"
                        rightIcon={<ArrowRight className="h-4 w-4" />}
                        className="sm:w-auto w-full"
                      >
                        Automate
                      </Button>
                    </form>
                  </Surface>
                </section>

                {/* 3. Actual Automation Analytics */}
                <AutomationAnalyticsSection
                  analytics={analyticsSummary}
                  filters={analyticsFilters}
                  onChangeFilters={setAnalyticsFilters}
                  timeEstimates={timeEstimates}
                  savingEstimates={savingTimeEstimates}
                  estimatesNotice={timeEstimatesNotice}
                  onSaveTimeEstimates={handleSaveTimeEstimates}
                  onJumpToFailedExecutions={() => {
                    setActivityStatusFilter(
                      analyticsSummary.failedExecutions > 0 ? 'failed' : 'all'
                    );
                    handleSelectTab('activity');
                  }}
                  onJumpToApprovals={() => {
                    if (pendingApprovalTasks.length > 0) {
                      const el = document.getElementById(
                        'home-approval-tasks-heading'
                      );
                      if (el) {
                        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        return;
                      }
                    }
                    setActivityStatusFilter('awaiting_approval');
                    handleSelectTab('activity');
                  }}
                  loading={dataLoading || engineLoading}
                />

                {/* 4. Weekly Execution Summary */}
                <WeeklyExecutionSummary
                  weeklySummary={analyticsSummary.weeklySummary}
                  weeklyTotals={analyticsSummary.weeklyTotals}
                />

                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                  {/* Left / Primary column on desktop */}
                  <div className="lg:col-span-7 space-y-6">
                    {pendingApprovalTasks.length > 0 && (
                      <section
                        aria-labelledby="home-approval-tasks-heading"
                        className="space-y-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <ClipboardCheck
                              className="h-4 w-4 text-accent shrink-0"
                              aria-hidden="true"
                            />
                            <h3
                              id="home-approval-tasks-heading"
                              className="text-[14px] font-semibold text-ink"
                            >
                              Waiting for your approval
                            </h3>
                          </div>
                          <span className="font-mono text-[12px] font-semibold tabular-nums text-accent">
                            {pendingApprovalTasks.length} pending
                          </span>
                        </div>

                        <Surface
                          tone="accent"
                          padding="none"
                          className="divide-y divide-border overflow-hidden"
                        >
                          {pendingApprovalTasks.slice(0, 3).map((task) => {
                            const taskBusy = Boolean(busyTaskIds[task.id]);
                            const waitingExec = engineExecutions.find(
                              (e) =>
                                e.workflowId === task.workflowId &&
                                e.status === 'awaiting_approval' &&
                                ((Array.isArray(e.drivePreview) &&
                                  e.drivePreview.length > 0) ||
                                  Boolean(e.sheetsPreview))
                            );
                            const driveUncertainCount =
                              waitingExec?.drivePreview?.filter(
                                (op) => op.actionKind === 'needs_clarification'
                              ).length ?? 0;
                            const driveActionableCount =
                              waitingExec?.drivePreview?.filter(
                                (op) =>
                                  op.actionKind === 'move' ||
                                  op.actionKind === 'rename' ||
                                  op.actionKind === 'move_and_rename'
                              ).length ?? 0;
                            const needsFolderChoiceFirst =
                              driveUncertainCount > 0 &&
                              driveActionableCount === 0;
                            return (
                              <div key={task.id} className="p-4 space-y-2.5">
                                <div className="flex items-start justify-between gap-2">
                                  <div className="flex items-start gap-2.5 min-w-0">
                                    <GoogleServiceIcon
                                      serviceId={task.serviceId}
                                      size="sm"
                                    />
                                    <div className="min-w-0 space-y-0.5">
                                      <p className="text-[14px] font-semibold text-ink">
                                        {task.workflowName}: {task.actionLabel}
                                      </p>
                                      <p className="text-[13px] text-ink-secondary leading-snug">
                                        {task.summary}
                                      </p>
                                      <p className="text-[12px] text-ink-muted">
                                        Target: {task.targetResource}
                                      </p>
                                    </div>
                                  </div>
                                </div>
                                {waitingExec?.drivePreview &&
                                  waitingExec.drivePreview.length > 0 && (
                                  <DrivePlannedOperationsList
                                    operations={waitingExec.drivePreview}
                                    classifications={
                                      waitingExec.driveClassifications ??
                                      waitingExec.driveReport?.classifications
                                    }
                                    executionId={waitingExec.id}
                                    canResolveClarifications
                                    busyClarification={Boolean(
                                      busyDecisionExecIds[waitingExec.id]
                                    )}
                                    onSubmitDriveDecisions={
                                      handleSubmitDriveDecisions
                                    }
                                  />
                                )}
                                {waitingExec?.sheetsPreview && (
                                  <SheetsExecutionPreviewSection
                                    executionId={waitingExec.id}
                                    sheetsPreview={waitingExec.sheetsPreview}
                                    sheetsSummaryReport={
                                      waitingExec.sheetsSummaryReport
                                    }
                                    sheetsComparison={
                                      waitingExec.sheetsComparison
                                    }
                                    canApprove
                                    busy={Boolean(
                                      busyDecisionExecIds[waitingExec.id]
                                    )}
                                    onSubmitSheetsDecisions={
                                      handleSubmitSheetsDecisions
                                    }
                                  />
                                )}
                                {waitingExec?.calendarPreview && (
                                  <CalendarExecutionPreviewSection
                                    executionId={waitingExec.id}
                                    calendarPreview={waitingExec.calendarPreview}
                                    calendarReport={waitingExec.calendarReport}
                                    calendarUserDecisions={
                                      waitingExec.calendarUserDecisions
                                    }
                                    canApprove
                                    busy={Boolean(
                                      busyDecisionExecIds[waitingExec.id]
                                    )}
                                    onSubmitCalendarDecisions={
                                      handleSubmitCalendarDecisions
                                    }
                                  />
                                )}
                                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                                  <div className="flex flex-wrap items-center gap-3">
                                    <Link
                                      href={`/workflows/${task.workflowId}/review`}
                                      className="text-[12px] font-semibold text-accent hover:underline"
                                    >
                                      Review workflow
                                    </Link>
                                    {needsFolderChoiceFirst && (
                                      <span className="text-[12px] text-accent font-medium">
                                        Choose a folder (or leave in place) above to continue
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-2">
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      disabled={taskBusy}
                                      leftIcon={<XCircle className="h-3.5 w-3.5" />}
                                      onClick={() =>
                                        handleDecideApprovalTask(
                                          task.id,
                                          'rejected'
                                        )
                                      }
                                    >
                                      Decline
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="primary"
                                      size="sm"
                                      loading={taskBusy}
                                      disabled={needsFolderChoiceFirst}
                                      leftIcon={<Check className="h-3.5 w-3.5" />}
                                      onClick={() =>
                                        handleDecideApprovalTask(
                                          task.id,
                                          'approved'
                                        )
                                      }
                                    >
                                      {driveUncertainCount > 0 &&
                                      driveActionableCount > 0
                                        ? 'Approve ready moves'
                                        : 'Approve'}
                                    </Button>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </Surface>
                      </section>
                    )}

                    {/* 5. Recent activity timeline */}
                    <section
                      aria-labelledby="recent-activity-heading"
                      className="space-y-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="space-y-0.5">
                          <h3
                            id="recent-activity-heading"
                            className="text-[14px] font-semibold text-ink"
                          >
                            Recent activity timeline
                          </h3>
                          {(analyticsFilters.datePreset !== 'all' ||
                            analyticsFilters.service !== 'all') && (
                            <p className="text-[12px] text-ink-muted">
                              Showing executions matching your analytics filters
                            </p>
                          )}
                        </div>
                        {combinedAnalyticsExecutions.length + activity.length >
                          0 && (
                          <button
                            type="button"
                            onClick={() => handleSelectTab('activity')}
                            className="inline-flex min-h-[44px] items-center px-2 -mr-2 rounded-lg text-[13px] font-semibold text-accent hover:underline active:scale-[0.96] transition-[transform] duration-150 touch-manipulation cursor-pointer whitespace-nowrap shrink-0"
                          >
                            View all
                          </button>
                        )}
                      </div>

                      {dataLoading ? (
                        <ListRowSkeleton rows={3} />
                      ) : recentTimelineExecutions.length === 0 ? (
                        analyticsFilters.datePreset !== 'all' ||
                        analyticsFilters.service !== 'all' ? (
                          <EmptyState
                            icon={<History className="h-5 w-5" />}
                            title="No matching executions for these filters"
                            description="Try widening the date range or switching back to all Google services."
                            action={
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                  setAnalyticsFilters({
                                    datePreset: 'all',
                                    fromDate: '',
                                    toDate: '',
                                    service: 'all',
                                  })
                                }
                              >
                                Clear filters
                              </Button>
                            }
                          />
                        ) : (
                          <EmptyState
                            icon={<History className="h-5 w-5" />}
                            title="No automation activity yet"
                            description="Step-by-step execution updates appear here in plain language after you run an automation."
                          />
                        )
                      ) : (
                        <Surface
                          tone="paper"
                          padding="none"
                          className="divide-y divide-border overflow-hidden"
                        >
                          {recentTimelineExecutions.map((exec, idx) => {
                            const effectiveStatus =
                              resolveEffectiveExecutionStatus(exec);
                            const durationLabel = formatExecutionDuration(
                              exec.startedAtMs ?? exec.queuedAtMs,
                              exec.completedAtMs,
                              exec.durationMs
                            );
                            const statusDisplay =
                              effectiveStatus === 'succeeded'
                                ? {
                                    label: 'Successful',
                                    toneClass: 'text-sage',
                                  }
                                : effectiveStatus === 'awaiting_approval'
                                  ? {
                                      label: 'Waiting for approval',
                                      toneClass: 'text-accent',
                                    }
                                  : effectiveStatus === 'running' ||
                                      effectiveStatus === 'queued'
                                    ? {
                                        label: 'Running',
                                        toneClass: 'text-accent',
                                      }
                                    : effectiveStatus === 'skipped'
                                      ? {
                                          label: 'Skipped',
                                          toneClass: 'text-ink-muted',
                                        }
                                      : {
                                          label: 'Failed',
                                          toneClass: 'text-danger',
                                        };
                            const timelineSteps = (
                              exec.timeline && exec.timeline.length > 0
                                ? exec.timeline
                                : buildReadableExecutionTimeline({
                                    ...exec,
                                    status: effectiveStatus,
                                  })
                            ).slice(0, 3);
                            const execTimestamp =
                              exec.startedAtMs ??
                              exec.queuedAtMs ??
                              exec.completedAtMs ??
                              exec.updatedAtMs;
                            const isPersistedEngineRecord =
                              engineExecutions.some((e) => e.id === exec.id) ||
                              analyticsExecutions.some((e) => e.id === exec.id);
                            const safeTasks =
                              typeof exec.tasksProcessed === 'number' &&
                              exec.tasksProcessed > 0
                                ? exec.tasksProcessed
                                : 0;

                            const openEntryDetails = () =>
                              setDetailExecution({
                                record: exec,
                                fallbackOnly: !isPersistedEngineRecord,
                              });

                            return (
                              <motion.div
                                key={exec.id}
                                initial={{ opacity: 0, y: 5 }}
                                animate={{ opacity: 1, y: 0 }}
                                transition={{
                                  ...CRISP_SPRING,
                                  delay: Math.min(idx * 0.025, 0.12),
                                }}
                                className="px-4 py-4 space-y-2.5 hover:bg-surface-subtle/35 transition-colors"
                              >
                                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                                  <div className="min-w-0 space-y-1">
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
                                      <button
                                        type="button"
                                        onClick={openEntryDetails}
                                        className="text-left font-semibold text-ink-secondary hover:text-accent transition-colors cursor-pointer"
                                      >
                                        {exec.workflowName}
                                      </button>
                                      <span
                                        className="text-ink-muted"
                                        aria-hidden="true"
                                      >
                                        ·
                                      </span>
                                      <span
                                        className={cn(
                                          'font-semibold',
                                          statusDisplay.toneClass
                                        )}
                                      >
                                        {statusDisplay.label}
                                      </span>
                                      <span
                                        className="text-ink-muted"
                                        aria-hidden="true"
                                      >
                                        ·
                                      </span>
                                      <span className="font-mono tabular-nums text-ink-muted">
                                        {formatExecutionDateTime(execTimestamp, {
                                          timeZone: hydrated ? undefined : 'UTC',
                                        })}
                                      </span>
                                    </div>
                                    <p className="text-[14px] font-medium text-ink leading-snug">
                                      {exec.shortSummary ||
                                        formatCleanActivitySummary({
                                          ...exec,
                                          status: effectiveStatus,
                                        })}
                                    </p>
                                  </div>

                                  <div className="flex items-center gap-2 shrink-0">
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      onClick={openEntryDetails}
                                    >
                                      Inspect
                                    </Button>
                                    {effectiveStatus === 'failed' &&
                                      isPersistedEngineRecord && (
                                        <Button
                                          variant="outline"
                                          size="sm"
                                          loading={Boolean(
                                            retryingExecIds[exec.id]
                                          )}
                                          onClick={() =>
                                            handleRetryExecution(exec.id)
                                          }
                                        >
                                          Retry
                                        </Button>
                                      )}
                                  </div>
                                </div>

                                {timelineSteps.length > 0 && (
                                  <ol className="space-y-1 pl-0.5">
                                    {timelineSteps.map((step) => (
                                      <li
                                        key={step.id}
                                        className="flex items-start gap-2 text-[12px] text-ink-secondary leading-snug"
                                      >
                                        {step.status === 'failed' ? (
                                          <XCircle
                                            className="h-3.5 w-3.5 text-danger shrink-0 mt-0.5"
                                            aria-hidden="true"
                                          />
                                        ) : step.status ===
                                          'awaiting_approval' ? (
                                          <ClipboardCheck
                                            className="h-3.5 w-3.5 text-accent shrink-0 mt-0.5"
                                            aria-hidden="true"
                                          />
                                        ) : step.status === 'running' ? (
                                          <RefreshCw
                                            className="h-3.5 w-3.5 text-accent shrink-0 mt-0.5"
                                            aria-hidden="true"
                                          />
                                        ) : (
                                          <CheckCircle2
                                            className="h-3.5 w-3.5 text-sage shrink-0 mt-0.5"
                                            aria-hidden="true"
                                          />
                                        )}
                                        <span className="min-w-0">
                                          {step.title}
                                        </span>
                                      </li>
                                    ))}
                                  </ol>
                                )}

                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-muted font-mono tabular-nums">
                                  <span className="font-sans">
                                    {formatServiceNames(exec.services)}
                                  </span>
                                  <span aria-hidden="true">·</span>
                                  <span>
                                    {safeTasks}{' '}
                                    {safeTasks === 1 ? 'task' : 'tasks'}
                                  </span>
                                  {durationLabel && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span>{durationLabel}</span>
                                    </>
                                  )}
                                  <span aria-hidden="true">·</span>
                                  <span>
                                    {formatRelativeTime(execTimestamp, hydrated)}
                                  </span>
                                </div>
                              </motion.div>
                            );
                          })}
                        </Surface>
                      )}
                    </section>

                    {/* 6. Active workflows */}
                    <section
                      aria-labelledby="active-workflows-heading"
                      className="space-y-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h3
                          id="active-workflows-heading"
                          className="text-[14px] font-semibold text-ink"
                        >
                          Active workflows
                        </h3>
                        {workflows.length > 0 && (
                          <button
                            type="button"
                            onClick={() => handleSelectTab('automations')}
                            className="inline-flex min-h-[44px] items-center px-2 -mr-2 rounded-lg text-[13px] font-semibold text-accent hover:underline active:scale-[0.96] transition-[transform] duration-150 touch-manipulation cursor-pointer"
                          >
                            Manage all
                          </button>
                        )}
                      </div>

                      {dataLoading ? (
                        <ListRowSkeleton rows={2} />
                      ) : homeWorkflows.length === 0 ? (
                        <EmptyState
                          icon={<WorkflowIcon className="h-5 w-5" />}
                          title="No active workflows"
                          description="Create your first automation above to start connecting Gmail, Drive, Sheets, or Calendar."
                          action={
                            <Button
                              variant="outline"
                              size="md"
                              leftIcon={<Plus className="h-4 w-4" />}
                              onClick={() => openCreateStudio('')}
                            >
                              Create automation
                            </Button>
                          }
                        />
                      ) : (
                        <Surface
                          tone="paper"
                          padding="none"
                          className="divide-y divide-border overflow-hidden"
                        >
                          {homeWorkflows.map((wf) => {
                            const busy = busyWorkflowIds[wf.id];
                            const hasPendingTask = pendingApprovalTasks.some(
                              (t) => t.workflowId === wf.id
                            );
                            const summaryLower = (
                              wf.lastExecutionSummary || ''
                            ).toLowerCase();
                            const runBadge = !wf.lastExecutionStatus && !wf.lastExecutionSummary
                              ? null
                              : wf.lastExecutionStatus === 'failed'
                                ? { label: 'Failed', toneClass: 'text-danger' }
                                : hasPendingTask ||
                                    summaryLower.startsWith('needs approval')
                                  ? {
                                      label: 'Needs approval',
                                      toneClass: 'text-accent',
                                    }
                                  : summaryLower.startsWith('no new') ||
                                      summaryLower.startsWith('all caught up') ||
                                      summaryLower.startsWith('checked ') ||
                                      summaryLower.startsWith('skipped')
                                    ? {
                                        label: 'Up to date',
                                        toneClass: 'text-ink-muted',
                                      }
                                    : {
                                        label: 'Succeeded',
                                        toneClass: 'text-sage',
                                      };
                            return (
                              <div
                                key={wf.id}
                                className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5"
                              >
                                <div className="min-w-0 space-y-1">
                                  <p className="text-[15px] font-semibold text-ink truncate">
                                    {wf.name}
                                  </p>
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-muted">
                                    <span>{formatServiceNames(wf.services)}</span>
                                    <span aria-hidden="true">·</span>
                                    <span
                                      className={cn(
                                        'font-semibold',
                                        wf.status === 'active'
                                          ? 'text-sage'
                                          : wf.status === 'draft'
                                            ? 'text-accent'
                                            : 'text-ink-muted'
                                      )}
                                    >
                                      {wf.status === 'active'
                                        ? 'Active'
                                        : wf.status === 'draft'
                                          ? 'Draft'
                                          : 'Paused'}
                                    </span>
                                    <span aria-hidden="true">·</span>
                                    <span className="font-mono tabular-nums">
                                      {wf.lastExecutionAtMs
                                        ? `Last run ${formatRelativeTime(
                                            wf.lastExecutionAtMs,
                                            hydrated
                                          )}`
                                        : 'Never run'}
                                    </span>
                                    {runBadge && (
                                      <>
                                        <span aria-hidden="true">·</span>
                                        <span
                                          className={cn(
                                            'font-semibold',
                                            runBadge.toneClass
                                          )}
                                        >
                                          {runBadge.label}
                                        </span>
                                      </>
                                    )}
                                  </div>
                                  {(() => {
                                    const sched = scheduleByWorkflowId.get(wf.id);
                                    if (
                                      wf.status === 'active' &&
                                      sched &&
                                      sched.status === 'active' &&
                                      sched.config.mode !== 'event_driven' &&
                                      sched.nextRunAtMs
                                    ) {
                                      return (
                                        <p className="text-[12px] font-mono tabular-nums text-sage">
                                          Next run:{' '}
                                          {formatScheduledDateTime(
                                            sched.nextRunAtMs,
                                            sched.config.timezone
                                          )}
                                        </p>
                                      );
                                    }
                                    return null;
                                  })()}
                                  {wf.lastExecutionSummary && (
                                    <p className="text-[12px] text-ink-secondary truncate">
                                      {wf.lastExecutionSummary}
                                    </p>
                                  )}
                                </div>

                                <div className="flex items-center gap-2 shrink-0">
                                  {wf.status === 'active' && (
                                    <Button
                                      variant="outline"
                                      size="sm"
                                      loading={busy === 'running'}
                                      disabled={Boolean(busy)}
                                      leftIcon={<Play className="h-3.5 w-3.5" />}
                                      onClick={() => handleRunWorkflowNow(wf)}
                                    >
                                      Run
                                    </Button>
                                  )}
                                  {wf.status === 'draft' ? (
                                    <Link
                                      href={`/workflows/${wf.id}/review`}
                                      className="inline-flex min-h-[44px] sm:min-h-[38px] items-center justify-center rounded-lg bg-accent px-3.5 text-[13px] font-semibold text-white hover:bg-accent-hover active:scale-[0.97] transition-[background-color,transform] duration-150 whitespace-nowrap touch-manipulation"
                                    >
                                      Review &amp; approve
                                    </Link>
                                  ) : (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      loading={busy === 'toggling'}
                                      disabled={Boolean(busy)}
                                      onClick={() => handleToggleWorkflowStatus(wf)}
                                    >
                                      {wf.status === 'active'
                                        ? 'Pause'
                                        : 'Resume'}
                                    </Button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </Surface>
                      )}
                    </section>
                  </div>

                  {/* Right / Secondary column on desktop */}
                  <div className="lg:col-span-5 space-y-6">
                    {/* 4. Connected services */}
                    <section
                      aria-labelledby="connected-services-heading"
                      className="space-y-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h3
                          id="connected-services-heading"
                          className="text-[14px] font-semibold text-ink"
                        >
                          Connected services
                        </h3>
                        <Link
                          href="/connections"
                          className="inline-flex min-h-[44px] items-center px-2 -mr-2 rounded-lg text-[13px] font-semibold text-accent hover:underline active:scale-[0.96] transition-[transform] duration-150 touch-manipulation"
                        >
                          Manage
                        </Link>
                      </div>

                      {connectionsError && (
                        <AuthAlert tone="error" message={connectionsError} />
                      )}

                      <Surface tone="paper" padding="none" className="overflow-hidden">
                        {GOOGLE_INTEGRATIONS.map((service, idx) => {
                          const conn = connectionsState.connections[service.id];
                          const statusMeta = getServiceConnectionDisplay(
                            conn?.status ?? 'not_connected'
                          );
                          return (
                            <ListRow
                              key={service.id}
                              title={service.name}
                              subtitle={
                                conn?.accountEmail || service.shortLabel
                              }
                              leadingIcon={
                                <GoogleServiceIcon
                                  serviceId={service.id}
                                  size="sm"
                                  muted={statusMeta.muted}
                                  bare
                                />
                              }
                              iconTone={statusMeta.muted ? 'neutral' : 'white'}
                              rightSlot={
                                <span
                                  className={cn(
                                    'text-[12px] font-semibold whitespace-nowrap',
                                    statusMeta.toneClass
                                  )}
                                >
                                  {statusMeta.label}
                                </span>
                              }
                              showChevron
                              divider={idx < GOOGLE_INTEGRATIONS.length - 1}
                              onClick={() => router.push('/connections')}
                            />
                          );
                        })}
                      </Surface>
                    </section>

                    {/* 7. Quick actions */}
                    <section
                      aria-labelledby="quick-actions-heading"
                      className="space-y-3"
                    >
                      <h3
                        id="quick-actions-heading"
                        className="text-[14px] font-semibold text-ink"
                      >
                        Quick actions
                      </h3>

                      <Surface tone="paper" padding="none" className="overflow-hidden">
                        <ListRow
                          title="Create automation with AI"
                          subtitle="Describe a workflow in plain English and review its plan"
                          leadingIcon={<Sparkles className="h-4 w-4" />}
                          iconTone="accent"
                          showChevron
                          onClick={() => openCreateStudio('')}
                        />
                        <ListRow
                          title="Browse automation library"
                          subtitle="Discover and customise 16 ready-made templates"
                          leadingIcon={<BookOpen className="h-4 w-4" />}
                          iconTone="neutral"
                          showChevron
                          onClick={() => {
                            setAutomationsView('library');
                            handleSelectTab('automations');
                          }}
                        />
                        <ListRow
                          title="View history"
                          subtitle="Inspect recent executions and outcomes"
                          leadingIcon={<History className="h-4 w-4" />}
                          iconTone="neutral"
                          showChevron
                          onClick={() => handleSelectTab('activity')}
                        />
                        <ListRow
                          title="Manage connections"
                          subtitle="Connect or disconnect Gmail, Drive, Sheets & Calendar"
                          leadingIcon={<Link2 className="h-4 w-4" />}
                          iconTone="sage"
                          showChevron
                          divider={false}
                          onClick={() => router.push('/connections')}
                        />
                      </Surface>
                    </section>
                  </div>
                </div>
              </motion.div>
            )}

            {activeTab === 'automations' && (
              <motion.div
                key="automations"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
                className="space-y-6"
              >
                <section className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-border pb-5">
                  <div className="space-y-1">
                    <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
                      Automations
                    </h2>
                    <p className="text-[14px] text-ink-secondary">
                      Manage your workflows or customise ready-made templates for
                      Gmail, Drive, Sheets, and Calendar.
                    </p>
                  </div>
                  <Button
                    variant="primary"
                    size="md"
                    leftIcon={<Plus className="h-4 w-4" />}
                    onClick={() => openCreateStudio('')}
                  >
                    Create automation
                  </Button>
                </section>

                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
                  <div
                    className="inline-flex items-center gap-1 rounded-xl bg-surface-subtle p-1 border border-border"
                    role="tablist"
                    aria-label="Automations section view"
                  >
                    {(
                      [
                        { id: 'workflows', label: 'My workflows' },
                        { id: 'schedules', label: 'Schedules' },
                        { id: 'library', label: 'Template library' },
                      ] as const
                    ).map((viewTab) => {
                      const active = automationsView === viewTab.id;
                      return (
                        <motion.button
                          key={viewTab.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          whileTap={{ scale: 0.97 }}
                          transition={SNAPPY_SPRING}
                          onClick={() => setAutomationsView(viewTab.id)}
                          className={cn(
                            'relative min-h-[44px] sm:min-h-[38px] rounded-lg px-3.5 text-[13px] font-semibold whitespace-nowrap shrink-0 transition-colors touch-manipulation cursor-pointer',
                            active ? 'text-ink' : 'text-ink-muted hover:text-ink'
                          )}
                        >
                          {active && (
                            <motion.span
                              layoutId="automations-view-pill"
                              transition={CRISP_SPRING}
                              aria-hidden="true"
                              className="absolute inset-0 rounded-lg bg-surface shadow-xs border border-border"
                            />
                          )}
                          <span className="relative z-10">{viewTab.label}</span>
                        </motion.button>
                      );
                    })}
                  </div>

                  {automationsView === 'workflows' && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(['all', 'active', 'draft', 'paused'] as const).map((filter) => {
                        const selected = workflowFilter === filter;
                        return (
                          <motion.button
                            key={filter}
                            type="button"
                            whileTap={{ scale: 0.96 }}
                            transition={SNAPPY_SPRING}
                            onClick={() => setWorkflowFilter(filter)}
                            className={cn(
                              'relative min-h-[44px] sm:min-h-[38px] rounded-lg px-3.5 text-[13px] font-semibold capitalize whitespace-nowrap shrink-0 transition-colors touch-manipulation cursor-pointer',
                              selected
                                ? 'text-accent'
                                : 'text-ink-muted hover:bg-surface-subtle hover:text-ink'
                            )}
                          >
                            {selected && (
                              <motion.span
                                layoutId="workflow-filter-pill"
                                transition={CRISP_SPRING}
                                aria-hidden="true"
                                className="absolute inset-0 rounded-lg bg-surface-accent"
                              />
                            )}
                            <span className="relative z-10">{filter}</span>
                          </motion.button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {automationsView === 'workflows' &&
                  pendingApprovalTasks.length > 0 && (
                    <Surface
                      tone="accent"
                      padding="lg"
                      className="space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <ClipboardCheck
                            className="h-4 w-4 text-accent shrink-0"
                            aria-hidden="true"
                          />
                          <h3 className="text-[15px] font-semibold text-ink">
                            Actions waiting for your approval (
                            {pendingApprovalTasks.length})
                          </h3>
                        </div>
                        <p className="text-[12px] text-ink-secondary">
                          FlowPilot pauses sensitive actions until you confirm.
                        </p>
                      </div>

                      <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
                        {pendingApprovalTasks.map((task) => {
                          const taskBusy = Boolean(busyTaskIds[task.id]);
                          const waitingExec = engineExecutions.find(
                            (e) =>
                              e.workflowId === task.workflowId &&
                              e.status === 'awaiting_approval' &&
                              Array.isArray(e.drivePreview) &&
                              e.drivePreview.length > 0
                          );
                          const driveUncertainCount =
                            waitingExec?.drivePreview?.filter(
                              (op) => op.actionKind === 'needs_clarification'
                            ).length ?? 0;
                          const driveActionableCount =
                            waitingExec?.drivePreview?.filter(
                              (op) =>
                                op.actionKind === 'move' ||
                                op.actionKind === 'rename' ||
                                op.actionKind === 'move_and_rename'
                            ).length ?? 0;
                          const needsFolderChoiceFirst =
                            driveUncertainCount > 0 &&
                            driveActionableCount === 0;
                          return (
                            <div
                              key={task.id}
                              className="p-4 space-y-3"
                            >
                              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                <div className="space-y-1 min-w-0">
                                  <div className="flex items-center gap-2">
                                    <GoogleServiceIcon
                                      serviceId={task.serviceId}
                                      size="sm"
                                    />
                                    <p className="text-[14px] font-semibold text-ink">
                                      {task.workflowName}: {task.actionLabel}
                                    </p>
                                  </div>
                                  <p className="text-[13px] text-ink-secondary">
                                    {task.summary}
                                  </p>
                                  <p className="text-[12px] text-ink-muted">
                                    Target: {task.targetResource} ·{' '}
                                    <Link
                                      href={`/workflows/${task.workflowId}/review`}
                                      className="font-semibold text-accent hover:underline"
                                    >
                                      Review workflow
                                    </Link>
                                    {needsFolderChoiceFirst && (
                                      <span className="ml-2 text-accent font-medium">
                                        · Choose a folder below to continue
                                      </span>
                                    )}
                                  </p>
                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={taskBusy}
                                    leftIcon={<XCircle className="h-3.5 w-3.5" />}
                                    onClick={() =>
                                      handleDecideApprovalTask(
                                        task.id,
                                        'rejected'
                                      )
                                    }
                                  >
                                    Decline
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="primary"
                                    size="sm"
                                    loading={taskBusy}
                                    disabled={needsFolderChoiceFirst}
                                    leftIcon={<Check className="h-3.5 w-3.5" />}
                                    onClick={() =>
                                      handleDecideApprovalTask(
                                        task.id,
                                        'approved'
                                      )
                                    }
                                  >
                                    {driveUncertainCount > 0 &&
                                    driveActionableCount > 0
                                      ? 'Approve ready moves'
                                      : 'Approve task'}
                                  </Button>
                                </div>
                              </div>
                              {waitingExec?.drivePreview && (
                                <DrivePlannedOperationsList
                                  operations={waitingExec.drivePreview}
                                  classifications={
                                    waitingExec.driveClassifications ??
                                    waitingExec.driveReport?.classifications
                                  }
                                  executionId={waitingExec.id}
                                  canResolveClarifications
                                  busyClarification={Boolean(
                                    busyDecisionExecIds[waitingExec.id]
                                  )}
                                  onSubmitDriveDecisions={
                                    handleSubmitDriveDecisions
                                  }
                                />
                              )}
                              {waitingExec?.calendarPreview && (
                                <CalendarExecutionPreviewSection
                                  executionId={waitingExec.id}
                                  calendarPreview={waitingExec.calendarPreview}
                                  calendarReport={waitingExec.calendarReport}
                                  calendarUserDecisions={
                                    waitingExec.calendarUserDecisions
                                  }
                                  canApprove
                                  busy={Boolean(
                                    busyDecisionExecIds[waitingExec.id]
                                  )}
                                  onSubmitCalendarDecisions={
                                    handleSubmitCalendarDecisions
                                  }
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </Surface>
                  )}

                {automationsView === 'workflows' &&
                  hasTimedActiveSchedules &&
                  schedulerStatus &&
                  !schedulerStatus.enabled && (
                    <Surface tone="accent" padding="md" className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <AlertTriangle
                            className="h-4 w-4 text-accent shrink-0"
                            aria-hidden="true"
                          />
                          <p className="text-[14px] font-semibold text-ink">
                            {schedulerStatus.headline}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setAutomationsView('schedules')}
                          className="text-[12px] font-semibold text-accent hover:underline cursor-pointer"
                        >
                          Inspect schedules &amp; setup
                        </button>
                      </div>
                      <p className="text-[12px] text-ink-secondary leading-relaxed">
                        {schedulerStatus.detail}
                      </p>
                    </Surface>
                  )}

                {automationsView === 'schedules' ? (
                  <SchedulesPanel
                    schedules={schedules}
                    schedulerStatus={schedulerStatus}
                    loading={schedulesLoading}
                    onRefresh={() => fetchSchedulesSnapshot()}
                    onMutateSchedule={handleMutateSchedule}
                    onOpenCreate={() => openCreateStudio('')}
                  />
                ) : automationsView === 'library' ? (
                  <AutomationLibraryBrowser
                    uid={uid}
                    connections={connectionsState.connections}
                    onWorkflowCreated={(created) => {
                      setWorkflows((prev) => [created, ...prev]);
                      fetchSchedulesSnapshot();
                    }}
                    onNavigateToAutomations={() => setAutomationsView('workflows')}
                  />
                ) : dataLoading ? (
                  <ListRowSkeleton rows={4} />
                ) : filteredWorkflows.length === 0 ? (
                  <EmptyState
                    icon={<WorkflowIcon className="h-5 w-5" />}
                    title={
                      workflows.length === 0
                        ? 'No automations created yet'
                        : `No ${workflowFilter} automations`
                    }
                    description="Create a workflow from scratch or review ready-made templates in the Automation Library."
                    action={
                      <div className="flex flex-wrap items-center justify-center gap-2.5">
                        <Button
                          variant="primary"
                          size="md"
                          leftIcon={<Plus className="h-4 w-4" />}
                          onClick={() => openCreateStudio('')}
                        >
                          Create automation
                        </Button>
                        <Button
                          variant="outline"
                          size="md"
                          leftIcon={<BookOpen className="h-4 w-4" />}
                          onClick={() => setAutomationsView('library')}
                        >
                          Browse templates
                        </Button>
                      </div>
                    }
                  />
                ) : (
                  <Surface
                    tone="paper"
                    padding="none"
                    className="divide-y divide-border overflow-hidden"
                  >
                    {filteredWorkflows.map((wf) => {
                      const busy = busyWorkflowIds[wf.id];
                      const hasPendingTask = pendingApprovalTasks.some(
                        (t) => t.workflowId === wf.id
                      );
                      const summaryLower = (
                        wf.lastExecutionSummary || ''
                      ).toLowerCase();
                      const runBadge =
                        !wf.lastExecutionStatus && !wf.lastExecutionSummary
                          ? null
                          : wf.lastExecutionStatus === 'failed'
                            ? {
                                label: 'Last run failed',
                                toneClass: 'text-danger',
                              }
                            : hasPendingTask ||
                                summaryLower.startsWith('needs approval')
                              ? {
                                  label: 'Needs approval',
                                  toneClass: 'text-accent',
                                }
                              : summaryLower.startsWith('no new') ||
                                  summaryLower.startsWith('all caught up') ||
                                  summaryLower.startsWith('checked ') ||
                                  summaryLower.startsWith('skipped')
                                ? {
                                    label: 'Up to date',
                                    toneClass: 'text-ink-muted',
                                  }
                                : {
                                    label: 'Last run succeeded',
                                    toneClass: 'text-sage',
                                  };
                      return (
                        <div key={wf.id} className="p-4 sm:p-5 space-y-3">
                          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                            <div className="min-w-0 space-y-1">
                              <div className="flex items-center gap-2.5">
                                <h3 className="text-[16px] font-semibold text-ink truncate">
                                  {wf.name}
                                </h3>
                                <span
                                  className={cn(
                                    'text-[12px] font-semibold shrink-0',
                                    wf.status === 'active'
                                      ? 'text-sage'
                                      : wf.status === 'draft'
                                        ? 'text-accent'
                                        : 'text-ink-muted'
                                  )}
                                >
                                  {wf.status === 'active'
                                    ? 'Active'
                                    : wf.status === 'draft'
                                      ? 'Draft'
                                      : 'Paused'}
                                </span>
                              </div>
                              <p className="text-[14px] text-ink-secondary leading-relaxed">
                                {wf.instruction}
                              </p>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-muted pt-1">
                                <span>{formatServiceNames(wf.services)}</span>
                                <span aria-hidden="true">·</span>
                                <span className="font-mono tabular-nums">
                                  {wf.lastExecutionAtMs
                                    ? `Last run ${formatRelativeTime(
                                        wf.lastExecutionAtMs,
                                        hydrated
                                      )}`
                                    : 'Never run'}
                                </span>
                                {runBadge && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span
                                      className={cn(
                                        'font-semibold',
                                        runBadge.toneClass
                                      )}
                                    >
                                      {runBadge.label}
                                    </span>
                                  </>
                                )}
                              </div>
                              {(() => {
                                const sched = scheduleByWorkflowId.get(wf.id);
                                const label =
                                  sched?.intervalLabel ||
                                  wf.scheduleLabel ||
                                  'When triggered';
                                const nextRunLabel =
                                  wf.status === 'active' &&
                                  sched?.status === 'active' &&
                                  sched.config.mode !== 'event_driven' &&
                                  sched.nextRunAtMs
                                    ? formatScheduledDateTime(
                                        sched.nextRunAtMs,
                                        sched.config.timezone
                                      )
                                    : sched?.status === 'completed'
                                      ? 'Completed'
                                      : null;
                                return (
                                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] pt-0.5">
                                    <span className="inline-flex items-center gap-1 text-ink-secondary">
                                      <CalendarClock
                                        className="h-3.5 w-3.5 text-ink-muted"
                                        aria-hidden="true"
                                      />
                                      <span>Schedule: {label}</span>
                                    </span>
                                    {nextRunLabel && (
                                      <>
                                        <span
                                          aria-hidden="true"
                                          className="text-ink-muted"
                                        >
                                          ·
                                        </span>
                                        <span className="font-mono tabular-nums text-sage font-semibold">
                                          Next run: {nextRunLabel}
                                        </span>
                                      </>
                                    )}
                                  </div>
                                );
                              })()}
                              {wf.lastExecutionSummary && (
                                <p className="text-[12px] text-ink-secondary pt-0.5 leading-snug">
                                  {wf.lastExecutionSummary}
                                </p>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                              <Link
                                href={`/workflows/${wf.id}/review`}
                                className={cn(
                                  'inline-flex min-h-[44px] sm:min-h-[38px] items-center justify-center rounded-lg px-3.5 text-[13px] font-semibold whitespace-nowrap transition-[background-color,transform] duration-150 active:scale-[0.97] touch-manipulation',
                                  wf.status === 'draft'
                                    ? 'bg-accent text-white hover:bg-accent-hover'
                                    : 'border border-border-strong bg-surface text-ink hover:bg-surface-subtle'
                                )}
                              >
                                {wf.status === 'draft'
                                  ? 'Review & approve'
                                  : 'Review'}
                              </Link>
                              {wf.status === 'active' && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  loading={busy === 'running'}
                                  disabled={Boolean(busy)}
                                  leftIcon={<Play className="h-3.5 w-3.5" />}
                                  onClick={() => handleRunWorkflowNow(wf)}
                                >
                                  Run now
                                </Button>
                              )}
                              {wf.status !== 'draft' && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  loading={busy === 'toggling'}
                                  disabled={Boolean(busy)}
                                  leftIcon={
                                    wf.status === 'active' ? (
                                      <Pause className="h-3.5 w-3.5" />
                                    ) : (
                                      <Play className="h-3.5 w-3.5" />
                                    )
                                  }
                                  onClick={() => handleToggleWorkflowStatus(wf)}
                                >
                                  {wf.status === 'active' ? 'Pause' : 'Resume'}
                                </Button>
                              )}
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`Delete ${wf.name}`}
                                loading={busy === 'deleting'}
                                disabled={Boolean(busy)}
                                onClick={() => handleDeleteWorkflow(wf)}
                                className="text-ink-muted hover:text-danger"
                              >
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </Surface>
                )}
              </motion.div>
            )}

            {activeTab === 'activity' && (
              <motion.div
                key="activity"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
                className="space-y-6"
              >
                <section className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-border pb-5">
                  <div className="space-y-1">
                    <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
                      Activity
                    </h2>
                    <p className="text-[14px] text-ink-secondary">
                      Recent automation runs and clear summaries of completed work.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowSystemDiagnostics((v) => !v)}
                    >
                      {showSystemDiagnostics ? 'Hide engine status' : 'Engine status'}
                    </Button>
                    {(activity.length > 0 || engineExecutions.length > 0) && (
                      <Button
                        variant="ghost"
                        size="sm"
                        leftIcon={<Trash2 className="h-3.5 w-3.5" />}
                        disabled={deletingHistory}
                        onClick={() =>
                          setPendingDeleteConfirm({
                            mode: 'all',
                            executionIds: [],
                            activityIds: [],
                            title: 'Clear all activity history?',
                            description:
                              'This removes all visible activity logs and completed execution records. Your Google Drive files and duplicate-prevention memory remain untouched.',
                          })
                        }
                        className="text-danger hover:text-danger"
                      >
                        Clear all
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      leftIcon={
                        <RefreshCw
                          className={cn(
                            'h-3.5 w-3.5',
                            (dataLoading || engineLoading) && 'animate-spin'
                          )}
                        />
                      }
                      disabled={dataLoading || engineLoading}
                      onClick={handleRetryLoad}
                    >
                      {dataLoading || engineLoading ? 'Refreshing...' : 'Refresh'}
                    </Button>
                  </div>
                </section>

                {(showSystemDiagnostics ||
                  (engineDiagnostics &&
                    !engineDiagnostics.interactiveExecutionReady)) && (
                  <BackendDiagnosticsCard
                    diagnostics={engineDiagnostics}
                    queueDepth={engineQueueDepth}
                    loading={engineLoading}
                    triggerScanning={triggerScanning}
                    onRunDueTriggers={handleRunDueTriggers}
                    onRefresh={() => loadEngineState()}
                  />
                )}

                {(() => {
                  const fallbackExecutions: WorkflowExecutionRecord[] =
                    engineExecutions.length === 0 && activity.length > 0
                      ? activity.map((item) => {
                          const effectiveStatus = resolveEffectiveExecutionStatus({
                            status: item.status,
                            summary: item.summary,
                            errorDetail: item.errorDetail,
                          });
                          return {
                            id: item.id,
                            uid: item.uid,
                            workflowId: item.workflowId,
                            workflowName: item.workflowName,
                            queueItemId: item.id,
                            triggerType: 'automation',
                            triggerSource: 'manual_run',
                            triggerFingerprint: item.id,
                            services: item.services,
                            status: effectiveStatus,
                            attemptCount: 1,
                            maxAttempts: 1,
                            retryable: false,
                            summary: item.summary,
                            errorDetail: item.errorDetail,
                            tasksProcessed: item.tasksProcessed,
                            stepsTotal: 1,
                            stepsSucceeded: effectiveStatus === 'succeeded' ? 1 : 0,
                            stepsSkipped: 0,
                            branchDecisions: [],
                            queuedAtMs: item.executedAtMs,
                            completedAtMs: item.executedAtMs,
                            updatedAtMs: item.executedAtMs,
                          };
                        })
                      : [];
                  const isFallbackList =
                    engineExecutions.length === 0 &&
                    fallbackExecutions.length > 0;
                  const listItems = isFallbackList
                    ? fallbackExecutions
                    : engineExecutions;

                  if (
                    (dataLoading || engineLoading) &&
                    listItems.length === 0
                  ) {
                    return <ListRowSkeleton rows={4} />;
                  }

                  if (
                    listItems.length === 0 &&
                    !engineHasMore &&
                    engineSkippedCount === 0
                  ) {
                    return (
                      <EmptyState
                        icon={<History className="h-5 w-5" />}
                        title="No execution history recorded"
                        description="When your automations save files or complete actions, their clean results and timestamps appear here."
                        action={
                          <Button
                            variant="outline"
                            size="md"
                            onClick={() => handleSelectTab('automations')}
                          >
                            Go to Automations
                          </Button>
                        }
                      />
                    );
                  }

                  return (
                    <ExecutionRunsPanel
                      executions={listItems}
                      connections={connectionsState.connections}
                      approvalTasks={approvalTasks}
                      selectedIds={selectedActivityIds}
                      retryingIds={retryingExecIds}
                      togglingWorkflowIds={togglingWorkflowIdsMap}
                      workflowStatuses={workflowStatusesMap}
                      statusFilter={activityStatusFilter}
                      onStatusFilterChange={setActivityStatusFilter}
                      deletingHistory={deletingHistory}
                      showSkippedChecks={includeSkippedExecutions}
                      skippedCount={engineSkippedCount}
                      hasMore={isFallbackList ? false : engineHasMore}
                      loadingMore={loadingMoreExecutions}
                      onViewDetails={(exec) =>
                        setDetailExecution({
                          record: exec,
                          fallbackOnly: isFallbackList,
                        })
                      }
                      onRetryExecution={handleRetryExecution}
                      onToggleWorkflowStatus={async (wfId) => {
                        const target = workflows.find((w) => w.id === wfId);
                        if (target) {
                          await handleToggleWorkflowStatus(target);
                        }
                      }}
                      onToggleSelect={(id) =>
                        setSelectedActivityIds((prev) => ({
                          ...prev,
                          [id]: !prev[id],
                        }))
                      }
                      onToggleSelectAll={(selectableIds) => {
                        const allChecked =
                          selectableIds.length > 0 &&
                          selectableIds.every((id) => selectedActivityIds[id]);
                        if (allChecked) {
                          setSelectedActivityIds({});
                        } else {
                          const next: Record<string, boolean> = {};
                          for (const id of selectableIds) next[id] = true;
                          setSelectedActivityIds(next);
                        }
                      }}
                      onDeleteSelected={(selectedIds) =>
                        setPendingDeleteConfirm({
                          mode: 'selected',
                          executionIds: selectedIds,
                          activityIds: selectedIds,
                          title: `Delete ${selectedIds.length} selected ${
                            selectedIds.length === 1 ? 'entry' : 'entries'
                          }?`,
                          description:
                            'Selected history entries will be removed from view. Your Google Drive files and duplicate-prevention memory will not be deleted.',
                        })
                      }
                      onToggleShowSkipped={
                        isFallbackList ? undefined : handleToggleShowSkipped
                      }
                      onLoadMore={
                        isFallbackList ? undefined : handleLoadMoreExecutions
                      }
                    />
                  );
                })()}
              </motion.div>
            )}

            {activeTab === 'settings' && (
              <motion.div
                key="settings"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
                className="space-y-6"
              >
                <section className="space-y-1.5 border-b border-border pb-5">
                  <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
                    Settings
                  </h2>
                  <p className="text-[14px] text-ink-secondary">
                    Manage your verified Firebase Authentication session,
                    Google connections, and account preferences.
                  </p>
                </section>

                <Surface tone="paper" padding="none" className="overflow-hidden">
                  <ListRow
                    title="Signed-in Email"
                    subtitle={email}
                    leadingIcon={<UserCheck className="h-4 w-4" />}
                    iconTone="sage"
                    trailingText={isEmailVerified ? 'Verified' : 'Unverified'}
                  />
                  <ListRow
                    title="Authentication Method"
                    subtitle={providerLabel}
                    leadingIcon={<ShieldCheck className="h-4 w-4" />}
                    iconTone="neutral"
                    trailingText="Server Cookie"
                  />
                  <ListRow
                    title="Google Workspace Connections"
                    subtitle="Connect or revoke Gmail, Drive, Sheets, and Calendar"
                    leadingIcon={<Link2 className="h-4 w-4" />}
                    iconTone="sage"
                    showChevron
                    onClick={() => router.push('/connections')}
                  />
                  <ListRow
                    title="Email Verification"
                    subtitle={
                      isEmailVerified
                        ? 'Your email address is confirmed'
                        : 'Action needed: confirm your inbox link'
                    }
                    leadingIcon={<CheckCircle2 className="h-4 w-4" />}
                    iconTone={isEmailVerified ? 'sage' : 'accent'}
                    showChevron={!isEmailVerified}
                    divider={providerLabel === 'Email & Password'}
                    onClick={
                      !isEmailVerified
                        ? () => router.push('/verify-email')
                        : undefined
                    }
                  />
                  {providerLabel === 'Email & Password' && (
                    <ListRow
                      title="Change Password"
                      subtitle="Update your FlowPilot sign-in password"
                      leadingIcon={<KeyRound className="h-4 w-4" />}
                      iconTone="neutral"
                      showChevron
                      onClick={() => router.push('/reset-password')}
                    />
                  )}
                  <ListRow
                    title="Privacy Policy"
                    subtitle="How FlowPilot handles Google data and microphone access"
                    leadingIcon={<ShieldCheck className="h-4 w-4" />}
                    iconTone="neutral"
                    showChevron
                    onClick={() => router.push('/privacy')}
                  />
                  <ListRow
                    title="Delete Account"
                    subtitle="Permanently delete your account, workflows, and Google tokens"
                    leadingIcon={<Trash2 className="h-4 w-4 text-danger" />}
                    iconTone="neutral"
                    showChevron
                    divider={false}
                    onClick={() => router.push('/delete-account')}
                  />
                </Surface>

                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2">
                  <div className="flex flex-col sm:flex-row gap-2.5">
                    <PWAInstallButton />
                    <Link
                      href="/foundation"
                      className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-border-strong bg-surface px-4 text-[14px] font-semibold text-ink hover:bg-surface-subtle transition-colors"
                    >
                      Design System
                    </Link>
                  </div>
                  <LogoutButton variant="destructive" size="md" />
                </div>
              </motion.div>
            )}
            </AnimatePresence>
            </ErrorBoundary>
          </main>
        </div>

        {/* Fixed Mobile Bottom Navigation (Home, Automations, Activity, Settings) */}
        <nav
          aria-label="Primary dashboard navigation"
          className="fixed bottom-0 left-0 right-0 z-40 border-t border-border bg-surface/95 backdrop-blur-md pb-safe md:hidden"
        >
          <div className="grid h-14 grid-cols-4 items-center">
            {NAV_ITEMS.map(({ id, label, Icon }) => {
              const selected = activeTab === id;
              return (
                <motion.button
                  key={id}
                  type="button"
                  onClick={() => handleSelectTab(id)}
                  aria-current={selected ? 'page' : undefined}
                  whileTap={{ scale: 0.92 }}
                  transition={SNAPPY_SPRING}
                  className={cn(
                    'relative flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1 transition-colors touch-manipulation select-none cursor-pointer',
                    selected ? 'text-accent' : 'text-ink-muted hover:text-ink'
                  )}
                >
                  {selected && (
                    <motion.span
                      layoutId="mobile-nav-indicator"
                      transition={CRISP_SPRING}
                      aria-hidden="true"
                      className="absolute top-0 h-[2.5px] w-8 rounded-b-full bg-accent"
                    />
                  )}
                  <motion.span
                    animate={{ y: selected ? -1 : 0 }}
                    transition={SNAPPY_SPRING}
                    aria-hidden="true"
                  >
                    <Icon className="h-5 w-5" />
                  </motion.span>
                  <span className="text-[11px] font-semibold leading-none">
                    {label}
                  </span>
                </motion.button>
              );
            })}
          </div>
        </nav>

        {/* Detailed Execution Report Modal (lazy-loaded on View Details) */}
        <ExecutionDetailModal
          execution={detailExecution?.record ?? null}
          connections={connectionsState.connections}
          approvalTasks={approvalTasks}
          busyTaskIds={busyTaskIds}
          onDecideApprovalTask={handleDecideApprovalTask}
          fallbackOnly={detailExecution?.fallbackOnly}
          retrying={
            detailExecution
              ? Boolean(retryingExecIds[detailExecution.record.id])
              : false
          }
          busyDecision={
            detailExecution
              ? Boolean(busyDecisionExecIds[detailExecution.record.id])
              : false
          }
          busyDelete={
            detailExecution
              ? Boolean(busyDeleteExecIds[detailExecution.record.id])
              : false
          }
          workflowStatus={
            detailExecution
              ? workflows.find(
                  (w) => w.id === detailExecution.record.workflowId
                )?.status
              : undefined
          }
          togglingWorkflow={
            detailExecution
              ? Boolean(busyWorkflowIds[detailExecution.record.workflowId])
              : false
          }
          onToggleWorkflowStatus={async (wfId) => {
            const target = workflows.find((w) => w.id === wfId);
            if (target) {
              await handleToggleWorkflowStatus(target);
            }
          }}
          onClose={() => setDetailExecution(null)}
          onRetryExecution={handleRetryExecution}
          onDeleteExecution={(executionId) =>
            setPendingDeleteConfirm({
              mode: 'single',
              executionIds: [executionId],
              activityIds: [executionId],
              title: 'Delete this execution log?',
              description:
                'This removes only the visible log entry. Any saved Drive files and duplicate-prevention records stay intact.',
            })
          }
          onSubmitDriveDecisions={handleSubmitDriveDecisions}
          onSubmitSheetsDecisions={handleSubmitSheetsDecisions}
          onSubmitCalendarDecisions={handleSubmitCalendarDecisions}
          onAcceptStructureBaseline={async (workflowId, sheetTab, spreadsheetId) => {
            try {
              const res = await fetch(
                `/api/workflows/${encodeURIComponent(workflowId)}/sheets-baseline`,
                {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'X-Requested-With': 'FlowPilot',
                  },
                  body: JSON.stringify({
                    resumeWorkflow: true,
                    sheetTab,
                    spreadsheetId,
                  }),
                }
              );
              const data = (await res.json().catch(() => ({}))) as {
                error?: string;
                resumed?: boolean;
              };
              if (!res.ok) {
                setActionFeedback({
                  tone: 'error',
                  message:
                    data.error ||
                    'Could not accept updated spreadsheet columns.',
                });
                return;
              }
              const [wfRes] = await Promise.all([
                listUserWorkflowsAndActivity(uid).catch(() => null),
                loadEngineState(),
                fetchNotificationsSnapshot(),
              ]);
              if (wfRes) {
                setWorkflows(wfRes.workflows);
                setActivity(wfRes.activity);
                setApprovalTasks(wfRes.approvalTasks);
              }
              setDetailExecution(null);
              setActionFeedback({
                tone: 'success',
                message: data.resumed
                  ? 'Accepted updated spreadsheet structure and resumed the workflow.'
                  : 'Accepted updated spreadsheet column structure.',
              });
            } catch (err) {
              setActionFeedback({
                tone: 'error',
                message: formatUserFriendlyError(
                  err,
                  'Network error while updating spreadsheet column baseline.'
                ),
              });
            }
          }}
        />

        {/* Safe In-App Confirmation Modal for Activity / Execution History Deletion */}
        <AnimatePresence>
          {pendingDeleteConfirm && (
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="delete-history-modal-title"
              className="fixed inset-0 z-50 flex items-center justify-center p-4"
            >
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                onClick={() => {
                  if (!deletingHistory) setPendingDeleteConfirm(null);
                }}
                className="fixed inset-0 bg-ink/40 backdrop-blur-[2px]"
                aria-hidden="true"
              />
              <motion.div
                initial={{ opacity: 0, y: 18, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 12, scale: 0.97 }}
                transition={MODAL_SPRING}
                className="relative z-10 w-full max-w-md"
              >
                <Surface
                  tone="paper"
                  padding="lg"
                  className="w-full space-y-4 shadow-xl border-border-strong"
                >
                  <div className="space-y-1.5">
                    <h3
                      id="delete-history-modal-title"
                      className="text-[18px] font-bold text-ink"
                    >
                      {pendingDeleteConfirm.title}
                    </h3>
                    <p className="text-[14px] text-ink-secondary leading-relaxed">
                      {pendingDeleteConfirm.description}
                    </p>
                  </div>
                  <div className="flex items-center justify-end gap-2 pt-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={deletingHistory}
                      onClick={() => setPendingDeleteConfirm(null)}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      loading={deletingHistory}
                      onClick={handleConfirmDeleteHistory}
                    >
                      {pendingDeleteConfirm.mode === 'all'
                        ? 'Clear all history'
                        : 'Delete history'}
                    </Button>
                  </div>
                </Surface>
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </div>
  );
}
