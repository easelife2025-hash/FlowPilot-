import { NextRequest, NextResponse } from 'next/server';
import { GOOGLE_INTEGRATION_BY_ID } from '@/lib/integrations/google/catalog';
import {
  consumeOAuthTransaction,
  exchangeCodeAndStoreConnection,
  isOAuthStateAlreadyConsumed,
  markOAuthStateConsumed,
  OAUTH_TX_COOKIE_NAME,
  type OAuthTransactionPayload,
  recordFailedConnectionAttempt,
} from '@/lib/server/google-oauth';
import { sanitizeErrorMessage } from '@/lib/server/redact';
import {
  applySecurityHeaders,
  enforceRateLimit,
} from '@/lib/server/request-security';
import { recordSecurityAuditLog } from '@/lib/server/security-audit';
import {
  buildScopedCookieHeader,
  buildSessionCookieHeader,
  createSessionToken,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  verifySessionToken,
  verifySignedEphemeralToken,
} from '@/lib/server/session';

export const runtime = 'nodejs';

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderOAuthCallbackHtml(payload: {
  type: 'FLOWPILOT_GOOGLE_OAUTH_RESULT';
  ok: boolean;
  serviceId?: string;
  accountEmail?: string;
  error?: string;
}): string {
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const titleText = payload.ok
    ? 'Google account connected'
    : 'Google connection did not complete';
  const bodyText = payload.ok
    ? `Authorized ${payload.accountEmail || 'your Google account'}. You can close this window and return to FlowPilot.`
    : payload.error || 'Authorization was cancelled or failed.';

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>FlowPilot — ${escapeHtml(titleText)}</title>
    <style>
      body {
        margin: 0;
        min-height: 100dvh;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 24px;
        background: #FAF9F6;
        color: #1C1B19;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      .card {
        width: 100%;
        max-width: 400px;
        background: #FFFFFF;
        border: 1px solid #E6E3DC;
        border-radius: 16px;
        padding: 24px;
        box-sizing: border-box;
      }
      h1 {
        margin: 0 0 8px;
        font-size: 18px;
        line-height: 1.3;
      }
      p {
        margin: 0 0 20px;
        font-size: 14px;
        line-height: 1.5;
        color: #4A4843;
      }
      a.btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-height: 44px;
        padding: 0 20px;
        border-radius: 9999px;
        background: #141413;
        color: #FFFFFF;
        text-decoration: none;
        font-size: 14px;
        font-weight: 600;
      }
    </style>
  </head>
  <body>
    <main class="card">
      <h1>${escapeHtml(titleText)}</h1>
      <p>${escapeHtml(bodyText)}</p>
      <a class="btn" href="/connections">Return to FlowPilot</a>
    </main>
    <script>
      (function () {
        var result = ${safeJson};
        try {
          if (window.opener && !window.opener.closed) {
            window.opener.postMessage(result, window.location.origin);
            window.close();
          }
        } catch (err) {
          // Fallback UI link remains visible if popup cannot auto-close
        }
      })();
    </script>
  </body>
</html>`;
}

export async function GET(req: NextRequest) {
  const rate = enforceRateLimit(req, 'oauth_mutate');
  if (!rate.allowed) return rate.response;

  const searchParams = req.nextUrl.searchParams;
  const state = searchParams.get('state');
  const code = searchParams.get('code');
  const oauthError = searchParams.get('error');
  const oauthErrorDescription = searchParams.get('error_description');

  const clearTxCookie = buildScopedCookieHeader(
    req,
    OAUTH_TX_COOKIE_NAME,
    '',
    0,
    '/api/integrations/google'
  );

  const alreadyConsumed = isOAuthStateAlreadyConsumed(state);

  // Look up and atomically consume the one-time server PKCE transaction,
  // with a signed cookie fallback only if this state has not been consumed yet.
  const storeTx = alreadyConsumed ? null : consumeOAuthTransaction(state);
  const cookieTx = alreadyConsumed
    ? null
    : verifySignedEphemeralToken<OAuthTransactionPayload>(
        req.cookies.get(OAUTH_TX_COOKIE_NAME)?.value
      );
  const tx =
    storeTx || (cookieTx && state && cookieTx.state === state ? cookieTx : null);

  if (tx && state && !storeTx) {
    markOAuthStateConsumed(state, tx.exp);
  }

  if (!tx || !state || tx.state !== state) {
    const html = renderOAuthCallbackHtml({
      type: 'FLOWPILOT_GOOGLE_OAUTH_RESULT',
      ok: false,
      error:
        'This Google authorization session expired or could not be verified. Please try connecting again from FlowPilot.',
    });
    const res = new NextResponse(html, {
      status: 400,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    res.headers.set('Set-Cookie', clearTxCookie);
    return applySecurityHeaders(res, rate.headers);
  }

  // Defense-in-depth: if session cookie is visible on callback, verify UID matches
  const cookieSession = verifySessionToken(
    req.cookies.get(SESSION_COOKIE_NAME)?.value
  );
  if (cookieSession && cookieSession.uid !== tx.uid) {
    void recordSecurityAuditLog({
      uid: tx.uid,
      category: 'access_control',
      action: 'oauth_uid_mismatch_blocked',
      outcome: 'blocked',
      serviceId: tx.serviceId,
      resourceType: 'google_integration',
      resourceId: tx.serviceId,
      actorUid: cookieSession.uid,
      summary: 'Blocked OAuth callback because signed-in UID changed mid-flow.',
    });
    const html = renderOAuthCallbackHtml({
      type: 'FLOWPILOT_GOOGLE_OAUTH_RESULT',
      ok: false,
      serviceId: tx.serviceId,
      error: 'Signed-in FlowPilot account changed during Google authorization.',
    });
    const res = new NextResponse(html, {
      status: 403,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    res.headers.set('Set-Cookie', clearTxCookie);
    return applySecurityHeaders(res, rate.headers);
  }

  const def = GOOGLE_INTEGRATION_BY_ID[tx.serviceId];

  if (oauthError || !code) {
    const reason =
      oauthError === 'access_denied'
        ? `Access was declined on Google for ${def.name}. No permissions were granted.`
        : oauthErrorDescription ||
          oauthError ||
          `Google did not return an authorization code for ${def.name}.`;

    await recordFailedConnectionAttempt(
      tx.uid,
      tx.serviceId,
      tx.selectedAutomationIds,
      reason
    );

    const html = renderOAuthCallbackHtml({
      type: 'FLOWPILOT_GOOGLE_OAUTH_RESULT',
      ok: false,
      serviceId: tx.serviceId,
      error: reason,
    });
    const res = new NextResponse(html, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    res.headers.set('Set-Cookie', clearTxCookie);
    return applySecurityHeaders(res, rate.headers);
  }

  try {
    const status = await exchangeCodeAndStoreConnection({
      uid: tx.uid,
      serviceId: tx.serviceId,
      selectedAutomationIds: tx.selectedAutomationIds,
      requestedScopes: tx.scopes,
      code,
      codeVerifier: tx.codeVerifier,
      redirectUri: tx.redirectUri,
    });

    const html = renderOAuthCallbackHtml({
      type: 'FLOWPILOT_GOOGLE_OAUTH_RESULT',
      ok: true,
      serviceId: tx.serviceId,
      accountEmail: status.accountEmail,
    });
    const res = new NextResponse(html, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    res.headers.append('Set-Cookie', clearTxCookie);

    if (cookieSession && status.accountEmail) {
      const nextSessionToken = createSessionToken({
        uid: cookieSession.uid,
        email: cookieSession.email,
        emailVerified: cookieSession.emailVerified,
        displayName: cookieSession.displayName,
        onboardingCompleted: cookieSession.onboardingCompleted,
        onboardingStep: cookieSession.onboardingStep,
        primaryGoal: cookieSession.primaryGoal,
        onboardingPurposeDetail: cookieSession.onboardingPurposeDetail,
        skippedIntegrations: (cookieSession.skippedIntegrations ?? []).filter(
          (id) => id !== tx.serviceId
        ),
        connectedServices: {
          ...(cookieSession.connectedServices ?? {}),
          [tx.serviceId]: status.accountEmail,
        },
        signInProvider: cookieSession.signInProvider,
      });
      res.headers.append(
        'Set-Cookie',
        buildSessionCookieHeader(req, nextSessionToken, SESSION_TTL_SECONDS)
      );
    }

    return applySecurityHeaders(res, rate.headers);
  } catch (error) {
    const message = sanitizeErrorMessage(
      error,
      `Could not complete ${def.name} connection.`
    );

    const html = renderOAuthCallbackHtml({
      type: 'FLOWPILOT_GOOGLE_OAUTH_RESULT',
      ok: false,
      serviceId: tx.serviceId,
      error: message,
    });
    const res = new NextResponse(html, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    res.headers.set('Set-Cookie', clearTxCookie);
    return applySecurityHeaders(res, rate.headers);
  }
}
