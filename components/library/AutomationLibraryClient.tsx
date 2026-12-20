'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  Activity,
  BookOpen,
  Home,
  Layers,
  Link2,
  MailCheck,
  MessageSquare,
  Settings,
  Sparkles,
  Workflow,
} from 'lucide-react';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { AutomationLibraryBrowser } from './AutomationLibraryBrowser';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import {
  fetchGoogleConnectionCentreState,
  type GoogleConnectionCentreState,
} from '@/lib/integrations/google/oauth-client';
import type { ServerSession } from '@/lib/server/session';

export function AutomationLibraryClient({
  initialSession,
  initialConnectionsState,
}: {
  initialSession: ServerSession;
  initialConnectionsState: GoogleConnectionCentreState;
}) {
  const { user, profile } = useAuth();
  const uid = user?.uid || initialSession.uid;

  const [connectionsState, setConnectionsState] =
    React.useState<GoogleConnectionCentreState>(initialConnectionsState);

  React.useEffect(() => {
    let cancelled = false;
    fetchGoogleConnectionCentreState()
      .then((nextState) => {
        if (!cancelled) {
          setConnectionsState(nextState);
        }
      })
      .catch(() => {
        // Initial server connection state remains valid fallback
      });
    return () => {
      cancelled = true;
    };
  }, [uid]);

  const displayName =
    user?.displayName || profile?.displayName || initialSession.displayName;
  const email = user?.email || initialSession.email;
  const isEmailVerified = user ? user.emailVerified : initialSession.emailVerified;

  return (
      <div className="min-h-dvh bg-canvas text-ink flex flex-col md:flex-row">
        {/* Desktop Sidebar Rail */}
        <aside className="hidden md:flex md:w-60 lg:w-64 md:flex-col md:fixed md:inset-y-0 md:left-0 bg-surface border-r border-border z-30">
          <div className="flex h-14 items-center px-5 border-b border-border">
            <FlowPilotLogo variant="nav" />
          </div>

          <nav className="flex-1 px-3 py-5 space-y-1" aria-label="Primary">
            <Link
              href="/dashboard"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Home className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Home</span>
            </Link>

            <Link
              href="/dashboard?tab=automations"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Workflow className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Automations</span>
            </Link>

            <Link
              href="/dashboard?tab=activity"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Activity className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Activity</span>
            </Link>

            <Link
              href="/dashboard?tab=settings"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Settings className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Settings</span>
            </Link>

            <div className="pt-4 mt-4 border-t border-border space-y-1">
              <Link
                href="/assistant"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <MessageSquare className="h-[18px] w-[18px] shrink-0 text-accent" aria-hidden="true" />
                <span>AI Assistant</span>
              </Link>

              <Link
                href="/create"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <Sparkles className="h-[18px] w-[18px] shrink-0 text-accent" aria-hidden="true" />
                <span>Create with AI</span>
              </Link>

              <Link
                href="/library"
                aria-current="page"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold bg-surface-accent text-accent whitespace-nowrap transition-colors"
              >
                <BookOpen className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                <span>Library</span>
              </Link>

              <Link
                href="/connections"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <Link2 className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                <span>Connections</span>
              </Link>

              <Link
                href="/foundation"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <Layers className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                <span>Design System</span>
              </Link>
            </div>
          </nav>

          <div className="border-t border-border p-4 space-y-3">
            <div className="min-w-0">
              <p className="truncate text-[13px] font-semibold text-ink">
                {displayName}
              </p>
              <p className="truncate text-[12px] text-ink-muted">{email}</p>
            </div>
            <LogoutButton fullWidth size="sm" />
          </div>
        </aside>

        {/* Mobile Sticky Top Header */}
        <header className="sticky top-0 z-30 flex h-12 items-center justify-between gap-4 border-b border-border bg-canvas/95 backdrop-blur-md px-4 md:hidden">
          <FlowPilotLogo variant="nav" />
          <Link
            href="/connections"
            className="inline-flex min-h-[44px] items-center gap-1.5 px-2 -mr-2 rounded-lg text-[13px] font-semibold text-ink-secondary hover:text-ink active:scale-[0.96] transition-[color,transform] duration-150 touch-manipulation"
          >
            <Link2 className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
            <span>Connections</span>
          </Link>
        </header>

        {/* Main Content */}
        <div className="flex-1 flex flex-col md:pl-60 lg:pl-64 min-w-0">
          <header className="hidden md:flex sticky top-0 z-20 h-14 items-center justify-between gap-8 border-b border-border bg-canvas/95 backdrop-blur-md px-6 lg:px-10">
            <div className="min-w-0 flex items-center gap-3">
              <h1 className="text-[15px] font-semibold text-ink truncate">
                Automation Library
              </h1>
              <span className="text-border-strong" aria-hidden="true">
                /
              </span>
              <p className="text-[13px] text-ink-muted truncate">{email}</p>
            </div>
            <LogoutButton variant="outline" size="sm" />
          </header>

          <main className="flex-1 w-full max-w-5xl mx-auto px-4 sm:px-6 lg:px-10 pt-5 pb-24 md:py-8 space-y-6">
            {!isEmailVerified && (
              <AuthAlert
                tone="info"
                title="Verify your email address"
                message={`Confirm ${email} to unlock email-triggered automations and recovery notifications.`}
                action={
                  <Link
                    href="/verify-email"
                    className="inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-80"
                  >
                    <MailCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Verify Email Now</span>
                  </Link>
                }
              />
            )}

            <section className="space-y-1.5 border-b border-border pb-5">
              <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
                Automation Library
              </h2>
              <p className="text-[14px] text-ink-secondary leading-relaxed max-w-2xl">
                Ready-made workflows for Gmail, Google Drive, Google Sheets, and
                Google Calendar. Review each template’s trigger, actions, and
                required permissions, then customise it before activating.
              </p>
            </section>

            <ErrorBoundary
              title="Automation Library encountered an error"
              description="Your saved workflows are unaffected. Try reloading the template browser."
            >
              <AutomationLibraryBrowser
                uid={uid}
                connections={connectionsState.connections}
              />
            </ErrorBoundary>
          </main>
        </div>

        {/* Fixed Mobile Bottom Navigation (Home, Automations, Activity, Settings) */}
        <nav
          aria-label="Primary dashboard navigation"
          className="fixed bottom-0 left-0 right-0 z-40 border-t border-border bg-surface/95 backdrop-blur-md pb-safe md:hidden"
        >
          <div className="grid h-14 grid-cols-4 items-center">
            <Link
              href="/dashboard"
              className="flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink active:scale-[0.92] transition-[color,transform] duration-150 touch-manipulation"
            >
              <Home className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Home
              </span>
            </Link>

            <Link
              href="/dashboard?tab=automations"
              className="flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-accent active:scale-[0.92] transition-[color,transform] duration-150 touch-manipulation"
            >
              <Workflow className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Automations
              </span>
            </Link>

            <Link
              href="/dashboard?tab=activity"
              className="flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink active:scale-[0.92] transition-[color,transform] duration-150 touch-manipulation"
            >
              <Activity className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Activity
              </span>
            </Link>

            <Link
              href="/dashboard?tab=settings"
              className="flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink active:scale-[0.92] transition-[color,transform] duration-150 touch-manipulation"
            >
              <Settings className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Settings
              </span>
            </Link>
          </div>
        </nav>
      </div>
  );
}
