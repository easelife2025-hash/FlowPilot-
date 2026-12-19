'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  CopyCheck,
  Edit3,
  FileSpreadsheet,
  Filter,
  FlaskConical,
  FolderOpen,
  ListChecks,
  MessageSquarePlus,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  XCircle,
  Zap,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { cn } from '@/lib/utils';
import {
  FAST_EASE,
  SNAPPY_SPRING,
  TouchCheckbox,
} from '@/components/ui/MotionPrimitives';
import { Surface } from '@/components/ui/Surface';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { Button } from '@/components/ui/Button';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { useHydrated } from '@/hooks/useHydrated';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import { DriveOrganizationRulesEditor } from '@/components/automations/DriveOrganizationRulesEditor';
import {
  GOOGLE_INTEGRATIONS,
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleConnectionStatus,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  ACTION_BY_ID,
  ALLOWED_ACTION_CATALOGUE,
  ALLOWED_TRIGGER_CATALOGUE,
  TRIGGER_BY_ID,
  type AllowedActionId,
  type AllowedTriggerId,
} from '@/lib/automations/workflow-catalogue';
import {
  actionCreatesApprovalTask,
  computeMissingScopesByService,
  describeAccessedFilesAndResources,
  describeActionChangePlainEnglish,
  evaluateWorkflowCompleteness,
  formatConfigKeyLabel,
  formatPermissionInPlainLanguage,
  isPlaceholderTargetValue,
  recomputePermissionsForWorkflow,
  summarizeWhatInformationChanges,
  type SensitiveApprovalCategory,
  type WorkflowApprovalTask,
  type WorkflowTestReport,
} from '@/lib/automations/workflow-review';
import {
  createApprovalTasksForWorkflow,
  createUserWorkflow,
  decideApprovalTask,
  updateUserWorkflow,
  type WorkflowItem,
  type WorkflowStatus,
} from '@/lib/firebase/workflows';
import type {
  DuplicateHandlingSpec,
  DuplicateMatchStrategy,
  ErrorFallbackBehavior,
  ErrorHandlingSpec,
  GoogleAccountConnectionCheck,
  PlanAutomationResponse,
  StructuredOrderedAction,
  StructuredWorkflowSpec,
} from '@/lib/automations/planner-types';
import type {
  CalendarListItemInfo,
  CalendarRecurringScope,
  CalendarReminderMethod,
  CalendarSendUpdatesMode,
} from '@/lib/engine/calendar-types';
import { ScheduleConfigurator } from '@/components/automations/ScheduleConfigurator';
import {
  buildExecutionScheduleSpecFromConfig,
  detectBrowserTimeZone,
  extractScheduleConfigFromSpec,
} from '@/lib/engine/schedule-calculator';
import type {
  ExecutionScheduleConfig,
  SchedulerInfrastructureStatus,
} from '@/lib/engine/schedule-types';

const COMMON_IANA_TIMEZONES = [
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Toronto',
  'Europe/London',
  'Europe/Berlin',
  'Europe/Paris',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
  'UTC',
] as const;

function getServiceStatusDisplay(status: GoogleConnectionStatus): {
  label: string;
  toneClass: string;
} {
  switch (status) {
    case 'connected':
      return { label: 'Connected', toneClass: 'text-sage' };
    case 'expired':
      return { label: 'Sign-in expired', toneClass: 'text-accent' };
    case 'revoked':
      return { label: 'Access removed', toneClass: 'text-danger' };
    case 'failed':
      return { label: 'Needs reconnection', toneClass: 'text-danger' };
    default:
      return { label: 'Not connected', toneClass: 'text-ink-muted' };
  }
}

function formatConfigValue(value: unknown): string {
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
}

export function WorkflowProposalReview({
  uid,
  proposal,
  connectionCheck,
  draftWorkflowId,
  initialWorkflowStatus = 'draft',
  initialApprovedCategories = [],
  initialApprovalTasks = [],
  connections,
  onBackToConversation,
  backButtonLabel = 'Back',
  onResetAndCreateAnother,
  onSaved,
}: {
  uid: string;
  proposal: StructuredWorkflowSpec;
  connectionCheck?: GoogleAccountConnectionCheck;
  draftWorkflowId?: string;
  initialWorkflowStatus?: WorkflowStatus;
  initialApprovedCategories?: SensitiveApprovalCategory[];
  initialApprovalTasks?: WorkflowApprovalTask[];
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  onBackToConversation: () => void;
  backButtonLabel?: string;
  onResetAndCreateAnother?: () => void;
  onSaved?: (workflow: WorkflowItem) => void;
}) {
  const [spec, setSpec] = React.useState<StructuredWorkflowSpec>(() => ({
    ...proposal,
    conditionLogic: undefined,
    orderedActions: proposal.orderedActions.map((step) => {
      const { branch: _b, conditionRuleId: _c, ...rest } = step;
      return rest;
    }),
    conditions:
      proposal.conditions.filter((c) => !/^IF\s+/i.test(c.trim())).length > 0
        ? proposal.conditions.filter((c) => !/^IF\s+/i.test(c.trim()))
        : ['Matches the items described in your automation instruction.'],
  }));
  const [liveConnections, setLiveConnections] =
    React.useState<Record<GoogleServiceId, PublicGoogleIntegrationStatus>>(
      connections
    );
  const [acknowledgedCategories, setAcknowledgedCategories] = React.useState<
    SensitiveApprovalCategory[]
  >(initialApprovedCategories);
  const [approvalTasks, setApprovalTasks] = React.useState<
    WorkflowApprovalTask[]
  >(initialApprovalTasks);

  // Edit instruction controls
  const [editingInstruction, setEditingInstruction] = React.useState(false);
  const [isReanalysing, setIsReanalysing] = React.useState(false);
  const [reanalyseError, setReanalyseError] = React.useState<string | null>(
    null
  );

  // Edit trigger / frequency / conditions / destinations
  const [editingTrigger, setEditingTrigger] = React.useState(false);
  const [newConditionDraft, setNewConditionDraft] = React.useState('');
  const [editingDestIndex, setEditingDestIndex] = React.useState<number | null>(
    null
  );

  // Edit individual action step
  const [editingStepNumber, setEditingStepNumber] = React.useState<
    number | null
  >(null);
  const [showAddActionPicker, setShowAddActionPicker] = React.useState(false);
  const [newActionToAdd, setNewActionToAdd] = React.useState<AllowedActionId>(
    'gmail_classify_and_label'
  );

  // Test workflow state
  const [isTesting, setIsTesting] = React.useState(false);
  const [testError, setTestError] = React.useState<string | null>(null);
  const [testReport, setTestReport] = React.useState<WorkflowTestReport | null>(
    null
  );

  // Approval tasks actions
  const [busyTaskIds, setBusyTaskIds] = React.useState<Record<string, boolean>>(
    {}
  );
  const [taskFeedback, setTaskFeedback] = React.useState<string | null>(null);

  // Save / Activate state
  const [savingMode, setSavingMode] = React.useState<WorkflowStatus | null>(
    null
  );
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [savedWorkflow, setSavedWorkflow] = React.useState<WorkflowItem | null>(
    null
  );
  const [savedPermissionNotice, setSavedPermissionNotice] =
    React.useState(false);
  const [savedScheduleWarning, setSavedScheduleWarning] = React.useState<
    string | null
  >(null);
  const [showTechnicalDetails, setShowTechnicalDetails] = React.useState(false);

  const [calendarListState, setCalendarListState] = React.useState<{
    loaded: boolean;
    connected: boolean;
    accountEmail: string | null;
    calendars: CalendarListItemInfo[];
  }>({
    loaded: false,
    connected: false,
    accountEmail: null,
    calendars: [],
  });

  const [driveFolderListState, setDriveFolderListState] = React.useState<{
    loaded: boolean;
    connected: boolean;
    folders: Array<{
      id: string;
      name: string;
      fullPath: string;
      driveName?: string | null;
    }>;
  }>({
    loaded: false,
    connected: false,
    folders: [],
  });

  const [sheetsListState, setSheetsListState] = React.useState<{
    loaded: boolean;
    connected: boolean;
    spreadsheets: Array<{ id: string; title: string }>;
  }>({
    loaded: false,
    connected: false,
    spreadsheets: [],
  });

  const hasCalendarInWorkflow = React.useMemo(
    () =>
      spec.requiredGoogleIntegrations.includes('calendar') ||
      spec.triggerType.startsWith('calendar_') ||
      spec.orderedActions.some((a) => a.serviceId === 'calendar'),
    [spec.requiredGoogleIntegrations, spec.triggerType, spec.orderedActions]
  );

  const hasDriveInWorkflow = React.useMemo(
    () =>
      spec.requiredGoogleIntegrations.includes('drive') ||
      spec.triggerType.startsWith('drive_') ||
      spec.orderedActions.some((a) => a.serviceId === 'drive'),
    [spec.requiredGoogleIntegrations, spec.triggerType, spec.orderedActions]
  );

  const hasSheetsInWorkflow = React.useMemo(
    () =>
      spec.requiredGoogleIntegrations.includes('sheets') ||
      spec.triggerType.startsWith('sheets_') ||
      spec.orderedActions.some((a) => a.serviceId === 'sheets'),
    [spec.requiredGoogleIntegrations, spec.triggerType, spec.orderedActions]
  );

  React.useEffect(() => {
    if (!hasCalendarInWorkflow) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/integrations/google/calendars', {
          cache: 'no-store',
        });
        if (!res.ok) return;
        const data = (await res.json()) as {
          connected?: boolean;
          accountEmail?: string | null;
          calendars?: CalendarListItemInfo[];
        };
        if (cancelled) return;
        setCalendarListState({
          loaded: true,
          connected: Boolean(data.connected),
          accountEmail: data.accountEmail ?? null,
          calendars: Array.isArray(data.calendars) ? data.calendars : [],
        });
      } catch {
        // Non-fatal: users can still configure calendar ID/name manually
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasCalendarInWorkflow]);

  React.useEffect(() => {
    if (!hasDriveInWorkflow) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/drive/folders', { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as {
          connected?: boolean;
          folders?: Array<{
            id: string;
            name: string;
            fullPath: string;
            driveName?: string | null;
          }>;
        };
        if (cancelled) return;
        setDriveFolderListState({
          loaded: true,
          connected: Boolean(data.connected),
          folders: Array.isArray(data.folders) ? data.folders : [],
        });
      } catch {
        // Non-fatal fallback to typing folder name for auto-create
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasDriveInWorkflow]);

  React.useEffect(() => {
    if (!hasSheetsInWorkflow) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/sheets/spreadsheets', { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as {
          capabilities?: { connected?: boolean };
          spreadsheets?: Array<{ id?: string; name?: string; title?: string }>;
        };
        if (cancelled) return;
        const rawList = Array.isArray(data.spreadsheets) ? data.spreadsheets : [];
        setSheetsListState({
          loaded: true,
          connected: Boolean(data.capabilities?.connected),
          spreadsheets: rawList
            .map((s) => ({
              id: typeof s.id === 'string' ? s.id : '',
              title:
                typeof s.title === 'string' && s.title
                  ? s.title
                  : typeof s.name === 'string'
                    ? s.name
                    : '',
            }))
            .filter((s) => Boolean(s.id && s.title)),
        });
      } catch {
        // Non-fatal fallback to auto-create Expenses by name
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasSheetsInWorkflow]);

  const [schedulerStatus, setSchedulerStatus] =
    React.useState<SchedulerInfrastructureStatus | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    fetch('/api/engine/status', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            diagnostics?: {
              schedulerStatus?: SchedulerInfrastructureStatus;
            };
          } | null
        ) => {
          if (!cancelled && data?.diagnostics?.schedulerStatus) {
            setSchedulerStatus(data.diagnostics.schedulerStatus);
          }
        }
      )
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const hydrated = useHydrated();
  const browserTimeZone = React.useMemo(
    () => (hydrated ? detectBrowserTimeZone() : 'UTC'),
    [hydrated]
  );
  const scheduleConfig = React.useMemo(
    () => extractScheduleConfigFromSpec(spec, browserTimeZone),
    [spec, browserTimeZone]
  );

  const handleScheduleConfigChange = React.useCallback(
    (nextConfig: ExecutionScheduleConfig) => {
      const nextScheduleSpec = buildExecutionScheduleSpecFromConfig(nextConfig);
      setSpec((prev) => {
        const nextTriggerConfig: Record<string, string | number | boolean | string[]> = {
          ...(prev.triggerConfig ?? {}),
          timeZone: nextScheduleSpec.timezone ?? nextConfig.timezone,
          timezoneHint: nextScheduleSpec.timezone ?? nextConfig.timezone,
        };
        if (nextScheduleSpec.mode !== 'event_driven') {
          nextTriggerConfig.scheduleMode = nextScheduleSpec.mode;
        } else {
          delete nextTriggerConfig.scheduleMode;
        }
        if (nextScheduleSpec.timeOfDay) {
          nextTriggerConfig.timeOfDay = nextScheduleSpec.timeOfDay;
        } else {
          delete nextTriggerConfig.timeOfDay;
        }
        if (nextScheduleSpec.runAtIso) {
          nextTriggerConfig.runAtIso = nextScheduleSpec.runAtIso;
        } else {
          delete nextTriggerConfig.runAtIso;
        }
        if (typeof nextScheduleSpec.minuteOfHour === 'number') {
          nextTriggerConfig.minuteOfHour = nextScheduleSpec.minuteOfHour;
        } else {
          delete nextTriggerConfig.minuteOfHour;
        }
        if (nextScheduleSpec.daysOfWeek) {
          nextTriggerConfig.daysOfWeek = nextScheduleSpec.daysOfWeek.map(String);
        } else {
          delete nextTriggerConfig.daysOfWeek;
        }
        if (typeof nextScheduleSpec.dayOfMonth === 'number') {
          nextTriggerConfig.dayOfMonth = nextScheduleSpec.dayOfMonth;
        } else {
          delete nextTriggerConfig.dayOfMonth;
        }
        if (typeof nextScheduleSpec.intervalValue === 'number') {
          nextTriggerConfig.intervalValue = nextScheduleSpec.intervalValue;
        } else {
          delete nextTriggerConfig.intervalValue;
        }
        if (nextScheduleSpec.intervalUnit) {
          nextTriggerConfig.intervalUnit = nextScheduleSpec.intervalUnit;
        } else {
          delete nextTriggerConfig.intervalUnit;
        }
        if (nextScheduleSpec.cronExpression) {
          nextTriggerConfig.cronExpression = nextScheduleSpec.cronExpression;
        } else {
          delete nextTriggerConfig.cronExpression;
        }
        return {
          ...prev,
          triggerConfig: nextTriggerConfig,
          executionSchedule: nextScheduleSpec,
        };
      });
    },
    []
  );

  const missingScopesMap = React.useMemo(() => {
    const dynamicMap = computeMissingScopesByService(
      spec.requiredGoogleIntegrations,
      spec.orderedActions,
      spec.triggerType,
      liveConnections
    );
    if (connectionCheck?.services) {
      for (const svc of spec.requiredGoogleIntegrations) {
        if ((dynamicMap[svc]?.length ?? 0) === 0) {
          dynamicMap[svc] = connectionCheck.services[svc]?.missingScopes ?? [];
        }
      }
    }
    return dynamicMap;
  }, [
    connectionCheck,
    liveConnections,
    spec.requiredGoogleIntegrations,
    spec.orderedActions,
    spec.triggerType,
  ]);

  const completeness = React.useMemo(
    () =>
      evaluateWorkflowCompleteness(
        spec,
        liveConnections,
        acknowledgedCategories,
        missingScopesMap
      ),
    [spec, liveConnections, acknowledgedCategories, missingScopesMap]
  );

  const accessedResources = React.useMemo(
    () => describeAccessedFilesAndResources(spec),
    [spec]
  );

  const whatWillChange = React.useMemo(
    () => summarizeWhatInformationChanges(spec),
    [spec]
  );

  const computedPermissions = React.useMemo(
    () =>
      recomputePermissionsForWorkflow(
        spec.requiredGoogleIntegrations,
        spec.orderedActions,
        spec.triggerType
      ),
    [spec.requiredGoogleIntegrations, spec.orderedActions, spec.triggerType]
  );

  const approvalGatedSteps = React.useMemo(
    () =>
      spec.orderedActions.filter((step) =>
        actionCreatesApprovalTask(step, spec.instructionSummary)
      ),
    [spec.orderedActions, spec.instructionSummary]
  );

  const syncServicesAndPermissions = React.useCallback(
    (
      nextActions: StructuredOrderedAction[],
      nextTriggerType: AllowedTriggerId,
      explicitServices?: GoogleServiceId[]
    ): {
      services: GoogleServiceId[];
      actions: StructuredOrderedAction[];
    } => {
      const numbered = nextActions.map((a, idx) => ({
        ...a,
        stepNumber: idx + 1,
      }));
      const derived = new Set<GoogleServiceId>(explicitServices ?? []);
      const trigDef = TRIGGER_BY_ID[nextTriggerType];
      if (trigDef && trigDef.serviceId !== 'schedule') {
        derived.add(trigDef.serviceId);
      }
      for (const step of numbered) {
        derived.add(step.serviceId);
        if (step.actionType === 'sheets_generate_summary_report') {
          const destRaw = step.config?.reportDestination;
          const destText = Array.isArray(destRaw)
            ? destRaw.join(',')
            : typeof destRaw === 'string'
              ? destRaw
              : '';
          if (/\b(drive_doc|drive|google_doc)\b/i.test(destText)) {
            derived.add('drive');
          }
          if (/\b(gmail_email|gmail|email)\b/i.test(destText)) {
            derived.add('gmail');
          }
        }
      }
      const services = Array.from(derived).slice(0, 4);
      return { services, actions: numbered };
    },
    []
  );

  const handleToggleService = (serviceId: GoogleServiceId) => {
    setSpec((prev) => {
      const exists = prev.requiredGoogleIntegrations.includes(serviceId);
      const nextServices = exists
        ? prev.requiredGoogleIntegrations.filter((id) => id !== serviceId)
        : [...prev.requiredGoogleIntegrations, serviceId];
      return {
        ...prev,
        requiredGoogleIntegrations: nextServices,
      };
    });
  };

  const handleToggleApprovalCategory = (cat: SensitiveApprovalCategory) => {
    setAcknowledgedCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]
    );
  };

  const handleReanalyseInstruction = async () => {
    const clean = spec.instructionSummary.trim();
    if (clean.length < 8 || isReanalysing) return;
    setIsReanalysing(true);
    setReanalyseError(null);

    try {
      const res = await fetch('/api/automations/plan', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          messages: [{ role: 'user', text: clean }],
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as Partial<
        PlanAutomationResponse & { error?: string }
      >;

      if (!res.ok || !payload.decision) {
        setReanalyseError(
          payload.error ||
            'Could not re-analyse the updated instruction. You can still edit steps manually below.'
        );
        return;
      }

      if (payload.decision === 'clarify') {
        setReanalyseError(
          payload.clarificationQuestion ||
            'Add a bit more detail (such as which folder, spreadsheet, or trigger) so FlowPilot can update the steps.'
        );
        return;
      }

      if (payload.decision === 'unsupported') {
        setReanalyseError(
          payload.unsupportedReason ||
            'That updated instruction includes an unsupported action or external app.'
        );
        return;
      }

      if (payload.workflow) {
        setSpec({
          ...payload.workflow,
          id: spec.id,
          workflowName: spec.workflowName.trim() || payload.workflow.workflowName,
        });
        setEditingInstruction(false);
        setTestReport(null);
      }
    } catch (err) {
      setReanalyseError(
        err instanceof Error
          ? err.message
          : 'Network error while updating your automation plan.'
      );
    } finally {
      setIsReanalysing(false);
    }
  };

  const handleUpdateStep = (
    stepNumber: number,
    patch: {
      actionType?: AllowedActionId;
      description?: string;
      config?: StructuredOrderedAction['config'];
    }
  ) => {
    setSpec((prev) => {
      const nextRaw = prev.orderedActions.map((step) => {
        if (step.stepNumber !== stepNumber) return step;
        const nextType = patch.actionType ?? step.actionType;
        const def = ACTION_BY_ID[nextType];
        const changedType = nextType !== step.actionType;
        return {
          ...step,
          actionType: nextType,
          serviceId: def.serviceId,
          label: def.label,
          description:
            patch.description !== undefined
              ? patch.description
              : changedType
                ? def.description
                : step.description,
          config:
            patch.config !== undefined
              ? patch.config
              : changedType
                ? {}
                : step.config,
        };
      });

      const { services, actions } = syncServicesAndPermissions(
        nextRaw,
        prev.triggerType,
        prev.requiredGoogleIntegrations
      );

      // Sync destination resources when user fills in folder/spreadsheet names inside action config
      const updatedDestinations = [...prev.destinationResources];
      for (const act of actions) {
        const targetVal =
          (typeof act.config.destinationFolder === 'string' &&
            act.config.destinationFolder.trim()) ||
          (typeof act.config.targetFolder === 'string' &&
            act.config.targetFolder.trim()) ||
          (typeof act.config.spreadsheetName === 'string' &&
            act.config.spreadsheetName.trim()) ||
          (typeof act.config.calendarName === 'string' &&
            act.config.calendarName.trim());

        if (targetVal) {
          const existingIdx = updatedDestinations.findIndex(
            (d) => d.serviceId === act.serviceId
          );
          if (existingIdx >= 0) {
            updatedDestinations[existingIdx] = {
              ...updatedDestinations[existingIdx],
              targetName: targetVal,
            };
          } else {
            updatedDestinations.push({
              serviceId: act.serviceId,
              resourceType:
                act.serviceId === 'drive'
                  ? 'Google Drive folder'
                  : act.serviceId === 'sheets'
                    ? 'Google Spreadsheet'
                    : act.serviceId === 'calendar'
                      ? 'Google Calendar'
                      : 'Gmail mailbox',
              targetName: targetVal,
              detail: `Used by step "${act.label}".`,
            });
          }
        }
      }

      return {
        ...prev,
        requiredGoogleIntegrations: services,
        orderedActions: actions,
        destinationResources: updatedDestinations,
      };
    });
    setTestReport(null);
  };

  const handleMoveStep = (index: number, direction: -1 | 1) => {
    setSpec((prev) => {
      const targetIndex = index + direction;
      if (targetIndex < 0 || targetIndex >= prev.orderedActions.length) {
        return prev;
      }
      const copy = [...prev.orderedActions];
      const [moved] = copy.splice(index, 1);
      copy.splice(targetIndex, 0, moved);
      return {
        ...prev,
        orderedActions: copy.map((step, idx) => ({
          ...step,
          stepNumber: idx + 1,
        })),
      };
    });
    setEditingStepNumber(null);
  };

  const handleRemoveStep = (stepNumber: number) => {
    setSpec((prev) => {
      const remaining = prev.orderedActions
        .filter((s) => s.stepNumber !== stepNumber)
        .map((s, idx) => ({ ...s, stepNumber: idx + 1 }));
      return {
        ...prev,
        orderedActions: remaining,
      };
    });
    if (editingStepNumber === stepNumber) {
      setEditingStepNumber(null);
    }
    setTestReport(null);
  };

  const handleAddActionStep = () => {
    const def = ACTION_BY_ID[newActionToAdd];
    if (!def) return;
    setSpec((prev) => {
      if (prev.orderedActions.length >= 8) return prev;
      const newStep: StructuredOrderedAction = {
        stepNumber: prev.orderedActions.length + 1,
        actionType: def.id,
        serviceId: def.serviceId,
        label: def.label,
        description: def.description,
        config: {},
      };
      const nextActions = [...prev.orderedActions, newStep];
      const { services, actions } = syncServicesAndPermissions(
        nextActions,
        prev.triggerType,
        prev.requiredGoogleIntegrations
      );
      return {
        ...prev,
        requiredGoogleIntegrations: services,
        orderedActions: actions,
      };
    });
    setShowAddActionPicker(false);
    setEditingStepNumber(spec.orderedActions.length + 1);
    setTestReport(null);
  };

  const handleAddCondition = () => {
    const clean = newConditionDraft.trim().slice(0, 240);
    if (clean.length < 3) return;
    setSpec((prev) => ({
      ...prev,
      conditions: [...prev.conditions, clean].slice(0, 8),
    }));
    setNewConditionDraft('');
  };

  const handleRemoveCondition = (idx: number) => {
    setSpec((prev) => ({
      ...prev,
      conditions: prev.conditions.filter((_, i) => i !== idx),
    }));
  };

  const updateTriggerConfigField = (
    key: string,
    value: string | number | boolean | undefined
  ) => {
    setSpec((prev) => {
      const nextCfg = { ...prev.triggerConfig };
      if (
        value === undefined ||
        (typeof value === 'string' && value.trim() === '') ||
        (typeof value === 'number' && !Number.isFinite(value))
      ) {
        delete nextCfg[key];
      } else {
        nextCfg[key] = value;
      }
      return {
        ...prev,
        triggerConfig: nextCfg,
      };
    });
    setTestReport(null);
  };

  const getCalendarPref = React.useCallback(
    (key: string): string | number | boolean | undefined => {
      for (const act of spec.orderedActions) {
        if (act.serviceId === 'calendar' && act.config[key] !== undefined) {
          const val = act.config[key];
          if (Array.isArray(val)) return val.join(', ');
          return val as string | number | boolean;
        }
      }
      const trigVal = spec.triggerConfig[key];
      if (trigVal !== undefined) {
        if (Array.isArray(trigVal)) return trigVal.join(', ');
        return trigVal as string | number | boolean;
      }
      if (key === 'timeZone' && typeof spec.triggerConfig.timezoneHint === 'string') {
        return spec.triggerConfig.timezoneHint;
      }
      return undefined;
    },
    [spec.orderedActions, spec.triggerConfig]
  );

  const applyCalendarPreferencePatch = React.useCallback(
    (patch: Record<string, string | number | boolean | undefined>) => {
      const TRIGGER_CALENDAR_KEYS = new Set([
        'calendarId',
        'calendarName',
        'calendarAccountEmail',
        'timeZone',
        'workingHoursStart',
        'workingHoursEnd',
        'workingDays',
        'durationMinutes',
        'bufferMinutes',
        'lookaheadHours',
      ]);

      setSpec((prev) => {
        const nextActions = prev.orderedActions.map((step) => {
          if (step.serviceId !== 'calendar') return step;
          const allowedSet = new Set(
            ACTION_BY_ID[step.actionType]?.allowedConfigKeys ?? []
          );
          const nextCfg = { ...step.config };
          for (const [k, raw] of Object.entries(patch)) {
            if (!allowedSet.has(k)) continue;
            if (
              raw === undefined ||
              (typeof raw === 'string' && raw.trim() === '') ||
              (typeof raw === 'number' && !Number.isFinite(raw))
            ) {
              delete nextCfg[k];
            } else {
              nextCfg[k] = raw;
            }
          }
          // Safeguard: SafeConfigMapSchema accepts at most 12 entries
          const entries = Object.entries(nextCfg);
          if (entries.length > 12) {
            return {
              ...step,
              config: Object.fromEntries(entries.slice(0, 12)),
            };
          }
          return { ...step, config: nextCfg };
        });

        const nextTrigCfg = { ...prev.triggerConfig };
        if (prev.triggerType.startsWith('calendar_')) {
          for (const [k, raw] of Object.entries(patch)) {
            if (!TRIGGER_CALENDAR_KEYS.has(k)) continue;
            if (
              raw === undefined ||
              (typeof raw === 'string' && raw.trim() === '') ||
              (typeof raw === 'number' && !Number.isFinite(raw))
            ) {
              delete nextTrigCfg[k];
            } else {
              nextTrigCfg[k] = raw;
            }
          }
        } else if (
          prev.triggerType === 'scheduled_interval' &&
          'timeZone' in patch
        ) {
          const tzVal = patch.timeZone;
          if (typeof tzVal === 'string' && tzVal.trim()) {
            nextTrigCfg.timezoneHint = tzVal.trim();
          } else {
            delete nextTrigCfg.timezoneHint;
          }
        }
        const trigEntries = Object.entries(nextTrigCfg);
        const boundedTrigCfg =
          trigEntries.length > 12
            ? Object.fromEntries(trigEntries.slice(0, 12))
            : nextTrigCfg;

        const nextDestinations = [...prev.destinationResources];
        if (typeof patch.calendarName === 'string' && patch.calendarName.trim()) {
          const idx = nextDestinations.findIndex((d) => d.serviceId === 'calendar');
          if (idx >= 0) {
            nextDestinations[idx] = {
              ...nextDestinations[idx],
              targetName: patch.calendarName.trim(),
            };
          } else {
            nextDestinations.push({
              serviceId: 'calendar',
              resourceType: 'Google Calendar',
              targetName: patch.calendarName.trim(),
              detail: 'Target Google Calendar for schedule & events.',
            });
          }
        }

        return {
          ...prev,
          triggerConfig: boundedTrigCfg,
          orderedActions: nextActions,
          destinationResources: nextDestinations,
        };
      });
      setTestReport(null);
    },
    []
  );

  const handleTestWorkflow = async () => {
    setIsTesting(true);
    setTestError(null);
    try {
      const res = await fetch('/api/workflows/test', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          workflowName: spec.workflowName,
          instruction: spec.instructionSummary,
          services: spec.requiredGoogleIntegrations,
          orderedActions: spec.orderedActions,
          destinationResources: spec.destinationResources,
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        report?: WorkflowTestReport;
        connections?: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
        error?: string;
      };

      if (!res.ok || !payload.report) {
        setTestError(
          payload.error || 'Could not test this workflow right now.'
        );
        return;
      }

      setTestReport(payload.report);
      if (payload.connections) {
        setLiveConnections(payload.connections);
      }
    } catch (err) {
      setTestError(
        err instanceof Error
          ? err.message
          : 'Network error while testing this workflow.'
      );
    } finally {
      setIsTesting(false);
    }
  };

  const handleDecideApprovalTask = async (
    taskId: string,
    decision: 'approved' | 'rejected'
  ) => {
    setBusyTaskIds((prev) => ({ ...prev, [taskId]: true }));
    setTaskFeedback(null);
    const res = await decideApprovalTask(uid, taskId, decision);
    setBusyTaskIds((prev) => {
      const next = { ...prev };
      delete next[taskId];
      return next;
    });

    if (!res.ok) {
      setTaskFeedback(res.error || 'Could not update approval task.');
      return;
    }

    setApprovalTasks((prev) =>
      prev.map((t) =>
        t.id === taskId
          ? { ...t, status: decision, decidedAtMs: Date.now() }
          : t
      )
    );
    setTaskFeedback(
      decision === 'approved'
        ? 'Approval task confirmed.'
        : 'Approval task declined — that action will not run.'
    );
  };

  const handleSaveOrActivate = async (targetStatus: WorkflowStatus) => {
    setSaveError(null);

    if (targetStatus === 'active' && !completeness.canActivate) {
      setSaveError(
        completeness.blockingIssues[0]?.message ||
          'Finish all required fields, Google connections, and approvals before activating.'
      );
      return;
    }

    setSavingMode(targetStatus);
    const syncedPlan: StructuredWorkflowSpec = {
      ...spec,
      approvalRequirements: {
        ...spec.approvalRequirements,
        requiresExplicitActivation: true,
        requiresHumanReviewBeforeExecution: approvalGatedSteps.length > 0,
        permissions: computedPermissions,
      },
    };

    try {
      let persistedWorkflow: WorkflowItem | null = null;
      let permNotice = false;

      if (draftWorkflowId) {
        const res = await updateUserWorkflow(uid, draftWorkflowId, {
          name: syncedPlan.workflowName,
          instruction: syncedPlan.instructionSummary,
          services: syncedPlan.requiredGoogleIntegrations,
          status: targetStatus,
          triggerType: syncedPlan.triggerType,
          riskLevel: syncedPlan.riskClassification.level,
          scheduleLabel: syncedPlan.executionSchedule.intervalLabel,
          workflowPlan: syncedPlan,
          approvedSensitiveCategories: acknowledgedCategories,
        });

        if (!res.ok) {
          setSaveError(res.error || 'Could not update workflow.');
          return;
        }
        permNotice = res.permissionError;
        persistedWorkflow = {
          uid,
          id: draftWorkflowId,
          name: syncedPlan.workflowName.trim(),
          instruction: syncedPlan.instructionSummary.trim(),
          services: syncedPlan.requiredGoogleIntegrations,
          status: targetStatus,
          triggerType: syncedPlan.triggerType,
          riskLevel: syncedPlan.riskClassification.level,
          scheduleLabel: syncedPlan.executionSchedule.intervalLabel,
          workflowPlan: syncedPlan,
          approvedSensitiveCategories: acknowledgedCategories,
          approvedAtMs: targetStatus === 'active' ? Date.now() : undefined,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        };
      } else {
        const res = await createUserWorkflow(uid, {
          name: syncedPlan.workflowName,
          instruction: syncedPlan.instructionSummary,
          services: syncedPlan.requiredGoogleIntegrations,
          status: targetStatus,
          triggerType: syncedPlan.triggerType,
          riskLevel: syncedPlan.riskClassification.level,
          scheduleLabel: syncedPlan.executionSchedule.intervalLabel,
          workflowPlan: syncedPlan,
          approvedSensitiveCategories: acknowledgedCategories,
        });

        if (res.error || !res.workflow) {
          setSaveError(res.error || 'Could not save workflow.');
          return;
        }
        permNotice = res.permissionError;
        persistedWorkflow = res.workflow;
      }

      // If activating a workflow that contains approval-gated operations (and no pending tasks exist yet),
      // create explicit Approval Tasks rather than allowing silent execution on sensitive actions.
      if (
        targetStatus === 'active' &&
        persistedWorkflow &&
        approvalGatedSteps.length > 0 &&
        approvalTasks.filter((t) => t.status === 'pending').length === 0
      ) {
        const taskPayloads = approvalGatedSteps.slice(0, 4).map((step) => {
          const matchingDest = syncedPlan.destinationResources.find(
            (d) =>
              d.serviceId === step.serviceId &&
              !isPlaceholderTargetValue(d.targetName)
          );
          const targetResource =
            matchingDest?.targetName ||
            `${GOOGLE_INTEGRATION_BY_ID[step.serviceId].name} workspace`;

          const category =
            completeness.sensitiveRequirements[0]?.category ??
            'modify_sensitive_records';

          return {
            actionType: step.actionType,
            actionLabel: step.label,
            serviceId: step.serviceId,
            category,
            summary: `Ready to review before "${step.label}" applies changes to ${targetResource}.`,
            targetResource,
          };
        });

        const taskRes = await createApprovalTasksForWorkflow(
          uid,
          { id: persistedWorkflow.id, name: persistedWorkflow.name },
          taskPayloads
        );
        if (taskRes.created.length > 0) {
          setApprovalTasks((prev) => [...taskRes.created, ...prev]);
        }
        if (taskRes.permissionError) {
          permNotice = true;
        }
      }

      let scheduleWarning: string | null = null;
      if (persistedWorkflow) {
        try {
          const scheduleRes = await fetch('/api/schedules', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'FlowPilot',
            },
            body: JSON.stringify({
              workflowId: persistedWorkflow.id,
              config: extractScheduleConfigFromSpec(
                syncedPlan,
                browserTimeZone
              ),
              activate: targetStatus === 'active',
            }),
          });
          if (!scheduleRes.ok) {
            const payload = (await scheduleRes.json().catch(() => ({}))) as {
              error?: string;
            };
            scheduleWarning =
              payload.error ||
              'The workflow was saved, but its backend schedule could not be synced yet. Open the dashboard to verify or run it manually.';
          }
        } catch {
          scheduleWarning =
            'The workflow was saved, but we could not reach the server to sync its schedule. Open the dashboard to verify or run it manually.';
        }

        if (targetStatus === 'active') {
          const usesGmailArrival =
            syncedPlan.triggerType.startsWith('gmail_') ||
            syncedPlan.requiredGoogleIntegrations.includes('gmail');
          if (usesGmailArrival) {
            fetch('/api/integrations/google/gmail/watch', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Requested-With': 'FlowPilot',
              },
              body: JSON.stringify({}),
            }).catch(() => {});
          }
          fetch('/api/engine/triggers', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'FlowPilot',
            },
            body: JSON.stringify({ forceAllActive: false, drainQueue: true }),
          }).catch(() => {});
        }
      }

      setSavedPermissionNotice(permNotice);
      setSavedScheduleWarning(scheduleWarning);
      setSavedWorkflow(persistedWorkflow);
      onSaved?.(persistedWorkflow);
    } catch (err) {
      setSaveError(
        err instanceof Error ? err.message : 'Unable to save workflow.'
      );
    } finally {
      setSavingMode(null);
    }
  };

  if (savedWorkflow) {
    return (
      <div className="space-y-6">
        <Surface tone="sage" padding="lg" className="space-y-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-surface border border-sage-border text-sage">
              <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-[20px] font-bold tracking-[-0.02em] text-ink">
                {savedWorkflow.status === 'active'
                  ? 'Automation approved and activated'
                  : 'Saved safely as a draft'}
              </h2>
              <p className="text-[14px] text-ink-secondary leading-relaxed">
                <span className="font-semibold text-ink">
                  {savedWorkflow.name}
                </span>{' '}
                {savedWorkflow.status === 'active'
                  ? approvalGatedSteps.length > 0
                    ? 'is now active. Any step marked for manual review will create an approval task instead of running silently.'
                    : 'is now active and ready to run automatically when matching activity arrives.'
                  : 'is saved as a draft and will not touch any files, emails, or calendars until you come back to approve and activate it.'}
              </p>
            </div>
          </div>

          {savedPermissionNotice && (
            <AuthAlert
              tone="info"
              title="Publish updated Firestore rules"
              message="Publish the latest firestore.rules in your Firebase Console (flowpilot-7f0de) so full workflow plans and approval tasks store natively across sessions."
            />
          )}

          {savedScheduleWarning && (
            <AuthAlert
              tone="error"
              title="Schedule sync needs attention"
              message={savedScheduleWarning}
            />
          )}

          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 pt-2">
            <Link
              href="/dashboard?tab=automations"
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-accent px-4 text-[14px] font-semibold text-white hover:bg-accent-hover transition-colors whitespace-nowrap"
            >
              <span>Open Automations</span>
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
            </Link>
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={() => setSavedWorkflow(null)}
            >
              Continue reviewing
            </Button>
            {onResetAndCreateAnother && (
              <Button
                type="button"
                variant="ghost"
                size="md"
                onClick={onResetAndCreateAnother}
              >
                Create another automation
              </Button>
            )}
          </div>
        </Surface>
      </div>
    );
  }

  const pendingTasks = approvalTasks.filter((t) => t.status === 'pending');

  return (
    <div className="space-y-6">
      {/* Top Bar Back Control */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <button
          type="button"
          onClick={onBackToConversation}
          className="inline-flex min-h-[44px] items-center gap-2 text-[14px] font-semibold text-ink-secondary hover:text-ink transition-colors"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>{backButtonLabel}</span>
        </button>
        <div className="flex items-center gap-2 text-[13px] text-ink-muted">
          <span className="font-semibold text-ink">
            {initialWorkflowStatus === 'active'
              ? 'Active automation'
              : initialWorkflowStatus === 'paused'
                ? 'Paused automation'
                : 'Draft — not running'}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {completeness.canActivate
              ? 'Ready to activate'
              : `${completeness.blockingIssues.length} item${
                  completeness.blockingIssues.length === 1 ? '' : 's'
                } to finish`}
          </span>
        </div>
      </div>

      {/* Plain-Language Overview Header */}
      <section className="space-y-2">
        <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] leading-[1.15] text-ink">
          Review before turning this on
        </h2>
        <p className="text-[15px] text-ink-secondary leading-relaxed max-w-2xl">
          Here is exactly what{' '}
          <span className="font-semibold text-ink">{spec.workflowName}</span>{' '}
          will read, change, and ask you to approve. Nothing runs until you test
          or activate it below.
        </p>
      </section>

      {saveError && <AuthAlert tone="error" message={saveError} />}

      {completeness.coverageWarnings.length > 0 && (
        <Surface tone="accent" padding="md" className="space-y-2">
          <div className="flex items-start gap-2.5">
            <AlertTriangle
              className="h-4 w-4 text-accent shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <p className="text-[13px] font-bold text-ink">
                Scope &amp; capability notes
              </p>
              <ul className="space-y-1 text-[13px] text-ink-secondary leading-relaxed">
                {completeness.coverageWarnings.map((note, idx) => (
                  <li key={idx}>{note}</li>
                ))}
              </ul>
            </div>
          </div>
        </Surface>
      )}

      {/* 1. Automation Name & Instruction (with Edit Instruction) */}
      <Surface tone="paper" padding="lg" className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 min-w-0 flex-1">
            <p className="text-[12px] font-semibold text-ink-muted">
              Automation name &amp; instruction
            </p>
            <h3 className="text-[18px] font-bold text-ink">
              {spec.workflowName}
            </h3>
            <p className="text-[14px] text-ink-secondary leading-relaxed">
              {spec.instructionSummary}
            </p>
          </div>
          <Button
            type="button"
            variant={editingInstruction ? 'outline' : 'ghost'}
            size="sm"
            leftIcon={<Edit3 className="h-3.5 w-3.5" />}
            onClick={() => {
              setEditingInstruction((prev) => !prev);
              setReanalyseError(null);
            }}
            className="shrink-0"
          >
            {editingInstruction ? 'Done editing' : 'Edit instruction'}
          </Button>
        </div>

        {editingInstruction && (
          <div className="border-t border-border pt-4 space-y-4">
            <Input
              label="Automation name"
              value={spec.workflowName}
              onChange={(e) =>
                setSpec((prev) => ({ ...prev, workflowName: e.target.value }))
              }
              maxLength={120}
              required
            />

            <Textarea
              label="Plain-English instruction"
              hint="Describe what should happen in everyday language. You can save your wording or ask AI to refresh the steps."
              value={spec.instructionSummary}
              onChange={(e) =>
                setSpec((prev) => ({
                  ...prev,
                  instructionSummary: e.target.value,
                }))
              }
              maxChars={500}
              currentLength={spec.instructionSummary.length}
              rows={3}
              required
            />

            {reanalyseError && (
              <AuthAlert tone="error" message={reanalyseError} />
            )}

            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                leftIcon={<Sparkles className="h-3.5 w-3.5 text-accent" />}
                loading={isReanalysing}
                disabled={spec.instructionSummary.trim().length < 8}
                onClick={handleReanalyseInstruction}
              >
                Update steps from instruction with AI
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setEditingInstruction(false)}
              >
                Keep manual edits
              </Button>
            </div>
          </div>
        )}
      </Surface>

      {/* 2. Warnings for Potentially Risky Operations */}
      {completeness.sensitiveRequirements.length > 0 && (
        <Surface tone="accent" padding="lg" className="space-y-3">
          <div className="flex items-start gap-3">
            <ShieldAlert
              className="h-5 w-5 text-accent shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h3 className="text-[15px] font-bold text-ink">
                Heads up: this automation involves sensitive actions
              </h3>
              <p className="text-[13px] text-ink-secondary leading-relaxed">
                {approvalGatedSteps.length > 0
                  ? 'Instead of performing manual-review changes silently, FlowPilot pauses those steps and creates an Approval Task for you to confirm.'
                  : 'Review the permissions and safeguards below carefully before activating automatic execution.'}
              </p>
            </div>
          </div>

          <ul className="space-y-2 pt-1">
            {completeness.sensitiveRequirements.map((req) => (
              <li
                key={req.category}
                className="flex items-start gap-2.5 text-[13px] text-ink leading-relaxed"
              >
                <AlertTriangle
                  className="h-4 w-4 text-accent shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <div>
                  <span className="font-semibold">{req.title}:</span>{' '}
                  <span className="text-ink-secondary">{req.warning}</span>
                </div>
              </li>
            ))}
          </ul>
        </Surface>
      )}

      {/* 3. Trigger, Execution Frequency & Conditions */}
      <Surface
        tone="paper"
        padding="none"
        className="divide-y divide-border overflow-hidden"
      >
        {/* Trigger */}
        <div className="p-4 sm:p-5 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-accent text-accent">
                <Zap className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <p className="text-[12px] font-semibold text-ink-muted">
                  What starts it (Trigger)
                </p>
                <p className="text-[15px] font-semibold text-ink">
                  {spec.triggerLabel}
                </p>
                <p className="text-[13px] text-ink-secondary">
                  {TRIGGER_BY_ID[spec.triggerType]?.description}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setEditingTrigger((prev) => !prev)}
            >
              {editingTrigger ? 'Done' : 'Change'}
            </Button>
          </div>

          {Object.entries(spec.triggerConfig).length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pl-12">
              {Object.entries(spec.triggerConfig).map(([k, v]) => (
                <div
                  key={k}
                  className="rounded-lg border border-border bg-canvas/70 px-3 py-2"
                >
                  <p className="text-[11px] font-medium text-ink-muted">
                    {formatConfigKeyLabel(k)}
                  </p>
                  <p className="text-[13px] font-medium text-ink break-words">
                    {formatConfigValue(v)}
                  </p>
                </div>
              ))}
            </div>
          )}

          {editingTrigger && (
            <div className="pl-12 pt-2 space-y-3">
              <label className="block space-y-1.5">
                <span className="text-[13px] font-semibold text-ink">
                  Choose what triggers this automation
                </span>
                <select
                  value={spec.triggerType}
                  onChange={(e) => {
                    const nextTrig = e.target.value as AllowedTriggerId;
                    const def = TRIGGER_BY_ID[nextTrig];
                    if (!def) return;
                    setSpec((prev) => ({
                      ...prev,
                      triggerType: nextTrig,
                      triggerLabel: def.label,
                      triggerConfig: {},
                    }));
                  }}
                  className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[14px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {ALLOWED_TRIGGER_CATALOGUE.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label} — {t.description}
                    </option>
                  ))}
                </select>
              </label>

              {spec.triggerType.startsWith('gmail_') && (
                <div className="rounded-xl border border-border bg-canvas/70 p-3.5 space-y-3">
                  <p className="text-[12px] font-semibold text-ink-muted">
                    Gmail matching conditions
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Input
                      label="Sender filter"
                      placeholder="e.g. billing@vendor.com or @client.com"
                      value={
                        typeof spec.triggerConfig.senderFilter === 'string'
                          ? spec.triggerConfig.senderFilter
                          : ''
                      }
                      onChange={(e) =>
                        updateTriggerConfigField('senderFilter', e.target.value)
                      }
                    />
                    <Input
                      label="Subject filter"
                      placeholder="e.g. Invoice or Renewal"
                      value={
                        typeof spec.triggerConfig.subjectFilter === 'string'
                          ? spec.triggerConfig.subjectFilter
                          : typeof spec.triggerConfig.subjectKeywords === 'string'
                            ? spec.triggerConfig.subjectKeywords
                            : ''
                      }
                      onChange={(e) =>
                        updateTriggerConfigField('subjectFilter', e.target.value)
                      }
                    />
                    <Input
                      label="Body & email keywords"
                      placeholder="e.g. urgent, statement, PO#"
                      value={
                        typeof spec.triggerConfig.keywords === 'string'
                          ? spec.triggerConfig.keywords
                          : ''
                      }
                      onChange={(e) =>
                        updateTriggerConfigField('keywords', e.target.value)
                      }
                    />
                    <Input
                      label="Attachment types"
                      placeholder="e.g. pdf, csv, docx"
                      value={
                        typeof spec.triggerConfig.attachmentTypes === 'string'
                          ? spec.triggerConfig.attachmentTypes
                          : typeof spec.triggerConfig.fileExtensions === 'string'
                            ? spec.triggerConfig.fileExtensions
                            : ''
                      }
                      onChange={(e) =>
                        updateTriggerConfigField(
                          'attachmentTypes',
                          e.target.value
                        )
                      }
                    />
                    <label className="block space-y-1.5">
                      <span className="text-[13px] font-semibold text-ink">
                        Gmail category filter
                      </span>
                      <select
                        value={
                          typeof spec.triggerConfig.categoryFilter === 'string'
                            ? spec.triggerConfig.categoryFilter
                            : ''
                        }
                        onChange={(e) =>
                          updateTriggerConfigField(
                            'categoryFilter',
                            e.target.value || undefined
                          )
                        }
                        className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <option value="">All inbox categories</option>
                        <option value="promotions">
                          Promotions (promotional emails)
                        </option>
                        <option value="social">Social</option>
                        <option value="updates">Updates</option>
                        <option value="forums">Forums</option>
                      </select>
                    </label>
                    {spec.triggerType === 'gmail_thread_unanswered' && (
                      <Input
                        label="Follow-up wait threshold (hours)"
                        type="number"
                        min={1}
                        max={720}
                        placeholder="48"
                        value={
                          typeof spec.triggerConfig.waitHours === 'number'
                            ? String(spec.triggerConfig.waitHours)
                            : ''
                        }
                        onChange={(e) => {
                          const num = Number.parseInt(e.target.value, 10);
                          updateTriggerConfigField(
                            'waitHours',
                            e.target.value.trim() && Number.isFinite(num)
                              ? Math.max(1, Math.min(720, num))
                              : undefined
                          );
                        }}
                      />
                    )}
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1 text-[13px] text-ink">
                    <label className="inline-flex min-h-[44px] items-center gap-1 -ml-2 pr-2 cursor-pointer touch-manipulation select-none">
                      <TouchCheckbox
                        checked={
                          spec.triggerConfig.invoiceOnly === true ||
                          spec.triggerConfig.invoiceOnly === 'true'
                        }
                        onChange={(checked) =>
                          updateTriggerConfigField(
                            'invoiceOnly',
                            checked ? true : undefined
                          )
                        }
                      />
                      <span>Invoice &amp; billing emails only</span>
                    </label>
                    <label className="inline-flex min-h-[44px] items-center gap-1 -ml-2 pr-2 cursor-pointer touch-manipulation select-none">
                      <TouchCheckbox
                        checked={
                          spec.triggerConfig.importantOnly === true ||
                          spec.triggerConfig.importantOnly === 'true'
                        }
                        onChange={(checked) =>
                          updateTriggerConfigField(
                            'importantOnly',
                            checked ? true : undefined
                          )
                        }
                      />
                      <span>Important emails only</span>
                    </label>
                    <label className="inline-flex min-h-[44px] items-center gap-1 -ml-2 pr-2 cursor-pointer touch-manipulation select-none">
                      <TouchCheckbox
                        checked={
                          spec.triggerConfig.includeUnreadOnly === true ||
                          spec.triggerConfig.includeUnreadOnly === 'true'
                        }
                        onChange={(checked) =>
                          updateTriggerConfigField(
                            'includeUnreadOnly',
                            checked ? true : undefined
                          )
                        }
                      />
                      <span>Unread emails only</span>
                    </label>
                    <label className="inline-flex min-h-[44px] items-center gap-1 -ml-2 pr-2 cursor-pointer touch-manipulation select-none">
                      <TouchCheckbox
                        checked={
                          spec.triggerConfig.allMatching === true ||
                          spec.triggerConfig.allMatching === 'true'
                        }
                        onChange={(checked) =>
                          updateTriggerConfigField(
                            'allMatching',
                            checked ? true : undefined
                          )
                        }
                      />
                      <span>Process every matching email</span>
                    </label>
                  </div>
                </div>
              )}

              {spec.triggerType === 'drive_file_added' && (
                <div className="rounded-xl border border-border bg-canvas/70 p-3.5 space-y-3">
                  <p className="text-[12px] font-semibold text-ink-muted">
                    Google Drive trigger options
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Input
                      label="Watch folder (optional)"
                      placeholder="Leave empty to scan My Drive / Shared Drives"
                      value={
                        typeof spec.triggerConfig.folderName === 'string'
                          ? spec.triggerConfig.folderName
                          : ''
                      }
                      onChange={(e) =>
                        updateTriggerConfigField('folderName', e.target.value)
                      }
                    />
                    <Input
                      label="File types / extensions"
                      placeholder="e.g. pdf, xlsx, csv, docx, image"
                      value={
                        typeof spec.triggerConfig.fileTypes === 'string'
                          ? spec.triggerConfig.fileTypes
                          : ''
                      }
                      onChange={(e) =>
                        updateTriggerConfigField('fileTypes', e.target.value)
                      }
                    />
                  </div>
                  <label className="inline-flex min-h-[44px] items-center gap-1 -ml-2 pr-2 text-[13px] text-ink cursor-pointer touch-manipulation select-none">
                    <TouchCheckbox
                      checked={
                        spec.triggerConfig.includeSharedDrives === true ||
                        spec.triggerConfig.includeSharedDrives === 'true'
                      }
                      onChange={(checked) =>
                        updateTriggerConfigField(
                          'includeSharedDrives',
                          checked ? true : undefined
                        )
                      }
                    />
                    <span>Include Shared Drives</span>
                  </label>
                </div>
              )}

              {spec.triggerType === 'sheets_row_added_or_updated' && (
                <div className="rounded-xl border border-border bg-canvas/70 p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Input
                    label="Spreadsheet name"
                    placeholder="e.g. Expenses or Client Tracker"
                    value={
                      typeof spec.triggerConfig.spreadsheetName === 'string'
                        ? spec.triggerConfig.spreadsheetName
                        : ''
                    }
                    onChange={(e) =>
                      updateTriggerConfigField('spreadsheetName', e.target.value)
                    }
                  />
                  <Input
                    label="Worksheet tab (optional)"
                    placeholder="e.g. Sheet1 or Invoices"
                    value={
                      typeof spec.triggerConfig.sheetTab === 'string'
                        ? spec.triggerConfig.sheetTab
                        : ''
                    }
                    onChange={(e) =>
                      updateTriggerConfigField('sheetTab', e.target.value)
                    }
                  />
                </div>
              )}

              {spec.triggerType.startsWith('calendar_') && (
                <div className="rounded-xl border border-border bg-canvas/70 p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <Input
                    label="Calendar name"
                    placeholder="e.g. Primary calendar"
                    value={
                      typeof spec.triggerConfig.calendarName === 'string'
                        ? spec.triggerConfig.calendarName
                        : ''
                    }
                    onChange={(e) =>
                      updateTriggerConfigField('calendarName', e.target.value)
                    }
                  />
                  <Input
                    label="Lookahead window (hours)"
                    type="number"
                    min={1}
                    max={720}
                    placeholder="24"
                    value={
                      typeof spec.triggerConfig.lookaheadHours === 'number'
                        ? String(spec.triggerConfig.lookaheadHours)
                        : ''
                    }
                    onChange={(e) => {
                      const num = Number.parseInt(e.target.value, 10);
                      updateTriggerConfigField(
                        'lookaheadHours',
                        e.target.value.trim() && Number.isFinite(num)
                          ? Math.max(1, Math.min(720, num))
                          : undefined
                      );
                    }}
                  />
                </div>
              )}

              {spec.triggerType === 'scheduled_interval' && (
                <div className="rounded-xl border border-border bg-canvas/70 p-3.5 grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <Input
                    label="Cadence label"
                    placeholder="e.g. Daily, Weekdays, Weekly, Monthly"
                    value={
                      typeof spec.triggerConfig.cadence === 'string'
                        ? spec.triggerConfig.cadence
                        : ''
                    }
                    onChange={(e) =>
                      updateTriggerConfigField('cadence', e.target.value)
                    }
                  />
                  <Input
                    label="Preferred time"
                    placeholder="e.g. 18:00 or 06:00 PM"
                    value={
                      typeof spec.triggerConfig.timeOfDay === 'string'
                        ? spec.triggerConfig.timeOfDay
                        : ''
                    }
                    onChange={(e) =>
                      updateTriggerConfigField('timeOfDay', e.target.value)
                    }
                  />
                  <Input
                    label="Timezone (optional)"
                    placeholder="e.g. America/New_York or UTC"
                    value={
                      typeof spec.triggerConfig.timezoneHint === 'string'
                        ? spec.triggerConfig.timezoneHint
                        : ''
                    }
                    onChange={(e) =>
                      updateTriggerConfigField('timezoneHint', e.target.value)
                    }
                  />
                </div>
              )}
            </div>
          )}

          {hasCalendarInWorkflow && (
            <div className="rounded-xl border border-border bg-canvas/70 p-4 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-[12px] font-semibold text-ink-muted">
                    Google Calendar scheduling &amp; timezone preferences
                  </p>
                  <p className="text-[12px] text-ink-secondary">
                    Used to check availability, detect conflicts, and schedule in your local time zone before asking approval.
                  </p>
                </div>
                {(calendarListState.accountEmail ||
                  liveConnections.calendar?.accountEmail) && (
                  <span className="text-[12px] font-medium text-ink-muted">
                    Account:{' '}
                    <span className="text-ink font-semibold">
                      {calendarListState.accountEmail ||
                        liveConnections.calendar?.accountEmail}
                    </span>
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {calendarListState.calendars.length > 0 ? (
                  <label className="block space-y-1.5">
                    <span className="text-[13px] font-semibold text-ink">
                      Target calendar
                    </span>
                    <select
                      value={
                        typeof getCalendarPref('calendarId') === 'string' &&
                        calendarListState.calendars.some(
                          (c) => c.id === getCalendarPref('calendarId')
                        )
                          ? String(getCalendarPref('calendarId'))
                          : calendarListState.calendars.find((c) => c.primary)
                              ?.id ??
                            calendarListState.calendars[0]?.id ??
                            'primary'
                      }
                      onChange={(e) => {
                        const chosen = calendarListState.calendars.find(
                          (c) => c.id === e.target.value
                        );
                        if (!chosen) return;
                        applyCalendarPreferencePatch({
                          calendarId: chosen.id,
                          calendarName: chosen.summary,
                          calendarAccountEmail:
                            chosen.accountEmail ??
                            calendarListState.accountEmail ??
                            undefined,
                          timeZone: chosen.timeZone,
                        });
                      }}
                      className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {calendarListState.calendars.map((cal) => (
                        <option key={cal.id} value={cal.id}>
                          {cal.summary}
                          {cal.primary ? ' (Primary)' : ''} · {cal.timeZone}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <Input
                    label="Target calendar name or ID"
                    placeholder="Primary calendar"
                    value={String(
                      getCalendarPref('calendarName') ??
                        getCalendarPref('calendarId') ??
                        ''
                    )}
                    onChange={(e) =>
                      applyCalendarPreferencePatch({
                        calendarName: e.target.value,
                      })
                    }
                  />
                )}

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="calendar-timezone-select"
                      className="text-[13px] font-semibold text-ink"
                    >
                      Local time zone
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        try {
                          const browserTz =
                            Intl.DateTimeFormat().resolvedOptions().timeZone;
                          if (browserTz) {
                            applyCalendarPreferencePatch({
                              timeZone: browserTz,
                            });
                          }
                        } catch {
                          // Ignore browser Intl lookup failure
                        }
                      }}
                      className="text-[11px] font-semibold text-accent hover:underline cursor-pointer"
                    >
                      Use browser time zone
                    </button>
                  </div>
                  <select
                    id="calendar-timezone-select"
                    value={(() => {
                      const cur = String(getCalendarPref('timeZone') ?? '');
                      if (
                        cur &&
                        (COMMON_IANA_TIMEZONES as readonly string[]).includes(
                          cur
                        )
                      ) {
                        return cur;
                      }
                      return cur ? '__custom__' : 'America/Los_Angeles';
                    })()}
                    onChange={(e) => {
                      if (e.target.value !== '__custom__') {
                        applyCalendarPreferencePatch({
                          timeZone: e.target.value,
                        });
                      }
                    }}
                    className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {COMMON_IANA_TIMEZONES.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                    {(() => {
                      const cur = String(getCalendarPref('timeZone') ?? '');
                      if (
                        cur &&
                        !(COMMON_IANA_TIMEZONES as readonly string[]).includes(
                          cur
                        )
                      ) {
                        return (
                          <option value="__custom__">{cur} (Current)</option>
                        );
                      }
                      return null;
                    })()}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <Input
                  label="Working hours start"
                  placeholder="09:00"
                  value={String(getCalendarPref('workingHoursStart') ?? '09:00')}
                  onChange={(e) =>
                    applyCalendarPreferencePatch({
                      workingHoursStart: e.target.value,
                    })
                  }
                />
                <Input
                  label="Working hours end"
                  placeholder="17:00"
                  value={String(getCalendarPref('workingHoursEnd') ?? '17:00')}
                  onChange={(e) =>
                    applyCalendarPreferencePatch({
                      workingHoursEnd: e.target.value,
                    })
                  }
                />
                <label className="block space-y-1.5">
                  <span className="text-[13px] font-semibold text-ink">
                    Working days
                  </span>
                  <select
                    value={String(
                      getCalendarPref('workingDays') ??
                        'Mon, Tue, Wed, Thu, Fri'
                    )}
                    onChange={(e) =>
                      applyCalendarPreferencePatch({
                        workingDays: e.target.value,
                      })
                    }
                    className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <option value="Mon, Tue, Wed, Thu, Fri">
                      Mon – Fri (Weekdays)
                    </option>
                    <option value="Mon, Tue, Wed, Thu, Fri, Sat">
                      Mon – Sat
                    </option>
                    <option value="Sun, Mon, Tue, Wed, Thu, Fri, Sat">
                      Every day (Sun – Sat)
                    </option>
                    {![
                      'Mon, Tue, Wed, Thu, Fri',
                      'Mon, Tue, Wed, Thu, Fri, Sat',
                      'Sun, Mon, Tue, Wed, Thu, Fri, Sat',
                    ].includes(
                      String(
                        getCalendarPref('workingDays') ??
                          'Mon, Tue, Wed, Thu, Fri'
                      )
                    ) && (
                      <option value={String(getCalendarPref('workingDays'))}>
                        {String(getCalendarPref('workingDays'))}
                      </option>
                    )}
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <Input
                  label="Preferred duration (min)"
                  type="number"
                  min={5}
                  max={480}
                  value={String(getCalendarPref('durationMinutes') ?? 30)}
                  onChange={(e) => {
                    const n = Number.parseInt(e.target.value, 10);
                    applyCalendarPreferencePatch({
                      durationMinutes:
                        e.target.value.trim() && Number.isFinite(n)
                          ? Math.max(5, Math.min(480, n))
                          : undefined,
                    });
                  }}
                />
                <Input
                  label="Buffer between meetings (min)"
                  type="number"
                  min={0}
                  max={180}
                  value={String(getCalendarPref('bufferMinutes') ?? 15)}
                  onChange={(e) => {
                    const n = Number.parseInt(e.target.value, 10);
                    applyCalendarPreferencePatch({
                      bufferMinutes:
                        e.target.value.trim() && Number.isFinite(n)
                          ? Math.max(0, Math.min(180, n))
                          : undefined,
                    });
                  }}
                />
                <Input
                  label="Reminder lead time (min)"
                  type="number"
                  min={0}
                  max={40320}
                  value={String(getCalendarPref('reminderMinutes') ?? 15)}
                  onChange={(e) => {
                    const n = Number.parseInt(e.target.value, 10);
                    applyCalendarPreferencePatch({
                      reminderMinutes:
                        e.target.value.trim() && Number.isFinite(n)
                          ? Math.max(0, Math.min(40320, n))
                          : undefined,
                    });
                  }}
                />
                <label className="block space-y-1.5">
                  <span className="text-[13px] font-semibold text-ink">
                    Reminder method
                  </span>
                  <select
                    value={String(
                      (getCalendarPref('reminderMethod') as CalendarReminderMethod) ??
                        'popup'
                    )}
                    onChange={(e) =>
                      applyCalendarPreferencePatch({
                        reminderMethod: e.target.value,
                        useDefaultReminders:
                          e.target.value === 'default' ? true : undefined,
                      })
                    }
                    className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <option value="popup">Notification popup</option>
                    <option value="email">Email reminder</option>
                    <option value="both">Notification &amp; Email</option>
                    <option value="default">Calendar default</option>
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1.5">
                  <span className="text-[13px] font-semibold text-ink">
                    Attendee notifications
                  </span>
                  <select
                    value={String(
                      (getCalendarPref('sendUpdates') as CalendarSendUpdatesMode) ??
                        'all'
                    )}
                    onChange={(e) =>
                      applyCalendarPreferencePatch({
                        sendUpdates: e.target.value,
                      })
                    }
                    className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <option value="all">Notify all attendees by email</option>
                    <option value="externalOnly">
                      Notify external attendees only
                    </option>
                    <option value="none">Do not send update emails</option>
                  </select>
                </label>

                <label className="block space-y-1.5">
                  <span className="text-[13px] font-semibold text-ink">
                    Recurring meeting handling
                  </span>
                  <select
                    value={String(
                      (getCalendarPref('recurringScope') as CalendarRecurringScope) ??
                        'single_instance'
                    )}
                    onChange={(e) =>
                      applyCalendarPreferencePatch({
                        recurringScope: e.target.value,
                      })
                    }
                    className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <option value="single_instance">
                      Edit or cancel only this occurrence
                    </option>
                    <option value="series">
                      Apply to entire recurring series
                    </option>
                  </select>
                </label>
              </div>
            </div>
          )}
        </div>

        {/* Execution Frequency & Persistent Schedule */}
        <div className="p-4 sm:p-5 space-y-3">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-ink-secondary">
              <CalendarClock className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="space-y-3 flex-1 min-w-0">
              <div>
                <p className="text-[12px] font-semibold text-ink-muted">
                  Schedule &amp; execution timing
                </p>
                <p className="text-[13px] text-ink-secondary mt-0.5">
                  Configure one-time, recurring, custom, or event-based execution in your chosen time zone.
                </p>
              </div>
              <ScheduleConfigurator
                value={scheduleConfig}
                onChange={handleScheduleConfigChange}
                schedulerStatus={schedulerStatus}
                allowPastOnceMs={false}
              />
            </div>
          </div>
        </div>

        {/* Plain-English Rules */}
        <div className="p-4 sm:p-5 space-y-4">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-accent">
              <Filter className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="space-y-3 flex-1 min-w-0">
              <div>
                <p className="text-[12px] font-semibold text-ink-muted">
                  Simple rules (When it applies)
                </p>
                <p className="text-[13px] text-ink-secondary mt-0.5">
                  Plain-English rules showing which items this automation handles.
                </p>
              </div>

              {spec.conditions.length === 0 ? (
                <p className="text-[13px] text-danger font-medium">
                  Add at least one condition so FlowPilot knows which items to
                  match.
                </p>
              ) : (
                <ul className="space-y-1.5 pt-1">
                  {spec.conditions.map((cond, idx) => (
                    <li
                      key={idx}
                      className="flex items-start justify-between gap-3 text-[13px] text-ink-secondary leading-relaxed"
                    >
                      <span>{cond}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveCondition(idx)}
                        aria-label={`Remove condition ${idx + 1}`}
                        className="inline-flex min-h-[44px] sm:min-h-[34px] items-center px-2 -mr-2 rounded-lg shrink-0 text-[12px] font-medium text-ink-muted hover:text-danger active:scale-[0.96] touch-manipulation cursor-pointer"
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex flex-col sm:flex-row gap-2 pt-1">
                <input
                  type="text"
                  value={newConditionDraft}
                  onChange={(e) => setNewConditionDraft(e.target.value)}
                  placeholder="Add an extra plain-English note (optional)"
                  aria-label="Add condition"
                  className="flex-1 min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3 text-[13px] text-ink placeholder:text-ink-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={newConditionDraft.trim().length < 3}
                  onClick={handleAddCondition}
                >
                  Add condition
                </Button>
              </div>
            </div>
          </div>
        </div>
      </Surface>

      {/* 4. Google Accounts Involved */}
      <Surface tone="paper" padding="lg" className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[12px] font-semibold text-ink-muted">
              Google accounts involved
            </p>
            <p className="text-[14px] text-ink-secondary mt-0.5">
              Which connected Google services this automation uses.
            </p>
          </div>
          <Link
            href="/connections"
            className="inline-flex min-h-[44px] items-center gap-1 px-2 -mr-2 rounded-lg text-[13px] font-semibold text-accent hover:underline active:scale-[0.96] transition-[transform] duration-150 touch-manipulation"
          >
            <span>Connection Centre</span>
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>

        <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
          {GOOGLE_INTEGRATIONS.map((service) => {
            const selected = spec.requiredGoogleIntegrations.includes(
              service.id
            );
            const conn = liveConnections[service.id];
            const statusMeta = getServiceStatusDisplay(
              conn?.status ?? 'not_connected'
            );
            const missingScopes = missingScopesMap[service.id] ?? [];

            return (
              <motion.button
                key={service.id}
                type="button"
                whileTap={{ scale: 0.99 }}
                transition={SNAPPY_SPRING}
                onClick={() => handleToggleService(service.id)}
                aria-pressed={selected}
                className={cn(
                  'flex w-full min-h-[56px] items-center gap-3 px-4 py-3 text-left transition-colors touch-manipulation cursor-pointer',
                  selected ? 'bg-surface-subtle/75' : 'hover:bg-surface-subtle/40'
                )}
              >
                <GoogleServiceIcon
                  serviceId={service.id}
                  size="sm"
                  muted={!selected}
                />
                <div className="min-w-0 flex-1">
                  <p className="text-[14px] font-semibold text-ink truncate">
                    {service.name}
                  </p>
                  <p className="text-[12px] text-ink-muted truncate">
                    <span className={cn('font-semibold', statusMeta.toneClass)}>
                      {statusMeta.label}
                    </span>
                    {conn?.accountEmail && (
                      <span> · {conn.accountEmail}</span>
                    )}
                  </p>
                  {selected &&
                    conn?.status === 'connected' &&
                    missingScopes.length > 0 && (
                      <p className="text-[12px] text-accent mt-0.5">
                        Needs one extra permission in Connection Centre before
                        activating.
                      </p>
                    )}
                </div>
                <span
                  className={cn(
                    'flex h-5 w-5 shrink-0 items-center justify-center rounded border transition-colors',
                    selected
                      ? 'border-accent bg-accent text-white'
                      : 'border-border-strong bg-surface'
                  )}
                  aria-hidden="true"
                >
                  {selected && <Check className="h-3.5 w-3.5" />}
                </span>
              </motion.button>
            );
          })}
        </div>

        {!completeness.areConnectionsReady && (
          <AuthAlert
            tone="info"
            title="Connect your Google account before activating"
            message="You can save this as a draft now, then connect any missing Google accounts in the Connection Centre before turning it on."
            action={
              <Link
                href="/connections"
                className="inline-flex items-center gap-1 font-semibold underline underline-offset-4 hover:opacity-80"
              >
                <span>Open Connection Centre</span>
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            }
          />
        )}
      </Surface>

      {/* 5. Actions in Execution Order (with Edit Individual Actions) */}
      <Surface tone="paper" padding="lg" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <ListChecks className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />
            <div>
              <p className="text-[12px] font-semibold text-ink-muted">
                Actions in execution order
              </p>
              <p className="text-[13px] text-ink-secondary">
                Step-by-step plan from start to finish. You can edit, reorder,
                or add steps.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            leftIcon={<Plus className="h-3.5 w-3.5" />}
            disabled={spec.orderedActions.length >= 8}
            onClick={() => setShowAddActionPicker((prev) => !prev)}
          >
            Add step
          </Button>
        </div>

        {showAddActionPicker && (
          <div className="rounded-xl border border-border-strong bg-canvas p-4 space-y-3">
            <label className="block space-y-1.5">
              <span className="text-[13px] font-semibold text-ink">
                Choose an action to add
              </span>
              <select
                value={newActionToAdd}
                onChange={(e) =>
                  setNewActionToAdd(e.target.value as AllowedActionId)
                }
                className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[14px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {ALLOWED_ACTION_CATALOGUE.map((act) => (
                  <option key={act.id} value={act.id}>
                    {GOOGLE_INTEGRATION_BY_ID[act.serviceId].name}: {act.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowAddActionPicker(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={handleAddActionStep}
              >
                Add to workflow
              </Button>
            </div>
          </div>
        )}

        {spec.orderedActions.length === 0 ? (
          <AuthAlert
            tone="error"
            message="This workflow has no action steps yet. Add at least one action before activating."
          />
        ) : (
          <ol className="divide-y divide-border rounded-xl border border-border bg-canvas/50 overflow-hidden">
            {spec.orderedActions.map((step, index) => {
              const isEditingStep = editingStepNumber === step.stepNumber;
              const def = ACTION_BY_ID[step.actionType];
              const createsTask = actionCreatesApprovalTask(
                step,
                spec.instructionSummary
              );
              const cfgEntries = Object.entries(step.config);

              return (
                <li key={`${step.stepNumber}-${step.actionType}`} className="p-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      <span className="font-mono text-[13px] font-bold tabular-nums text-accent pt-0.5 shrink-0">
                        {String(step.stepNumber).padStart(2, '0')}.
                      </span>
                      <GoogleServiceIcon serviceId={step.serviceId} size="sm" />
                      <div className="space-y-1 min-w-0">
                        <p className="text-[15px] font-semibold text-ink">
                          {step.label}
                        </p>
                        <p className="text-[13px] text-ink-secondary leading-relaxed">
                          {step.description}
                        </p>
                        <p className="text-[12px] text-ink-muted leading-snug">
                          {describeActionChangePlainEnglish(
                            step,
                            spec.instructionSummary
                          )}
                        </p>
                        {createsTask && (
                          <p className="text-[12px] font-semibold text-accent pt-0.5">
                            Creates an approval task before applying changes
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleMoveStep(index, -1)}
                        disabled={index === 0}
                        aria-label={`Move step ${step.stepNumber} up`}
                        className="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-lg text-ink-muted hover:bg-surface hover:text-ink active:scale-[0.92] transition-[background-color,color,transform] duration-150 touch-manipulation cursor-pointer disabled:opacity-30 disabled:pointer-events-none"
                      >
                        <ArrowUp className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleMoveStep(index, 1)}
                        disabled={index === spec.orderedActions.length - 1}
                        aria-label={`Move step ${step.stepNumber} down`}
                        className="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-lg text-ink-muted hover:bg-surface hover:text-ink active:scale-[0.92] transition-[background-color,color,transform] duration-150 touch-manipulation cursor-pointer disabled:opacity-30 disabled:pointer-events-none"
                      >
                        <ArrowDown className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
                      </button>
                      <Button
                        type="button"
                        variant={isEditingStep ? 'outline' : 'ghost'}
                        size="sm"
                        onClick={() =>
                          setEditingStepNumber(
                            isEditingStep ? null : step.stepNumber
                          )
                        }
                      >
                        {isEditingStep ? 'Done' : 'Edit'}
                      </Button>
                      <button
                        type="button"
                        onClick={() => handleRemoveStep(step.stepNumber)}
                        aria-label={`Delete step ${step.stepNumber}`}
                        className="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-lg text-ink-muted hover:text-danger active:scale-[0.92] transition-[color,transform] duration-150 touch-manipulation cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4 sm:h-3.5 sm:w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {!isEditingStep && cfgEntries.length > 0 && (
                    <div className="flex flex-wrap gap-x-5 gap-y-1 pl-9 text-[12px] text-ink-muted">
                      {cfgEntries.map(([k, v]) => (
                        <span key={k}>
                          <span>{formatConfigKeyLabel(k)}:</span>{' '}
                          <span className="text-ink font-semibold">
                            {formatConfigValue(v)}
                          </span>
                        </span>
                      ))}
                    </div>
                  )}

                  {isEditingStep && (
                    <div className="ml-0 sm:ml-9 rounded-xl border border-border bg-surface p-4 space-y-3.5">
                      <label className="block space-y-1.5">
                        <span className="text-[13px] font-semibold text-ink">
                          Action type
                        </span>
                        <select
                          value={step.actionType}
                          onChange={(e) =>
                            handleUpdateStep(step.stepNumber, {
                              actionType: e.target.value as AllowedActionId,
                            })
                          }
                          className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {ALLOWED_ACTION_CATALOGUE.map((act) => (
                            <option key={act.id} value={act.id}>
                              {GOOGLE_INTEGRATION_BY_ID[act.serviceId].name}:{' '}
                              {act.label}
                            </option>
                          ))}
                        </select>
                      </label>

                      <Textarea
                        label="What this step does"
                        value={step.description}
                        onChange={(e) =>
                          handleUpdateStep(step.stepNumber, {
                            description: e.target.value,
                          })
                        }
                        rows={2}
                        maxChars={300}
                        currentLength={step.description.length}
                      />

                      {step.serviceId === 'drive' ? (
                        <DriveOrganizationRulesEditor
                          actionType={step.actionType}
                          config={step.config}
                          onChangeConfig={(nextConfig) =>
                            handleUpdateStep(step.stepNumber, {
                              config: nextConfig,
                            })
                          }
                        />
                      ) : (
                        def?.allowedConfigKeys.map((keyName) => {
                          const rawVal = step.config[keyName];
                          const isBoolKey =
                            keyName === 'invoiceOnly' ||
                            keyName === 'importantOnly' ||
                            keyName === 'includeUnreadOnly' ||
                            keyName === 'allMatching' ||
                            keyName === 'applyToAllMatched' ||
                            keyName === 'autoSend' ||
                            keyName === 'dryRun' ||
                            keyName === 'requireConfirmation' ||
                            keyName === 'detectPdfAttachments' ||
                            keyName === 'requireApprovalWhenUnclear' ||
                            keyName === 'skipDuplicates' ||
                            keyName === 'writeSummaryTab' ||
                            keyName === 'expandRecurring' ||
                            keyName === 'useDefaultReminders' ||
                            keyName === 'respectWorkingHours' ||
                            keyName === 'includeDeclined' ||
                            keyName === 'includeAllDay';
                          const isNumericKey =
                            keyName === 'waitHours' ||
                            keyName === 'maxMessages' ||
                            keyName === 'draftsPerMessage' ||
                            keyName === 'durationMinutes' ||
                            keyName === 'bufferMinutes' ||
                            keyName === 'reminderMinutes' ||
                            keyName === 'maxSlots' ||
                            keyName === 'maxEvents' ||
                            keyName === 'lookaheadHours' ||
                            keyName === 'maxRows';

                          const setStepConfigValue = (
                            nextVal: string | number | boolean | undefined
                          ) => {
                            const nextConfig = { ...step.config };
                            if (
                              nextVal === undefined ||
                              (typeof nextVal === 'string' &&
                                nextVal.trim() === '') ||
                              (typeof nextVal === 'number' &&
                                !Number.isFinite(nextVal))
                            ) {
                              delete nextConfig[keyName];
                            } else {
                              nextConfig[keyName] = nextVal;
                            }
                            handleUpdateStep(step.stepNumber, {
                              config: nextConfig,
                            });
                          };

                          if (isBoolKey) {
                            return (
                              <label
                                key={keyName}
                                className="flex min-h-[44px] items-center gap-1 -ml-2 pr-2 text-[13px] font-medium text-ink cursor-pointer touch-manipulation select-none"
                              >
                                <TouchCheckbox
                                  checked={rawVal === true || rawVal === 'true'}
                                  onChange={(checked) =>
                                    setStepConfigValue(checked ? true : undefined)
                                  }
                                />
                                <span>{formatConfigKeyLabel(keyName)}</span>
                              </label>
                            );
                          }

                          const strVal = Array.isArray(rawVal)
                            ? rawVal.join(', ')
                            : rawVal !== undefined
                              ? String(rawVal)
                              : '';

                          if (keyName === 'reminderMethod') {
                            const currentMethod =
                              typeof rawVal === 'string' && rawVal.trim()
                                ? rawVal.trim()
                                : 'popup';
                            return (
                              <label key={keyName} className="block space-y-1.5">
                                <span className="text-[13px] font-semibold text-ink">
                                  {formatConfigKeyLabel(keyName)}
                                </span>
                                <select
                                  value={currentMethod}
                                  onChange={(e) =>
                                    setStepConfigValue(e.target.value)
                                  }
                                  className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                >
                                  <option value="popup">Notification popup</option>
                                  <option value="email">Email reminder</option>
                                  <option value="both">Notification &amp; Email</option>
                                  <option value="default">Calendar default</option>
                                </select>
                              </label>
                            );
                          }

                          if (keyName === 'sendUpdates') {
                            const currentMode =
                              typeof rawVal === 'string' && rawVal.trim()
                                ? rawVal.trim()
                                : 'all';
                            return (
                              <label key={keyName} className="block space-y-1.5">
                                <span className="text-[13px] font-semibold text-ink">
                                  {formatConfigKeyLabel(keyName)}
                                </span>
                                <select
                                  value={currentMode}
                                  onChange={(e) =>
                                    setStepConfigValue(e.target.value)
                                  }
                                  className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                >
                                  <option value="all">Notify all attendees</option>
                                  <option value="externalOnly">
                                    Notify external attendees only
                                  </option>
                                  <option value="none">Do not notify attendees</option>
                                </select>
                              </label>
                            );
                          }

                          if (keyName === 'recurringScope') {
                            const currentScope =
                              typeof rawVal === 'string' && rawVal.trim()
                                ? rawVal.trim()
                                : 'single_instance';
                            return (
                              <label key={keyName} className="block space-y-1.5">
                                <span className="text-[13px] font-semibold text-ink">
                                  {formatConfigKeyLabel(keyName)}
                                </span>
                                <select
                                  value={currentScope}
                                  onChange={(e) =>
                                    setStepConfigValue(e.target.value)
                                  }
                                  className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                >
                                  <option value="single_instance">
                                    Single occurrence only
                                  </option>
                                  <option value="series">
                                    Entire recurring series
                                  </option>
                                </select>
                              </label>
                            );
                          }

                          if (keyName === 'comparisonPeriod') {
                            const currentPeriod =
                              typeof rawVal === 'string' && rawVal.trim()
                                ? rawVal.trim()
                                : 'today_vs_yesterday';
                            return (
                              <label key={keyName} className="block space-y-1.5">
                                <span className="text-[13px] font-semibold text-ink">
                                  {formatConfigKeyLabel(keyName)}
                                </span>
                                <select
                                  value={currentPeriod}
                                  onChange={(e) =>
                                    setStepConfigValue(e.target.value)
                                  }
                                  className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                >
                                  <option value="today_vs_yesterday">
                                    Today vs Yesterday
                                  </option>
                                  <option value="this_week_vs_last_week">
                                    This Week vs Last Week
                                  </option>
                                  <option value="month_to_date_vs_prior">
                                    Month to Date vs Prior Month
                                  </option>
                                  <option value="custom_split">
                                    Recent Window vs Earlier Window
                                  </option>
                                  <option value="all_rows">
                                    All Valid Rows (No Comparison)
                                  </option>
                                </select>
                              </label>
                            );
                          }

                          if (keyName === 'reportDestination') {
                            const tokens = strVal
                              .split(/[,;\s]+/)
                              .map((t) => t.trim().toLowerCase())
                              .filter(Boolean);
                            const activeSet = new Set(
                              tokens.length > 0 ? tokens : ['in_app']
                            );
                            activeSet.add('in_app');
                            const toggleDestination = (
                              destId: 'sheets_tab' | 'drive_doc' | 'gmail_email'
                            ) => {
                              const next = new Set(activeSet);
                              if (next.has(destId)) {
                                next.delete(destId);
                              } else {
                                next.add(destId);
                              }
                              next.add('in_app');
                              setStepConfigValue(Array.from(next).join(', '));
                            };
                            return (
                              <div key={keyName} className="space-y-2">
                                <span className="block text-[13px] font-semibold text-ink">
                                  {formatConfigKeyLabel(keyName)}
                                </span>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                  <label className="flex items-center gap-2 rounded-lg border border-border bg-canvas/60 px-3 py-2 text-[12px] text-ink-secondary">
                                    <TouchCheckbox checked disabled onChange={() => {}} />
                                    <span>FlowPilot Activity &amp; Notification (always)</span>
                                  </label>
                                  <label className="flex items-center gap-2 rounded-lg border border-border bg-canvas px-3 py-2 text-[12px] text-ink cursor-pointer">
                                    <TouchCheckbox
                                      checked={activeSet.has('sheets_tab')}
                                      onChange={() => toggleDestination('sheets_tab')}
                                    />
                                    <span>New Google Sheets report tab</span>
                                  </label>
                                  <label className="flex items-center gap-2 rounded-lg border border-border bg-canvas px-3 py-2 text-[12px] text-ink cursor-pointer">
                                    <TouchCheckbox
                                      checked={activeSet.has('drive_doc')}
                                      onChange={() => toggleDestination('drive_doc')}
                                    />
                                    <span>Google Doc in Drive folder</span>
                                  </label>
                                  <label className="flex items-center gap-2 rounded-lg border border-border bg-canvas px-3 py-2 text-[12px] text-ink cursor-pointer">
                                    <TouchCheckbox
                                      checked={activeSet.has('gmail_email')}
                                      onChange={() => toggleDestination('gmail_email')}
                                    />
                                    <span>Email report via Gmail</span>
                                  </label>
                                </div>
                              </div>
                            );
                          }

                          if (keyName === 'sendBody' || keyName === 'instructionGuidance') {
                            return (
                              <Textarea
                                key={keyName}
                                label={formatConfigKeyLabel(keyName)}
                                placeholder={
                                  keyName === 'instructionGuidance'
                                    ? 'Exact instructions the drafted reply must follow'
                                    : 'Optional approved email body text'
                                }
                                value={strVal}
                                onChange={(e) =>
                                  setStepConfigValue(e.target.value)
                                }
                                rows={3}
                                maxChars={500}
                                currentLength={strVal.length}
                              />
                            );
                          }

                          return (
                            <Input
                              key={keyName}
                              type={isNumericKey ? 'number' : 'text'}
                              label={formatConfigKeyLabel(keyName)}
                              placeholder={`Enter ${formatConfigKeyLabel(
                                keyName
                              ).toLowerCase()}`}
                              value={strVal}
                              onChange={(e) => {
                                if (isNumericKey) {
                                  const parsed = Number.parseInt(
                                    e.target.value,
                                    10
                                  );
                                  setStepConfigValue(
                                    e.target.value.trim() &&
                                      Number.isFinite(parsed)
                                      ? parsed
                                      : undefined
                                  );
                                } else {
                                  setStepConfigValue(e.target.value);
                                }
                              }}
                            />
                          );
                        })
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        )}
      </Surface>

      {/* 6. Files or Spreadsheets Accessed & What Information Will Be Changed */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <Surface tone="paper" padding="lg" className="space-y-3.5">
          <div className="flex items-center gap-2.5">
            <FolderOpen
              className="h-4 w-4 text-ink-secondary shrink-0"
              aria-hidden="true"
            />
            <p className="text-[12px] font-semibold text-ink-muted">
              Files, folders &amp; spreadsheets accessed
            </p>
          </div>

          <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
            {accessedResources.map((item, idx) => {
              const destIndex = spec.destinationResources.findIndex(
                (d) =>
                  d.serviceId === item.serviceId &&
                  d.targetName === item.targetName
              );
              const isEditingThisDest =
                destIndex >= 0 && editingDestIndex === destIndex;

              return (
                <div key={`${item.serviceId}-${idx}`} className="p-3.5 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <GoogleServiceIcon serviceId={item.serviceId} size="sm" />
                      <div className="min-w-0">
                        <p className="text-[14px] font-semibold text-ink break-words">
                          {item.isPlaceholder
                            ? 'Needs folder or spreadsheet name'
                            : item.targetName}
                        </p>
                        <p className="text-[12px] text-ink-muted">
                          {item.serviceName} · {item.resourceType} ·{' '}
                          <span
                            className={
                              item.accessLabel === 'Reads & changes'
                                ? 'text-accent font-semibold'
                                : 'text-sage font-semibold'
                            }
                          >
                            {item.accessLabel}
                          </span>
                        </p>
                      </div>
                    </div>
                    {destIndex >= 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setEditingDestIndex(
                            isEditingThisDest ? null : destIndex
                          )
                        }
                        className="inline-flex min-h-[44px] sm:min-h-[34px] items-center px-2 -mr-2 rounded-lg shrink-0 text-[12px] font-semibold text-accent hover:underline active:scale-[0.96] touch-manipulation cursor-pointer"
                      >
                        {isEditingThisDest ? 'Done' : 'Edit'}
                      </button>
                    )}
                  </div>

                  {isEditingThisDest && item.serviceId === 'drive' && (
                    <div className="space-y-2.5 pt-1">
                      {driveFolderListState.folders.length > 0 && (
                        <label className="block space-y-1">
                          <span className="text-[12px] font-semibold text-ink-muted">
                            Pick an existing Google Drive folder (or auto-create below)
                          </span>
                          <select
                            value={(() => {
                              const stepFolderId = spec.orderedActions.find(
                                (a) =>
                                  a.serviceId === 'drive' &&
                                  typeof a.config.destinationFolderId === 'string' &&
                                  a.config.destinationFolderId.trim()
                              )?.config.destinationFolderId;
                              return typeof stepFolderId === 'string' &&
                                driveFolderListState.folders.some((f) => f.id === stepFolderId)
                                ? stepFolderId
                                : '__custom__';
                            })()}
                            onChange={(e) => {
                              const pickedId = e.target.value;
                              if (pickedId === '__custom__') {
                                setSpec((prev) => ({
                                  ...prev,
                                  orderedActions: prev.orderedActions.map((act) => {
                                    if (act.serviceId !== 'drive') return act;
                                    const rest = { ...act.config };
                                    delete rest.destinationFolderId;
                                    return {
                                      ...act,
                                      config: rest,
                                    };
                                  }),
                                }));
                                return;
                              }
                              const folder = driveFolderListState.folders.find(
                                (f) => f.id === pickedId
                              );
                              if (!folder) return;
                              setSpec((prev) => ({
                                ...prev,
                                destinationResources: prev.destinationResources.map(
                                  (d, i) =>
                                    i === destIndex ? { ...d, targetName: folder.name } : d
                                ),
                                orderedActions: prev.orderedActions.map((act) =>
                                  act.actionType === 'drive_save_attachment'
                                    ? {
                                        ...act,
                                        config: {
                                          ...act.config,
                                          destinationFolder: folder.name,
                                          destinationFolderId: folder.id,
                                        },
                                      }
                                    : act.actionType === 'drive_organize_or_rename_file'
                                      ? {
                                          ...act,
                                          config: {
                                            ...act.config,
                                            targetFolder: folder.name,
                                            destinationFolderId: folder.id,
                                          },
                                        }
                                      : act
                                ),
                              }));
                              setTestReport(null);
                            }}
                            className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <option value="__custom__">
                              Auto-create folder by name if missing
                            </option>
                            {driveFolderListState.folders.map((folder) => (
                              <option key={folder.id} value={folder.id}>
                                {folder.fullPath}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <Input
                        label="Folder name (auto-created in Drive if missing)"
                        value={
                          isPlaceholderTargetValue(
                            spec.destinationResources[destIndex]?.targetName
                          )
                            ? ''
                            : spec.destinationResources[destIndex]?.targetName ?? ''
                        }
                        placeholder="e.g. Invoices"
                        onChange={(e) => {
                          const val = e.target.value;
                          setSpec((prev) => ({
                            ...prev,
                            destinationResources: prev.destinationResources.map((d, i) =>
                              i === destIndex ? { ...d, targetName: val } : d
                            ),
                            orderedActions: prev.orderedActions.map((act) => {
                              if (act.actionType !== 'drive_save_attachment') return act;
                              const rest: typeof act.config = {
                                ...act.config,
                                destinationFolder: val,
                              };
                              delete rest.destinationFolderId;
                              return {
                                ...act,
                                config: rest,
                              };
                            }),
                          }));
                          setTestReport(null);
                        }}
                      />
                    </div>
                  )}

                  {isEditingThisDest && item.serviceId === 'sheets' && (
                    <div className="space-y-2.5 pt-1">
                      {sheetsListState.spreadsheets.length > 0 && (
                        <label className="block space-y-1">
                          <span className="text-[12px] font-semibold text-ink-muted">
                            Pick an existing Google Spreadsheet (or auto-create &quot;Expenses&quot;)
                          </span>
                          <select
                            value={(() => {
                              const stepSheetId = spec.orderedActions.find(
                                (a) =>
                                  a.serviceId === 'sheets' &&
                                  typeof a.config.spreadsheetId === 'string' &&
                                  a.config.spreadsheetId.trim()
                              )?.config.spreadsheetId;
                              return typeof stepSheetId === 'string' &&
                                sheetsListState.spreadsheets.some((s) => s.id === stepSheetId)
                                ? stepSheetId
                                : '__auto__';
                            })()}
                            onChange={(e) => {
                              const pickedId = e.target.value;
                              if (pickedId === '__auto__') {
                                setSpec((prev) => ({
                                  ...prev,
                                  destinationResources: prev.destinationResources.map(
                                    (d, i) =>
                                      i === destIndex && isPlaceholderTargetValue(d.targetName)
                                        ? { ...d, targetName: 'Expenses' }
                                        : d
                                  ),
                                  orderedActions: prev.orderedActions.map((act) => {
                                    if (act.serviceId !== 'sheets') return act;
                                    const rest: typeof act.config = {
                                      ...act.config,
                                      spreadsheetName:
                                        typeof act.config.spreadsheetName === 'string' &&
                                        act.config.spreadsheetName.trim()
                                          ? act.config.spreadsheetName
                                          : 'Expenses',
                                    };
                                    delete rest.spreadsheetId;
                                    return {
                                      ...act,
                                      config: rest,
                                    };
                                  }),
                                }));
                                setTestReport(null);
                                return;
                              }
                              const sheet = sheetsListState.spreadsheets.find(
                                (s) => s.id === pickedId
                              );
                              if (!sheet) return;
                              setSpec((prev) => ({
                                ...prev,
                                destinationResources: prev.destinationResources.map(
                                  (d, i) =>
                                    i === destIndex ? { ...d, targetName: sheet.title } : d
                                ),
                                orderedActions: prev.orderedActions.map((act) =>
                                  act.serviceId === 'sheets'
                                    ? {
                                        ...act,
                                        config: {
                                          ...act.config,
                                          spreadsheetId: sheet.id,
                                          spreadsheetName: sheet.title,
                                        },
                                      }
                                    : act
                                ),
                              }));
                              setTestReport(null);
                            }}
                            className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <option value="__auto__">
                              Auto-create &quot;Expenses&quot; spreadsheet if missing
                            </option>
                            {sheetsListState.spreadsheets.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.title}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <Input
                        label="Spreadsheet name (auto-created if missing)"
                        value={
                          isPlaceholderTargetValue(
                            spec.destinationResources[destIndex]?.targetName
                          )
                            ? 'Expenses'
                            : spec.destinationResources[destIndex]?.targetName ?? ''
                        }
                        placeholder="e.g. Expenses"
                        onChange={(e) => {
                          const val = e.target.value;
                          setSpec((prev) => ({
                            ...prev,
                            destinationResources: prev.destinationResources.map((d, i) =>
                              i === destIndex ? { ...d, targetName: val } : d
                            ),
                            orderedActions: prev.orderedActions.map((act) => {
                              if (act.serviceId !== 'sheets') return act;
                              const rest: typeof act.config = {
                                ...act.config,
                                spreadsheetName: val,
                              };
                              delete rest.spreadsheetId;
                              return {
                                ...act,
                                config: rest,
                              };
                            }),
                          }));
                          setTestReport(null);
                        }}
                      />
                    </div>
                  )}

                  {isEditingThisDest &&
                    item.serviceId !== 'drive' &&
                    item.serviceId !== 'sheets' && (
                    <Input
                      label={`Name of ${item.resourceType.toLowerCase()}`}
                      value={
                        isPlaceholderTargetValue(
                          spec.destinationResources[destIndex]?.targetName
                        )
                          ? ''
                          : spec.destinationResources[destIndex]?.targetName ??
                            ''
                      }
                      placeholder="e.g. 2026 Invoices or Expense Tracker"
                      onChange={(e) => {
                        const val = e.target.value;
                        setSpec((prev) => ({
                          ...prev,
                          destinationResources: prev.destinationResources.map(
                            (d, i) =>
                              i === destIndex ? { ...d, targetName: val } : d
                          ),
                        }));
                      }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </Surface>

        <Surface tone="paper" padding="lg" className="space-y-3.5">
          <div className="flex items-center gap-2.5">
            <FileSpreadsheet
              className="h-4 w-4 text-accent shrink-0"
              aria-hidden="true"
            />
            <p className="text-[12px] font-semibold text-ink-muted">
              What information will be changed
            </p>
          </div>

          <ul className="space-y-2.5 text-[14px] text-ink leading-relaxed">
            {whatWillChange.items.map((line, idx) => (
              <li key={idx} className="flex items-start gap-2.5">
                <span
                  className={cn(
                    'mt-2 h-1.5 w-1.5 rounded-full shrink-0',
                    whatWillChange.readsOnly ? 'bg-sage' : 'bg-accent'
                  )}
                />
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </Surface>
      </div>

      {/* 6B. Duplicate Prevention, Error Handling & Additional Rules */}
      <Surface tone="paper" padding="lg" className="space-y-5">
        <div className="space-y-1">
          <p className="text-[12px] font-semibold text-ink-muted">
            Duplicate prevention, error recovery &amp; custom instructions
          </p>
          <p className="text-[13px] text-ink-secondary">
            Fine-tune how duplicates are skipped, how failures or unrelated files are handled, and add any extra natural-language rules.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Duplicate Detection */}
          {(() => {
            const dup: DuplicateHandlingSpec = spec.duplicateHandling ?? {
              enabled: true,
              matchBy: spec.orderedActions.some(
                (a) => a.actionType === 'drive_save_attachment'
              )
                ? 'message_and_checksum'
                : 'message_id',
              skipSilent: true,
              summary:
                'Remember processed items persistently and skip duplicates silently.',
            };
            const updateDup = (patch: Partial<DuplicateHandlingSpec>) => {
              const nextDup = { ...dup, ...patch };
              setSpec((prev) => ({
                ...prev,
                duplicateHandling: nextDup,
                orderedActions:
                  patch.enabled !== undefined
                    ? prev.orderedActions.map((act) =>
                        act.actionType === 'drive_save_attachment' ||
                        act.actionType === 'sheets_append_row' ||
                        act.actionType === 'drive_organize_or_rename_file'
                          ? {
                              ...act,
                              config: {
                                ...act.config,
                                skipDuplicates: nextDup.enabled,
                              },
                            }
                          : act
                      )
                    : prev.orderedActions,
              }));
              setTestReport(null);
            };
            return (
              <div className="rounded-xl border border-border bg-canvas/55 p-4 space-y-3">
                <div className="flex items-center gap-2">
                  <CopyCheck className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />
                  <p className="text-[14px] font-semibold text-ink">
                    Duplicate detection
                  </p>
                </div>

                <label className="flex min-h-[44px] items-center gap-1 -ml-2 pr-2 text-[13px] font-medium text-ink cursor-pointer touch-manipulation select-none">
                  <TouchCheckbox
                    checked={dup.enabled}
                    onChange={(checked) => updateDup({ enabled: checked })}
                  />
                  <span>Skip previously processed files &amp; emails automatically</span>
                </label>

                {dup.enabled && (
                  <>
                    <label className="block space-y-1">
                      <span className="text-[12px] font-semibold text-ink-muted">
                        Duplicate matching rule
                      </span>
                      <select
                        value={dup.matchBy}
                        onChange={(e) =>
                          updateDup({
                            matchBy: e.target.value as DuplicateMatchStrategy,
                          })
                        }
                        className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <option value="message_and_checksum">
                          Email + attachment + content checksum (recommended)
                        </option>
                        <option value="checksum">
                          Exact file content checksum (SHA-256)
                        </option>
                        <option value="message_id">
                          Gmail message ID
                        </option>
                        <option value="filename_and_metadata">
                          Filename &amp; metadata
                        </option>
                      </select>
                    </label>

                    <label className="flex min-h-[44px] items-center gap-1 -ml-2 pr-2 text-[13px] text-ink-secondary cursor-pointer touch-manipulation select-none">
                      <TouchCheckbox
                        checked={dup.skipSilent}
                        onChange={(checked) => updateDup({ skipSilent: checked })}
                      />
                      <span>
                        Skip duplicates silently (keep Activity history clean)
                      </span>
                    </label>
                  </>
                )}
              </div>
            );
          })()}

          {/* Error Handling & Fallback Policy */}
          {(() => {
            const errCfg: ErrorHandlingSpec = spec.errorHandling ?? {
              maxRetries: 2,
              fallbackBehavior: spec.orderedActions.some(
                (a) => a.actionType === 'drive_save_attachment'
              )
                ? 'fallback_folder'
                : 'skip_failed_item_continue',
              fallbackFolderName: 'Other Attachments',
              notifyOnFailure: true,
              summary:
                'Retry transient errors and preserve step checkpoints so failed runs can resume safely.',
            };
            const updateErr = (patch: Partial<ErrorHandlingSpec>) => {
              setSpec((prev) => ({
                ...prev,
                errorHandling: { ...errCfg, ...patch },
              }));
              setTestReport(null);
            };
            return (
              <div className="rounded-xl border border-border bg-canvas/55 p-4 space-y-3">
                <div className="flex items-center gap-2">
                  <RefreshCw className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
                  <p className="text-[14px] font-semibold text-ink">
                    Error handling &amp; fallback rules
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block space-y-1">
                    <span className="text-[12px] font-semibold text-ink-muted">
                      When uncertain or an item fails
                    </span>
                    <select
                      value={errCfg.fallbackBehavior}
                      onChange={(e) =>
                        updateErr({
                          fallbackBehavior: e.target.value as ErrorFallbackBehavior,
                        })
                      }
                      className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <option value="fallback_folder">
                        Save uncertain items to fallback folder
                      </option>
                      <option value="pause_for_approval">
                        Pause uncertain items for my approval
                      </option>
                      <option value="skip_failed_item_continue">
                        Skip failed item &amp; continue remaining items
                      </option>
                      <option value="fail_step">
                        Stop at failed step for manual retry
                      </option>
                    </select>
                  </label>

                  <Input
                    label="Automatic retries for temporary errors (0–5)"
                    type="number"
                    min={0}
                    max={5}
                    value={String(errCfg.maxRetries)}
                    onChange={(e) => {
                      const num = Number.parseInt(e.target.value, 10);
                      updateErr({
                        maxRetries: Number.isFinite(num)
                          ? Math.max(0, Math.min(5, num))
                          : 0,
                      });
                    }}
                  />
                </div>

                <p className="text-[12px] text-ink-muted leading-relaxed">
                  Temporary Google API and network failures retry automatically with exponential backoff (15s → 30s → 60s…). Permanent permission, expired authorization, missing-file, or spreadsheet-structure errors pause the workflow safely instead of retrying indefinitely.
                </p>

                {errCfg.fallbackBehavior === 'fallback_folder' && (
                  <Input
                    label="Fallback Drive folder name"
                    placeholder="e.g. Other Attachments or Review Later"
                    value={errCfg.fallbackFolderName ?? 'Other Attachments'}
                    onChange={(e) =>
                      updateErr({
                        fallbackFolderName: e.target.value.slice(0, 140),
                      })
                    }
                  />
                )}

                <label className="flex min-h-[44px] items-center gap-1 -ml-2 pr-2 text-[13px] text-ink-secondary cursor-pointer touch-manipulation select-none">
                  <TouchCheckbox
                    checked={errCfg.notifyOnFailure}
                    onChange={(checked) => updateErr({ notifyOnFailure: checked })}
                  />
                  <span>
                    Send failure notification &amp; preserve step checkpoint for safe manual retry
                  </span>
                </label>
              </div>
            );
          })()}
        </div>

        {/* Unrestricted Natural-Language Additional Instructions */}
        <div className="rounded-xl border border-border bg-canvas/55 p-4 space-y-2">
          <div className="flex items-center gap-2">
            <MessageSquarePlus
              className="h-4 w-4 text-accent shrink-0"
              aria-hidden="true"
            />
            <span className="text-[14px] font-semibold text-ink">
              Additional natural-language instructions (optional)
            </span>
          </div>
          <Textarea
            placeholder="Add any extra rules, custom folder naming preferences, categories, exclusions, or context for the AI to follow when executing this automation..."
            value={spec.additionalInstructions ?? ''}
            onChange={(e) =>
              setSpec((prev) => ({
                ...prev,
                additionalInstructions: e.target.value.slice(0, 1000) || undefined,
              }))
            }
            rows={3}
            maxChars={1000}
            currentLength={(spec.additionalInstructions ?? '').length}
          />
        </div>
      </Surface>

      {/* 7. Permissions Required (Plain-Language First) */}
      <Surface tone="paper" padding="lg" className="space-y-3.5">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />
          <div>
            <p className="text-[12px] font-semibold text-ink-muted">
              Permissions required
            </p>
            <p className="text-[13px] text-ink-secondary">
              FlowPilot only asks for the minimum permissions needed for the
              steps above.
            </p>
          </div>
        </div>

        <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
          {computedPermissions.map((rawPerm) => {
            const plain = formatPermissionInPlainLanguage(rawPerm);
            return (
              <div key={rawPerm.serviceId} className="p-4 space-y-1">
                <div className="flex items-center gap-2.5">
                  <GoogleServiceIcon serviceId={rawPerm.serviceId} size="sm" />
                  <p className="text-[14px] font-semibold text-ink">
                    {plain.serviceName}: {plain.plainTitle}
                  </p>
                </div>
                <p className="text-[13px] text-ink-secondary leading-relaxed">
                  {plain.plainExplanation}
                </p>
              </div>
            );
          })}
        </div>
      </Surface>

      {/* 8. Explicit Approval Checklist (Sending emails, overwriting/deleting files, sensitive records) */}
      {completeness.sensitiveRequirements.length > 0 && (
        <Surface tone="paper" padding="lg" className="space-y-3.5">
          <div className="space-y-1">
            <p className="text-[12px] font-semibold text-ink-muted">
              Explicit approval required before turning on
            </p>
            <p className="text-[14px] text-ink-secondary leading-relaxed">
              {approvalGatedSteps.length > 0
                ? 'Check each item below to confirm how FlowPilot should handle sensitive actions. Steps marked for review create an Approval Task for your confirmation rather than acting silently.'
                : 'Check each item below to confirm you authorize this automation to perform these actions automatically once activated.'}
            </p>
          </div>

          <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
            {completeness.sensitiveRequirements.map((req) => {
              const checked = acknowledgedCategories.includes(req.category);
              return (
                <label
                  key={req.category}
                  className={cn(
                    'flex min-h-[60px] items-start gap-2 p-4 cursor-pointer transition-colors touch-manipulation select-none',
                    checked ? 'bg-surface-sage/50' : 'hover:bg-surface-subtle/50'
                  )}
                >
                  <TouchCheckbox
                    checked={checked}
                    onChange={() => handleToggleApprovalCategory(req.category)}
                    className="-ml-2.5 -mt-1.5"
                  />
                  <div className="space-y-1 min-w-0">
                    <p className="text-[14px] font-semibold text-ink">
                      {req.checkboxLabel}
                    </p>
                    <p className="text-[12px] text-ink-muted">
                      {req.approvalTaskPolicy}
                    </p>
                  </div>
                </label>
              );
            })}
          </div>
        </Surface>
      )}

      {/* 9. Approval Tasks Queue (Pending or Completed Tasks for This Workflow) */}
      {(approvalGatedSteps.length > 0 || approvalTasks.length > 0) && (
        <Surface tone="paper" padding="lg" className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <p className="text-[12px] font-semibold text-ink-muted">
                Approval tasks queue
              </p>
              <p className="text-[13px] text-ink-secondary">
                {pendingTasks.length > 0
                  ? `${pendingTasks.length} action${
                      pendingTasks.length === 1 ? ' is' : 's are'
                    } waiting for your go-ahead.`
                  : 'Sensitive actions create an approval task here instead of running silently.'}
              </p>
            </div>
          </div>

          {taskFeedback && <AuthAlert tone="info" message={taskFeedback} />}

          {approvalTasks.length > 0 ? (
            <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
              {approvalTasks.map((task) => {
                const busy = Boolean(busyTaskIds[task.id]);
                return (
                  <div
                    key={task.id}
                    className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <GoogleServiceIcon serviceId={task.serviceId} size="sm" />
                        <p className="text-[14px] font-semibold text-ink">
                          {task.actionLabel}
                        </p>
                        <span
                          className={cn(
                            'text-[12px] font-semibold',
                            task.status === 'approved'
                              ? 'text-sage'
                              : task.status === 'rejected'
                                ? 'text-danger'
                                : 'text-accent'
                          )}
                        >
                          ·{' '}
                          {task.status === 'approved'
                            ? 'Approved'
                            : task.status === 'rejected'
                              ? 'Declined'
                              : 'Waiting for approval'}
                        </span>
                      </div>
                      <p className="text-[13px] text-ink-secondary">
                        {task.summary}
                      </p>
                      <p className="text-[12px] text-ink-muted">
                        Target: {task.targetResource}
                      </p>
                    </div>

                    {task.status === 'pending' && (
                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          leftIcon={<XCircle className="h-3.5 w-3.5" />}
                          onClick={() =>
                            handleDecideApprovalTask(task.id, 'rejected')
                          }
                        >
                          Decline
                        </Button>
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          loading={busy}
                          leftIcon={<Check className="h-3.5 w-3.5" />}
                          onClick={() =>
                            handleDecideApprovalTask(task.id, 'approved')
                          }
                        >
                          Approve task
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-xl border border-border bg-canvas/60 p-4 text-[13px] text-ink-secondary">
              Steps requiring approval ({approvalGatedSteps.map((s) => s.label).join(', ')}) will appear here as tasks when this automation runs.
            </div>
          )}
        </Surface>
      )}

      {/* 10. Safe Dry-Run Test Report */}
      {testError && <AuthAlert tone="error" message={testError} />}

      {testReport && (
        <Surface
          tone={testReport.overallStatus === 'passed' ? 'sage' : 'subtle'}
          padding="lg"
          className="space-y-4"
        >
          <div className="flex items-start gap-3">
            <FlaskConical
              className={cn(
                'h-5 w-5 shrink-0 mt-0.5',
                testReport.overallStatus === 'passed'
                  ? 'text-sage'
                  : 'text-accent'
              )}
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h3 className="text-[16px] font-bold text-ink">
                {testReport.headline}
              </h3>
              <p className="text-[13px] text-ink-secondary leading-relaxed">
                {testReport.summary}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-[12px] font-semibold text-ink-muted">
              Account checks (read-only)
            </p>
            <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
              {testReport.readChecks.map((check) => (
                <div key={check.serviceId} className="p-3.5 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <GoogleServiceIcon serviceId={check.serviceId} size="sm" />
                      <span className="text-[14px] font-semibold text-ink">
                        {check.serviceName}
                      </span>
                      {check.accountEmail && (
                        <span className="text-[12px] text-ink-muted">
                          ({check.accountEmail})
                        </span>
                      )}
                    </div>
                    <span
                      className={cn(
                        'text-[12px] font-semibold',
                        check.ok ? 'text-sage' : 'text-danger'
                      )}
                    >
                      {check.ok ? 'Verified' : 'Action needed'}
                    </span>
                  </div>
                  <p className="text-[13px] text-ink-secondary">
                    {check.detail}
                  </p>
                  {check.sampleItems.length > 0 && (
                    <p className="text-[12px] text-ink-muted">
                      Examples found: {check.sampleItems.join(' · ')}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>

          {testReport.stepPreviews.length > 0 && (
            <div className="space-y-2">
              <p className="text-[12px] font-semibold text-ink-muted">
                Step-by-step dry-run preview
              </p>
              <ol className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
                {testReport.stepPreviews.map((sp) => (
                  <li key={sp.stepNumber} className="p-3.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-ink">
                        {String(sp.stepNumber).padStart(2, '0')}. {sp.label}
                      </span>
                      <span
                        className={cn(
                          'text-[12px] font-semibold',
                          sp.mode === 'blocked'
                            ? 'text-danger'
                            : sp.mode === 'approval_task_required'
                              ? 'text-accent'
                              : 'text-sage'
                        )}
                      >
                        {sp.mode === 'blocked'
                          ? 'Blocked'
                          : sp.mode === 'approval_task_required'
                            ? 'Creates approval task'
                            : sp.mode === 'simulated_safe'
                              ? 'Simulated safely'
                              : 'Read checked'}
                      </span>
                    </div>
                    <p className="text-[12px] text-ink-secondary">
                      {sp.outcome}
                    </p>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </Surface>
      )}

      {/* Incomplete Workflow Blocker Banner (Never Activate an Incomplete Workflow) */}
      {!completeness.canActivate && (
        <Surface tone="subtle" padding="lg" className="space-y-2.5">
          <div className="flex items-center gap-2">
            <AlertTriangle
              className="h-4 w-4 text-accent shrink-0"
              aria-hidden="true"
            />
            <h3 className="text-[14px] font-semibold text-ink">
              Complete these items before activating
            </h3>
          </div>
          <ul className="space-y-1.5 text-[13px] text-ink-secondary">
            {completeness.blockingIssues.map((issue) => (
              <li key={issue.id} className="flex items-start gap-2">
                <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-accent shrink-0" />
                <span>{issue.message}</span>
              </li>
            ))}
          </ul>
        </Surface>
      )}

      {/* Quiet Optional Technical Inspector */}
      <Surface tone="paper" padding="md" className="space-y-3">
        <button
          type="button"
          onClick={() => setShowTechnicalDetails((prev) => !prev)}
          className="flex w-full min-h-[44px] items-center justify-between text-[13px] font-medium text-ink-muted hover:text-ink touch-manipulation cursor-pointer"
        >
          <span className="inline-flex items-center gap-2">
            <Code2 className="h-4 w-4" aria-hidden="true" />
            <span>Technical summary (optional)</span>
          </span>
          {showTechnicalDetails ? (
            <ChevronUp className="h-4 w-4" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-4 w-4" aria-hidden="true" />
          )}
        </button>

        <AnimatePresence initial={false}>
          {showTechnicalDetails && (
            <motion.pre
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={FAST_EASE}
              className="overflow-x-auto rounded-lg border border-border bg-canvas p-3.5 font-mono text-[12px] leading-relaxed text-ink"
            >
              {JSON.stringify(spec, null, 2)}
            </motion.pre>
          )}
        </AnimatePresence>
      </Surface>

      {/* Primary Action Bar: Test workflow, Save as draft, Approve & activate */}
      <Surface
        tone="paper"
        padding="md"
        className="flex flex-col lg:flex-row lg:items-center justify-between gap-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
          <Button
            type="button"
            variant="ghost"
            size="md"
            onClick={onBackToConversation}
            disabled={Boolean(savingMode) || isTesting}
            className="sm:w-auto w-full"
          >
            {backButtonLabel}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="md"
            leftIcon={<FlaskConical className="h-4 w-4" />}
            loading={isTesting}
            disabled={
              Boolean(savingMode) || spec.requiredGoogleIntegrations.length === 0
            }
            onClick={handleTestWorkflow}
            className="sm:w-auto w-full"
          >
            Test workflow
          </Button>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
          <Button
            type="button"
            variant="outline"
            size="md"
            leftIcon={<Pause className="h-4 w-4" />}
            loading={savingMode === 'draft'}
            disabled={
              Boolean(savingMode) ||
              spec.workflowName.trim().length < 2 ||
              spec.instructionSummary.trim().length < 2 ||
              spec.requiredGoogleIntegrations.length === 0
            }
            onClick={() => handleSaveOrActivate('draft')}
            className="sm:w-auto w-full"
          >
            Save as draft
          </Button>
          <Button
            type="button"
            variant="primary"
            size="md"
            leftIcon={<Play className="h-4 w-4" />}
            loading={savingMode === 'active'}
            disabled={Boolean(savingMode) || !completeness.canActivate}
            onClick={() => handleSaveOrActivate('active')}
            className="sm:w-auto w-full"
          >
            Approve and activate
          </Button>
        </div>
      </Surface>
    </div>
  );
}
