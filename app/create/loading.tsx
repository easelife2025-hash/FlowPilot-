import { ListRowSkeleton } from '@/components/ui/EmptyState';

export default function CreateAutomationLoading() {
  return (
    <div
      className="min-h-dvh bg-canvas text-ink px-4 sm:px-6 lg:px-10 py-8 max-w-4xl mx-auto space-y-6"
      aria-busy="true"
      aria-label="Loading automation creator"
    >
      <div className="space-y-2">
        <div className="h-7 w-56 rounded-lg bg-surface-subtle animate-pulse" />
        <div className="h-4 w-96 max-w-full rounded-md bg-surface-subtle animate-pulse" />
      </div>
      <div className="rounded-2xl border border-border bg-surface p-5 space-y-4">
        <div className="h-28 w-full rounded-xl bg-surface-subtle animate-pulse" />
        <ListRowSkeleton rows={3} />
      </div>
    </div>
  );
}
