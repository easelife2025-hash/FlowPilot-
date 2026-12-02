import crypto from 'node:crypto';
import firebaseConfig from '@/firebase-applet-config.json';

const FIREBASE_PUBLIC_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const CLOCK_SKEW_SECONDS = 300;

interface CachedCertsState {
  certs: Record<string, string>;
  expiresAtMs: number;
}

declare global {
  var __flowpilotFirebaseCertsCache: CachedCertsState | undefined;
  var __flowpilotFirebaseCertsInflight:
    | Promise<Record<string, string>>
    | undefined;
}

function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 300;
  const match = cacheControl.match(/max-age=(\d+)/i);
  if (!match) return 300;
  const seconds = Number.parseInt(match[1], 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 300;
}

async function fetchGooglePublicCerts(
  forceRefresh = false
): Promise<Record<string, string>> {
  const cached = globalThis.__flowpilotFirebaseCertsCache;
  if (!forceRefresh && cached && cached.expiresAtMs > Date.now()) {
    return cached.certs;
  }

  if (!forceRefresh && globalThis.__flowpilotFirebaseCertsInflight) {
    return globalThis.__flowpilotFirebaseCertsInflight;
  }

  const promise = (async () => {
    const res = await fetch(FIREBASE_PUBLIC_CERTS_URL, {
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(
        `Failed to load Google Firebase signing certificates (HTTP ${res.status}).`
      );
    }

    const certs = (await res.json()) as Record<string, string>;
    if (!certs || typeof certs !== 'object' || Object.keys(certs).length === 0) {
      throw new Error('Google Firebase signing certificate response was empty.');
    }

    const maxAgeSec = parseMaxAgeSeconds(res.headers.get('cache-control'));
    globalThis.__flowpilotFirebaseCertsCache = {
      certs,
      expiresAtMs: Date.now() + maxAgeSec * 1000,
    };
    return certs;
  })();

  globalThis.__flowpilotFirebaseCertsInflight = promise;
  try {
    return await promise;
  } finally {
    if (globalThis.__flowpilotFirebaseCertsInflight === promise) {
      globalThis.__flowpilotFirebaseCertsInflight = undefined;
    }
  }
}

interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
}

interface FirebaseJwtPayload {
  aud?: unknown;
  iss?: unknown;
  sub?: unknown;
  exp?: unknown;
  iat?: unknown;
  auth_time?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
  firebase?: {
    sign_in_provider?: unknown;
  };
}

function decodeBase64UrlJson<T>(segment: string): T {
  const decoded = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(decoded) as T;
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
  const parts = idToken.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error('Malformed Firebase ID token.');
  }

  const [headerSegment, payloadSegment, signatureSegment] = parts;
  const header = decodeBase64UrlJson<JwtHeader>(headerSegment);
  const payload = decodeBase64UrlJson<FirebaseJwtPayload>(payloadSegment);

  if (header.alg !== 'RS256') {
    throw new Error('Unsupported Firebase ID token signing algorithm.');
  }
  if (typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Missing key ID in Firebase ID token header.');
  }

  let certs = await fetchGooglePublicCerts(false);
  let publicCertPem = certs[header.kid];
  if (!publicCertPem) {
    certs = await fetchGooglePublicCerts(true);
    publicCertPem = certs[header.kid];
  }
  if (!publicCertPem || typeof publicCertPem !== 'string') {
    throw new Error('Unknown Firebase ID token signing key ID.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerSegment}.${payloadSegment}`);
  verifier.end();

  const signatureBuffer = Buffer.from(signatureSegment, 'base64url');
  const signatureValid = verifier.verify(publicCertPem, signatureBuffer);
  if (!signatureValid) {
    throw new Error('Invalid Firebase ID token signature.');
  }

  const projectId = firebaseConfig.projectId;
  const nowSec = Math.floor(Date.now() / 1000);

  if (payload.aud !== projectId) {
    throw new Error('Firebase ID token audience mismatch.');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Firebase ID token issuer mismatch.');
  }
  if (
    typeof payload.sub !== 'string' ||
    payload.sub.length === 0 ||
    payload.sub.length > 128
  ) {
    throw new Error('Firebase ID token subject (uid) is invalid.');
  }
  if (
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec
  ) {
    throw new Error('Firebase ID token has expired.');
  }
  if (
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    payload.iat > nowSec + CLOCK_SKEW_SECONDS
  ) {
    throw new Error('Firebase ID token issued-at timestamp is invalid.');
  }
  if (
    payload.auth_time !== undefined &&
    (typeof payload.auth_time !== 'number' ||
      !Number.isFinite(payload.auth_time) ||
      payload.auth_time > nowSec + CLOCK_SKEW_SECONDS)
  ) {
    throw new Error('Firebase ID token auth_time timestamp is invalid.');
  }

  const email = typeof payload.email === 'string' ? payload.email : '';
  const displayName =
    typeof payload.name === 'string' && payload.name.trim()
      ? payload.name.trim()
      : email
      ? email.split('@')[0]
      : 'FlowPilot User';
  const signInProvider =
    typeof payload.firebase?.sign_in_provider === 'string'
      ? payload.firebase.sign_in_provider
      : 'password';

  return {
    uid: payload.sub,
    email,
    emailVerified: Boolean(payload.email_verified),
    displayName,
    signInProvider,
  };
}

