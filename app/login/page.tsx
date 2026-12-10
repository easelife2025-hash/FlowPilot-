'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  getAdditionalUserInfo,
  signInWithEmailAndPassword,
  signInWithPopup,
} from 'firebase/auth';
import { Eye, EyeOff } from 'lucide-react';
import { AuthShell } from '@/components/auth/AuthShell';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { GoogleSignInButton } from '@/components/auth/GoogleSignInButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import {
  createGoogleAuthProvider,
  getFirebaseAuth,
} from '@/lib/firebase/client';
import {
  ensureUserProfile,
  getUserIntegrations,
} from '@/lib/firebase/users';
import { mapFirebaseAuthError } from '@/lib/firebase/auth-errors';

interface LoginErrors {
  email?: string;
  password?: string;
}

function LoginFormContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { syncServerSession, setProfileState } = useAuth();

  const initialEmail = searchParams.get('email') ?? '';
  const resetSuccess = searchParams.get('reset') === 'success';

  const [email, setEmail] = React.useState(initialEmail);
  const [password, setPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);

  const [submitting, setSubmitting] = React.useState(false);
  const [googleLoading, setGoogleLoading] = React.useState(false);
  const [errors, setErrors] = React.useState<LoginErrors>({});
  const [authError, setAuthError] = React.useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAuthError(null);

    const nextErrors: LoginErrors = {};
    const cleanEmail = email.trim().toLowerCase();

    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      nextErrors.email = 'Enter the email address for your FlowPilot account.';
    }
    if (!password) {
      nextErrors.password = 'Enter your password.';
    }

    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    setSubmitting(true);
    try {
      const auth = getFirebaseAuth();
      const credential = await signInWithEmailAndPassword(
        auth,
        cleanEmail,
        password
      );

      const [{ profile, permissionError }, integrationsRes] =
        await Promise.all([
          ensureUserProfile(credential.user),
          getUserIntegrations(credential.user.uid),
        ]);
      if (profile) {
        setProfileState(profile);
      }

      // Existing users go directly to dashboard unless onboarding is explicitly pending
      const onboardingCompleted = permissionError
        ? true
        : profile
        ? profile.onboardingCompleted
        : true;

      const connectedServices = Object.fromEntries(
        Object.entries(integrationsRes.integrations)
          .filter(([, rec]) => rec?.status === 'connected' && rec.accountEmail)
          .map(([id, rec]) => [id, rec!.accountEmail!])
      );

      await syncServerSession(credential.user, {
        onboardingCompleted,
        onboardingStep: profile?.onboardingStep,
        primaryGoal: profile?.primaryGoal,
        onboardingPurposeDetail: profile?.onboardingPurposeDetail,
        skippedIntegrations: profile?.skippedIntegrations,
        connectedServices,
      });

      router.replace(onboardingCompleted ? '/dashboard' : '/onboarding');
      router.refresh();
    } catch (error) {
      const mapped = mapFirebaseAuthError(error);
      setAuthError(mapped.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogleLogin = async () => {
    setAuthError(null);
    setGoogleLoading(true);
    try {
      const auth = getFirebaseAuth();
      const provider = createGoogleAuthProvider();
      const result = await signInWithPopup(auth, provider);
      const additional = getAdditionalUserInfo(result);

      const [{ profile, isNewProfile, permissionError }, integrationsRes] =
        await Promise.all([
          ensureUserProfile(result.user, {
            isNewSignUp: Boolean(additional?.isNewUser),
          }),
          getUserIntegrations(result.user.uid),
        ]);
      if (profile) {
        setProfileState(profile);
      }

      const isBrandNew = Boolean(additional?.isNewUser) || isNewProfile;
      const onboardingCompleted = permissionError
        ? !isBrandNew
        : profile
        ? profile.onboardingCompleted
        : !isBrandNew;

      const connectedServices = Object.fromEntries(
        Object.entries(integrationsRes.integrations)
          .filter(([, rec]) => rec?.status === 'connected' && rec.accountEmail)
          .map(([id, rec]) => [id, rec!.accountEmail!])
      );

      await syncServerSession(result.user, {
        onboardingCompleted,
        onboardingStep: profile?.onboardingStep,
        primaryGoal: profile?.primaryGoal,
        onboardingPurposeDetail: profile?.onboardingPurposeDetail,
        skippedIntegrations: profile?.skippedIntegrations,
        connectedServices,
      });

      router.replace(onboardingCompleted ? '/dashboard' : '/onboarding');
      router.refresh();
    } catch (error) {
      const mapped = mapFirebaseAuthError(error);
      setAuthError(mapped.message);
    } finally {
      setGoogleLoading(false);
    }
  };

  const busy = submitting || googleLoading;

  return (
    <AuthShell
      title="Welcome back"
      subtitle="Sign in to access your FlowPilot dashboard and automations."
      footerNote={
        <p>
          New to FlowPilot?{' '}
          <Link
            href="/register"
            className="font-semibold text-ink underline decoration-border-strong underline-offset-4 hover:text-accent transition-colors"
          >
            Create an account
          </Link>
        </p>
      }
    >
      <div className="space-y-4">
        <GoogleSignInButton
          onClick={handleGoogleLogin}
          loading={googleLoading}
          disabled={submitting}
          label="Continue with Google"
        />

        <div className="relative flex items-center py-1" aria-hidden="true">
          <div className="flex-1 border-t border-border" />
          <span className="px-3 text-[12px] font-medium text-ink-muted">
            or sign in with email
          </span>
          <div className="flex-1 border-t border-border" />
        </div>

        <Surface tone="paper" padding="lg">
          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            {resetSuccess && (
              <AuthAlert
                tone="success"
                message="Your password has been updated. Sign in with your new password."
              />
            )}

            {authError && <AuthAlert tone="error" message={authError} />}

            <Input
              label="Email Address"
              name="email"
              type="email"
              autoComplete="email"
              required
              disabled={busy}
              placeholder="alex@company.com"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (errors.email) {
                  setErrors((prev) => ({ ...prev, email: undefined }));
                }
              }}
              error={errors.email}
            />

            <div className="space-y-1.5">
              <Input
                label="Password"
                name="password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                required
                disabled={busy}
                placeholder="Enter your password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (errors.password) {
                    setErrors((prev) => ({ ...prev, password: undefined }));
                  }
                }}
                error={errors.password}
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

              <div className="flex justify-end">
                <Link
                  href={`/forgot-password${
                    email.trim()
                      ? `?email=${encodeURIComponent(email.trim())}`
                      : ''
                  }`}
                  className="inline-flex min-h-[44px] items-center px-2 -mr-2 text-[13px] font-medium text-ink-muted hover:text-accent active:scale-[0.97] transition-[color,transform] duration-150 rounded-lg touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  Forgot password?
                </Link>
              </div>
            </div>

            <div className="pt-1">
              <Button
                type="submit"
                variant="secondary"
                size="lg"
                fullWidth
                loading={submitting}
                disabled={googleLoading}
                className="rounded-full bg-[#141413] hover:bg-[#262523]"
              >
                Sign In
              </Button>
            </div>
          </form>
        </Surface>
      </div>
    </AuthShell>
  );
}

export default function LoginPage() {
  return (
    <React.Suspense
      fallback={
        <div className="min-h-dvh bg-canvas flex items-center justify-center text-[14px] text-ink-muted">
          Loading sign-in...
        </div>
      }
    >
      <LoginFormContent />
    </React.Suspense>
  );
}
