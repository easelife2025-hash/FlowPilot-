'use client';

import * as React from 'react';
import { Check, ExternalLink, LockKeyhole, ShieldCheck } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import {
  formatScopeShortName,
  getDefaultAutomationIds,
  GOOGLE_INTEGRATION_BY_ID,
  resolveMinimumScopesForService,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';

export interface GooglePermissionSheetProps {
  serviceId: GoogleServiceId | null;
  open: boolean;
  initialSelectedAutomations?: string[];
  loading?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirmAuthorize: (
    serviceId: GoogleServiceId,
    selectedAutomationIds: string[]
  ) => void;
}

export function GooglePermissionSheet({
  serviceId,
  open,
  initialSelectedAutomations,
  loading = false,
  error = null,
  onClose,
  onConfirmAuthorize,
}: GooglePermissionSheetProps) {
  const definition = serviceId ? GOOGLE_INTEGRATION_BY_ID[serviceId] : null;

  const [selectedByService, setSelectedByService] = React.useState<
    Partial<Record<GoogleServiceId, string[]>>
  >({});

  const selectedIds = React.useMemo(() => {
    if (!serviceId) return [];
    const custom = selectedByService[serviceId];
    if (custom) return custom;
    if (initialSelectedAutomations && initialSelectedAutomations.length > 0) {
      return initialSelectedAutomations;
    }
    return getDefaultAutomationIds(serviceId);
  }, [serviceId, selectedByService, initialSelectedAutomations]);

  const scopePreview = React.useMemo(() => {
    if (!serviceId || selectedIds.length === 0) return null;
    try {
      return resolveMinimumScopesForService(serviceId, selectedIds);
    } catch {
      return null;
    }
  }, [serviceId, selectedIds]);

  const toggleAutomation = (automationId: string) => {
    if (!serviceId || loading) return;
    setSelectedByService((prev) => {
      const current =
        prev[serviceId] ??
        (initialSelectedAutomations && initialSelectedAutomations.length > 0
          ? initialSelectedAutomations
          : getDefaultAutomationIds(serviceId));
      const exists = current.includes(automationId);
      const next = exists
        ? current.filter((id) => id !== automationId)
        : [...current, automationId];
      return {
        ...prev,
        [serviceId]: next,
      };
    });
  };

  return (
    <BottomSheet
      open={open && Boolean(definition)}
      onClose={() => {
        if (!loading) onClose();
      }}
      title={
        definition ? `Connect ${definition.name}` : 'Connect Google Account'
      }
      subtitle="Select only the automations you need so FlowPilot requests the minimum Google permissions."
      footer={
        definition ? (
          <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5">
            <Button
              variant="outline"
              size="md"
              disabled={loading}
              onClick={onClose}
              className="w-full sm:w-auto rounded-full"
            >
              Cancel
            </Button>
            <Button
              variant="secondary"
              size="md"
              loading={loading}
              disabled={!scopePreview}
              rightIcon={<ExternalLink className="h-4 w-4" />}
              onClick={() =>
                onConfirmAuthorize(
                  definition.id,
                  scopePreview ? scopePreview.selectedIds : selectedIds
                )
              }
              className="w-full sm:w-auto rounded-full bg-[#141413] hover:bg-[#262523]"
            >
              Continue to Google OAuth
            </Button>
          </div>
        ) : null
      }
    >
      {definition && (
        <div className="space-y-4">
          <div className="flex items-center gap-3 rounded-xl border border-border bg-surface-subtle/60 px-4 py-3">
            <GoogleServiceIcon serviceId={definition.id} size="md" />
            <div className="min-w-0">
              <p className="text-[15px] font-semibold text-ink">
                {definition.name}
              </p>
              <p className="text-[13px] text-ink-muted">
                {definition.shortLabel} · Official Google OAuth 2.0
              </p>
            </div>
          </div>

          {error && <AuthAlert tone="error" message={error} />}

          {/* Selectable Automations for Least-Privilege Scope Selection */}
          <div className="space-y-2">
            <p className="text-[13px] font-semibold text-ink">
              1. Choose automations to enable
            </p>
            <Surface
              tone="paper"
              padding="none"
              className="divide-y divide-border overflow-hidden"
            >
              {definition.automations.map((automation) => {
                const checked = selectedIds.includes(automation.id);
                return (
                  <button
                    key={automation.id}
                    type="button"
                    disabled={loading}
                    onClick={() => toggleAutomation(automation.id)}
                    aria-pressed={checked}
                    className={cn(
                      'flex w-full min-h-[56px] items-start justify-between gap-3 px-4 py-3 text-left transition-[background-color,transform] duration-150 active:scale-[0.99] touch-manipulation cursor-pointer',
                      checked
                        ? 'bg-surface-accent/40'
                        : 'hover:bg-surface-subtle/60'
                    )}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-[14px] font-semibold text-ink">
                        {automation.label}
                      </p>
                      <p className="text-[13px] text-ink-secondary leading-relaxed">
                        {automation.description}
                      </p>
                    </div>
                    <span
                      className={cn(
                        'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors',
                        checked
                          ? 'border-accent bg-accent text-white'
                          : 'border-border-strong bg-surface'
                      )}
                      aria-hidden="true"
                    >
                      {checked && <Check className="h-3.5 w-3.5" />}
                    </span>
                  </button>
                );
              })}
            </Surface>
            {selectedIds.length === 0 && (
              <p className="text-[12px] font-medium text-accent">
                Select at least one automation capability above to continue.
              </p>
            )}
          </div>

          {/* Minimum OAuth Permissions Computed Live */}
          {scopePreview && (
            <div className="space-y-2">
              <p className="text-[13px] font-semibold text-ink">
                2. Minimum permissions FlowPilot will request
              </p>
              <Surface
                tone="paper"
                padding="none"
                className="divide-y divide-border"
              >
                {scopePreview.permissionsSummary.map((item) => (
                  <div key={item.action} className="px-4 py-3 space-y-1">
                    <div className="flex items-center gap-2 text-[14px] font-semibold text-ink">
                      <LockKeyhole
                        className="h-3.5 w-3.5 shrink-0 text-accent"
                        aria-hidden="true"
                      />
                      <span>{item.action}</span>
                    </div>
                    <p className="text-[13px] text-ink-secondary leading-relaxed pl-5">
                      {item.detail}
                    </p>
                  </div>
                ))}
                <div className="px-4 py-2.5 bg-surface-subtle/50 flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-muted mr-1">
                    OAuth scopes:
                  </span>
                  {scopePreview.scopes.map((scope) => (
                    <code
                      key={scope}
                      className="font-mono text-[11px] text-ink-secondary bg-surface border border-border rounded px-1.5 py-0.5"
                    >
                      {formatScopeShortName(scope)}
                    </code>
                  ))}
                </div>
              </Surface>
            </div>
          )}

          <Surface tone="sage" padding="sm">
            <div className="flex items-start gap-2.5">
              <ShieldCheck
                className="h-4 w-4 shrink-0 text-sage mt-0.5"
                aria-hidden="true"
              />
              <div className="space-y-1">
                <p className="text-[13px] font-semibold text-ink">
                  You stay in control
                </p>
                <p className="text-[13px] text-ink-secondary leading-relaxed">
                  {definition.safeguardNote} OAuth tokens stay encrypted on the
                  server and can be revoked anytime.
                </p>
              </div>
            </div>
          </Surface>
        </div>
      )}
    </BottomSheet>
  );
}
