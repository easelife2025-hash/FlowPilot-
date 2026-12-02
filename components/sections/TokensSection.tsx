'use client';

import * as React from 'react';
import { Check, Copy } from 'lucide-react';
import {
  COLOR_TOKENS,
  SPACING_TOKENS,
  TYPE_SCALE_TOKENS,
} from '@/lib/design-tokens';
import { Surface } from '@/components/ui/Surface';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { WorkflowIllustration } from '@/components/brand/WorkflowIllustration';

type TokenGroupFilter = 'all' | 'canvas' | 'ink' | 'accent' | 'sage';

export function TokensSection() {
  const [groupFilter, setGroupFilter] = React.useState<TokenGroupFilter>('all');
  const [copiedHex, setCopiedHex] = React.useState<string | null>(null);

  const filteredColors = React.useMemo(() => {
    if (groupFilter === 'all') return COLOR_TOKENS;
    return COLOR_TOKENS.filter((token) => token.group === groupFilter);
  }, [groupFilter]);

  const handleCopyHex = async (hex: string) => {
    try {
      await navigator.clipboard.writeText(hex);
      setCopiedHex(hex);
      window.setTimeout(() => setCopiedHex(null), 1600);
    } catch {
      setCopiedHex(hex);
      window.setTimeout(() => setCopiedHex(null), 1600);
    }
  };

  return (
    <div className="space-y-10">
      {/* Header */}
      <section className="space-y-2 border-b border-border pb-6">
        <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
          Brand Identity & Tokens
        </h2>
        <p className="max-w-2xl text-[15px] text-ink-secondary leading-relaxed">
          FlowPilot&apos;s unified symbol, reusable 3D workflow illustration,
          and WCAG AA color and typography specifications.
        </p>
      </section>

      {/* Brand Identity & Logo Applications */}
      <section aria-labelledby="brand-heading" className="space-y-4">
        <div>
          <h3
            id="brand-heading"
            className="text-[18px] font-semibold tracking-[-0.015em] text-ink"
          >
            Logo System & Reusable 3D Asset
          </h3>
          <p className="text-[13px] text-ink-muted">
            Original geometric workflow emblem calibrated for app icons,
            navigation bars, auth screens, and monochrome notifications.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <Surface
            tone="paper"
            padding="md"
            className="flex flex-col justify-between gap-4"
          >
            <div className="flex h-16 items-center justify-center rounded-lg bg-surface-subtle">
              <FlowPilotLogo variant="appIcon" />
            </div>
            <div>
              <p className="text-[14px] font-semibold text-ink">
                Mobile App Icon
              </p>
              <p className="font-mono text-xs text-ink-muted mt-0.5">
                512×512 SVG · /app/icon.svg
              </p>
            </div>
          </Surface>

          <Surface
            tone="paper"
            padding="md"
            className="flex flex-col justify-between gap-4"
          >
            <div className="flex h-16 items-center justify-center rounded-lg bg-surface-subtle px-3">
              <FlowPilotLogo variant="nav" />
            </div>
            <div>
              <p className="text-[14px] font-semibold text-ink">
                Navigation Lockup
              </p>
              <p className="font-mono text-xs text-ink-muted mt-0.5">
                28px mark · Manrope Bold
              </p>
            </div>
          </Surface>

          <Surface
            tone="paper"
            padding="md"
            className="flex flex-col justify-between gap-4"
          >
            <div className="flex h-16 items-center justify-center rounded-lg bg-surface-subtle px-3">
              <FlowPilotLogo variant="login" />
            </div>
            <div>
              <p className="text-[14px] font-semibold text-ink">
                Login & Welcome
              </p>
              <p className="font-mono text-xs text-ink-muted mt-0.5">
                36px mark · 20px wordmark
              </p>
            </div>
          </Surface>

          <Surface
            tone="paper"
            padding="md"
            className="flex flex-col justify-between gap-4"
          >
            <div className="flex h-16 items-center justify-center gap-5 rounded-lg bg-ink text-white">
              <FlowPilotLogo variant="notification" />
              <span className="h-6 w-px bg-white/15" aria-hidden="true" />
              <FlowPilotLogo variant="notification" className="text-accent-soft" />
            </div>
            <div>
              <p className="text-[14px] font-semibold text-ink">
                Notification Icon
              </p>
              <p className="font-mono text-xs text-ink-muted mt-0.5">
                20px monochrome silhouette
              </p>
            </div>
          </Surface>
        </div>

        <Surface tone="paper" padding="md" className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-[14px] font-semibold text-ink">
              Isolated 3D Connected Workflows Asset
            </p>
            <span className="font-mono text-xs tabular-nums text-ink-muted">
              960×544 WebP · 24 KB · Email · Files · Sheets · Calendar
            </span>
          </div>
          <div className="rounded-lg bg-surface-subtle/60 p-3 sm:p-4">
            <WorkflowIllustration className="max-w-lg mx-auto" />
          </div>
        </Surface>
      </section>

      {/* Color Palette */}
      <section aria-labelledby="colors-heading" className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3
              id="colors-heading"
              className="text-[18px] font-semibold tracking-[-0.015em] text-ink"
            >
              Color System
            </h3>
            <p className="text-[13px] text-ink-muted">
              Warm white canvas, charcoal ink, burnt orange accents, muted sage
              secondary tones.
            </p>
          </div>

          <SegmentedControl
            ariaLabel="Filter color tokens"
            value={groupFilter}
            onChange={setGroupFilter}
            options={[
              { value: 'all', label: 'All' },
              { value: 'canvas', label: 'Canvas' },
              { value: 'ink', label: 'Ink' },
              { value: 'accent', label: 'Orange' },
              { value: 'sage', label: 'Sage' },
            ]}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
          {filteredColors.map((color) => {
            const isCopied = copiedHex === color.hex;
            return (
              <Surface
                key={color.token}
                tone="paper"
                padding="sm"
                className="flex flex-col justify-between gap-3"
              >
                <div className="flex items-start gap-3.5">
                  <span
                    className="h-12 w-12 shrink-0 rounded-lg border border-border-strong"
                    style={{ backgroundColor: color.hex }}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[14px] font-semibold text-ink truncate">
                      {color.name}
                    </p>
                    <p className="font-mono text-xs text-ink-muted mt-0.5">
                      {color.token}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => handleCopyHex(color.hex)}
                    aria-label={`Copy ${color.hex}`}
                    className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-ink-muted hover:bg-surface-subtle hover:text-ink transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {isCopied ? (
                      <Check className="h-4 w-4 text-sage" aria-hidden="true" />
                    ) : (
                      <Copy className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>

                <div className="space-y-1 border-t border-border pt-2.5">
                  <p className="text-[13px] text-ink-secondary leading-snug">
                    {color.role}
                  </p>
                  <div className="flex items-center justify-between text-[12px] font-mono tabular-nums text-ink-muted">
                    <span>{color.hex}</span>
                    <span>{color.contrastNote}</span>
                  </div>
                </div>
              </Surface>
            );
          })}
        </div>
      </section>

      {/* Typography Scale */}
      <section aria-labelledby="type-heading" className="space-y-4">
        <div>
          <h3
            id="type-heading"
            className="text-[18px] font-semibold tracking-[-0.015em] text-ink"
          >
            Typography Scale
          </h3>
          <p className="text-[13px] text-ink-muted">
            Manrope for primary interface hierarchy paired with JetBrains Mono
            for tabular specifications.
          </p>
        </div>

        <Surface tone="paper" padding="none" className="divide-y divide-border">
          {TYPE_SCALE_TOKENS.map((item) => (
            <div
              key={item.level}
              className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 px-4 py-4 sm:px-5"
            >
              <div className="space-y-1 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-muted">
                  <span className="font-semibold text-ink">{item.level}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">{item.sizeSpec}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    LH {item.lineHeight}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{item.weight}</span>
                </div>
                <p className={`${item.className} text-ink break-words`}>
                  {item.sample}
                </p>
              </div>
            </div>
          ))}
        </Surface>
      </section>

      {/* Spatial & Touch-Target Dimensions */}
      <section aria-labelledby="spacing-heading" className="space-y-4">
        <div>
          <h3
            id="spacing-heading"
            className="text-[18px] font-semibold tracking-[-0.015em] text-ink"
          >
            Spacing & Touch Dimensions
          </h3>
          <p className="text-[13px] text-ink-muted">
            Consistent 4px/8px rhythm with strict mobile touch-target minimums.
          </p>
        </div>

        <Surface tone="paper" padding="none" className="divide-y divide-border">
          {SPACING_TOKENS.map((item) => (
            <div
              key={item.token}
              className="flex items-center justify-between gap-4 px-4 py-3.5 sm:px-5"
            >
              <div className="min-w-0">
                <p className="font-mono text-[13px] font-medium text-ink">
                  {item.token}
                </p>
                <p className="text-[13px] text-ink-muted mt-0.5">{item.usage}</p>
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <span
                  className="hidden sm:inline-block h-2.5 rounded-sm bg-sage/70"
                  style={{ width: item.px }}
                  aria-hidden="true"
                />
                <span className="font-mono text-xs tabular-nums text-ink-secondary w-11 text-right">
                  {item.px}
                </span>
              </div>
            </div>
          ))}
        </Surface>
      </section>
    </div>
  );
}
