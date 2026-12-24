import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { DeleteAccountPanel } from '@/components/account/DeleteAccountPanel';
import { getServerSession } from '@/lib/server/session';

export const metadata: Metadata = {
  title: 'Delete Account — FlowPilot',
  description:
    'Permanently delete your FlowPilot account, revoke Google Workspace OAuth access, and erase stored workflow data.',
};

export default async function DeleteAccountPage() {
  const session = await getServerSession();

  return (
    <div className="min-h-dvh bg-canvas text-ink">
      <header className="sticky top-0 z-20 border-b border-border bg-canvas/95 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-3xl items-center justify-between gap-4 px-5">
          <Link
            href={session ? '/dashboard?tab=settings' : '/'}
            className="inline-flex min-h-[44px] items-center gap-2 text-[14px] font-semibold text-ink-secondary hover:text-ink transition-colors whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>{session ? 'Back to Settings' : 'Back to FlowPilot'}</span>
          </Link>
          <FlowPilotLogo variant="nav" />
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-5 py-10 space-y-8">
        <header className="space-y-2 border-b border-border pb-6">
          <h1 className="text-[28px] sm:text-[32px] font-bold tracking-[-0.025em] text-ink">
            Delete Account &amp; Data
          </h1>
          <p className="text-[14px] text-ink-muted">
            FlowPilot account removal · Support: easelife2025@gmail.com
          </p>
        </header>

        <DeleteAccountPanel initialEmail={session?.email} />

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            What gets deleted immediately
          </h2>
          <ul className="list-disc pl-5 space-y-2 text-[15px] leading-relaxed text-ink-secondary">
            <li>
              <strong className="font-semibold text-ink">
                Google Workspace connections &amp; OAuth tokens:
              </strong>{' '}
              Stored encrypted credentials are revoked with Google and removed
              from our server vault, and active Gmail push watches are stopped.
            </li>
            <li>
              <strong className="font-semibold text-ink">
                FlowPilot account data in Firestore:
              </strong>{' '}
              Your profile, workflows, schedules, execution history, approval
              tasks, AI Assistant conversations, and audit logs are erased.
            </li>
            <li>
              <strong className="font-semibold text-ink">Sign-in account:</strong>{' '}
              Your Firebase Authentication account and active session cookies
              are permanently deleted.
            </li>
          </ul>
        </section>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            What is not affected or retained
          </h2>
          <ul className="list-disc pl-5 space-y-2 text-[15px] leading-relaxed text-ink-secondary">
            <li>
              FlowPilot does not retain personal profile or workflow copies
              after deletion completes.
            </li>
            <li>
              Files, emails, spreadsheets, and calendar events already inside
              your own Google account remain in Google Workspace under your
              control.
            </li>
            <li>
              If you prefer to request deletion without signing in, email{' '}
              <a
                href="mailto:easelife2025@gmail.com?subject=FlowPilot%20Account%20Deletion%20Request"
                className="font-semibold text-accent underline underline-offset-4 hover:opacity-80"
              >
                easelife2025@gmail.com
              </a>{' '}
              from your registered account email. Manual deletion requests are
              completed within 7 days.
            </li>
          </ul>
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
          <span aria-hidden="true">·</span>
          <Link
            href="/terms"
            className="hover:text-ink underline underline-offset-4"
          >
            Terms of Service
          </Link>
        </footer>
      </main>
    </div>
  );
}
