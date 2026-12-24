import { NextRequest } from 'next/server';
import { z } from 'zod';
import { GOOGLE_INTEGRATIONS } from '@/lib/integrations/google/catalog';
import {
  getAdminFirestore,
  isAdminFirestoreCredentialError,
  isAdminFirestorePermissionError,
  verifyFirebaseIdToken,
  withFirestoreTimeout,
} from '@/lib/server/firebase-admin';
import { revokeAndDisconnectService } from '@/lib/server/google-oauth';
import { safeLogWarn } from '@/lib/server/redact';
import { jsonSecure, requireApiSession } from '@/lib/server/request-security';
import { buildSessionCookieHeader } from '@/lib/server/session';

export const runtime = 'nodejs';

const DeleteAccountBodySchema = z
  .object({
    idToken: z.string().min(20).max(8192),
    confirmation: z.literal('DELETE'),
  })
  .strict();

export async function POST(req: NextRequest) {
  const auth = requireApiSession(req, { rateLimitPolicy: 'auth_session' });
  if (!auth.ok) return auth.response;
  const session = auth.session;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonSecure(
      { error: 'Invalid JSON request body.' },
      { status: 400, extraHeaders: auth.rateLimitHeaders }
    );
  }

  const parsed = DeleteAccountBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonSecure(
      { error: 'Type DELETE and provide a fresh sign-in token to delete your account.' },
      { status: 400, extraHeaders: auth.rateLimitHeaders }
    );
  }

  let verifiedUid: string;
  try {
    const verified = await verifyFirebaseIdToken(parsed.data.idToken);
    verifiedUid = verified.uid;
  } catch (err) {
    safeLogWarn('delete_account', 'ID token verification failed', err);
    return jsonSecure(
      { error: 'Your sign-in verification expired. Please re-authenticate and try again.' },
      { status: 401, extraHeaders: auth.rateLimitHeaders }
    );
  }

  if (verifiedUid !== session.uid) {
    return jsonSecure(
      { error: 'Account verification mismatch. Please sign out and sign back in.' },
      { status: 403, extraHeaders: auth.rateLimitHeaders }
    );
  }

  const revokedServices: string[] = [];
  for (const integration of GOOGLE_INTEGRATIONS) {
    try {
      await revokeAndDisconnectService(session.uid, integration.id);
      revokedServices.push(integration.id);
    } catch (err) {
      safeLogWarn(
        'delete_account',
        `Could not fully revoke ${integration.id} during account deletion`,
        err
      );
    }
  }

  let deletedFirestoreData = false;
  let firestoreWarning: string | undefined;

  try {
    const db = getAdminFirestore();
    const userDocRef = db.collection('users').doc(session.uid);
    await withFirestoreTimeout(
      db.recursiveDelete(userDocRef),
      20_000,
      'delete_account_recursive'
    );
    deletedFirestoreData = true;
  } catch (err) {
    safeLogWarn('delete_account', 'Firestore recursive deletion failed', err);
    if (isAdminFirestorePermissionError(err) || isAdminFirestoreCredentialError(err)) {
      firestoreWarning =
        'Server database cleanup could not complete automatically. Email easelife2025@gmail.com if you need manual data removal confirmation.';
    } else {
      firestoreWarning =
        'Some stored workspace records could not be erased right now. Please try again or email easelife2025@gmail.com.';
    }
  }

  const response = jsonSecure(
    {
      ok: true,
      revokedServices,
      deletedFirestoreData,
      ...(firestoreWarning ? { warning: firestoreWarning } : {}),
    },
    { status: 200, extraHeaders: auth.rateLimitHeaders }
  );

  response.headers.set('Set-Cookie', buildSessionCookieHeader(req, '', 0));
  return response;
}
