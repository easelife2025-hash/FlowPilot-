import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import firebaseConfig from '@/firebase-applet-config.json';

function getFirebaseAdminApp(): App {
  if (getApps().length > 0) {
    return getApp();
  }
  return initializeApp({
    projectId: firebaseConfig.projectId,
  });
}

export interface VerifiedFirebaseToken {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  signInProvider: string;
}

export async function verifyFirebaseIdToken(
  idToken: string
): Promise<VerifiedFirebaseToken> {
  const auth = getAuth(getFirebaseAdminApp());
  const decoded: DecodedIdToken = await auth.verifyIdToken(idToken);

  return {
    uid: decoded.uid,
    email: typeof decoded.email === 'string' ? decoded.email : '',
    emailVerified: Boolean(decoded.email_verified),
    displayName:
      typeof decoded.name === 'string' && decoded.name.trim()
        ? decoded.name.trim()
        : typeof decoded.email === 'string'
        ? decoded.email.split('@')[0]
        : 'FlowPilot User',
    signInProvider: decoded.firebase?.sign_in_provider ?? 'password',
  };
}
