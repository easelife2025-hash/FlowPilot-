import Link from 'next/link';
import { ArrowLeft, Compass } from 'lucide-react';

export default function NotFound() {
  return (
    <div className="min-h-dvh bg-canvas text-ink flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-md rounded-2xl border border-border bg-surface p-6 sm:p-8 text-center space-y-4">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-surface-subtle text-ink-secondary">
          <Compass className="h-5 w-5" aria-hidden="true" />
        </div>
        <div className="space-y-1.5">
          <h1 className="text-[22px] font-bold tracking-[-0.02em] text-ink">
            Page not found
          </h1>
          <p className="text-[14px] text-ink-secondary leading-relaxed">
            The page you requested does not exist or may have moved.
          </p>
        </div>
        <div className="pt-2 flex items-center justify-center gap-3">
          <Link
            href="/dashboard"
            className="inline-flex min-h-[46px] sm:min-h-[44px] items-center justify-center gap-2 rounded-lg bg-accent px-5 text-[14px] font-semibold tracking-[-0.01em] text-white whitespace-nowrap shrink-0 transition-colors hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>Go to Dashboard</span>
          </Link>
        </div>
      </div>
    </div>
  );
}
