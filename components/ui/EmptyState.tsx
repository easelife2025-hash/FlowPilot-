import * as React from 'react';
import { cn } from '@/lib/utils';

export interface EmptyStateProps {
  icon: React.ReactNode;
  title: string;
  description: string;
  action?: React.ReactNode;
  className?: string;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center rounded-xl border border-dashed border-border-strong bg-surface px-6 py-10 text-center',
        className
      )}
    >
      <div
        className="flex h-11 w-11 items-center justify-center rounded-xl bg-surface-subtle text-ink-secondary border border-border"
        aria-hidden="true"
      >
        {icon}
      </div>
      <h3 className="mt-4 text-[16px] font-semibold text-ink">{title}</h3>
      <p className="mt-1.5 max-w-sm text-[14px] text-ink-muted leading-relaxed">
        {description}
      </p>
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function ListRowSkeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div
      className="divide-y divide-border rounded-xl border border-border bg-surface"
      aria-busy="true"
      aria-label="Loading items"
    >
      {Array.from({ length: rows }).map((_, index) => (
        <div
          key={index}
          className="flex min-h-[60px] items-center gap-3.5 px-4 py-3"
        >
          <div className="h-9 w-9 shrink-0 rounded-lg bg-surface-subtle animate-pulse" />
          <div className="flex-1 space-y-2">
            <div className="h-3.5 w-2/5 rounded bg-surface-subtle animate-pulse" />
            <div className="h-3 w-3/5 rounded bg-surface-subtle/80 animate-pulse" />
          </div>
          <div className="h-3 w-12 rounded bg-surface-subtle animate-pulse" />
        </div>
      ))}
    </div>
  );
}
