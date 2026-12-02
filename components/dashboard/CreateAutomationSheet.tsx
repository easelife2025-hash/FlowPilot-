'use client';

import * as React from 'react';
import Link from 'next/link';
import { Check, ArrowUpRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { Button } from '@/components/ui/Button';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import {
  GOOGLE_INTEGRATIONS,
  type GoogleConnectionStatus,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import { createUserWorkflow, type WorkflowItem } from '@/lib/firebase/workflows';

function getServiceStatusText(status: GoogleConnectionStatus): {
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

function suggestServicesFromInstruction(
  text: string,
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>
): GoogleServiceId[] {
  const lower = text.toLowerCase();
  const matched: GoogleServiceId[] = [];
  if (lower.includes('gmail') || lower.includes('email') || lower.includes('inbox') || lower.includes('mail')) {
    matched.push('gmail');
  }
  if (lower.includes('drive') || lower.includes('file') || lower.includes('folder') || lower.includes('pdf') || lower.includes('attachment')) {
    matched.push('drive');
  }
  if (lower.includes('sheet') || lower.includes('spreadsheet') || lower.includes('row') || lower.includes('table') || lower.includes('log')) {
    matched.push('sheets');
  }
  if (lower.includes('calendar') || lower.includes('meeting') || lower.includes('event') || lower.includes('schedule')) {
    matched.push('calendar');
  }

  if (matched.length > 0) return matched;

  const connectedIds = GOOGLE_INTEGRATIONS.filter(
    (s) => connections[s.id]?.status === 'connected'
  ).map((s) => s.id);
  if (connectedIds.length > 0) return [connectedIds[0]];

  return ['gmail'];
}

function suggestNameFromInstruction(text: string): string {
  const cleaned = text.trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  if (cleaned.length <= 54) return cleaned;
  return `${cleaned.slice(0, 51).trimEnd()}...`;
}

function CreateAutomationForm({
  uid,
  initialInstruction,
  connections,
  onCreated,
  onClose,
  onSubmittingChange,
}: {
  uid: string;
  initialInstruction: string;
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  onCreated: (workflow: WorkflowItem) => void;
  onClose: () => void;
  onSubmittingChange: (submitting: boolean) => void;
}) {
  const [name, setName] = React.useState(() =>
    suggestNameFromInstruction(initialInstruction)
  );
  const [instruction, setInstruction] = React.useState(initialInstruction);
  const [selectedServices, setSelectedServices] = React.useState<
    GoogleServiceId[]
  >(() => suggestServicesFromInstruction(initialInstruction, connections));
  const [error, setError] = React.useState<string | null>(null);

  const toggleService = (serviceId: GoogleServiceId) => {
    setSelectedServices((prev) => {
      if (prev.includes(serviceId)) {
        return prev.filter((id) => id !== serviceId);
      }
      return [...prev, serviceId];
    });
  };

  const hasDisconnectedSelection = selectedServices.some(
    (id) => connections[id]?.status !== 'connected'
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    onSubmittingChange(true);

    try {
      const result = await createUserWorkflow(uid, {
        name,
        instruction,
        services: selectedServices,
      });

      if (result.error || !result.workflow) {
        setError(result.error || 'Could not save automation.');
        return;
      }

      onCreated(result.workflow);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Unable to save automation.'
      );
    } finally {
      onSubmittingChange(false);
    }
  };

  return (
    <form id="create-automation-form" onSubmit={handleSubmit} className="space-y-5">
      {error && <AuthAlert tone="error" message={error} />}

      <Input
        label="Automation name"
        placeholder="e.g. Daily invoice triage & summary"
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={120}
        required
      />

      <Textarea
        label="What would you like to automate?"
        placeholder="Describe the trigger and what FlowPilot should inspect or organize across your Google tools..."
        value={instruction}
        onChange={(e) => setInstruction(e.target.value)}
        maxChars={500}
        currentLength={instruction.length}
        rows={3}
        required
      />

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-semibold text-ink">
            Google Workspace services
          </span>
          <Link
            href="/connections"
            className="inline-flex items-center gap-1 text-[12px] font-semibold text-accent hover:underline"
          >
            <span>Manage connections</span>
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>

        <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
          {GOOGLE_INTEGRATIONS.map((service) => {
            const selected = selectedServices.includes(service.id);
            const conn = connections[service.id];
            const statusMeta = getServiceStatusText(conn?.status ?? 'not_connected');

            return (
              <button
                key={service.id}
                type="button"
                onClick={() => toggleService(service.id)}
                aria-pressed={selected}
                className={cn(
                  'flex w-full min-h-[56px] items-center gap-3 px-3.5 py-2.5 text-left transition-colors',
                  selected ? 'bg-surface-subtle/80' : 'hover:bg-surface-subtle/40'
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
                    <span className={cn('font-medium', statusMeta.toneClass)}>
                      {statusMeta.label}
                    </span>
                    {conn?.accountEmail && (
                      <span> · {conn.accountEmail}</span>
                    )}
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

        {hasDisconnectedSelection && (
          <p className="text-[12px] text-ink-muted leading-relaxed">
            You can save this workflow now, and connect any remaining Google
            service in the Connection Centre before running it.
          </p>
        )}
      </div>
    </form>
  );
}

export function CreateAutomationSheet({
  open,
  onClose,
  uid,
  initialInstruction = '',
  connections,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  uid: string;
  initialInstruction?: string;
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  onCreated: (workflow: WorkflowItem) => void;
}) {
  const [submitting, setSubmitting] = React.useState(false);

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Create automation"
      subtitle="Define what FlowPilot should automate across your Google Workspace."
      footer={
        <div className="flex items-center justify-end gap-2.5">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="create-automation-form"
            variant="primary"
            size="md"
            loading={submitting}
          >
            Save automation
          </Button>
        </div>
      }
    >
      {open && (
        <CreateAutomationForm
          key={`${initialInstruction}-${open ? 'open' : 'closed'}`}
          uid={uid}
          initialInstruction={initialInstruction}
          connections={connections}
          onCreated={onCreated}
          onClose={onClose}
          onSubmittingChange={setSubmitting}
        />
      )}
    </BottomSheet>
  );
}
