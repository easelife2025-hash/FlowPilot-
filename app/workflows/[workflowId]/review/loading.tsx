import { ListRowSkeleton } from '@/components/ui/EmptyState';

export default function WorkflowReviewLoading() {
  return (
    <div
      className="min-h-dvh bg-canvas text-ink px-4 sm:px-6 lg:px-10 py-8 max-w-4xl mx-auto space-y-6"
      aria-busy="true"
      aria-label="Loading workflow review"
    >
      <div className="space-y-2">
        <div className="h-7 w-60 rounded-lg bg-surface-subtle animate-pulse" />
        <div className="h-4 w-80 max-w-full rounded-md bg-surface-subtle animate-pulse" />
      </div>
      <div className="rounded-2xl border border-border bg-surface overflow-hidden">
        <ListRowSkeleton rows={4} />
      </div>
    </div>
  );
}
