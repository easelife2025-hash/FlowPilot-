'use client';

import * as React from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { sendPasswordResetEmail } from 'firebase/auth';
import { AuthShell } from '@/components/auth/AuthShell';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import { getFirebaseAuth } from '@/lib/firebase/client';
import { mapFirebaseAuthError } from '@/lib/firebase/auth-errors';

function ForgotPasswordContent() {
  const searchParams = useSearchParams();
  const initialEmail = searchParams.get('email') ?? '';

  const [email, setEmail] = React.useState(initialEmail);
  const [emailError, setEmailError] = React.useState<string | undefined>();
  const [submitting, setSubmitting] = React.useState(false);
  const [sentTo, setSentTo] = React.useState<string | null>(null);
  const [serverError, setServerError] = React.useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setServerError(null);

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setEmailError('Enter a valid email address.');
      return;
    }

    setEmailError(undefined);
    setSubmitting(true);
    try {
      const auth = getFirebaseAuth();
      await sendPasswordResetEmail(auth, cleanEmail, {
        url: `${window.location.origin}/login`,
      });
      setSentTo(cleanEmail);
    } catch (error) {
      const mapped = mapFirebaseAuthError(error);
      if (mapped.code === 'auth/user-not-found') {
        // Avoid user enumeration while remaining clear
        setSentTo(cleanEmail);
      } else {
        setServerError(mapped.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AuthShell
      title="Forgot your password?"
      subtitle="Enter your account email and we will send a secure link to reset your password."
      footerNote={
        <p>
          Remembered your password?{' '}
          <Link
            href="/login"
            className="font-semibold text-ink underline decoration-border-strong underline-offset-4 hover:text-accent transition-colors"
          >
            Back to Sign In
          </Link>
        </p>
      }
    >
      <Surface tone="paper" padding="lg">
        {sentTo ? (
          <div className="space-y-4">
            <AuthAlert
              tone="success"
              title="Check your inbox"
              message={`If a FlowPilot account exists for ${sentTo}, a password reset link has been sent.`}
            />
            <div className="flex flex-col gap-2.5 pt-1">
              <Link
                href="/login"
                className="flex w-full min-h-[48px] items-center justify-center rounded-full bg-[#141413] px-6 text-[15px] font-semibold text-white hover:bg-[#262523] transition-colors"
              >
                Return to Sign In
              </Link>
              <Button
                variant="ghost"
                size="md"
                fullWidth
                onClick={() => setSentTo(null)}
              >
                Use a different email
              </Button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            {serverError && <AuthAlert tone="error" message={serverError} />}

            <Input
              label="Account Email"
              name="email"
              type="email"
              autoComplete="email"
              required
              disabled={submitting}
              placeholder="alex@company.com"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (emailError) setEmailError(undefined);
              }}
              error={emailError}
            />

            <Button
              type="submit"
              variant="secondary"
              size="lg"
              fullWidth
              loading={submitting}
              className="rounded-full bg-[#141413] hover:bg-[#262523]"
            >
              Send Reset Link
            </Button>
          </form>
        )}
      </Surface>
    </AuthShell>
  );
}

export default function ForgotPasswordPage() {
  return (
    <React.Suspense
      fallback={
        <div className="min-h-dvh bg-canvas flex items-center justify-center text-[14px] text-ink-muted">
          Loading password recovery...
        </div>
      }
    >
      <ForgotPasswordContent />
    </React.Suspense>
  );
}
