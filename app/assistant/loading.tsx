export default function AIAssistantLoading() {
  return (
    <div className="min-h-dvh bg-canvas text-ink flex flex-col md:flex-row">
      <aside className="hidden md:flex md:w-60 lg:w-64 md:flex-col md:fixed md:inset-y-0 md:left-0 bg-surface border-r border-border">
        <div className="flex h-14 items-center px-5 border-b border-border">
          <div className="h-6 w-28 rounded bg-surface-subtle animate-pulse" />
        </div>
        <div className="flex-1 px-3 py-5 space-y-2">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-11 rounded-lg bg-surface-subtle animate-pulse" />
          ))}
        </div>
      </aside>

      <div className="flex-1 flex flex-col md:pl-60 lg:pl-64 min-h-dvh">
        <div className="h-12 md:h-14 border-b border-border bg-canvas px-4 md:px-8 flex items-center justify-between">
          <div className="h-5 w-36 rounded bg-surface-subtle animate-pulse" />
          <div className="h-8 w-24 rounded-lg bg-surface-subtle animate-pulse" />
        </div>

        <main className="flex-1 max-w-3xl w-full mx-auto px-4 sm:px-6 py-10 space-y-6">
          <div className="space-y-3">
            <div className="h-8 w-72 max-w-full rounded-lg bg-surface-subtle animate-pulse" />
            <div className="h-4 w-96 max-w-full rounded bg-surface-subtle animate-pulse" />
          </div>
          <div className="space-y-3 pt-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div
                key={i}
                className="h-14 rounded-xl border border-border bg-surface animate-pulse"
              />
            ))}
          </div>
        </main>
      </div>
    </div>
  );
}
