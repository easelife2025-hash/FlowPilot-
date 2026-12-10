'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  createUserWithEmailAndPassword,
  getAdditionalUserInfo,
  sendEmailVerification,
  signInWithPopup,
  updateProfile,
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

interface RegisterErrors {
  fullName?: string;
  email?: string;
  password?: string;
  confirmPassword?: string;
}

export default function RegisterPage() {
  const router = useRouter();
  const { syncServerSession, setProfileState } = useAuth();

  const [fullName, setFullName] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);

  const [submitting, setSubmitting] = React.useState(false);
  const [googleLoading, setGoogleLoading] = React.useState(false);
  const [errors, setErrors] = React.useState<RegisterErrors>({});
  const [authError, setAuthError] = React.useState<{
    message: string;
    suggestSignIn?: boolean;
  } | null>(null);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAuthError(null);

    const nextErrors: RegisterErrors = {};
    const cleanName = fullName.trim();
    const cleanEmail = email.trim().toLowerCase();

    if (cleanName.length < 2) {
      nextErrors.fullName = 'Enter your full name (at least 2 characters).';
    }
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      nextErrors.email = 'Enter a valid email address.';
    }
    if (password.length < 8) {
      nextErrors.password = 'Password must be at least 8 characters.';
    }
    if (confirmPassword !== password) {
      nextErrors.confirmPassword = 'Passwords do not match.';
    }

    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    setSubmitting(true);
    try {
      const auth = getFirebaseAuth();
      const credential = await createUserWithEmailAndPassword(
        auth,
        cleanEmail,
        password
      );

      await updateProfile(credential.user, { displayName: cleanName });

      try {
        await sendEmailVerification(credential.user, {
          url: `${window.location.origin}/auth/action`,
        });
      } catch (verifyErr) {
        console.warn('Initial verification email could not be queued:', verifyErr);
      }

      const { profile } = await ensureUserProfile(credential.user, {
        displayName: cleanName,
        isNewSignUp: true,
      });
      if (profile) {
        setProfileState(profile);
      }

      await syncServerSession(credential.user, {
        displayName: cleanName,
        onboardingCompleted: false,
      });

      router.replace('/onboarding');
      router.refresh();
    } catch (error) {
      const mapped = mapFirebaseAuthError(error);
      setAuthError({
        message: mapped.message,
        suggestSignIn: mapped.suggestSignIn,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogleRegister = async () => {
    setAuthError(null);
    setGoogleLoading(true);
    try {
      const auth = getFirebaseAuth();
      const provider = createGoogleAuthProvider();
      const result = await signInWithPopup(auth, provider);
      const additional = getAdditionalUserInfo(result);

      const [{ profile, isNewProfile }, integrationsRes] = await Promise.all([
        ensureUserProfile(result.user, {
          isNewSignUp: Boolean(additional?.isNewUser),
        }),
        getUserIntegrations(result.user.uid),
      ]);
      if (profile) {
        setProfileState(profile);
      }

      const connectedServices = Object.fromEntries(
        Object.entries(integrationsRes.integrations)
          .filter(([, rec]) => rec?.status === 'connected' && rec.accountEmail)
          .map(([id, rec]) => [id, rec!.accountEmail!])
      );

      const onboardingCompleted = profile ? profile.onboardingCompleted : false;
      await syncServerSession(result.user, {
        onboardingCompleted,
        onboardingStep: profile?.onboardingStep ?? 1,
        primaryGoal: profile?.primaryGoal,
        onboardingPurposeDetail: profile?.onboardingPurposeDetail,
        skippedIntegrations: profile?.skippedIntegrations,
        connectedServices,
      });

      if (additional?.isNewUser || isNewProfile || !onboardingCompleted) {
        router.replace('/onboarding');
      } else {
        router.replace('/dashboard');
      }
      router.refresh();
    } catch (error) {
      const mapped = mapFirebaseAuthError(error);
      setAuthError({
        message: mapped.message,
        suggestSignIn: mapped.suggestSignIn,
      });
    } finally {
      setGoogleLoading(false);
    }
  };

  const busy = submitting || googleLoading;

  return (
    <AuthShell
      title="Create your account"
      subtitle="Start automating your Google tools with a verified FlowPilot account."
      footerNote={
        <p>
          Already have an account?{' '}
          <Link
            href="/login"
            className="font-semibold text-ink underline decoration-border-strong underline-offset-4 hover:text-accent transition-colors"
          >
            Sign in
          </Link>
        </p>
      }
    >
      <div className="space-y-4">
        <GoogleSignInButton
          onClick={handleGoogleRegister}
          loading={googleLoading}
          disabled={submitting}
          label="Sign up with Google"
        />

        <div className="relative flex items-center py-1" aria-hidden="true">
          <div className="flex-1 border-t border-border" />
          <span className="px-3 text-[12px] font-medium text-ink-muted">
            or register with email
          </span>
          <div className="flex-1 border-t border-border" />
        </div>

        <Surface tone="paper" padding="lg">
          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            {authError && (
              <AuthAlert
                tone="error"
                message={authError.message}
                action={
                  authError.suggestSignIn ? (
                    <Link
                      href={`/login${
                        email.trim()
                          ? `?email=${encodeURIComponent(email.trim())}`
                          : ''
                      }`}
                      className="inline-block font-semibold underline underline-offset-4 hover:opacity-80"
                    >
                      Go to Sign In
                    </Link>
                  ) : undefined
                }
              />
            )}

            <Input
              label="Full Name"
              name="fullName"
              autoComplete="name"
              required
              disabled={busy}
              placeholder="Alex Rivera"
              value={fullName}
              onChange={(e) => {
                setFullName(e.target.value);
                if (errors.fullName) {
                  setErrors((prev) => ({ ...prev, fullName: undefined }));
                }
              }}
              error={errors.fullName}
            />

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

            <Input
              label="Password"
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              required
              disabled={busy}
              placeholder="At least 8 characters"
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

            <Input
              label="Confirm Password"
              name="confirmPassword"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              required
              disabled={busy}
              placeholder="Re-enter your password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (errors.confirmPassword) {
                  setErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                }
              }}
              error={errors.confirmPassword}
            />

            <div className="pt-2">
              <Button
                type="submit"
                variant="secondary"
                size="lg"
                fullWidth
                loading={submitting}
                disabled={googleLoading}
                className="rounded-full bg-[#141413] hover:bg-[#262523]"
              >
                Create Account
              </Button>
            </div>
          </form>
        </Surface>
      </div>
    </AuthShell>
  );
}
