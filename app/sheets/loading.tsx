import { ListRowSkeleton } from '@/components/ui/EmptyState';

export default function SheetsLoading() {
  return (
    <div
      className="min-h-dvh bg-canvas text-ink px-4 sm:px-6 lg:px-10 py-8 max-w-6xl mx-auto space-y-6"
      aria-busy="true"
      aria-label="Loading Google Sheets workbench"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-2">
          <div className="h-7 w-52 rounded-lg bg-surface-subtle animate-pulse" />
          <div className="h-4 w-72 max-w-full rounded-md bg-surface-subtle animate-pulse" />
        </div>
        <div className="h-10 w-28 rounded-xl bg-surface-subtle animate-pulse" />
      </div>
      <div className="rounded-2xl border border-border bg-surface overflow-hidden">
        <ListRowSkeleton rows={5} />
      </div>
    </div>
  );
}
