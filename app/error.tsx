'use client';

import * as React from 'react';
import Link from 'next/link';
import { AlertTriangle, ArrowLeft, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { formatUserFriendlyError } from '@/lib/ui/user-friendly-error';

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  React.useEffect(() => {
    if (process.env.NODE_ENV !== 'production') {
      console.error('[AppError]', error.name, error.message);
    }
    const safeMsg = formatUserFriendlyError(
      error,
      'Unhandled route error.'
    ).slice(0, 300);
    const pathname =
      typeof window !== 'undefined'
        ? window.location.pathname.slice(0, 128)
        : undefined;
    void fetch('/api/monitoring/client-error', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'FlowPilot',
      },
      body: JSON.stringify({
        scope: 'app_error_boundary',
        message: safeMsg,
        ...(error.digest ? { digest: error.digest.slice(0, 64) } : {}),
        ...(pathname ? { pathname } : {}),
        severity: 'error',
      }),
    }).catch(() => {});
  }, [error]);

  const message = formatUserFriendlyError(
    error,
    'An unexpected error occurred while loading this page.'
  );

  return (
    <div className="min-h-dvh bg-canvas text-ink flex items-center justify-center px-4 py-12">
      <div
        role="alert"
        className="w-full max-w-lg rounded-2xl border border-border bg-surface p-6 sm:p-8 shadow-sm space-y-5"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#FDF2F2] text-[#B42318]">
            <AlertTriangle className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="space-y-1.5 min-w-0">
            <h1 className="text-[20px] font-bold tracking-[-0.02em] text-ink">
              Something went wrong
            </h1>
            <p className="text-[14px] text-ink-secondary leading-relaxed">
              {message}
            </p>
            {error.digest && (
              <p className="text-[12px] font-mono text-ink-muted">
                Reference: {error.digest}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <Button
            type="button"
            variant="primary"
            size="md"
            leftIcon={<RefreshCw className="h-4 w-4" />}
            onClick={() => reset()}
          >
            Try again
          </Button>
          <Link
            href="/dashboard"
            className="inline-flex min-h-[46px] sm:min-h-[44px] items-center justify-center gap-2 rounded-lg border border-border-strong bg-surface px-5 text-[14px] font-semibold tracking-[-0.01em] text-ink whitespace-nowrap shrink-0 transition-colors hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>Back to Dashboard</span>
          </Link>
        </div>
      </div>
    </div>
  );
}
