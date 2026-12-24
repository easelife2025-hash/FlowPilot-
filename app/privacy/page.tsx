import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';

export const metadata: Metadata = {
  title: 'Privacy Policy — FlowPilot',
  description:
    'How FlowPilot handles Google Workspace permissions, user data, security, and revocation.',
};

export default function PrivacyPolicyPage() {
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
            Privacy Policy
          </h1>
          <p className="text-[13px] text-ink-muted">
            Effective date: December 2, 2026 · Contact: easelife2025@gmail.com
          </p>
        </header>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">1. Overview</h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            FlowPilot helps you automate everyday workflows across Gmail, Google
            Drive, Google Sheets, and Google Calendar. We only access the
            specific Google services and permissions you explicitly choose to
            connect inside your Connection Centre.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            2. Information We Access
          </h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            Depending on which Google services you connect and which automation
            capabilities you select, FlowPilot may request access to:
          </p>
          <ul className="list-disc pl-5 space-y-2 text-[15px] leading-relaxed text-ink-secondary">
            <li>
              <strong className="font-semibold text-ink">Account Identity:</strong>{' '}
              Your name, email address, and profile identifier used to sign in
              and keep your workflows separated to your account.
            </li>
            <li>
              <strong className="font-semibold text-ink">Gmail:</strong>{' '}
              Read-only access to inspect subjects, senders, and thread snippets
              matching your rules, and optional compose access solely to save
              draft replies for your review. FlowPilot never sends emails
              automatically without your action.
            </li>
            <li>
              <strong className="font-semibold text-ink">Google Drive:</strong>{' '}
              Metadata access to list folder and file names so you can pick
              destinations, plus access limited strictly to files created or
              opened through FlowPilot.
            </li>
            <li>
              <strong className="font-semibold text-ink">Google Sheets:</strong>{' '}
              Read or read/write access to spreadsheet ranges you select for
              summaries, duplicate checks, and ledger updates.
            </li>
            <li>
              <strong className="font-semibold text-ink">Google Calendar:</strong>{' '}
              Calendar list and event details to check availability, detect
              conflicts, build reminders, or create events you confirm.
            </li>
          </ul>
        </section>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            3. Google API Services User Data Policy (Limited Use)
          </h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            FlowPilot&apos;s use and transfer to any other app of information
            received from Google APIs will adhere to the{' '}
            <a
              href="https://developers.google.com/terms/api-services-user-data-policy"
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-accent underline underline-offset-4 hover:opacity-80"
            >
              Google API Services User Data Policy
            </a>
            , including the Limited Use requirements.
          </p>
          <ul className="list-disc pl-5 space-y-2 text-[15px] leading-relaxed text-ink-secondary">
            <li>
              Google Workspace data is used strictly to provide and improve the
              user-facing automation features you configure in FlowPilot.
            </li>
            <li>
              We never sell your Google data, never use it for advertising, and
              never share it with third-party data brokers.
            </li>
            <li>
              We do not allow humans to read your private Google data unless you
              give explicit permission for support troubleshooting or when
              required by law.
            </li>
          </ul>
        </section>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            4. Data Storage & Security
          </h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            OAuth access and refresh tokens are encrypted on the server using
            authenticated AES-256-GCM encryption and are never exposed to the
            browser. Workflow definitions, account profiles, and execution logs
            are stored in Firebase Firestore with strict per-user access
            isolation so only your authenticated account can read or modify your
            records.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            5. Voice &amp; Microphone Access
          </h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            Microphone access is optional and only activates when you explicitly
            tap the microphone button inside the AI Assistant. FlowPilot never
            listens in the background, never records while the app is closed,
            and does not store raw audio recordings on FlowPilot servers. Spoken
            words are converted to text by your browser&apos;s built-in speech
            recognition service solely to fill your prompt and run the task you
            request.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-[18px] font-semibold text-ink">
            6. Revoking Access &amp; Deleting Data
          </h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            You can disconnect any Google service at any time inside FlowPilot&apos;s{' '}
            <Link
              href="/connections"
              className="font-semibold text-accent underline underline-offset-4 hover:opacity-80"
            >
              Connection Centre
            </Link>
            , which revokes the stored token with Google and removes it from our
            encrypted vault. You can also revoke access directly from your{' '}
            <a
              href="https://myaccount.google.com/permissions"
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-accent underline underline-offset-4 hover:opacity-80"
            >
              Google Account Third-Party Access settings
            </a>
            .
          </p>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            To permanently delete your FlowPilot account, revoke all connected
            Google Workspace tokens, and erase your stored workflows and history,
            visit our{' '}
            <Link
              href="/delete-account"
              className="font-semibold text-accent underline underline-offset-4 hover:opacity-80"
            >
              Account Deletion page
            </Link>{' '}
            (also accessible from <strong className="font-semibold text-ink">Settings → Delete Account</strong> inside the app).
          </p>
        </section>

        <section className="space-y-3 border-t border-border pt-6">
          <h2 className="text-[18px] font-semibold text-ink">7. Contact Us</h2>
          <p className="text-[15px] leading-relaxed text-ink-secondary">
            If you have any questions about this Privacy Policy or want to
            request manual deletion of your FlowPilot account data, email us at{' '}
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
            href="/delete-account"
            className="hover:text-ink underline underline-offset-4"
          >
            Delete Account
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
