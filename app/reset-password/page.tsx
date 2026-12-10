'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  EmailAuthProvider,
  confirmPasswordReset,
  reauthenticateWithCredential,
  updatePassword,
  verifyPasswordResetCode,
} from 'firebase/auth';
import { Eye, EyeOff } from 'lucide-react';
import { AuthShell } from '@/components/auth/AuthShell';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { useAuth } from '@/components/auth/AuthProvider';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import { getFirebaseAuth } from '@/lib/firebase/client';
import { mapFirebaseAuthError } from '@/lib/firebase/auth-errors';

function ResetPasswordContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user } = useAuth();

  const oobCode = searchParams.get('oobCode');

  const [currentPassword, setCurrentPassword] = React.useState('');
  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);

  const [submitting, setSubmitting] = React.useState(false);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [successMessage, setSuccessMessage] = React.useState<string | null>(
    null
  );
  const [verifiedEmail, setVerifiedEmail] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!oobCode) return;
    let active = true;
    verifyPasswordResetCode(getFirebaseAuth(), oobCode)
      .then((email) => {
        if (active) setVerifiedEmail(email);
      })
      .catch((err) => {
        if (active) setErrorMessage(mapFirebaseAuthError(err).message);
      });
    return () => {
      active = false;
    };
  }, [oobCode]);

  const handleOobReset = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);

    if (!oobCode) return;
    if (newPassword.length < 8) {
      setErrorMessage('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMessage('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      await confirmPasswordReset(getFirebaseAuth(), oobCode, newPassword);
      router.replace('/login?reset=success');
    } catch (err) {
      setErrorMessage(mapFirebaseAuthError(err).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSignedInChange = async (
    event: React.FormEvent<HTMLFormElement>
  ) => {
    event.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    if (!user || !user.email) {
      setErrorMessage('Sign in first or request a password reset email.');
      return;
    }
    if (!currentPassword) {
      setErrorMessage('Enter your current password.');
      return;
    }
    if (newPassword.length < 8) {
      setErrorMessage('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMessage('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const credential = EmailAuthProvider.credential(
        user.email,
        currentPassword
      );
      await reauthenticateWithCredential(user, credential);
      await updatePassword(user, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setSuccessMessage('Your password has been updated.');
    } catch (err) {
      setErrorMessage(mapFirebaseAuthError(err).message);
    } finally {
      setSubmitting(false);
    }
  };

  const isPasswordProvider = Boolean(
    user?.providerData.some((p) => p.providerId === 'password')
  );

  if (!oobCode && !user) {
    return (
      <AuthShell
        title="Reset password"
        subtitle="Password resets require a verification link sent to your email."
      >
        <Surface tone="paper" padding="lg" className="space-y-4">
          <AuthAlert
            tone="info"
            message="Request a password reset email first, then open the link sent to your inbox."
          />
          <Link
            href="/forgot-password"
            className="flex w-full min-h-[48px] items-center justify-center rounded-full bg-[#141413] px-6 text-[15px] font-semibold text-white hover:bg-[#262523] transition-colors"
          >
            Go to Forgot Password
          </Link>
        </Surface>
      </AuthShell>
    );
  }

  if (!oobCode && user && !isPasswordProvider) {
    return (
      <AuthShell
        title="Google-managed sign-in"
        subtitle="Your account authenticates through Google."
      >
        <Surface tone="paper" padding="lg" className="space-y-4">
          <AuthAlert
            tone="info"
            message="Because you sign in with Google, password management is handled in your Google Account settings."
          />
          <Link
            href="/dashboard"
            className="flex w-full min-h-[48px] items-center justify-center rounded-full bg-[#141413] px-6 text-[15px] font-semibold text-white hover:bg-[#262523] transition-colors"
          >
            Back to Dashboard
          </Link>
        </Surface>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title={oobCode ? 'Reset password' : 'Update password'}
      subtitle={
        verifiedEmail
          ? `Choose a new password for ${verifiedEmail}.`
          : 'Confirm your current password and enter a new one.'
      }
      footerNote={
        <Link
          href={user ? '/dashboard' : '/login'}
          className="font-semibold text-ink underline decoration-border-strong underline-offset-4 hover:text-accent transition-colors"
        >
          {user ? 'Back to Dashboard' : 'Back to Sign In'}
        </Link>
      }
    >
      <Surface tone="paper" padding="lg">
        <form
          onSubmit={oobCode ? handleOobReset : handleSignedInChange}
          noValidate
          className="space-y-4"
        >
          {successMessage && (
            <AuthAlert tone="success" message={successMessage} />
          )}
          {errorMessage && <AuthAlert tone="error" message={errorMessage} />}

          {!oobCode && (
            <Input
              label="Current Password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              required
              disabled={submitting}
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
            />
          )}

          <Input
            label="New Password"
            type={showPassword ? 'text' : 'password'}
            autoComplete="new-password"
            required
            disabled={submitting}
            placeholder="At least 8 characters"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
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
            placeholder="Re-enter new password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
          />

          <Button
            type="submit"
            variant="secondary"
            size="lg"
            fullWidth
            loading={submitting}
            className="rounded-full bg-[#141413] hover:bg-[#262523]"
          >
            Save New Password
          </Button>
        </form>
      </Surface>
    </AuthShell>
  );
}

export default function ResetPasswordPage() {
  return (
    <React.Suspense
      fallback={
        <div className="min-h-dvh bg-canvas flex items-center justify-center text-[14px] text-ink-muted">
          Loading password reset...
        </div>
      }
    >
      <ResetPasswordContent />
    </React.Suspense>
  );
}
