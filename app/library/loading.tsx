export default function LibraryLoading() {
  return (
    <div
      className="min-h-dvh bg-canvas text-ink px-4 sm:px-6 lg:px-10 py-8 max-w-5xl mx-auto space-y-6"
      aria-busy="true"
      aria-label="Loading automation library"
    >
      <div className="space-y-2 border-b border-border pb-5">
        <div className="h-7 w-52 rounded-lg bg-surface-subtle animate-pulse" />
        <div className="h-4 w-96 max-w-full rounded-md bg-surface-subtle animate-pulse" />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {Array.from({ length: 6 }).map((_, idx) => (
          <div
            key={idx}
            className="h-44 rounded-2xl border border-border bg-surface p-5 space-y-3"
          >
            <div className="h-4 w-28 rounded bg-surface-subtle animate-pulse" />
            <div className="h-5 w-44 rounded bg-surface-subtle animate-pulse" />
            <div className="h-3.5 w-full rounded bg-surface-subtle animate-pulse" />
            <div className="h-3.5 w-3/4 rounded bg-surface-subtle animate-pulse" />
          </div>
        ))}
      </div>
    </div>
  );
}
