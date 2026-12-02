'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { sendEmailVerification } from 'firebase/auth';
import { MailCheck, RefreshCw } from 'lucide-react';
import { AuthShell } from '@/components/auth/AuthShell';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import { mapFirebaseAuthError } from '@/lib/firebase/auth-errors';

export default function VerifyEmailPage() {
  const router = useRouter();
  const { user, profile, loading, refreshAuthAndProfile } = useAuth();

  const [sending, setSending] = React.useState(false);
  const [checking, setChecking] = React.useState(false);
  const [cooldown, setCooldown] = React.useState(0);
  const [feedback, setFeedback] = React.useState<{
    tone: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  React.useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const handleResend = async () => {
    if (!user || cooldown > 0) return;
    setSending(true);
    setFeedback(null);
    try {
      await sendEmailVerification(user, {
        url: `${window.location.origin}/auth/action`,
      });
      setCooldown(60);
      setFeedback({
        tone: 'success',
        message: `Verification email sent to ${user.email}. Check your inbox and spam folder.`,
      });
    } catch (error) {
      setFeedback({
        tone: 'error',
        message: mapFirebaseAuthError(error).message,
      });
    } finally {
      setSending(false);
    }
  };

  const handleCheckStatus = async () => {
    setChecking(true);
    setFeedback(null);
    try {
      const updated = await refreshAuthAndProfile();
      if (updated?.emailVerified) {
        setFeedback({
          tone: 'success',
          message: 'Your email address is verified.',
        });
        const nextDest = profile?.onboardingCompleted
          ? '/dashboard'
          : '/onboarding';
        window.setTimeout(() => {
          router.replace(nextDest);
          router.refresh();
        }, 500);
      } else {
        setFeedback({
          tone: 'info',
          message:
            'Your email is not verified yet. Open the verification link in your inbox, then check again.',
        });
      }
    } catch (error) {
      setFeedback({
        tone: 'error',
        message: mapFirebaseAuthError(error).message,
      });
    } finally {
      setChecking(false);
    }
  };

  if (loading) {
    return (
      <AuthShell
        title="Verify your email"
        subtitle="Checking your account status..."
      >
        <Surface tone="paper" padding="lg">
          <div className="h-24 animate-pulse rounded-lg bg-surface-subtle" />
        </Surface>
      </AuthShell>
    );
  }

  if (!user) {
    return (
      <AuthShell
        title="Sign in to verify"
        subtitle="Sign in with your account to manage email verification."
      >
        <Surface tone="paper" padding="lg" className="space-y-4">
          <Link
            href="/login"
            className="flex w-full min-h-[48px] items-center justify-center rounded-full bg-[#141413] px-6 text-[15px] font-semibold text-white hover:bg-[#262523] transition-colors"
          >
            Sign In
          </Link>
        </Surface>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title={user.emailVerified ? 'Email verified' : 'Verify your email'}
      subtitle={
        user.emailVerified
          ? `${user.email} is verified and active.`
          : `We sent a verification link to ${user.email}.`
      }
    >
      <Surface tone="paper" padding="lg" className="space-y-4">
        {feedback && (
          <AuthAlert tone={feedback.tone} message={feedback.message} />
        )}

        {user.emailVerified ? (
          <div className="space-y-3">
            <AuthAlert
              tone="success"
              message="Your email address has been verified."
            />
            <Link
              href={profile?.onboardingCompleted ? '/dashboard' : '/onboarding'}
              className="flex w-full min-h-[48px] items-center justify-center rounded-full bg-[#141413] px-6 text-[15px] font-semibold text-white hover:bg-[#262523] transition-colors"
            >
              {profile?.onboardingCompleted
                ? 'Continue to Dashboard'
                : 'Continue Onboarding'}
            </Link>
          </div>
        ) : (
          <div className="space-y-3">
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              loading={checking}
              leftIcon={<RefreshCw className="h-4 w-4" />}
              onClick={handleCheckStatus}
              className="rounded-full bg-[#141413] hover:bg-[#262523]"
            >
              I&apos;ve Verified — Check Status
            </Button>

            <Button
              variant="outline"
              size="lg"
              fullWidth
              loading={sending}
              disabled={cooldown > 0}
              leftIcon={<MailCheck className="h-4 w-4" />}
              onClick={handleResend}
              className="rounded-full"
            >
              {cooldown > 0
                ? `Resend Available in ${cooldown}s`
                : 'Resend Verification Email'}
            </Button>

            <div className="pt-2 flex items-center justify-between gap-3 border-t border-border">
              <Link
                href={profile?.onboardingCompleted ? '/dashboard' : '/onboarding'}
                className="text-[13px] font-semibold text-ink-muted hover:text-ink transition-colors"
              >
                Skip for now
              </Link>
              <LogoutButton variant="ghost" size="sm" />
            </div>
          </div>
        )}
      </Surface>
    </AuthShell>
  );
}
