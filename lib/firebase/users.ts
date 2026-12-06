'use client';

import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  setDoc,
  updateDoc,
  where,
  serverTimestamp,
  type Timestamp,
} from 'firebase/firestore';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';
import {
  getFirebaseDb,
  handleFirestoreError,
  isFirestoreOfflineError,
  OperationType,
} from './client';

export interface UserProfileRecord {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  authProvider: 'password' | 'google.com';
  emailVerified: boolean;
  onboardingCompleted: boolean;
  onboardingStep?: number;
  primaryGoal?: string;
  onboardingPurposeDetail?: string;
  skippedIntegrations?: GoogleServiceId[];
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface UserIntegrationRecord {
  uid: string;
  serviceId: GoogleServiceId;
  status: 'connected' | 'skipped';
  accountEmail?: string;
  scopes: string[];
  connectedAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface EnsureProfileResult {
  profile: UserProfileRecord | null;
  isNewProfile: boolean;
  permissionError: boolean;
}

function resolveAuthProvider(user: User): 'password' | 'google.com' {
  const hasGoogle = user.providerData.some(
    (item) => item.providerId === 'google.com'
  );
  return hasGoogle ? 'google.com' : 'password';
}

function resolveDisplayName(user: User, fallbackName?: string): string {
  const candidate =
    fallbackName?.trim() ||
    user.displayName?.trim() ||
    user.email?.split('@')[0] ||
    'FlowPilot User';
  return candidate.slice(0, 120);
}

function isPermissionDeniedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('Missing or insufficient permissions') ||
    message.includes('permission-denied')
  );
}

export async function getUserProfile(
  uid: string
): Promise<{ profile: UserProfileRecord | null; permissionError: boolean }> {
  const db = getFirebaseDb();
  const path = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (!snap.exists()) {
      return { profile: null, permissionError: false };
    }
    return {
      profile: snap.data() as UserProfileRecord,
      permissionError: false,
    };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      console.warn(
        `Firestore read denied on ${path}. Verify firestore.rules are deployed to flowpilot-7f0de.`
      );
      return { profile: null, permissionError: true };
    }
    if (isFirestoreOfflineError(error)) {
      console.warn(`Firestore unavailable while reading ${path}.`);
      return { profile: null, permissionError: false };
    }
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function ensureUserProfile(
  user: User,
  options?: {
    displayName?: string;
    isNewSignUp?: boolean;
  }
): Promise<EnsureProfileResult> {
  const db = getFirebaseDb();
  const path = `users/${user.uid}`;
  const docRef = doc(db, 'users', user.uid);

  try {
    const existingSnap = await getDoc(docRef);

    if (!existingSnap.exists()) {
      const email = (user.email ?? '').slice(0, 320);
      const displayName = resolveDisplayName(user, options?.displayName);
      const authProvider = resolveAuthProvider(user);

      const newDoc: Record<string, unknown> = {
        uid: user.uid,
        email,
        displayName,
        authProvider,
        emailVerified: user.emailVerified,
        onboardingCompleted: false,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      if (user.photoURL) {
        newDoc.photoURL = user.photoURL.slice(0, 512);
      }

      await setDoc(docRef, newDoc);

      const profile: UserProfileRecord = {
        uid: user.uid,
        email,
        displayName,
        photoURL: user.photoURL ?? undefined,
        authProvider,
        emailVerified: user.emailVerified,
        onboardingCompleted: false,
      };

      return { profile, isNewProfile: true, permissionError: false };
    }

    const existingData = existingSnap.data() as UserProfileRecord;

    const updates: Record<string, unknown> = {};
    if (existingData.emailVerified !== user.emailVerified) {
      updates.emailVerified = user.emailVerified;
    }
    if (options?.displayName && options.displayName.trim() !== existingData.displayName) {
      updates.displayName = options.displayName.trim().slice(0, 120);
    }

    if (Object.keys(updates).length > 0) {
      updates.updatedAt = serverTimestamp();
      await updateDoc(docRef, updates);
    }

    return {
      profile: {
        ...existingData,
        emailVerified: user.emailVerified,
      },
      isNewProfile: false,
      permissionError: false,
    };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      console.warn(
        `Firestore write/read denied on ${path}. Verify firestore.rules are deployed to flowpilot-7f0de.`
      );
      return {
        profile: null,
        isNewProfile: Boolean(options?.isNewSignUp),
        permissionError: true,
      };
    }
    if (isFirestoreOfflineError(error)) {
      console.warn(`Firestore unavailable while syncing ${path}.`);
      return {
        profile: null,
        isNewProfile: Boolean(options?.isNewSignUp),
        permissionError: false,
      };
    }
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveOnboardingProgress(
  uid: string,
  progress: {
    onboardingStep?: number;
    primaryGoal?: string;
    onboardingPurposeDetail?: string;
    skippedIntegrations?: GoogleServiceId[];
  }
): Promise<{ ok: boolean; permissionError: boolean }> {
  const db = getFirebaseDb();
  const path = `users/${uid}`;
  const docRef = doc(db, 'users', uid);

  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };

  if (
    typeof progress.onboardingStep === 'number' &&
    progress.onboardingStep >= 1 &&
    progress.onboardingStep <= 5
  ) {
    payload.onboardingStep = progress.onboardingStep;
  }
  if (typeof progress.primaryGoal === 'string' && progress.primaryGoal.trim()) {
    payload.primaryGoal = progress.primaryGoal.trim().slice(0, 200);
  }
  if (typeof progress.onboardingPurposeDetail === 'string') {
    const cleanDetail = progress.onboardingPurposeDetail.trim().slice(0, 120);
    if (cleanDetail) {
      payload.onboardingPurposeDetail = cleanDetail;
    }
  }
  if (Array.isArray(progress.skippedIntegrations)) {
    payload.skippedIntegrations = progress.skippedIntegrations.slice(0, 4);
  }

  try {
    await updateDoc(docRef, payload);
    return { ok: true, permissionError: false };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      // Fallback: try updating only primaryGoal if live rules haven't added the new onboarding fields yet
      if (typeof payload.primaryGoal === 'string') {
        try {
          await updateDoc(docRef, {
            primaryGoal: payload.primaryGoal,
            updatedAt: serverTimestamp(),
          });
          return { ok: true, permissionError: true };
        } catch {
          return { ok: false, permissionError: true };
        }
      }
      return { ok: false, permissionError: true };
    }
    if (isFirestoreOfflineError(error)) {
      console.warn(`Firestore unavailable while saving progress on ${path}.`);
      return { ok: false, permissionError: false };
    }
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function completeUserOnboarding(
  uid: string,
  primaryGoal: string,
  options?: {
    onboardingPurposeDetail?: string;
    skippedIntegrations?: GoogleServiceId[];
  }
): Promise<{ ok: boolean; permissionError: boolean }> {
  const db = getFirebaseDb();
  const path = `users/${uid}`;
  const docRef = doc(db, 'users', uid);
  const cleanGoal = primaryGoal.trim().slice(0, 200);

  const fullPayload: Record<string, unknown> = {
    onboardingCompleted: true,
    onboardingStep: 5,
    primaryGoal: cleanGoal,
    updatedAt: serverTimestamp(),
  };

  if (options?.onboardingPurposeDetail?.trim()) {
    fullPayload.onboardingPurposeDetail = options.onboardingPurposeDetail
      .trim()
      .slice(0, 120);
  }
  if (Array.isArray(options?.skippedIntegrations)) {
    fullPayload.skippedIntegrations = options.skippedIntegrations.slice(0, 4);
  }

  try {
    await updateDoc(docRef, fullPayload);
    return { ok: true, permissionError: false };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      // Fallback to base schema fields if live rules haven't been republished yet
      try {
        await updateDoc(docRef, {
          onboardingCompleted: true,
          primaryGoal: cleanGoal,
          updatedAt: serverTimestamp(),
        });
        return { ok: true, permissionError: true };
      } catch {
        console.warn(
          `Firestore update denied on ${path}. Verify firestore.rules are deployed to flowpilot-7f0de.`
        );
        return { ok: false, permissionError: true };
      }
    }
    if (isFirestoreOfflineError(error)) {
      console.warn(`Firestore unavailable while updating ${path}.`);
      return { ok: false, permissionError: false };
    }
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function getUserIntegrations(
  uid: string
): Promise<{
  integrations: Partial<Record<GoogleServiceId, UserIntegrationRecord>>;
  permissionError: boolean;
}> {
  const db = getFirebaseDb();
  const path = `users/${uid}/integrations`;
  try {
    const snap = await getDocs(
      query(collection(db, 'users', uid, 'integrations'), where('uid', '==', uid))
    );
    const map: Partial<Record<GoogleServiceId, UserIntegrationRecord>> = {};
    snap.forEach((docSnap) => {
      const data = docSnap.data() as UserIntegrationRecord;
      if (data?.serviceId) {
        map[data.serviceId] = data;
      }
    });
    return { integrations: map, permissionError: false };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      return { integrations: {}, permissionError: true };
    }
    if (isFirestoreOfflineError(error)) {
      return { integrations: {}, permissionError: false };
    }
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveUserIntegrationConnection(
  uid: string,
  serviceId: GoogleServiceId,
  accountEmail: string,
  scopes: string[]
): Promise<{ ok: boolean; permissionError: boolean }> {
  const db = getFirebaseDb();
  const path = `users/${uid}/integrations/${serviceId}`;
  const cleanEmail = accountEmail.trim().slice(0, 320);

  try {
    await setDoc(doc(db, 'users', uid, 'integrations', serviceId), {
      uid,
      serviceId,
      status: 'connected',
      accountEmail: cleanEmail,
      scopes: scopes.slice(0, 10),
      connectedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return { ok: true, permissionError: false };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      console.warn(
        `Firestore integration write denied on ${path}. Publish updated firestore.rules to flowpilot-7f0de.`
      );
      return { ok: false, permissionError: true };
    }
    if (isFirestoreOfflineError(error)) {
      return { ok: false, permissionError: false };
    }
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function removeUserIntegrationConnection(
  uid: string,
  serviceId: GoogleServiceId
): Promise<{ ok: boolean; permissionError: boolean }> {
  const db = getFirebaseDb();
  const path = `users/${uid}/integrations/${serviceId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'integrations', serviceId));
    return { ok: true, permissionError: false };
  } catch (error) {
    if (isPermissionDeniedError(error)) {
      return { ok: false, permissionError: true };
    }
    if (isFirestoreOfflineError(error)) {
      return { ok: false, permissionError: false };
    }
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function syncEmailVerifiedInProfile(
  uid: string,
  emailVerified: boolean
): Promise<void> {
  const db = getFirebaseDb();
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      emailVerified,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    if (isPermissionDeniedError(error) || isFirestoreOfflineError(error)) {
      return;
    }
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}
