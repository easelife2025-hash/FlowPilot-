'use client';

import { initializeApp, getApps, getApp, type FirebaseApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, type Auth } from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  setLogLevel,
  doc,
  getDocFromServer,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '@/firebase-applet-config.json';
import {
  isClientOfflineConfigError,
  isFirestoreOfflineError,
  isFirestoreQuotaError,
  runFirestoreConnectionProbe,
  type FirestoreConnectionProbeOptions,
} from '@/lib/firebase/connection-probe';

export {
  isClientOfflineConfigError,
  isFirestoreOfflineError,
  isFirestoreQuotaError,
  runFirestoreConnectionProbe,
  type FirestoreConnectionProbeOptions,
};

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let cachedDb: Firestore | null = null;
let sdkLogLevelConfigured = false;

export function getFirebaseApp(): FirebaseApp {
  if (cachedApp) return cachedApp;
  cachedApp = getApps().length ? getApp() : initializeApp(firebaseConfig);
  return cachedApp;
}

export function getFirebaseAuth(): Auth {
  if (cachedAuth) return cachedAuth;
  cachedAuth = getAuth(getFirebaseApp());
  return cachedAuth;
}

export function getFirebaseDb(): Firestore {
  if (cachedDb) return cachedDb;
  if (typeof window !== 'undefined' && !sdkLogLevelConfigured) {
    // Silence internal OnlineStateTracker transient console.error noise;
    // application-level errors still surface through handleFirestoreError and testFirestoreConnection.
    setLogLevel('silent');
    sdkLogLevelConfigured = true;
  }

  const app = getFirebaseApp();
  const targetDatabaseId = firebaseConfig.firestoreDatabaseId || '(default)';

  try {
    cachedDb = initializeFirestore(
      app,
      typeof window !== 'undefined'
        ? { experimentalAutoDetectLongPolling: true }
        : {},
      targetDatabaseId
    );
  } catch {
    cachedDb = getFirestore(app, targetDatabaseId);
  }
  return cachedDb;
}

export function createGoogleAuthProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  return provider;
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const auth = getFirebaseAuth();
  const rawEmail = auth.currentUser?.email;
  const maskedEmail = rawEmail
    ? rawEmail.replace(/^(.)(.*)(@.*)$/, (_m, first, middle, domain) => `${first}${'*'.repeat(Math.min(4, middle.length))}${domain}`)
    : undefined;
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: maskedEmail,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email
            ? provider.email.replace(/^(.)(.*)(@.*)$/, (_m, first, middle, domain) => `${first}${'*'.repeat(Math.min(4, middle.length))}${domain}`)
            : undefined,
        })) || [],
    },
    operationType,
    path,
  };
  console.error(
    `Firestore Error [${operationType}] at ${path ?? 'unknown'}: ${
      error instanceof Error ? error.message : String(error)
    }`
  );
  throw new Error(JSON.stringify(errInfo));
}

let connectionCheckPromise: Promise<boolean> | null = null;
let onlineRetryListenerAttached = false;

function scheduleOnlineConnectionRetry(): void {
  if (typeof window === 'undefined' || onlineRetryListenerAttached) return;
  onlineRetryListenerAttached = true;
  window.addEventListener(
    'online',
    () => {
      onlineRetryListenerAttached = false;
      connectionCheckPromise = null;
      void testFirestoreConnection();
    },
    { once: true }
  );
}

export async function testFirestoreConnection(): Promise<boolean> {
  if (typeof window === 'undefined') return true;
  if (connectionCheckPromise) return connectionCheckPromise;

  const checkPromise = runFirestoreConnectionProbe({
    probe: async () => {
      const db = getFirebaseDb();
      await getDocFromServer(doc(db, 'test', 'connection'));
    },
    isOnline: () =>
      typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    onOfflineConfigError: () => {
      console.error(
        'Please check your Firebase configuration: Firestore client is offline.'
      );
    },
    onTransientUnavailable: () => {
      console.warn(
        'Firestore backend temporarily unreachable; operating with offline fallback until connection recovers.'
      );
    },
    onScheduleOnlineRetry: scheduleOnlineConnectionRetry,
  }).then((ok) => {
    if (!ok) {
      connectionCheckPromise = null;
    }
    return ok;
  });

  connectionCheckPromise = checkPromise;
  return checkPromise;
}
