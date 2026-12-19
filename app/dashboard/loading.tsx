import { ListRowSkeleton } from '@/components/ui/EmptyState';

export default function DashboardLoading() {
  return (
    <div
      className="min-h-dvh bg-canvas text-ink px-4 sm:px-6 lg:px-10 py-8 max-w-6xl mx-auto space-y-6"
      aria-busy="true"
      aria-label="Loading dashboard"
    >
      <div className="space-y-2">
        <div className="h-8 w-48 rounded-lg bg-surface-subtle animate-pulse" />
        <div className="h-4 w-80 max-w-full rounded-md bg-surface-subtle animate-pulse" />
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div
            key={idx}
            className="h-24 rounded-2xl border border-border bg-surface animate-pulse"
          />
        ))}
      </div>
      <div className="rounded-2xl border border-border bg-surface overflow-hidden">
        <ListRowSkeleton rows={5} />
      </div>
    </div>
  );
}
