export default function OnboardingLoading() {
  return (
    <div
      className="min-h-dvh bg-canvas text-ink flex items-center justify-center px-5 py-12"
      aria-busy="true"
      aria-label="Loading onboarding setup"
    >
      <div className="w-full max-w-xl rounded-2xl border border-border bg-surface p-6 sm:p-8 space-y-5">
        <div className="h-2 w-full rounded-full bg-surface-subtle animate-pulse" />
        <div className="space-y-2">
          <div className="h-7 w-56 rounded-lg bg-surface-subtle animate-pulse" />
          <div className="h-4 w-80 max-w-full rounded-md bg-surface-subtle animate-pulse" />
        </div>
        <div className="space-y-3 pt-2">
          <div className="h-14 w-full rounded-xl bg-surface-subtle animate-pulse" />
          <div className="h-14 w-full rounded-xl bg-surface-subtle animate-pulse" />
          <div className="h-14 w-full rounded-xl bg-surface-subtle animate-pulse" />
        </div>
      </div>
    </div>
  );
}
