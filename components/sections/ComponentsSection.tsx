'use client';

import * as React from 'react';
import {
  ArrowUpRight,
  BellOff,
  Calendar,
  FolderSync,
  Inbox,
  Mail,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import { Switch } from '@/components/ui/Switch';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import { ListRow } from '@/components/ui/ListRow';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { EmptyState, ListRowSkeleton } from '@/components/ui/EmptyState';

type DataViewState = 'populated' | 'loading' | 'empty';

export function ComponentsSection() {
  const [isLoadingDemo, setIsLoadingDemo] = React.useState(false);
  const [autoArchive, setAutoArchive] = React.useState(true);
  const [mobileDigest, setMobileDigest] = React.useState(false);
  const [dataViewState, setDataViewState] =
    React.useState<DataViewState>('populated');
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [selectedRowTitle, setSelectedRowTitle] = React.useState<string>(
    'Invoice Attachments to Drive'
  );

  const triggerLoadingPreview = () => {
    setIsLoadingDemo(true);
    window.setTimeout(() => setIsLoadingDemo(false), 1200);
  };

  return (
    <div className="space-y-10">
      {/* Header */}
      <section className="space-y-2 border-b border-border pb-6">
        <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
          Reusable Components
        </h2>
        <p className="max-w-2xl text-[15px] text-ink-secondary leading-relaxed">
          Touch-calibrated primitives designed for mobile thumbs and desktop
          clarity. Every control ships with keyboard focus rings and single-line
          truncation guards.
        </p>
      </section>

      {/* Buttons */}
      <section aria-labelledby="buttons-heading" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3
              id="buttons-heading"
              className="text-[18px] font-semibold tracking-[-0.015em] text-ink"
            >
              Button Hierarchy & Sizing
            </h3>
            <p className="text-[13px] text-ink-muted">
              Standard 44px minimum height (`md`) and 48px primary mobile CTAs
              (`lg`).
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            leftIcon={<RefreshCw className="h-3.5 w-3.5" />}
            onClick={triggerLoadingPreview}
          >
            Simulate Loading
          </Button>
        </div>

        <Surface tone="paper" padding="lg" className="space-y-6">
          <div className="space-y-2.5">
            <p className="text-[12px] font-semibold text-ink-muted">
              Semantic Variants
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="primary"
                loading={isLoadingDemo}
                leftIcon={<Plus className="h-4 w-4" />}
              >
                Primary Orange
              </Button>
              <Button variant="secondary" loading={isLoadingDemo}>
                Charcoal Secondary
              </Button>
              <Button variant="sage">Muted Sage</Button>
              <Button variant="outline">Outline</Button>
              <Button variant="ghost">Ghost Action</Button>
              <Button
                variant="destructive"
                leftIcon={<Trash2 className="h-4 w-4" />}
              >
                Delete
              </Button>
            </div>
          </div>

          <div className="border-t border-border pt-5 space-y-2.5">
            <p className="text-[12px] font-semibold text-ink-muted">
              Dimensions & Icon Targets
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" variant="outline">
                Small · 40px
              </Button>
              <Button size="md" variant="primary">
                Medium · 44px
              </Button>
              <Button
                size="lg"
                variant="primary"
                rightIcon={<ArrowUpRight className="h-4 w-4" />}
              >
                Large CTA · 48px
              </Button>
              <Button
                size="icon"
                variant="outline"
                aria-label="Sync Workspace"
              >
                <FolderSync className="h-4 w-4" />
              </Button>
              <Button size="md" variant="primary" disabled>
                Disabled
              </Button>
            </div>
          </div>
        </Surface>
      </section>

      {/* Switches & Segmented Controls */}
      <section aria-labelledby="toggles-heading" className="space-y-4">
        <h3
          id="toggles-heading"
          className="text-[18px] font-semibold tracking-[-0.015em] text-ink"
        >
          Switches & Segmented Modes
        </h3>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Surface tone="paper" padding="md" className="divide-y divide-border">
            <div className="pb-3">
              <Switch
                label="Muted Sage Secondary Switch"
                description="Default calm toggle for background Workspace preferences"
                checked={autoArchive}
                onCheckedChange={setAutoArchive}
                tone="sage"
              />
            </div>
            <div className="pt-3">
              <Switch
                label="Signal Orange Priority Switch"
                description="Reserved for high-intent or immediate push notifications"
                checked={mobileDigest}
                onCheckedChange={setMobileDigest}
                tone="accent"
              />
            </div>
          </Surface>

          <Surface
            tone="paper"
            padding="md"
            className="flex flex-col justify-between gap-4"
          >
            <div className="space-y-1.5">
              <p className="text-[15px] font-semibold text-ink">
                Interactive Bottom Sheet
              </p>
              <p className="text-[13px] text-ink-muted leading-relaxed">
                Mobile actions slide up into the natural thumb zone while
                adapting to a centered dialog on desktop.
              </p>
            </div>
            <Button
              variant="sage"
              size="md"
              fullWidth
              onClick={() => setSheetOpen(true)}
            >
              Preview Action Sheet
            </Button>
          </Surface>
        </div>
      </section>

      {/* List Rows & State Completeness */}
      <section aria-labelledby="rows-heading" className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3
              id="rows-heading"
              className="text-[18px] font-semibold tracking-[-0.015em] text-ink"
            >
              Tap List Rows & State Completeness
            </h3>
            <p className="text-[13px] text-ink-muted">
              Switch between populated, loading skeleton, and empty states.
            </p>
          </div>

          <SegmentedControl
            ariaLabel="List state preview"
            value={dataViewState}
            onChange={setDataViewState}
            options={[
              { value: 'populated', label: 'Populated' },
              { value: 'loading', label: 'Loading' },
              { value: 'empty', label: 'Empty' },
            ]}
          />
        </div>

        {dataViewState === 'populated' && (
          <Surface tone="paper" padding="none" className="overflow-hidden">
            <ListRow
              title="Invoice Attachments to Drive"
              subtitle="Gmail · Filter PDFs from finance senders"
              trailingText="15m"
              leadingIcon={<Mail className="h-4 w-4" />}
              iconTone="accent"
              showChevron
              onClick={() => {
                setSelectedRowTitle('Invoice Attachments to Drive');
                setSheetOpen(true);
              }}
            />
            <ListRow
              title="Morning Standup Summary"
              subtitle="Calendar · Pull agenda 30 minutes before start"
              trailingText="08:30"
              leadingIcon={<Calendar className="h-4 w-4" />}
              iconTone="sage"
              showChevron
              onClick={() => {
                setSelectedRowTitle('Morning Standup Summary');
                setSheetOpen(true);
              }}
            />
            <ListRow
              title="Shared Folder Audit Log"
              subtitle="Drive · Append new uploads to quarterly sheet"
              trailingText="Live"
              leadingIcon={<FolderSync className="h-4 w-4" />}
              iconTone="neutral"
              showChevron
              divider={false}
              onClick={() => {
                setSelectedRowTitle('Shared Folder Audit Log');
                setSheetOpen(true);
              }}
            />
          </Surface>
        )}

        {dataViewState === 'loading' && <ListRowSkeleton rows={3} />}

        {dataViewState === 'empty' && (
          <EmptyState
            icon={<Inbox className="h-5 w-5" />}
            title="No automation rules configured"
            description="Empty states explain what will appear here and provide one clear primary action to get started."
            action={
              <Button
                variant="primary"
                size="md"
                leftIcon={<Plus className="h-4 w-4" />}
                onClick={() => setDataViewState('populated')}
              >
                Restore Sample Rows
              </Button>
            }
          />
        )}
      </section>

      <BottomSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        title={selectedRowTitle}
        subtitle="Contextual mobile sheet action pattern"
        footer={
          <div className="flex items-center justify-between gap-3">
            <Button
              variant="ghost"
              size="md"
              leftIcon={<BellOff className="h-4 w-4" />}
              onClick={() => setSheetOpen(false)}
            >
              Mute Rule
            </Button>
            <Button
              variant="primary"
              size="md"
              onClick={() => setSheetOpen(false)}
            >
              Done
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <p className="text-[14px] text-ink-secondary leading-relaxed">
            This sheet demonstrates the mobile-first disclosure pattern. Users
            inspect configuration details and reach primary confirmation buttons
            without leaving their current scroll context.
          </p>
          <Surface tone="sage" padding="sm">
            <p className="text-[13px] font-medium text-sage">
              Touch target compliance verified: 44px close hitbox, 44px action
              buttons, and ESC / backdrop dismissal.
            </p>
          </Surface>
        </div>
      </BottomSheet>
    </div>
  );
}
