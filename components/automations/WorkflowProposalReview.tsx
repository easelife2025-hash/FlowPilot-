'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Code2,
  Database,
  Filter,
  FolderOutput,
  ListChecks,
  Pause,
  Play,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Surface } from '@/components/ui/Surface';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { Button } from '@/components/ui/Button';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import {
  GOOGLE_INTEGRATIONS,
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleConnectionStatus,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  createUserWorkflow,
  updateUserWorkflow,
  type WorkflowItem,
  type WorkflowStatus,
} from '@/lib/firebase/workflows';
import type {
  GoogleAccountConnectionCheck,
  StructuredWorkflowSpec,
} from '@/lib/automations/planner-types';

function getServiceStatusDisplay(status: GoogleConnectionStatus): {
  label: string;
  toneClass: string;
} {
  switch (status) {
    case 'connected':
      return { label: 'Connected', toneClass: 'text-sage' };
    case 'expired':
      return { label: 'Token expired', toneClass: 'text-accent' };
    case 'revoked':
      return { label: 'Access revoked', toneClass: 'text-danger' };
    case 'failed':
      return { label: 'Connection failed', toneClass: 'text-danger' };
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
  connections,
  onBackToConversation,
  onResetAndCreateAnother,
  onSaved,
}: {
  uid: string;
  proposal: StructuredWorkflowSpec;
  connectionCheck?: GoogleAccountConnectionCheck;
  draftWorkflowId?: string;
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  onBackToConversation: () => void;
  onResetAndCreateAnother: () => void;
  onSaved?: (workflow: WorkflowItem) => void;
}) {
  const [workflowName, setWorkflowName] = React.useState(proposal.workflowName);
  const [instructionSummary, setInstructionSummary] = React.useState(
    proposal.instructionSummary
  );
  const [selectedServices, setSelectedServices] = React.useState<
    GoogleServiceId[]
  >(proposal.requiredGoogleIntegrations);
  const [savingMode, setSavingMode] = React.useState<WorkflowStatus | null>(
    null
  );
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [savedWorkflow, setSavedWorkflow] = React.useState<WorkflowItem | null>(
    null
  );
  const [showRawJson, setShowRawJson] = React.useState(false);

  const toggleService = (serviceId: GoogleServiceId) => {
    setSelectedServices((prev) =>
      prev.includes(serviceId)
        ? prev.filter((id) => id !== serviceId)
        : [...prev, serviceId]
    );
  };

  const missingConnections = selectedServices.filter(
    (id) => connections[id]?.status !== 'connected'
  );

  const servicesWithMissingScopes = selectedServices.filter((id) => {
    const serverCheck = connectionCheck?.services[id];
    return Boolean(
      connections[id]?.status === 'connected' &&
        serverCheck &&
        serverCheck.missingScopes.length > 0
    );
  });

  const visiblePermissions = React.useMemo(() => {
    const byId = new Map(
      proposal.approvalRequirements.permissions.map((p) => [p.serviceId, p])
    );
    return selectedServices.map((serviceId) => {
      const existing = byId.get(serviceId);
      if (existing) return existing;
      const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
      return {
        serviceId,
        action: `${def.name}: ${
          def.permissionsSummary[0]?.action ?? 'Authorized access'
        }`,
        detail:
          def.permissionsSummary[0]?.detail ??
          `Allows FlowPilot to run steps in ${def.name}.`,
        scopes: def.scopes.map((s) =>
          s.replace('https://www.googleapis.com/auth/', '')
        ),
      };
    });
  }, [proposal.approvalRequirements.permissions, selectedServices]);

  const handleSaveOrActivate = async (targetStatus: WorkflowStatus) => {
    setSaveError(null);
    setSavingMode(targetStatus);
    try {
      if (draftWorkflowId) {
        const res = await updateUserWorkflow(uid, draftWorkflowId, {
          name: workflowName,
          instruction: instructionSummary,
          services: selectedServices,
          status: targetStatus,
        });
        if (!res.ok) {
          setSaveError(res.error || 'Could not update workflow draft.');
          return;
        }
        const completed: WorkflowItem = {
          uid,
          id: draftWorkflowId,
          name: workflowName.trim(),
          instruction: instructionSummary.trim(),
          services: selectedServices,
          status: targetStatus,
          triggerType: proposal.triggerType,
          riskLevel: proposal.riskClassification.level,
          scheduleLabel: proposal.executionSchedule.intervalLabel,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        };
        setSavedWorkflow(completed);
        onSaved?.(completed);
        return;
      }

      const res = await createUserWorkflow(uid, {
        name: workflowName,
        instruction: instructionSummary,
        services: selectedServices,
        status: targetStatus,
        triggerType: proposal.triggerType,
        riskLevel: proposal.riskClassification.level,
        scheduleLabel: proposal.executionSchedule.intervalLabel,
      });

      if (res.error || !res.workflow) {
        setSaveError(res.error || 'Could not save workflow.');
        return;
      }

      setSavedWorkflow(res.workflow);
      onSaved?.(res.workflow);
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
            <div className="space-y-1">
              <h2 className="text-[20px] font-bold tracking-[-0.02em] text-ink">
                {savedWorkflow.status === 'active'
                  ? 'Workflow approved and activated'
                  : 'Workflow saved as draft'}
              </h2>
              <p className="text-[14px] text-ink-secondary leading-relaxed">
                <span className="font-semibold text-ink">
                  {savedWorkflow.name}
                </span>{' '}
                {savedWorkflow.status === 'active'
                  ? 'is now active in your Automations list. You can run or pause it anytime from Automations.'
                  : 'remains saved safely as a draft and will not execute until you explicitly approve and activate it.'}
              </p>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center gap-2.5 pt-2">
            <Link
              href="/dashboard?tab=automations"
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-accent px-4 text-[14px] font-semibold text-white hover:bg-accent-hover transition-colors"
            >
              <span>Open in Automations</span>
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
            </Link>
            <Button
              type="button"
              variant="outline"
              size="md"
              onClick={onResetAndCreateAnother}
            >
              Create another automation
            </Button>
          </div>
        </Surface>
      </div>
    );
  }

  const triggerConfigEntries = Object.entries(proposal.triggerConfig);
  const riskToneClass =
    proposal.riskClassification.level === 'high'
      ? 'text-danger'
      : proposal.riskClassification.level === 'medium'
        ? 'text-accent'
        : 'text-sage';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <button
          type="button"
          onClick={onBackToConversation}
          className="inline-flex min-h-[44px] items-center gap-2 text-[14px] font-semibold text-ink-secondary hover:text-ink transition-colors"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          <span>Back to conversation</span>
        </button>
        <p className="text-[13px] font-medium text-ink-muted">
          {draftWorkflowId ? 'Saved draft · ' : ''}Not executed until approved
        </p>
      </div>

      <section className="space-y-1.5">
        <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
          Review workflow draft
        </h2>
        <p className="text-[14px] text-ink-secondary leading-relaxed">
          {proposal.description}
        </p>
      </section>

      {saveError && <AuthAlert tone="error" message={saveError} />}

      <AuthAlert
        tone="info"
        title="Saved as draft — zero actions executed"
        message="This workflow has been validated against FlowPilot’s allowed trigger and action catalogue. Nothing runs in Google Workspace until you explicitly approve and activate it below."
      />

      {/* Editable Name & Saved Rule */}
      <Surface tone="paper" padding="lg" className="space-y-4">
        <Input
          label="Workflow name"
          value={workflowName}
          onChange={(e) => setWorkflowName(e.target.value)}
          maxLength={120}
          required
        />

        <Textarea
          label="Workflow rule summary"
          hint="Validated instruction stored with your draft."
          value={instructionSummary}
          onChange={(e) => setInstructionSummary(e.target.value)}
          maxChars={500}
          currentLength={instructionSummary.length}
          rows={3}
          required
        />
      </Surface>

      {/* Trigger Type, Trigger Configuration, Execution Schedule */}
      <Surface
        tone="paper"
        padding="none"
        className="divide-y divide-border overflow-hidden"
      >
        <div className="p-4 sm:p-5 flex items-start gap-3.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-accent text-accent">
            <Zap className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="space-y-2 min-w-0 flex-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
                Trigger type & configuration
              </p>
              <code className="font-mono text-[12px] text-accent">
                {proposal.triggerType}
              </code>
            </div>
            <p className="text-[15px] font-semibold text-ink">
              {proposal.triggerLabel}
            </p>
            {triggerConfigEntries.length > 0 && (
              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                {triggerConfigEntries.map(([key, val]) => (
                  <div
                    key={key}
                    className="rounded-lg border border-border bg-canvas/70 px-3 py-2"
                  >
                    <dt className="font-mono text-[11px] text-ink-muted">
                      {key}
                    </dt>
                    <dd className="text-[13px] font-medium text-ink break-words">
                      {formatConfigValue(val)}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        </div>

        <div className="p-4 sm:p-5 flex items-start gap-3.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-ink-secondary">
            <Clock className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="space-y-1 min-w-0 flex-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
                Execution schedule
              </p>
              <code className="font-mono text-[12px] text-ink-muted">
                {proposal.executionSchedule.mode} ·{' '}
                {proposal.executionSchedule.intervalLabel}
              </code>
            </div>
            <p className="text-[15px] font-medium text-ink leading-relaxed">
              {proposal.executionSchedule.frequencySummary}
            </p>
          </div>
        </div>
      </Surface>

      {/* Required Google Integrations & Account Connection Check */}
      <Surface tone="paper" padding="lg" className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              Required Google integrations & account check
            </p>
            <p className="text-[14px] text-ink-secondary mt-0.5">
              Verifies whether your Google accounts and required permissions are
              already connected.
            </p>
          </div>
          <Link
            href="/connections"
            className="inline-flex min-h-[36px] items-center gap-1 text-[13px] font-semibold text-accent hover:underline"
          >
            <span>Connection Centre</span>
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>

        <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
          {GOOGLE_INTEGRATIONS.map((service) => {
            const selected = selectedServices.includes(service.id);
            const conn = connections[service.id];
            const statusMeta = getServiceStatusDisplay(
              conn?.status ?? 'not_connected'
            );
            const missingScopes =
              connectionCheck?.services[service.id]?.missingScopes ?? [];

            return (
              <button
                key={service.id}
                type="button"
                onClick={() => toggleService(service.id)}
                aria-pressed={selected}
                className={cn(
                  'flex w-full min-h-[56px] items-center gap-3 px-4 py-3 text-left transition-colors',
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
                    {conn?.accountEmail && <span> · {conn.accountEmail}</span>}
                  </p>
                  {selected &&
                    conn?.status === 'connected' &&
                    missingScopes.length > 0 && (
                      <p className="text-[12px] text-accent mt-0.5">
                        Additional permission needed:{' '}
                        <span className="font-mono">
                          {missingScopes.join(', ')}
                        </span>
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
              </button>
            );
          })}
        </div>

        {(missingConnections.length > 0 ||
          servicesWithMissingScopes.length > 0) && (
          <AuthAlert
            tone="info"
            title="Google connection required before running"
            message={`${
              missingConnections.length > 0
                ? `Not connected: ${missingConnections
                    .map((id) => GOOGLE_INTEGRATION_BY_ID[id].name)
                    .join(', ')}. `
                : ''
            }${
              servicesWithMissingScopes.length > 0
                ? `Needs updated permissions: ${servicesWithMissingScopes
                    .map((id) => GOOGLE_INTEGRATION_BY_ID[id].name)
                    .join(', ')}. `
                : ''
            }Keep this saved as a draft now and finish connecting in the Connection Centre.`}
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

      {/* Conditions & Input Data */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <Surface tone="paper" padding="lg" className="space-y-3">
          <div className="flex items-center gap-2.5">
            <Filter className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              Conditions
            </p>
          </div>
          <ul className="space-y-2.5 text-[14px] text-ink leading-relaxed">
            {proposal.conditions.map((cond, idx) => (
              <li key={idx} className="flex items-start gap-2.5">
                <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-accent shrink-0" />
                <span>{cond}</span>
              </li>
            ))}
          </ul>
        </Surface>

        <Surface tone="paper" padding="lg" className="space-y-3">
          <div className="flex items-center gap-2.5">
            <Database
              className="h-4 w-4 text-ink-secondary shrink-0"
              aria-hidden="true"
            />
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              Input data
            </p>
          </div>
          <ul className="space-y-2.5 text-[14px] text-ink leading-relaxed">
            {proposal.inputData.map((field, idx) => (
              <li key={idx} className="flex items-start gap-2.5">
                <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-ink-muted shrink-0" />
                <span>{field}</span>
              </li>
            ))}
          </ul>
        </Surface>
      </div>

      {/* Ordered Actions (strict catalogue IDs + config) */}
      <Surface tone="paper" padding="lg" className="space-y-3.5">
        <div className="flex items-center gap-2.5">
          <ListChecks className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />
          <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
            Ordered actions (predefined catalogue)
          </p>
        </div>
        <ol className="divide-y divide-border rounded-xl border border-border bg-canvas/50 overflow-hidden">
          {proposal.orderedActions.map((step) => {
            const cfgEntries = Object.entries(step.config);
            return (
              <li key={step.stepNumber} className="p-4 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="font-mono text-[12px] font-bold tabular-nums text-accent shrink-0">
                      {String(step.stepNumber).padStart(2, '0')}
                    </span>
                    <GoogleServiceIcon serviceId={step.serviceId} size="sm" />
                    <span className="text-[14px] font-semibold text-ink">
                      {step.label}
                    </span>
                  </div>
                  <code className="font-mono text-[12px] text-ink-muted">
                    {step.actionType}
                  </code>
                </div>
                <p className="text-[13px] text-ink-secondary leading-relaxed">
                  {step.description}
                </p>
                {cfgEntries.length > 0 && (
                  <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1 text-[12px] text-ink-muted">
                    {cfgEntries.map(([k, v]) => (
                      <span key={k}>
                        <span className="font-mono">{k}:</span>{' '}
                        <span className="text-ink font-medium">
                          {formatConfigValue(v)}
                        </span>
                      </span>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </Surface>

      {/* Destination Resources */}
      <Surface tone="paper" padding="lg" className="space-y-3.5">
        <div className="flex items-center gap-2.5">
          <FolderOutput
            className="h-4 w-4 text-ink-secondary shrink-0"
            aria-hidden="true"
          />
          <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
            Destination resources
          </p>
        </div>
        <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
          {proposal.destinationResources.map((dest, idx) => (
            <div key={idx} className="p-4 flex items-start gap-3">
              <GoogleServiceIcon serviceId={dest.serviceId} size="sm" />
              <div className="space-y-0.5 min-w-0">
                <p className="text-[14px] font-semibold text-ink">
                  {dest.targetName}{' '}
                  <span className="font-normal text-ink-muted">
                    ({dest.resourceType})
                  </span>
                </p>
                <p className="text-[13px] text-ink-secondary leading-relaxed">
                  {dest.detail}
                </p>
              </div>
            </div>
          ))}
        </div>
      </Surface>

      {/* Approval Requirements & Permissions */}
      <Surface tone="paper" padding="lg" className="space-y-4">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />
          <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
            Approval requirements & permissions
          </p>
        </div>

        <ul className="space-y-2 text-[14px] text-ink leading-relaxed">
          {proposal.approvalRequirements.requiredApprovalSteps.map((step, idx) => (
            <li key={idx} className="flex items-start gap-2.5">
              <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-sage shrink-0" />
              <span>{step}</span>
            </li>
          ))}
        </ul>

        <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
          {visiblePermissions.map((perm) => (
            <div key={perm.serviceId} className="p-4 space-y-1.5">
              <div className="flex items-center gap-2.5">
                <GoogleServiceIcon serviceId={perm.serviceId} size="sm" />
                <p className="text-[14px] font-semibold text-ink">
                  {perm.action}
                </p>
              </div>
              <p className="text-[13px] text-ink-secondary leading-relaxed">
                {perm.detail}
              </p>
              <p className="font-mono text-[12px] text-ink-muted break-all">
                Scopes: {perm.scopes.join(', ')}
              </p>
            </div>
          ))}
        </div>
      </Surface>

      {/* Risk Classification */}
      <Surface tone="subtle" padding="lg" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <AlertTriangle
              className="h-4 w-4 text-accent shrink-0"
              aria-hidden="true"
            />
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              Risk classification
            </p>
          </div>
          <span
            className={cn(
              'font-mono text-[12px] font-bold uppercase tracking-[0.04em]',
              riskToneClass
            )}
          >
            {proposal.riskClassification.level} risk
          </span>
        </div>

        <p className="text-[14px] font-medium text-ink leading-relaxed">
          {proposal.riskClassification.summary}
        </p>

        <ul className="space-y-2 text-[13px] text-ink-secondary leading-relaxed">
          {proposal.riskClassification.factors.map((risk, idx) => (
            <li key={idx} className="flex items-start gap-2.5">
              <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-accent shrink-0" />
              <span>{risk}</span>
            </li>
          ))}
        </ul>
      </Surface>

      {/* Validated Structured JSON Inspector */}
      <Surface tone="paper" padding="md" className="space-y-3">
        <button
          type="button"
          onClick={() => setShowRawJson((prev) => !prev)}
          className="flex w-full min-h-[36px] items-center justify-between text-[13px] font-semibold text-ink-secondary hover:text-ink"
        >
          <span className="inline-flex items-center gap-2">
            <Code2 className="h-4 w-4 text-accent" aria-hidden="true" />
            <span>Inspect validated structured workflow JSON</span>
          </span>
          {showRawJson ? (
            <ChevronUp className="h-4 w-4" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-4 w-4" aria-hidden="true" />
          )}
        </button>

        {showRawJson && (
          <pre className="overflow-x-auto rounded-lg border border-border bg-canvas p-3.5 font-mono text-[12px] leading-relaxed text-ink">
            {JSON.stringify(proposal, null, 2)}
          </pre>
        )}
      </Surface>

      {/* Explicit user confirmation controls */}
      <Surface
        tone="paper"
        padding="md"
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-3"
      >
        <Button
          type="button"
          variant="ghost"
          size="md"
          onClick={onBackToConversation}
          disabled={Boolean(savingMode)}
          className="sm:w-auto w-full"
        >
          Revise in chat
        </Button>

        <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
          <Button
            type="button"
            variant="outline"
            size="md"
            leftIcon={<Pause className="h-4 w-4" />}
            loading={savingMode === 'draft'}
            disabled={Boolean(savingMode) || selectedServices.length === 0}
            onClick={() => handleSaveOrActivate('draft')}
            className="sm:w-auto w-full"
          >
            {draftWorkflowId ? 'Keep as draft' : 'Save as draft'}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="md"
            leftIcon={<Play className="h-4 w-4" />}
            loading={savingMode === 'active'}
            disabled={Boolean(savingMode) || selectedServices.length === 0}
            onClick={() => handleSaveOrActivate('active')}
            className="sm:w-auto w-full"
          >
            Approve & activate
          </Button>
        </div>
      </Surface>
    </div>
  );
}
