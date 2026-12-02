'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowUpRight, CheckCircle2, Play, Shield } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { Button } from '@/components/ui/Button';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import {
  GOOGLE_INTEGRATION_BY_ID,
  formatScopeShortName,
  type GoogleConnectionStatus,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  createUserWorkflow,
  type WorkflowItem,
  type WorkflowStatus,
} from '@/lib/firebase/workflows';
import type { AutomationTemplate } from '@/lib/automations/templates';

function getConnectionLabel(status: GoogleConnectionStatus): {
  label: string;
  toneClass: string;
  isConnected: boolean;
} {
  switch (status) {
    case 'connected':
      return { label: 'Connected', toneClass: 'text-sage', isConnected: true };
    case 'expired':
      return {
        label: 'Token expired',
        toneClass: 'text-accent',
        isConnected: false,
      };
    case 'revoked':
      return {
        label: 'Access revoked',
        toneClass: 'text-danger',
        isConnected: false,
      };
    case 'failed':
      return {
        label: 'Connection failed',
        toneClass: 'text-danger',
        isConnected: false,
      };
    default:
      return {
        label: 'Not connected',
        toneClass: 'text-ink-muted',
        isConnected: false,
      };
  }
}

function TemplateCustomizeForm({
  uid,
  template,
  connections,
  busyStatus,
  onActivated,
  onClose,
  onBusyChange,
}: {
  uid: string;
  template: AutomationTemplate;
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  busyStatus: WorkflowStatus | null;
  onActivated: (workflow: WorkflowItem) => void;
  onClose: () => void;
  onBusyChange: (busyMode: WorkflowStatus | null) => void;
}) {
  const initialFieldValues = React.useMemo(() => {
    const map: Record<string, string> = {};
    for (const field of template.customFields) {
      map[field.key] = field.defaultValue;
    }
    return map;
  }, [template]);

  const [name, setName] = React.useState(template.title);
  const [fieldValues, setFieldValues] =
    React.useState<Record<string, string>>(initialFieldValues);
  const [instruction, setInstruction] = React.useState(() =>
    template.buildInstruction(initialFieldValues)
  );
  const [hasCustomInstruction, setHasCustomInstruction] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const missingServices = template.requiredServices.filter(
    (serviceId) => connections[serviceId]?.status !== 'connected'
  );

  const handleFieldChange = (key: string, value: string) => {
    const nextValues = { ...fieldValues, [key]: value };
    setFieldValues(nextValues);
    if (!hasCustomInstruction) {
      setInstruction(template.buildInstruction(nextValues));
    }
  };

  const handleSave = async (targetStatus: WorkflowStatus) => {
    setError(null);
    onBusyChange(targetStatus);

    try {
      const result = await createUserWorkflow(uid, {
        name,
        instruction,
        services: template.requiredServices,
        status: targetStatus,
      });

      if (result.error || !result.workflow) {
        setError(result.error || 'Could not save automation.');
        return;
      }

      onActivated(result.workflow);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Unable to save automation.'
      );
    } finally {
      onBusyChange(null);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void handleSave('active');
  };

  return (
    <form
      id="template-customize-form"
      onSubmit={handleFormSubmit}
      className="space-y-6"
    >
      {/* 1. Problem it solves */}
      <section className="space-y-1.5">
        <h3 className="text-[13px] font-semibold text-ink">
          Problem it solves
        </h3>
        <p className="text-[14px] text-ink-secondary leading-relaxed">
          {template.problemSolved}
        </p>
      </section>

      {/* 2. Required Google services */}
      <section className="space-y-2 border-t border-border pt-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-ink">
            Required Google services
          </h3>
          {missingServices.length > 0 && (
            <Link
              href="/connections"
              className="inline-flex items-center gap-1 text-[12px] font-semibold text-accent hover:underline"
            >
              <span>Open Connection Centre</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          )}
        </div>

        <div className="divide-y divide-border rounded-xl border border-border bg-canvas overflow-hidden">
          {template.requiredServices.map((serviceId) => {
            const def = GOOGLE_INTEGRATION_BY_ID[serviceId];
            const conn = connections[serviceId];
            const statusMeta = getConnectionLabel(
              conn?.status ?? 'not_connected'
            );

            return (
              <div
                key={serviceId}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <GoogleServiceIcon
                    serviceId={serviceId}
                    size="sm"
                    muted={!statusMeta.isConnected}
                  />
                  <div className="min-w-0">
                    <p className="text-[14px] font-semibold text-ink truncate">
                      {def.name}
                    </p>
                    <p className="text-[12px] text-ink-muted truncate">
                      {conn?.accountEmail || def.shortLabel}
                    </p>
                  </div>
                </div>

                <span
                  className={cn(
                    'text-[12px] font-semibold shrink-0',
                    statusMeta.toneClass
                  )}
                >
                  {statusMeta.label}
                </span>
              </div>
            );
          })}
        </div>

        {missingServices.length > 0 && (
          <AuthAlert
            tone="info"
            message={`Connect ${missingServices
              .map((id) => GOOGLE_INTEGRATION_BY_ID[id].name)
              .join(' and ')} in the Connection Centre before running this workflow. You can still customise and save it now.`}
          />
        )}
      </section>

      {/* 3. What triggers it */}
      <section className="space-y-1.5 border-t border-border pt-4">
        <h3 className="text-[13px] font-semibold text-ink">What triggers it</h3>
        <p className="text-[14px] text-ink-secondary leading-relaxed">
          {template.trigger}
        </p>
      </section>

      {/* 4. What actions it performs */}
      <section className="space-y-2 border-t border-border pt-4">
        <h3 className="text-[13px] font-semibold text-ink">
          Actions it performs
        </h3>
        <ol className="space-y-2">
          {template.actions.map((step, index) => (
            <li
              key={index}
              className="flex items-start gap-2.5 text-[14px] text-ink-secondary leading-relaxed"
            >
              <span className="font-mono text-[12px] font-semibold tabular-nums text-ink-muted pt-0.5 shrink-0">
                0{index + 1}.
              </span>
              <span>{step}</span>
            </li>
          ))}
        </ol>
      </section>

      {/* 5. Permissions it needs */}
      <section className="space-y-2 border-t border-border pt-4">
        <div className="flex items-center gap-1.5">
          <Shield className="h-3.5 w-3.5 text-sage" aria-hidden="true" />
          <h3 className="text-[13px] font-semibold text-ink">
            Permissions required
          </h3>
        </div>

        <div className="divide-y divide-border rounded-xl border border-border bg-canvas overflow-hidden">
          {template.permissions.map((perm) => (
            <div key={`${perm.serviceId}-${perm.scope}`} className="px-3.5 py-2.5 space-y-0.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[13px] font-semibold text-ink">
                  {perm.label}
                </p>
                <span className="font-mono text-[11px] text-ink-muted">
                  {formatScopeShortName(perm.scope)}
                </span>
              </div>
              <p className="text-[12px] text-ink-muted leading-snug">
                {perm.reason}
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* 6. Customise & explicitly activate */}
      <section className="space-y-4 border-t border-border pt-5">
        <div className="space-y-0.5">
          <h3 className="text-[15px] font-semibold text-ink">
            Customise this template
          </h3>
          <p className="text-[12px] text-ink-muted">
            Adjust the workflow name, settings, and rule before activating.
          </p>
        </div>

        {error && <AuthAlert tone="error" message={error} />}

        <Input
          label="Workflow name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={120}
          required
        />

        {template.customFields.map((field) => (
          <Input
            key={field.key}
            label={field.label}
            placeholder={field.placeholder}
            hint={field.hint}
            value={fieldValues[field.key] ?? ''}
            onChange={(e) => handleFieldChange(field.key, e.target.value)}
          />
        ))}

        <Textarea
          label="Automation instruction"
          value={instruction}
          onChange={(e) => {
            setHasCustomInstruction(true);
            setInstruction(e.target.value);
          }}
          maxChars={500}
          currentLength={instruction.length}
          rows={3}
          required
        />

        <div className="flex items-center justify-between gap-3 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={busyStatus === 'paused'}
            disabled={busyStatus !== null}
            onClick={() => void handleSave('paused')}
          >
            Save as paused
          </Button>
          <span className="text-[12px] text-ink-muted">
            Nothing activates until you choose below.
          </span>
        </div>
      </section>
    </form>
  );
}

export function TemplateCustomizeSheet({
  template,
  onClose,
  uid,
  connections,
  onActivated,
}: {
  template: AutomationTemplate | null;
  onClose: () => void;
  uid: string;
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  onActivated: (workflow: WorkflowItem) => void;
}) {
  const [busyStatus, setBusyStatus] = React.useState<WorkflowStatus | null>(
    null
  );

  return (
    <BottomSheet
      open={Boolean(template)}
      onClose={onClose}
      title={template?.title ?? 'Automation template'}
      subtitle={
        template
          ? `${GOOGLE_INTEGRATION_BY_ID[template.category].name} template · Review and customise before activating`
          : undefined
      }
      footer={
        <div className="flex items-center justify-between gap-2.5">
          <Button
            variant="ghost"
            size="sm"
            onClick={onClose}
            disabled={busyStatus !== null}
          >
            Close
          </Button>
          <Button
            type="submit"
            form="template-customize-form"
            variant="primary"
            size="md"
            loading={busyStatus === 'active'}
            disabled={busyStatus !== null}
            leftIcon={<Play className="h-4 w-4" />}
          >
            Activate automation
          </Button>
        </div>
      }
    >
      {template && (
        <TemplateCustomizeForm
          key={template.id}
          uid={uid}
          template={template}
          connections={connections}
          busyStatus={busyStatus}
          onActivated={onActivated}
          onClose={onClose}
          onBusyChange={setBusyStatus}
        />
      )}
    </BottomSheet>
  );
}

export function TemplateActivatedBanner({
  workflow,
  onViewAutomations,
}: {
  workflow: WorkflowItem;
  onViewAutomations?: () => void;
}) {
  return (
    <AuthAlert
      tone="success"
      title={
        workflow.status === 'active'
          ? `Activated "${workflow.name}"`
          : `Saved "${workflow.name}" as paused`
      }
      message={
        workflow.status === 'active'
          ? 'Your customised automation is now active in your workspace.'
          : 'You can inspect, run, or activate it anytime from Automations.'
      }
      action={
        onViewAutomations ? (
          <button
            type="button"
            onClick={onViewAutomations}
            className="inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-80"
          >
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Open Automations</span>
          </button>
        ) : (
          <Link
            href="/dashboard?tab=automations"
            className="inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-80"
          >
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Open Automations</span>
          </Link>
        )
      }
    />
  );
}
