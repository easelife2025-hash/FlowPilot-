'use client';

import * as React from 'react';
import {
  ArrowRight,
  Smartphone,
  ShieldCheck,
} from 'lucide-react';
import { WORKSPACE_BLUEPRINTS } from '@/lib/design-tokens';
import type { FoundationSectionId } from '@/types/design-system';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import { ListRow } from '@/components/ui/ListRow';

export interface OverviewSectionProps {
  onNavigate: (section: FoundationSectionId) => void;
}

const SERVICE_ID_MAP: Record<
  'Gmail' | 'Calendar' | 'Drive' | 'Sheets',
  GoogleServiceId
> = {
  Gmail: 'gmail',
  Calendar: 'calendar',
  Drive: 'drive',
  Sheets: 'sheets',
};

export function OverviewSection({ onNavigate }: OverviewSectionProps) {
  const [selectedBlueprint, setSelectedBlueprint] = React.useState<string>(
    WORKSPACE_BLUEPRINTS[0].id
  );

  const activeSpec =
    WORKSPACE_BLUEPRINTS.find((item) => item.id === selectedBlueprint) ??
    WORKSPACE_BLUEPRINTS[0];

  return (
    <div className="space-y-8 sm:space-y-10">
      {/* Focal Hero Anchor */}
      <section className="space-y-5 border-b border-border pb-8">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] font-medium text-ink-muted">
          <span className="text-sage font-semibold">FlowPilot Design Foundation</span>
          <span aria-hidden="true">·</span>
          <span>Mobile-First Architecture</span>
          <span aria-hidden="true">·</span>
          <span>Google Workspace</span>
        </div>

        <h2 className="max-w-2xl text-[28px] sm:text-[36px] font-bold tracking-[-0.025em] leading-[1.15] text-ink text-balance">
          Calm, tactile automation for Google Workspace on mobile.
        </h2>

        <p className="max-w-xl text-[15px] sm:text-[16px] text-ink-secondary leading-[1.6]">
          Built on a warm white canvas, crisp charcoal typography, restrained
          signal orange actions, and muted sage secondary surfaces. Engineered
          for one-handed thumb navigation before full workflow modules are
          wired.
        </p>

        <div className="flex flex-col sm:flex-row sm:items-center gap-3 pt-1">
          <Button
            variant="primary"
            size="lg"
            rightIcon={<ArrowRight className="h-4 w-4" />}
            onClick={() => onNavigate('components')}
            className="w-full sm:w-auto"
          >
            Explore UI Primitives
          </Button>
          <Button
            variant="outline"
            size="lg"
            onClick={() => onNavigate('tokens')}
            className="w-full sm:w-auto"
          >
            Inspect Design Tokens
          </Button>
        </div>
      </section>

      {/* Architectural Pillars — Clean 2-column grid with single elevation */}
      <section aria-labelledby="pillars-heading" className="space-y-4">
        <div className="flex items-baseline justify-between gap-4">
          <h3
            id="pillars-heading"
            className="text-[18px] font-semibold tracking-[-0.015em] text-ink"
          >
            Foundation Pillars
          </h3>
          <span className="font-mono text-xs tabular-nums text-ink-muted">
            04 Core Rules
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Surface tone="paper" padding="md" className="space-y-2">
            <div className="flex items-center gap-2.5 text-ink">
              <Smartphone
                className="h-4 w-4 text-accent shrink-0"
                aria-hidden="true"
              />
              <h4 className="text-[15px] font-semibold">
                Thumb-Zone Ergonomics
              </h4>
            </div>
            <p className="text-[14px] text-ink-secondary leading-relaxed">
              Primary navigation anchors to a 56px bottom tab bar on mobile,
              leaving over 85% of vertical height open for content while
              enforcing 44px minimum touch targets.
            </p>
          </Surface>

          <Surface tone="sage" padding="md" className="space-y-2">
            <div className="flex items-center gap-2.5 text-ink">
              <ShieldCheck
                className="h-4 w-4 text-sage shrink-0"
                aria-hidden="true"
              />
              <h4 className="text-[15px] font-semibold">
                Restrained Color Budget
              </h4>
            </div>
            <p className="text-[14px] text-ink-secondary leading-relaxed">
              60% warm white canvas, 30% paper and muted sage structural surfaces,
              and 10% burnt orange strictly reserved for primary actions and
              active navigation states.
            </p>
          </Surface>
        </div>
      </section>

      {/* Workspace Automation Slot Blueprint (No full integration yet) */}
      <section aria-labelledby="blueprint-heading" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3
              id="blueprint-heading"
              className="text-[18px] font-semibold tracking-[-0.015em] text-ink"
            >
              Workspace Module Blueprint
            </h3>
            <p className="mt-1 text-[14px] text-ink-muted">
              Select a planned connector row to preview how mobile list rows and
              detail wells behave.
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onNavigate('forms')}
          >
            Test Rule Form
          </Button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-5 gap-4 items-stretch">
          <Surface
            tone="paper"
            padding="none"
            className="lg:col-span-3 overflow-hidden"
          >
            {WORKSPACE_BLUEPRINTS.map((item, idx) => {
              const serviceId = SERVICE_ID_MAP[item.service];
              const isSelected = item.id === selectedBlueprint;
              return (
                <ListRow
                  key={item.id}
                  title={item.triggerLabel}
                  subtitle={`${item.service} · ${item.actionSummary}`}
                  trailingText={item.latencyBudget}
                  leadingIcon={
                    <GoogleServiceIcon serviceId={serviceId} size="sm" bare />
                  }
                  iconTone={isSelected ? 'white' : 'neutral'}
                  showChevron
                  divider={idx < WORKSPACE_BLUEPRINTS.length - 1}
                  onClick={() => setSelectedBlueprint(item.id)}
                  className={isSelected ? 'bg-surface-accent/45' : undefined}
                />
              );
            })}
          </Surface>

          <Surface
            tone="subtle"
            padding="lg"
            className="lg:col-span-2 flex flex-col justify-between gap-5"
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-ink-muted">
                <span>Selected Blueprint</span>
                <span className="font-mono tabular-nums text-sage font-semibold">
                  {activeSpec.service}
                </span>
              </div>

              <h4 className="text-[17px] font-semibold text-ink leading-snug">
                {activeSpec.triggerLabel}
              </h4>

              <p className="text-[14px] text-ink-secondary leading-relaxed">
                {activeSpec.actionSummary}
              </p>
            </div>

            <div className="border-t border-border pt-4 space-y-2 text-[13px]">
              <div className="flex items-center justify-between">
                <span className="text-ink-muted">Sync Cadence</span>
                <span className="font-mono tabular-nums text-ink font-medium">
                  {activeSpec.latencyBudget}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-ink-muted">Implementation Phase</span>
                <span className="text-ink font-medium">{activeSpec.state}</span>
              </div>
            </div>
          </Surface>
        </div>
      </section>
    </div>
  );
}
