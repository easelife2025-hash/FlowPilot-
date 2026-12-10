'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  applyActionCode,
  confirmPasswordReset,
  verifyPasswordResetCode,
} from 'firebase/auth';
import { Eye, EyeOff, Loader2 } from 'lucide-react';
import { AuthShell } from '@/components/auth/AuthShell';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { useAuth } from '@/components/auth/AuthProvider';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import { getFirebaseAuth } from '@/lib/firebase/client';
import { mapFirebaseAuthError } from '@/lib/firebase/auth-errors';

function AuthActionContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, refreshAuthAndProfile } = useAuth();

  const mode = searchParams.get('mode');
  const oobCode = searchParams.get('oobCode');

  const [checking, setChecking] = React.useState(true);
  const [verifiedEmail, setVerifiedEmail] = React.useState<string | null>(null);
  const [actionDone, setActionDone] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const [fieldError, setFieldError] = React.useState<string | undefined>();

  React.useEffect(() => {
    let active = true;

    async function processActionCode() {
      if (!mode || !oobCode) {
        if (active) {
          setErrorMessage(
            'Missing verification or reset code. Open the full link from your email.'
          );
          setChecking(false);
        }
        return;
      }

      const auth = getFirebaseAuth();

      if (mode === 'verifyEmail') {
        try {
          await applyActionCode(auth, oobCode);
          if (auth.currentUser) {
            await refreshAuthAndProfile();
          }
          if (active) {
            setActionDone(true);
          }
        } catch (err) {
          if (active) {
            setErrorMessage(mapFirebaseAuthError(err).message);
          }
        } finally {
          if (active) setChecking(false);
        }
        return;
      }

      if (mode === 'resetPassword') {
        try {
          const email = await verifyPasswordResetCode(auth, oobCode);
          if (active) {
            setVerifiedEmail(email);
          }
        } catch (err) {
          if (active) {
            setErrorMessage(mapFirebaseAuthError(err).message);
          }
        } finally {
          if (active) setChecking(false);
        }
        return;
      }

      if (active) {
        setErrorMessage('Unsupported email action type.');
        setChecking(false);
      }
    }

    void processActionCode();
    return () => {
      active = false;
    };
  }, [mode, oobCode, refreshAuthAndProfile]);

  const handlePasswordReset = async (
    event: React.FormEvent<HTMLFormElement>
  ) => {
    event.preventDefault();
    setErrorMessage(null);

    if (newPassword.length < 8) {
      setFieldError('Password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setFieldError('Passwords do not match.');
      return;
    }
    if (!oobCode) return;

    setFieldError(undefined);
    setSubmitting(true);
    try {
      const auth = getFirebaseAuth();
      await confirmPasswordReset(auth, oobCode, newPassword);
      router.replace('/login?reset=success');
      router.refresh();
    } catch (error) {
      setErrorMessage(mapFirebaseAuthError(error).message);
    } finally {
      setSubmitting(false);
    }
  };

  if (checking) {
    return (
      <AuthShell
        title="Verifying link"
        subtitle="Checking your secure Firebase link..."
      >
        <Surface tone="paper" padding="lg">
          <div className="flex items-center justify-center gap-3 py-8 text-[14px] text-ink-muted">
            <Loader2 className="h-5 w-5 animate-spin text-accent" aria-hidden="true" />
            <span>Validating action code...</span>
          </div>
        </Surface>
      </AuthShell>
    );
  }

  if (mode === 'verifyEmail') {
    return (
      <AuthShell
        title={actionDone ? 'Email verified' : 'Verification issue'}
        subtitle={
          actionDone
            ? 'Your email address has been confirmed for FlowPilot.'
            : 'We could not complete email verification with this link.'
        }
      >
        <Surface tone="paper" padding="lg" className="space-y-4">
          {actionDone ? (
            <>
              <AuthAlert
                tone="success"
                message="Your email is verified and ready for Workspace automations."
              />
              <Link
                href={user ? '/dashboard' : '/login'}
                className="flex w-full min-h-[48px] items-center justify-center rounded-full bg-[#141413] px-6 text-[15px] font-semibold text-white hover:bg-[#262523] transition-colors"
              >
                {user ? 'Continue to FlowPilot' : 'Sign In'}
              </Link>
            </>
          ) : (
            <>
              <AuthAlert
                tone="error"
                message={
                  errorMessage || 'Unable to verify your email with this link.'
                }
              />
              <Link
                href={user ? '/verify-email' : '/login'}
                className="flex w-full min-h-[48px] items-center justify-center rounded-full border border-border-strong px-6 text-[15px] font-semibold text-ink hover:bg-surface-subtle transition-colors"
              >
                {user ? 'Request New Verification Link' : 'Back to Sign In'}
              </Link>
            </>
          )}
        </Surface>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Set a new password"
      subtitle={
        verifiedEmail
          ? `Create a new password for ${verifiedEmail}.`
          : 'Enter a new password for your FlowPilot account.'
      }
    >
      <Surface tone="paper" padding="lg" className="space-y-4">
        {errorMessage && !verifiedEmail ? (
          <>
            <AuthAlert tone="error" message={errorMessage} />
            <Link
              href="/forgot-password"
              className="flex w-full min-h-[48px] items-center justify-center rounded-full bg-[#141413] px-6 text-[15px] font-semibold text-white hover:bg-[#262523] transition-colors"
            >
              Request a New Reset Link
            </Link>
          </>
        ) : (
          <form onSubmit={handlePasswordReset} noValidate className="space-y-4">
            {errorMessage && <AuthAlert tone="error" message={errorMessage} />}

            <Input
              label="New Password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              required
              disabled={submitting}
              placeholder="At least 8 characters"
              value={newPassword}
              onChange={(e) => {
                setNewPassword(e.target.value);
                if (fieldError) setFieldError(undefined);
              }}
              trailingAction={
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="flex min-h-[44px] min-w-[44px] -mr-1.5 items-center justify-center rounded-lg text-ink-muted hover:text-ink active:scale-[0.94] transition-[color,transform] duration-150 touch-manipulation cursor-pointer"
                >
                  {showPassword ? (
                    <EyeOff className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>
              }
            />

            <Input
              label="Confirm New Password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              required
              disabled={submitting}
              placeholder="Re-enter your new password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (fieldError) setFieldError(undefined);
              }}
              error={fieldError}
            />

            <Button
              type="submit"
              variant="secondary"
              size="lg"
              fullWidth
              loading={submitting}
              className="rounded-full bg-[#141413] hover:bg-[#262523]"
            >
              Update Password
            </Button>
          </form>
        )}
      </Surface>
    </AuthShell>
  );
}

export default function AuthActionPage() {
  return (
    <React.Suspense
      fallback={
        <div className="min-h-dvh bg-canvas flex items-center justify-center text-[14px] text-ink-muted">
          Validating link...
        </div>
      }
    >
      <AuthActionContent />
    </React.Suspense>
  );
}
