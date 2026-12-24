'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  EmailAuthProvider,
  deleteUser,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
} from 'firebase/auth';
import {
  AlertTriangle,
  ExternalLink,
  Loader2,
  LogIn,
  Trash2,
} from 'lucide-react';
import { useAuth } from '@/components/auth/AuthProvider';
import { AuthAlert } from '@/components/auth/AuthAlert';
import {
  createGoogleAuthProvider,
  getFirebaseAuth,
} from '@/lib/firebase/client';
import { formatUserFriendlyError } from '@/lib/ui/user-friendly-error';

export function DeleteAccountPanel({
  initialEmail,
}: {
  initialEmail?: string;
}) {
  const router = useRouter();
  const { user, loading, signOutAll } = useAuth();

  const [confirmationText, setConfirmationText] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [isDeleting, setIsDeleting] = React.useState(false);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);
  const [doneMsg, setDoneMsg] = React.useState<string | null>(null);

  const isGoogleUser = React.useMemo(() => {
    if (!user) return false;
    return user.providerData.some((p) => p.providerId === 'google.com');
  }, [user]);

  const isPasswordUser = React.useMemo(() => {
    if (!user) return false;
    return user.providerData.some((p) => p.providerId === 'password');
  }, [user]);

  const effectiveEmail = user?.email || initialEmail || '';
  const confirmReady = confirmationText.trim().toUpperCase() === 'DELETE';

  const handleDeleteAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmReady || isDeleting) return;

    setErrorMsg(null);
    setDoneMsg(null);

    const auth = getFirebaseAuth();
    const currentUser = auth.currentUser;
    if (!currentUser) {
      setErrorMsg('Please sign in first to delete your account.');
      return;
    }

    if (isPasswordUser && !isGoogleUser && password.trim().length < 6) {
      setErrorMsg('Enter your current password to confirm account deletion.');
      return;
    }

    setIsDeleting(true);
    try {
      if (isPasswordUser && currentUser.email && password.trim().length > 0) {
        const credential = EmailAuthProvider.credential(
          currentUser.email,
          password
        );
        await reauthenticateWithCredential(currentUser, credential);
      } else if (isGoogleUser) {
        await reauthenticateWithPopup(currentUser, createGoogleAuthProvider());
      }

      const idToken = await currentUser.getIdToken(true);
      const response = await fetch('/api/auth/delete-account', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          idToken,
          confirmation: 'DELETE',
        }),
      });

      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        warning?: string;
      };

      if (!response.ok || !payload.ok) {
        throw new Error(
          payload.error || 'Could not remove your stored FlowPilot data. Please try again.'
        );
      }

      await deleteUser(currentUser);
      await signOutAll().catch(() => {});

      setDoneMsg(
        payload.warning
          ? `Your FlowPilot account has been deleted. Note: ${payload.warning}`
          : 'Your FlowPilot account, connected Google tokens, and stored workspace data have been permanently deleted.'
      );
      setConfirmationText('');
      setPassword('');

      window.setTimeout(() => {
        router.replace('/login?deleted=1');
      }, 1600);
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        setErrorMsg('That password did not match. Please try again.');
      } else if (code === 'auth/requires-recent-login') {
        setErrorMsg(
          'For security, please sign out, sign back in, and then try deleting your account again.'
        );
      } else if (code === 'auth/popup-closed-by-user') {
        setErrorMsg('Verification popup was closed before confirming deletion.');
      } else {
        setErrorMsg(
          formatUserFriendlyError(
            err,
            'Could not complete account deletion right now. Please try again or email easelife2025@gmail.com.'
          )
        );
      }
    } finally {
      setIsDeleting(false);
    }
  };

  if (doneMsg) {
    return (
      <div className="space-y-4">
        <AuthAlert tone="success" title="Account deleted" message={doneMsg} />
        <Link
          href="/login"
          className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-ink px-4 text-[14px] font-semibold text-white hover:opacity-90 transition-opacity"
        >
          Return to Sign In
        </Link>
      </div>
    );
  }

  if (!loading && !user) {
    return (
      <div className="rounded-2xl border border-border bg-surface p-6 space-y-4">
        <div className="space-y-1.5">
          <h2 className="text-[18px] font-semibold text-ink">
            Sign in to delete your account immediately
          </h2>
          <p className="text-[14px] leading-relaxed text-ink-secondary">
            To protect your data, verify ownership of your FlowPilot account by
            signing in first. You can also request manual deletion by emailing{' '}
            <a
              href="mailto:easelife2025@gmail.com?subject=FlowPilot%20Account%20Deletion%20Request"
              className="font-semibold text-accent underline underline-offset-4 hover:opacity-80"
            >
              easelife2025@gmail.com
            </a>
            .
          </p>
        </div>
        <div className="flex flex-col sm:flex-row gap-3">
          <Link
            href="/login"
            className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-accent px-5 text-[14px] font-semibold text-white hover:bg-accent-hover transition-colors"
          >
            <LogIn className="h-4 w-4" aria-hidden="true" />
            <span>Sign in to delete account</span>
          </Link>
          <a
            href="https://myaccount.google.com/permissions"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-border-strong bg-surface px-4 text-[14px] font-semibold text-ink hover:bg-surface-subtle transition-colors"
          >
            <span>Revoke Google access</span>
            <ExternalLink className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
          </a>
        </div>
      </div>
    );
  }

  return (
    <form
      onSubmit={(e) => void handleDeleteAccount(e)}
      className="rounded-2xl border border-danger/30 bg-surface p-6 space-y-5"
    >
      <div className="flex items-start gap-3">
        <AlertTriangle className="h-5 w-5 text-danger mt-0.5 shrink-0" aria-hidden="true" />
        <div className="space-y-1 min-w-0">
          <h2 className="text-[18px] font-semibold text-ink">
            Permanently delete your FlowPilot account
          </h2>
          <p className="text-[14px] text-ink-secondary leading-relaxed">
            {effectiveEmail ? (
              <>
                Signed in as{' '}
                <strong className="font-semibold text-ink">{effectiveEmail}</strong>.
                This action cannot be undone.
              </>
            ) : (
              'This action cannot be undone.'
            )}
          </p>
        </div>
      </div>

      {errorMsg && (
        <AuthAlert
          tone="error"
          title="Could not delete account"
          message={errorMsg}
        />
      )}

      {isPasswordUser && !isGoogleUser && (
        <div className="space-y-1.5">
          <label
            htmlFor="delete-account-password"
            className="block text-[13px] font-semibold text-ink"
          >
            Current password
          </label>
          <input
            id="delete-account-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter your password to verify ownership"
            className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3.5 text-[14px] text-ink placeholder:text-ink-muted focus:border-danger focus:outline-none focus:ring-2 focus:ring-danger/15"
            required
          />
        </div>
      )}

      <div className="space-y-1.5">
        <label
          htmlFor="delete-account-confirm"
          className="block text-[13px] font-semibold text-ink"
        >
          Type <span className="font-mono text-danger">DELETE</span> to confirm
        </label>
        <input
          id="delete-account-confirm"
          type="text"
          value={confirmationText}
          onChange={(e) => setConfirmationText(e.target.value)}
          placeholder="DELETE"
          className="w-full min-h-[44px] rounded-lg border border-border-strong bg-canvas px-3.5 text-[14px] text-ink placeholder:text-ink-muted focus:border-danger focus:outline-none focus:ring-2 focus:ring-danger/15"
          required
        />
      </div>

      <button
        type="submit"
        disabled={
          loading ||
          isDeleting ||
          !confirmReady ||
          (isPasswordUser && !isGoogleUser && password.trim().length < 6)
        }
        className="inline-flex min-h-[44px] w-full sm:w-auto items-center justify-center gap-2 rounded-lg bg-danger px-5 text-[14px] font-semibold text-white hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity cursor-pointer touch-manipulation"
      >
        {isDeleting ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>Deleting account…</span>
          </>
        ) : (
          <>
            <Trash2 className="h-4 w-4" aria-hidden="true" />
            <span>
              {isGoogleUser && !isPasswordUser
                ? 'Verify with Google & Delete Account'
                : 'Delete My Account Permanently'}
            </span>
          </>
        )}
      </button>
    </form>
  );
}
