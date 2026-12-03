'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock,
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
  type WorkflowItem,
  type WorkflowStatus,
} from '@/lib/firebase/workflows';
import type { WorkflowProposal } from '@/lib/automations/planner-types';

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

export function WorkflowProposalReview({
  uid,
  proposal,
  connections,
  onBackToConversation,
  onResetAndCreateAnother,
  onSaved,
}: {
  uid: string;
  proposal: WorkflowProposal;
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
  >(proposal.requiredServices);
  const [savingMode, setSavingMode] = React.useState<WorkflowStatus | null>(
    null
  );
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [savedWorkflow, setSavedWorkflow] = React.useState<WorkflowItem | null>(
    null
  );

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

  const visiblePermissions = React.useMemo(() => {
    const byId = new Map(proposal.permissions.map((p) => [p.serviceId, p]));
    return selectedServices.map((serviceId) => {
      const existing = byId.get(serviceId);
      if (existing) return existing;
      const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
      return {
        serviceId,
        action: `${def.name}: ${def.permissionsSummary[0]?.action ?? 'Authorized access'}`,
        detail:
          def.permissionsSummary[0]?.detail ??
          `Allows FlowPilot to run steps in ${def.name}.`,
        scopes: def.scopes.map((s) =>
          s.replace('https://www.googleapis.com/auth/', '')
        ),
      };
    });
  }, [proposal.permissions, selectedServices]);

  const handleSave = async (status: WorkflowStatus) => {
    setSaveError(null);
    setSavingMode(status);
    try {
      const res = await createUserWorkflow(uid, {
        name: workflowName,
        instruction: instructionSummary,
        services: selectedServices,
        status,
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
                  ? 'Workflow activated'
                  : 'Workflow saved as paused'}
              </h2>
              <p className="text-[14px] text-ink-secondary leading-relaxed">
                <span className="font-semibold text-ink">
                  {savedWorkflow.name}
                </span>{' '}
                has been saved to your Automations list. No Google actions have
                been executed yet.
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
          Workflow review · No actions executed yet
        </p>
      </div>

      <section className="space-y-1.5">
        <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
          Review workflow proposal
        </h2>
        <p className="text-[14px] text-ink-secondary leading-relaxed">
          Inspect the trigger, Google services, conditions, permissions, and
          risks before saving or activating this automation.
        </p>
      </section>

      {saveError && <AuthAlert tone="error" message={saveError} />}

      <AuthAlert
        tone="info"
        title="Preview only — nothing has run yet"
        message="FlowPilot has not read or modified anything in your Google Workspace. Review and adjust these details below, then choose whether to activate or save as paused."
      />

      {/* Editable title & compiled instruction */}
      <Surface tone="paper" padding="lg" className="space-y-4">
        <Input
          label="Workflow name"
          value={workflowName}
          onChange={(e) => setWorkflowName(e.target.value)}
          maxLength={120}
          required
        />

        <Textarea
          label="Saved workflow rule"
          hint="This summary is saved with your workflow for future execution."
          value={instructionSummary}
          onChange={(e) => setInstructionSummary(e.target.value)}
          maxChars={500}
          currentLength={instructionSummary.length}
          rows={3}
          required
        />
      </Surface>

      {/* 1. Trigger & 7. Execution Frequency + 6. Destination */}
      <Surface tone="paper" padding="none" className="divide-y divide-border overflow-hidden">
        <div className="p-4 sm:p-5 flex items-start gap-3.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-accent text-accent">
            <Zap className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="space-y-1 min-w-0">
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              1 · Trigger
            </p>
            <p className="text-[15px] font-medium text-ink leading-relaxed">
              {proposal.trigger}
            </p>
          </div>
        </div>

        <div className="p-4 sm:p-5 flex items-start gap-3.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-ink-secondary">
            <FolderOutput className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="space-y-1 min-w-0">
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              6 · Destination
            </p>
            <p className="text-[15px] font-medium text-ink leading-relaxed">
              {proposal.destination}
            </p>
          </div>
        </div>

        <div className="p-4 sm:p-5 flex items-start gap-3.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-ink-secondary">
            <Clock className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="space-y-1 min-w-0">
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              7 · Execution frequency
            </p>
            <p className="text-[15px] font-medium text-ink leading-relaxed">
              {proposal.executionFrequency}
            </p>
          </div>
        </div>
      </Surface>

      {/* 2. Required Google services */}
      <Surface tone="paper" padding="lg" className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              2 · Required Google services
            </p>
            <p className="text-[14px] text-ink-secondary mt-0.5">
              Confirm which Google Workspace services this workflow relies on.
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

        {missingConnections.length > 0 && (
          <p className="text-[13px] text-ink-muted leading-relaxed">
            {missingConnections
              .map((id) => GOOGLE_INTEGRATION_BY_ID[id].name)
              .join(', ')}{' '}
            {missingConnections.length === 1 ? 'is' : 'are'} not connected yet.
            You can still save or activate this workflow now and finish
            connecting in the{' '}
            <Link
              href="/connections"
              className="font-semibold text-accent underline underline-offset-4"
            >
              Connection Centre
            </Link>
            .
          </p>
        )}
      </Surface>

      {/* 3. Conditions, 4. Actions, 5. Required Data */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <Surface tone="paper" padding="lg" className="space-y-3">
          <div className="flex items-center gap-2.5">
            <Filter className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              3 · Conditions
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
              5 · Required data
            </p>
          </div>
          <ul className="space-y-2.5 text-[14px] text-ink leading-relaxed">
            {proposal.requiredData.map((field, idx) => (
              <li key={idx} className="flex items-start gap-2.5">
                <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-ink-muted shrink-0" />
                <span>{field}</span>
              </li>
            ))}
          </ul>
        </Surface>
      </div>

      <Surface tone="paper" padding="lg" className="space-y-3.5">
        <div className="flex items-center gap-2.5">
          <ListChecks className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />
          <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
            4 · Actions in sequence
          </p>
        </div>
        <ol className="divide-y divide-border rounded-xl border border-border bg-canvas/50 overflow-hidden">
          {proposal.actions.map((step, idx) => (
            <li key={idx} className="flex items-start gap-3 px-4 py-3 text-[14px]">
              <span className="font-mono text-[12px] font-bold tabular-nums text-accent pt-0.5 shrink-0">
                {String(idx + 1).padStart(2, '0')}
              </span>
              <span className="text-ink leading-relaxed">{step}</span>
            </li>
          ))}
        </ol>
      </Surface>

      {/* 8. Permissions */}
      <Surface tone="paper" padding="lg" className="space-y-3.5">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />
          <div>
            <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
              8 · Permissions required
            </p>
          </div>
        </div>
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

      {/* 9. Potential risks */}
      <Surface tone="subtle" padding="lg" className="space-y-3">
        <div className="flex items-center gap-2.5">
          <AlertTriangle
            className="h-4 w-4 text-accent shrink-0"
            aria-hidden="true"
          />
          <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
            9 · Potential risks & safeguards
          </p>
        </div>
        <ul className="space-y-2 text-[14px] text-ink-secondary leading-relaxed">
          {proposal.potentialRisks.map((risk, idx) => (
            <li key={idx} className="flex items-start gap-2.5">
              <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-accent shrink-0" />
              <span>{risk}</span>
            </li>
          ))}
        </ul>
      </Surface>

      {/* Explicit user confirmation controls */}
      <Surface tone="paper" padding="md" className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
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
            loading={savingMode === 'paused'}
            disabled={Boolean(savingMode) || selectedServices.length === 0}
            onClick={() => handleSave('paused')}
            className="sm:w-auto w-full"
          >
            Save as paused
          </Button>
          <Button
            type="button"
            variant="primary"
            size="md"
            leftIcon={<Play className="h-4 w-4" />}
            loading={savingMode === 'active'}
            disabled={Boolean(savingMode) || selectedServices.length === 0}
            onClick={() => handleSave('active')}
            className="sm:w-auto w-full"
          >
            Activate workflow
          </Button>
        </div>
      </Surface>
    </div>
  );
}
