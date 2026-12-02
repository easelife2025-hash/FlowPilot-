'use client';

import type {
  GoogleServiceId,
  PublicGoogleIntegrationStatus,
} from './catalog';

export interface GoogleConnectionCentreState {
  oauthConfigured: boolean;
  callbackUrl: string;
  connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>;
}

export interface GoogleOAuthPopupMessage {
  type: 'FLOWPILOT_GOOGLE_OAUTH_RESULT';
  ok: boolean;
  serviceId?: GoogleServiceId;
  accountEmail?: string;
  error?: string;
}

export async function fetchGoogleConnectionCentreState(): Promise<GoogleConnectionCentreState> {
  const res = await fetch('/api/integrations/google', {
    method: 'GET',
    headers: {
      'X-Requested-With': 'FlowPilot',
    },
    cache: 'no-store',
  });

  const data = (await res.json().catch(() => ({}))) as Partial<
    GoogleConnectionCentreState & { error?: string }
  >;

  if (!res.ok || !data.connections) {
    throw new Error(
      data.error || 'Could not load Google Workspace connection statuses.'
    );
  }

  return {
    oauthConfigured: Boolean(data.oauthConfigured),
    callbackUrl: data.callbackUrl || '/api/integrations/google/callback',
    connections: data.connections,
  };
}

export async function authorizeGoogleServiceWithOAuthPopup(
  serviceId: GoogleServiceId,
  selectedAutomationIds: string[]
): Promise<PublicGoogleIntegrationStatus> {
  const authRes = await fetch('/api/integrations/google/authorize', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'FlowPilot',
    },
    body: JSON.stringify({
      serviceId,
      selectedAutomationIds,
    }),
  });

  const authJson = (await authRes.json().catch(() => ({}))) as {
    authUrl?: string;
    error?: string;
  };

  if (!authRes.ok || !authJson.authUrl) {
    throw new Error(
      authJson.error || 'Could not start Google OAuth 2.0 authorization.'
    );
  }

  const popup = window.open(
    authJson.authUrl,
    'flowpilot_google_oauth',
    'width=520,height=680,menubar=no,toolbar=no,location=yes,resizable=yes,scrollbars=yes'
  );

  if (!popup) {
    throw new Error(
      'Authorization popup was blocked by your browser. Please allow popups for FlowPilot and try again.'
    );
  }

  const result = await new Promise<GoogleOAuthPopupMessage>((resolve, reject) => {
    let settled = false;
    let closeGraceTimer: number | null = null;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      window.clearInterval(pollTimer);
      if (closeGraceTimer !== null) {
        window.clearTimeout(closeGraceTimer);
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const payload = event.data as Partial<GoogleOAuthPopupMessage> | null;
      if (!payload || payload.type !== 'FLOWPILOT_GOOGLE_OAUTH_RESULT') return;
      if (payload.serviceId && payload.serviceId !== serviceId) return;

      settled = true;
      cleanup();
      resolve({
        type: 'FLOWPILOT_GOOGLE_OAUTH_RESULT',
        ok: Boolean(payload.ok),
        serviceId: payload.serviceId,
        accountEmail: payload.accountEmail,
        error: payload.error,
      });
    };

    window.addEventListener('message', onMessage);

    const pollTimer = window.setInterval(() => {
      if (settled) return;
      try {
        if (popup.closed && closeGraceTimer === null) {
          closeGraceTimer = window.setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(
              new Error(
                'Google sign-in window was closed before authorization finished.'
              )
            );
          }, 700);
        }
      } catch {
        // Cross-origin popup properties are inaccessible only briefly on navigation
      }
    }, 350);
  });

  if (!result.ok) {
    throw new Error(
      result.error || 'Google authorization failed or was declined.'
    );
  }

  const latest = await fetchGoogleConnectionCentreState();
  const integration = latest.connections[serviceId];
  if (!integration || integration.status !== 'connected') {
    throw new Error(
      integration?.lastError ||
        'Google authorization finished, but the live connection check failed.'
    );
  }

  return integration;
}

export async function checkGoogleServiceConnection(
  serviceId: GoogleServiceId
): Promise<{
  ok: boolean;
  integration?: PublicGoogleIntegrationStatus;
  error?: string;
}> {
  const res = await fetch('/api/integrations/google/check', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'FlowPilot',
    },
    body: JSON.stringify({ serviceId }),
  });

  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    integration?: PublicGoogleIntegrationStatus;
    error?: string;
  };

  return {
    ok: Boolean(res.ok && data.ok),
    integration: data.integration,
    error: data.error,
  };
}

export async function disconnectGoogleService(
  serviceId: GoogleServiceId
): Promise<{
  ok: boolean;
  revokedWithGoogle: boolean;
  integration: PublicGoogleIntegrationStatus;
}> {
  const res = await fetch('/api/integrations/google/disconnect', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'FlowPilot',
    },
    body: JSON.stringify({ serviceId }),
  });

  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    revokedWithGoogle?: boolean;
    integration?: PublicGoogleIntegrationStatus;
    error?: string;
  };

  if (!res.ok || !data.ok || !data.integration) {
    throw new Error(data.error || 'Could not disconnect Google account.');
  }

  return {
    ok: true,
    revokedWithGoogle: Boolean(data.revokedWithGoogle),
    integration: data.integration,
  };
}
