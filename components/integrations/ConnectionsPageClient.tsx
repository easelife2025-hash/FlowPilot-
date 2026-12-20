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
  Workflow,
} from 'lucide-react';
import { MotionConfig } from 'motion/react';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { GoogleConnectionCentre } from '@/components/integrations/GoogleConnectionCentre';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import type { GoogleConnectionCentreState } from '@/lib/integrations/google/oauth-client';
import type { ServerSession } from '@/lib/server/session';

export function ConnectionsPageClient({
  initialSession,
  initialState,
}: {
  initialSession: ServerSession;
  initialState: GoogleConnectionCentreState;
}) {
  const { user, profile } = useAuth();

  const displayName =
    user?.displayName || profile?.displayName || initialSession.displayName;
  const email = user?.email || initialSession.email;
  const isEmailVerified = user ? user.emailVerified : initialSession.emailVerified;

  return (
    <MotionConfig reducedMotion="user">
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
                href="/library"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <BookOpen className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                <span>Library</span>
              </Link>

              <Link
                href="/connections"
                aria-current="page"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold bg-surface-accent text-accent whitespace-nowrap transition-colors"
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
          <LogoutButton variant="ghost" size="sm" className="-mr-2" />
        </header>

        {/* Main Content */}
        <div className="flex-1 flex flex-col md:pl-60 lg:pl-64 min-w-0">
          <header className="hidden md:flex sticky top-0 z-20 h-14 items-center justify-between gap-8 border-b border-border bg-canvas/95 backdrop-blur-md px-6 lg:px-10">
            <div className="min-w-0 flex items-center gap-3">
              <h1 className="text-[15px] font-semibold text-ink truncate">
                Connection Centre
              </h1>
              <span className="text-border-strong" aria-hidden="true">
                /
              </span>
              <p className="text-[13px] text-ink-muted truncate">{email}</p>
            </div>
            <LogoutButton variant="outline" size="sm" />
          </header>

          <main className="flex-1 w-full max-w-4xl mx-auto px-4 sm:px-6 lg:px-10 pt-5 pb-24 md:py-8 space-y-6">
            {!isEmailVerified && (
              <AuthAlert
                tone="info"
                title="Verify your email address"
                message={`Confirm ${email} to unlock email-triggered automations and account recovery notifications.`}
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

            <ErrorBoundary
              title="Connection Centre encountered an error"
              description="Your connected Google accounts and tokens remain safely stored. Try reloading this panel."
            >
              <GoogleConnectionCentre initialState={initialState} />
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
              className="flex h-full min-h-[44px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink transition-colors"
            >
              <Home className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Home
              </span>
            </Link>

            <Link
              href="/dashboard?tab=automations"
              className="flex h-full min-h-[44px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink transition-colors"
            >
              <Workflow className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Automations
              </span>
            </Link>

            <Link
              href="/dashboard?tab=activity"
              className="flex h-full min-h-[44px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink transition-colors"
            >
              <Activity className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Activity
              </span>
            </Link>

            <Link
              href="/dashboard?tab=settings"
              className="flex h-full min-h-[44px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink transition-colors"
            >
              <Settings className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Settings
              </span>
            </Link>
          </div>
        </nav>
      </div>
    </MotionConfig>
  );
}
