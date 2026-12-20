'use client';

import * as React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { formatUserFriendlyError } from '@/lib/ui/user-friendly-error';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const message = formatUserFriendlyError(
    error,
    'FlowPilot encountered a critical error while rendering the page.'
  );

  React.useEffect(() => {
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
        scope: 'global_error_boundary',
        message: message.slice(0, 300),
        ...(error.digest ? { digest: error.digest.slice(0, 64) } : {}),
        ...(pathname ? { pathname } : {}),
        severity: 'fatal',
      }),
    }).catch(() => {});
  }, [error.digest, message]);

  return (
    <html lang="en">
      <body className="min-h-dvh bg-[#F8F8F6] text-[#171717] flex items-center justify-center px-4 py-12 font-sans antialiased">
        <div
          role="alert"
          className="w-full max-w-lg rounded-2xl border border-[#E5E5E0] bg-white p-6 sm:p-8 shadow-sm space-y-5"
        >
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#FDF2F2] text-[#B42318]">
              <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="space-y-1.5 min-w-0">
              <h1 className="text-[20px] font-bold tracking-[-0.02em]">
                Unable to load FlowPilot
              </h1>
              <p className="text-[14px] text-[#525252] leading-relaxed">
                {message}
              </p>
              {error.digest && (
                <p className="text-[12px] font-mono text-[#737373]">
                  Reference: {error.digest}
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => reset()}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#171717] px-4 text-[13px] font-semibold text-white hover:bg-[#2F2F2F] transition-colors cursor-pointer"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              <span>Reload page</span>
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
