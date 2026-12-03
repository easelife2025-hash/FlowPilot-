import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';

export const metadata: Metadata = {
  title: 'Terms of Service — FlowPilot',
  description:
    'Terms governing use of the FlowPilot Google Workspace automation application.',
};

export default function TermsOfServicePage() {
  return (
    <div className="min-h-dvh bg-canvas text-ink">
      <header className="sticky top-0 z-20 border-b border-border bg-canvas/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-4 px-5">
          <Link
            href="/"
            className="inline-flex min-h-[44px] items-center gap-2 text-[14px] font-semibold text-ink-secondary hover:text-ink transition-colors whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>Back to FlowPilot</span>
          </Link>
          <FlowPilotLogo variant="nav" />
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-5 py-10 space-y-8">
        <header className="space-y-2 border-b border-border pb-6">
          <h1 className="text-[28px] sm:text-[32px] font-bold tracking-[-0.025em] text-ink">
            Terms of Service
          </h1>
          <p className="text-[13px] text-ink-muted">
            Effective date: December 2, 2026 · Contact: easelife2025@gmail.com
          </p>
        </header>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            1. Using FlowPilot
          </h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            FlowPilot provides workflow templates and user-configured
            automations for Gmail, Google Drive, Google Sheets, and Google
            Calendar. By creating an account or connecting a Google service, you
            agree to use FlowPilot responsibly and only with accounts and data
            you are authorized to access.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            2. User Control & Permissions
          </h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            You remain in full control of which Google services are connected,
            which workflows are active or paused, and when automations run. You
            are responsible for reviewing drafts, spreadsheet updates, and
            calendar changes configured by your workflows.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            3. Privacy & Revocation
          </h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            Your use of FlowPilot is also governed by our{' '}
            <Link
              href="/privacy"
              className="font-semibold text-accent underline underline-offset-4 hover:opacity-80"
            >
              Privacy Policy
            </Link>
            . You may pause workflows or revoke Google Workspace permissions at
            any time from the Connection Centre or your Google Account settings.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            4. Service Availability
          </h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            FlowPilot is provided on an &ldquo;as is&rdquo; basis. Integrations
            depend on availability and quotas from connected third-party Google
            APIs.
          </p>
        </section>

        <section className="space-y-3 border-t border-border pt-6">
          <h2 className="text-[18px] font-semibold text-ink">5. Contact</h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            Questions about these terms can be sent to{' '}
            <a
              href="mailto:easelife2025@gmail.com"
              className="font-semibold text-accent underline underline-offset-4 hover:opacity-80"
            >
              easelife2025@gmail.com
            </a>
            .
          </p>
        </section>

        <footer className="border-t border-border pt-6 flex flex-wrap items-center gap-4 text-[13px] text-ink-muted">
          <Link href="/" className="hover:text-ink underline underline-offset-4">
            Home
          </Link>
          <span aria-hidden="true">·</span>
          <Link
            href="/privacy"
            className="hover:text-ink underline underline-offset-4"
          >
            Privacy Policy
          </Link>
        </footer>
      </main>
    </div>
  );
}
