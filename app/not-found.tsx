import Link from 'next/link';
import { ArrowLeft, Compass } from 'lucide-react';
import { Button } from '@/components/ui/Button';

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
          <Link href="/dashboard">
            <Button
              type="button"
              variant="primary"
              size="md"
              leftIcon={<ArrowLeft className="h-4 w-4" />}
            >
              Go to Dashboard
            </Button>
          </Link>
        </div>
      </div>
    </div>
  );
}
