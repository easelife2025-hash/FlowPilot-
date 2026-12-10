'use client';

import * as React from 'react';
import { motion } from 'motion/react';
import { ChevronRight, Search, SlidersHorizontal } from 'lucide-react';
import { cn } from '@/lib/utils';
import { CRISP_SPRING, SNAPPY_SPRING } from '@/components/ui/MotionPrimitives';
import { Surface } from '@/components/ui/Surface';
import { EmptyState } from '@/components/ui/EmptyState';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import {
  GOOGLE_INTEGRATIONS,
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  AUTOMATION_TEMPLATES,
  type AutomationTemplate,
} from '@/lib/automations/templates';
import type { WorkflowItem } from '@/lib/firebase/workflows';
import {
  TemplateActivatedBanner,
  TemplateCustomizeSheet,
} from './TemplateCustomizeSheet';

type LibraryCategoryFilter = 'all' | GoogleServiceId;

const CATEGORY_TABS: { id: LibraryCategoryFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'gmail', label: 'Gmail' },
  { id: 'drive', label: 'Drive' },
  { id: 'sheets', label: 'Sheets' },
  { id: 'calendar', label: 'Calendar' },
];

export function AutomationLibraryBrowser({
  uid,
  connections,
  onWorkflowCreated,
  onNavigateToAutomations,
}: {
  uid: string;
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
  onWorkflowCreated?: (workflow: WorkflowItem) => void;
  onNavigateToAutomations?: () => void;
}) {
  const [categoryFilter, setCategoryFilter] =
    React.useState<LibraryCategoryFilter>('all');
  const [searchQuery, setSearchQuery] = React.useState('');
  const [selectedTemplate, setSelectedTemplate] =
    React.useState<AutomationTemplate | null>(null);
  const [activatedWorkflow, setActivatedWorkflow] =
    React.useState<WorkflowItem | null>(null);

  const filteredTemplates = React.useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return AUTOMATION_TEMPLATES.filter((template) => {
      if (categoryFilter !== 'all' && template.category !== categoryFilter) {
        return false;
      }
      if (!query) return true;
      const haystack = [
        template.title,
        template.shortDescription,
        template.problemSolved,
        template.trigger,
        ...template.actions,
        ...template.requiredServices.map(
          (id) => GOOGLE_INTEGRATION_BY_ID[id]?.name ?? id
        ),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [categoryFilter, searchQuery]);

  const groupedTemplates = React.useMemo(() => {
    const categoriesToShow: GoogleServiceId[] =
      categoryFilter === 'all'
        ? GOOGLE_INTEGRATIONS.map((s) => s.id)
        : [categoryFilter];

    return categoriesToShow
      .map((serviceId) => ({
        service: GOOGLE_INTEGRATION_BY_ID[serviceId],
        items: filteredTemplates.filter((t) => t.category === serviceId),
      }))
      .filter((group) => group.items.length > 0);
  }, [categoryFilter, filteredTemplates]);

  const handleActivated = (workflow: WorkflowItem) => {
    setActivatedWorkflow(workflow);
    onWorkflowCreated?.(workflow);
  };

  return (
    <div className="space-y-6">
      {activatedWorkflow && (
        <TemplateActivatedBanner
          workflow={activatedWorkflow}
          onViewAutomations={onNavigateToAutomations}
        />
      )}

      {/* Search & Service Filter Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-ink-muted"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search templates by task or service..."
            aria-label="Search automation templates"
            className="w-full min-h-[44px] rounded-lg border border-border-strong bg-surface pl-10 pr-3.5 text-[14px] text-ink placeholder:text-ink-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent transition-colors"
          />
        </div>

        <div
          className="flex items-center gap-1 overflow-x-auto pb-1 sm:pb-0"
          role="tablist"
          aria-label="Filter templates by Google service"
        >
          {CATEGORY_TABS.map((tab) => {
            const active = categoryFilter === tab.id;
            return (
              <motion.button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                whileTap={{ scale: 0.96 }}
                transition={SNAPPY_SPRING}
                onClick={() => setCategoryFilter(tab.id)}
                className={cn(
                  'relative min-h-[44px] sm:min-h-[38px] rounded-lg px-3.5 text-[13px] font-semibold whitespace-nowrap shrink-0 transition-colors touch-manipulation cursor-pointer',
                  active
                    ? 'text-accent'
                    : 'text-ink-muted hover:bg-surface-subtle hover:text-ink'
                )}
              >
                {active && (
                  <motion.span
                    layoutId="library-category-pill"
                    transition={CRISP_SPRING}
                    aria-hidden="true"
                    className="absolute inset-0 rounded-lg bg-surface-accent"
                  />
                )}
                <span className="relative z-10">{tab.label}</span>
              </motion.button>
            );
          })}
        </div>
      </div>

      {/* Results */}
      {groupedTemplates.length === 0 ? (
        <EmptyState
          icon={<SlidersHorizontal className="h-5 w-5" />}
          title="No matching templates"
          description="Try another keyword or clear your service filter to browse all 16 ready-made templates."
          action={
            <button
              type="button"
              onClick={() => {
                setCategoryFilter('all');
                setSearchQuery('');
              }}
              className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-border-strong bg-surface px-4 text-[14px] font-semibold text-ink hover:bg-surface-subtle transition-colors"
            >
              Show all templates
            </button>
          }
        />
      ) : (
        <div className="space-y-7">
          {groupedTemplates.map(({ service, items }) => (
            <section
              key={service.id}
              aria-labelledby={`library-group-${service.id}`}
              className="space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <GoogleServiceIcon
                    serviceId={service.id}
                    size="sm"
                    muted={connections[service.id]?.status !== 'connected'}
                  />
                  <div>
                    <h3
                      id={`library-group-${service.id}`}
                      className="text-[15px] font-semibold text-ink"
                    >
                      {service.name}
                    </h3>
                  </div>
                </div>
                <span className="font-mono text-[12px] tabular-nums text-ink-muted">
                  {items.length} {items.length === 1 ? 'template' : 'templates'}
                </span>
              </div>

              <Surface
                tone="paper"
                padding="none"
                className="divide-y divide-border overflow-hidden"
              >
                {items.map((template, idx) => {
                  const allReady = template.requiredServices.every(
                    (id) => connections[id]?.status === 'connected'
                  );
                  const requiredNames = template.requiredServices
                    .map((id) => GOOGLE_INTEGRATION_BY_ID[id]?.name ?? id)
                    .join(' · ');

                  return (
                    <motion.button
                      key={template.id}
                      type="button"
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{
                        ...CRISP_SPRING,
                        delay: Math.min(idx * 0.025, 0.14),
                      }}
                      whileTap={{ scale: 0.99 }}
                      onClick={() => setSelectedTemplate(template)}
                      className="group flex w-full items-center justify-between gap-4 px-4 py-4 text-left hover:bg-surface-subtle/60 active:bg-surface-subtle transition-colors touch-manipulation cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="text-[15px] font-semibold text-ink leading-snug">
                          {template.title}
                        </p>
                        <p className="text-[13px] text-ink-secondary leading-relaxed">
                          {template.shortDescription}
                        </p>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-muted pt-0.5">
                          <span>Requires {requiredNames}</span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={cn(
                              'font-medium',
                              allReady ? 'text-sage' : 'text-ink-muted'
                            )}
                          >
                            {allReady
                              ? 'Services connected'
                              : 'Connection setup needed'}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 text-[13px] font-semibold text-accent">
                        <span className="hidden sm:inline">Review</span>
                        <ChevronRight
                          className="h-4 w-4 text-ink-muted transition-transform duration-150 group-hover:translate-x-0.5"
                          aria-hidden="true"
                        />
                      </div>
                    </motion.button>
                  );
                })}
              </Surface>
            </section>
          ))}
        </div>
      )}

      <TemplateCustomizeSheet
        template={selectedTemplate}
        onClose={() => setSelectedTemplate(null)}
        uid={uid}
        connections={connections}
        onActivated={handleActivated}
      />
    </div>
  );
}
