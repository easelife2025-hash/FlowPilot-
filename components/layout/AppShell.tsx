'use client';

import * as React from 'react';
import {
  Compass,
  Layers,
  Palette,
  SlidersHorizontal,
  Plus,
  Check,
} from 'lucide-react';
import { motion } from 'motion/react';
import { cn } from '@/lib/utils';
import { CRISP_SPRING, SNAPPY_SPRING } from '@/components/ui/MotionPrimitives';
import { NAVIGATION_DESTINATIONS } from '@/lib/design-tokens';
import type { FoundationSectionId } from '@/types/design-system';
import { BrandMark } from './BrandMark';
import { Button } from '@/components/ui/Button';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { ListRow } from '@/components/ui/ListRow';

const SECTION_ICONS: Record<
  FoundationSectionId,
  React.ComponentType<{ className?: string }>
> = {
  overview: Compass,
  tokens: Palette,
  components: Layers,
  forms: SlidersHorizontal,
};

export interface AppShellProps {
  activeSection: FoundationSectionId;
  onSelectSection: (section: FoundationSectionId) => void;
  children: React.ReactNode;
}

export function AppShell({
  activeSection,
  onSelectSection,
  children,
}: AppShellProps) {
  const [quickSheetOpen, setQuickSheetOpen] = React.useState(false);
  const [selectedPreset, setSelectedPreset] = React.useState<string>('gmail-drive');

  const activeNav =
    NAVIGATION_DESTINATIONS.find((item) => item.id === activeSection) ??
    NAVIGATION_DESTINATIONS[0];

  return (
      <div className="min-h-dvh bg-canvas text-ink flex flex-col md:flex-row">
        {/* Desktop Navigation Rail */}
        <aside
          aria-label="Primary navigation"
          className="hidden md:flex md:w-60 lg:w-64 md:flex-col md:fixed md:inset-y-0 md:left-0 bg-surface border-r border-border z-30"
        >
          <div className="flex h-14 items-center px-5 border-b border-border">
            <a
              href="#top"
              onClick={(e) => {
                e.preventDefault();
                onSelectSection('overview');
              }}
              className="rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <BrandMark />
            </a>
          </div>

          <nav className="flex-1 px-3 py-5 space-y-1">
            {NAVIGATION_DESTINATIONS.map((item) => {
              const Icon = SECTION_ICONS[item.id];
              const isActive = item.id === activeSection;
              return (
                <motion.button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectSection(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  whileTap={{ scale: 0.97 }}
                  transition={SNAPPY_SPRING}
                  className={cn(
                    'relative flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold whitespace-nowrap shrink-0 touch-manipulation cursor-pointer',
                    'transition-colors duration-150',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                    isActive
                      ? 'text-accent'
                      : 'text-ink-secondary hover:bg-surface-subtle hover:text-ink'
                  )}
                >
                  {isActive && (
                    <motion.span
                      layoutId="appshell-desktop-nav"
                      transition={CRISP_SPRING}
                      aria-hidden="true"
                      className="absolute inset-0 rounded-lg bg-surface-accent"
                    />
                  )}
                  <Icon
                    className={cn(
                      'relative z-10 h-[18px] w-[18px] shrink-0',
                      isActive ? 'text-accent' : 'text-ink-muted'
                    )}
                    aria-hidden="true"
                  />
                  <span className="relative z-10">{item.label}</span>
                </motion.button>
              );
            })}
          </nav>

          <div className="border-t border-border p-4">
            <div className="rounded-lg bg-surface-subtle px-3.5 py-3">
              <p className="text-[12px] font-semibold text-ink">
                Foundation Stage
              </p>
              <p className="mt-0.5 text-[12px] text-ink-muted leading-snug">
                Core shell, tokens, and accessible touch primitives.
              </p>
            </div>
          </div>
        </aside>

        {/* Mobile Sticky Top App Bar (48px) */}
        <header className="sticky top-0 z-30 flex h-12 items-center justify-between gap-4 border-b border-border bg-canvas/95 backdrop-blur-md px-4 md:hidden">
          <BrandMark compact />

          <span className="truncate text-[13px] font-semibold text-ink-muted">
            {activeNav.label}
          </span>

          <button
            type="button"
            onClick={() => setQuickSheetOpen(true)}
            aria-label="Open quick action sheet"
            className="flex min-h-[44px] min-w-[44px] -mr-2 items-center justify-center rounded-lg text-accent hover:bg-surface-accent active:bg-surface-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Plus className="h-5 w-5" aria-hidden="true" />
          </button>
        </header>

        {/* Main Content Column */}
        <div className="flex-1 flex flex-col md:pl-60 lg:pl-64 min-w-0">
          {/* Desktop Sticky Header (56px) */}
          <header className="hidden md:flex sticky top-0 z-20 h-14 items-center justify-between gap-8 border-b border-border bg-canvas/95 backdrop-blur-md px-6 lg:px-10">
            <div className="min-w-0 flex items-center gap-3">
              <h1 className="text-[15px] font-semibold text-ink truncate">
                {activeNav.label}
              </h1>
              <span className="text-border-strong" aria-hidden="true">
                /
              </span>
              <p className="text-[13px] text-ink-muted truncate">
                {activeNav.description}
              </p>
            </div>

            <Button
              variant="primary"
              size="sm"
              leftIcon={<Plus className="h-4 w-4" />}
              onClick={() => setQuickSheetOpen(true)}
            >
              Quick Sheet
            </Button>
          </header>

          {/* Main Scrollable Viewport */}
          <main
            id="top"
            className="flex-1 w-full max-w-5xl mx-auto px-4 sm:px-6 lg:px-10 pt-5 pb-24 md:py-8"
          >
            {children}
          </main>
        </div>

        {/* Mobile Fixed Bottom Tab Bar (56px + safe area) */}
        <nav
          aria-label="Mobile bottom navigation"
          className="fixed bottom-0 left-0 right-0 z-40 border-t border-border bg-surface/95 backdrop-blur-md pb-safe md:hidden"
        >
          <div className="grid h-14 grid-cols-4 items-center">
            {NAVIGATION_DESTINATIONS.map((item) => {
              const Icon = SECTION_ICONS[item.id];
              const isActive = item.id === activeSection;
              return (
                <motion.button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectSection(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  whileTap={{ scale: 0.92 }}
                  transition={SNAPPY_SPRING}
                  className={cn(
                    'relative flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1',
                    'transition-colors duration-150 select-none touch-manipulation cursor-pointer',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent',
                    isActive ? 'text-accent' : 'text-ink-muted hover:text-ink'
                  )}
                >
                  {isActive && (
                    <motion.span
                      layoutId="appshell-mobile-nav"
                      transition={CRISP_SPRING}
                      aria-hidden="true"
                      className="absolute top-0 h-[2.5px] w-8 rounded-b-full bg-accent"
                    />
                  )}
                  <Icon
                    className={cn(
                      'h-[20px] w-[20px] shrink-0 transition-transform duration-150',
                      isActive && 'scale-105'
                    )}
                    aria-hidden="true"
                  />
                  <span className="text-[11px] font-semibold tracking-[-0.01em] leading-none whitespace-nowrap">
                    {item.shortLabel}
                  </span>
                </motion.button>
              );
            })}
          </div>
        </nav>

        {/* Interactive Bottom Sheet Foundation Preview */}
        <BottomSheet
          open={quickSheetOpen}
          onClose={() => setQuickSheetOpen(false)}
          title="Quick Action Sheet"
          subtitle="Mobile thumb-zone drawer pattern for FlowPilot triggers"
          footer={
            <div className="flex items-center justify-end gap-3">
              <Button
                variant="outline"
                size="md"
                onClick={() => setQuickSheetOpen(false)}
              >
                Close
              </Button>
              <Button
                variant="primary"
                size="md"
                onClick={() => {
                  setQuickSheetOpen(false);
                  onSelectSection('forms');
                }}
              >
                Open Form Demo
              </Button>
            </div>
          }
        >
          <div className="space-y-4">
            <p className="text-[14px] text-ink-secondary leading-relaxed">
              On mobile viewports, contextual creation and Workspace trigger
              selection open inside a thumb-accessible sheet rather than a
              full-page detour.
            </p>

            <div className="rounded-xl border border-border bg-surface overflow-hidden">
              <ListRow
                title="Gmail to Drive Archiver"
                subtitle="Save PDF attachments · Push trigger"
                onClick={() => setSelectedPreset('gmail-drive')}
                rightSlot={
                  selectedPreset === 'gmail-drive' ? (
                    <Check className="h-4 w-4 text-accent" aria-hidden="true" />
                  ) : null
                }
              />
              <ListRow
                title="Calendar Pre-Meeting Brief"
                subtitle="Compile Docs notes · 30 min prior"
                onClick={() => setSelectedPreset('calendar-brief')}
                rightSlot={
                  selectedPreset === 'calendar-brief' ? (
                    <Check className="h-4 w-4 text-accent" aria-hidden="true" />
                  ) : null
                }
              />
              <ListRow
                title="Sheets Threshold Digest"
                subtitle="Batch 5 min · Summary email draft"
                divider={false}
                onClick={() => setSelectedPreset('sheets-digest')}
                rightSlot={
                  selectedPreset === 'sheets-digest' ? (
                    <Check className="h-4 w-4 text-accent" aria-hidden="true" />
                  ) : null
                }
              />
            </div>
          </div>
        </BottomSheet>
      </div>
  );
}
