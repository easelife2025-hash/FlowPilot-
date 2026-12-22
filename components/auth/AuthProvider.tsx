'use client';

import * as React from 'react';
import {
  onAuthStateChanged,
  signOut as firebaseSignOut,
  type User,
} from 'firebase/auth';
import {
  getFirebaseAuth,
  testFirestoreConnection,
} from '@/lib/firebase/client';
import {
  ensureUserProfile,
  getUserIntegrations,
  getUserProfile,
  syncEmailVerifiedInProfile,
  type UserIntegrationRecord,
  type UserProfileRecord,
} from '@/lib/firebase/users';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';

export interface SyncServerSessionOptions {
  displayName?: string;
  onboardingCompleted?: boolean;
  onboardingStep?: number;
  primaryGoal?: string;
  onboardingPurposeDetail?: string;
  connectedServices?: Partial<Record<GoogleServiceId, string>>;
  skippedIntegrations?: GoogleServiceId[];
}

export interface AuthContextValue {
  user: User | null;
  profile: UserProfileRecord | null;
  integrations: Partial<Record<GoogleServiceId, UserIntegrationRecord>>;
  loading: boolean;
  firestorePermissionWarning: boolean;
  syncServerSession: (
    targetUser: User,
    options?: SyncServerSessionOptions
  ) => Promise<void>;
  refreshAuthAndProfile: () => Promise<User | null>;
  setProfileState: React.Dispatch<React.SetStateAction<UserProfileRecord | null>>;
  setIntegrationsState: React.Dispatch<
    React.SetStateAction<Partial<Record<GoogleServiceId, UserIntegrationRecord>>>
  >;
  signOutAll: () => Promise<void>;
}

const AuthContext = React.createContext<AuthContextValue | undefined>(
  undefined
);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = React.useState<User | null>(null);
  const [profile, setProfile] = React.useState<UserProfileRecord | null>(null);
  const [integrations, setIntegrations] = React.useState<
    Partial<Record<GoogleServiceId, UserIntegrationRecord>>
  >({});
  const [loading, setLoading] = React.useState(true);
  const [firestorePermissionWarning, setFirestorePermissionWarning] =
    React.useState(false);
  const profileRef = React.useRef<UserProfileRecord | null>(null);

  React.useEffect(() => {
    profileRef.current = profile;
  }, [profile]);

  const syncServerSession = React.useCallback(
    async (targetUser: User, options?: SyncServerSessionOptions) => {
      const idToken = await targetUser.getIdToken(true);
      const response = await fetch('/api/auth/session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          idToken,
          displayName: options?.displayName ?? targetUser.displayName ?? undefined,
          onboardingCompleted: options?.onboardingCompleted,
          onboardingStep: options?.onboardingStep,
          primaryGoal: options?.primaryGoal,
          onboardingPurposeDetail: options?.onboardingPurposeDetail,
          connectedServices: options?.connectedServices,
          skippedIntegrations: options?.skippedIntegrations,
        }),
      });

      if (!response.ok) {
        const data = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(
          data.error || 'Failed to establish verified server session.'
        );
      }
    },
    []
  );

  const authLoadSeqRef = React.useRef(0);
  const currentUidRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    void testFirestoreConnection();

    const auth = getFirebaseAuth();
    let active = true;

    const loadSignedInProfile = async (targetUser: User, seq: number) => {
      try {
        const [profileRes, integrationsRes] = await Promise.all([
          getUserProfile(targetUser.uid),
          getUserIntegrations(targetUser.uid),
        ]);
        if (
          !active ||
          seq !== authLoadSeqRef.current ||
          currentUidRef.current !== targetUser.uid
        ) {
          return;
        }
        setProfile(profileRes.profile);
        setIntegrations(integrationsRes.integrations);
        setFirestorePermissionWarning(profileRes.permissionError);
      } catch (err) {
        if (
          !active ||
          seq !== authLoadSeqRef.current ||
          currentUidRef.current !== targetUser.uid
        ) {
          return;
        }
        console.warn('Could not load signed-in user profile.', err);
        setProfile(null);
        setIntegrations({});
      } finally {
        if (active && seq === authLoadSeqRef.current) {
          setLoading(false);
        }
      }
    };

    const unsubscribe = onAuthStateChanged(auth, async (nextUser) => {
      if (!active) return;
      const seq = ++authLoadSeqRef.current;
      currentUidRef.current = nextUser?.uid ?? null;
      setUser(nextUser);

      if (!nextUser) {
        setProfile(null);
        setIntegrations({});
        setFirestorePermissionWarning(false);
        setLoading(false);
        return;
      }

      await loadSignedInProfile(nextUser, seq);
    });

    const handleOnline = () => {
      void testFirestoreConnection();
      const currentUser = auth.currentUser;
      if (currentUser && !profileRef.current) {
        const seq = ++authLoadSeqRef.current;
        currentUidRef.current = currentUser.uid;
        void loadSignedInProfile(currentUser, seq);
      }
    };

    window.addEventListener('online', handleOnline);

    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  const refreshAuthAndProfile = React.useCallback(async () => {
    const auth = getFirebaseAuth();
    const current = auth.currentUser;
    if (!current) return null;

    await current.reload();
    const reloaded = auth.currentUser;
    if (!reloaded) return null;

    const seq = ++authLoadSeqRef.current;
    currentUidRef.current = reloaded.uid;
    setUser(reloaded);

    const idToken = await reloaded.getIdToken(true);

    if (reloaded.emailVerified) {
      try {
        await syncEmailVerifiedInProfile(reloaded.uid, true);
      } catch (err) {
        console.warn('Could not sync emailVerified flag to profile.', err);
      }
    }

    const [{ profile: freshProfile, permissionError }, integrationsRes] =
      await Promise.all([
        ensureUserProfile(reloaded),
        getUserIntegrations(reloaded.uid),
      ]);
    if (
      seq === authLoadSeqRef.current &&
      currentUidRef.current === reloaded.uid
    ) {
      setProfile(freshProfile);
      setIntegrations(integrationsRes.integrations);
      setFirestorePermissionWarning(permissionError);
    }

    const patchRes = await fetch('/api/auth/session', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'FlowPilot',
      },
      body: JSON.stringify({
        idToken,
        onboardingCompleted: freshProfile?.onboardingCompleted,
      }),
    });
    if (!patchRes.ok) {
      const data = (await patchRes.json().catch(() => ({}))) as {
        error?: string;
      };
      console.warn(
        'Session cookie refresh failed:',
        data.error || patchRes.statusText
      );
    }

    return reloaded;
  }, []);

  const signOutAll = React.useCallback(async () => {
    const auth = getFirebaseAuth();
    await Promise.allSettled([
      firebaseSignOut(auth),
      fetch('/api/auth/session', {
        method: 'DELETE',
        headers: {
          'X-Requested-With': 'FlowPilot',
        },
      }),
    ]);
    setUser(null);
    setProfile(null);
    setIntegrations({});
  }, []);

  const value = React.useMemo<AuthContextValue>(
    () => ({
      user,
      profile,
      integrations,
      loading,
      firestorePermissionWarning,
      syncServerSession,
      refreshAuthAndProfile,
      setProfileState: setProfile,
      setIntegrationsState: setIntegrations,
      signOutAll,
    }),
    [
      user,
      profile,
      integrations,
      loading,
      firestorePermissionWarning,
      syncServerSession,
      refreshAuthAndProfile,
      signOutAll,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = React.useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside an AuthProvider');
  }
  return ctx;
}
