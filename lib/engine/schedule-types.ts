import type { ScheduleMode } from '@/lib/automations/workflow-catalogue';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';

export type CustomScheduleKind = 'interval' | 'days_of_week' | 'cron';
export type CustomIntervalUnit = 'minutes' | 'hours' | 'days';

export type ScheduleLifecycleStatus =
  | 'active'
  | 'paused'
  | 'cancelled'
  | 'completed';

export interface ExecutionScheduleConfig {
  mode: ScheduleMode;
  timezone: string;
  timeOfDay?: string; // "HH:mm" 24-hour local time in `timezone`
  runAtIso?: string; // ISO or "YYYY-MM-DDTHH:mm" in `timezone` for mode === 'once'
  minuteOfHour?: number; // 0..59 for mode === 'hourly'
  daysOfWeek?: number[]; // 0=Sun..6=Sat for 'weekly' / custom 'days_of_week'
  dayOfMonth?: number; // 1..31 for 'monthly'
  customKind?: CustomScheduleKind;
  intervalValue?: number; // >= 1 for custom 'interval'
  intervalUnit?: CustomIntervalUnit;
  cronExpression?: string; // 5-field cron: "min hour dom mon dow"
}

export interface WorkflowScheduleRecord {
  id: string; // matches workflowId (1:1 per scheduled/event workflow)
  uid: string;
  workflowId: string;
  workflowName: string;
  services: GoogleServiceId[];
  triggerType: string;
  status: ScheduleLifecycleStatus;
  config: ExecutionScheduleConfig;
  intervalLabel: string;
  frequencySummary: string;
  nextRunAtMs: number | null;
  lastScheduledSlotKey?: string;
  lastTriggeredAtMs?: number;
  lastRunAtMs?: number;
  lastExecutionId?: string;
  lastExecutionStatus?:
    | 'queued'
    | 'running'
    | 'awaiting_approval'
    | 'succeeded'
    | 'failed'
    | 'skipped';
  lastExecutionSummary?: string;
  runCount: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export type SchedulerAvailabilityState =
  | 'enabled'
  | 'not_enabled'
  | 'unavailable';

export interface SchedulerInfrastructureStatus {
  enabled: boolean;
  state: SchedulerAvailabilityState;
  headline: string;
  detail: string;
  remediation?: string;
  missingRequirements: string[];
  cronConfigured: boolean;
  workerSchedulerActive: boolean;
  lastWorkerHeartbeatMs?: number;
  lastHeartbeatMode?: 'worker' | 'user';
}
