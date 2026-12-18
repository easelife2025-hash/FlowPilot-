'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  FileSpreadsheet,
  Mail,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Unplug,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { useAuth } from '@/components/auth/AuthProvider';
import { GooglePermissionSheet } from '@/components/integrations/GooglePermissionSheet';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import { BottomSheet } from '@/components/ui/BottomSheet';
import { Button } from '@/components/ui/Button';
import { Surface } from '@/components/ui/Surface';
import type { GmailSyncDiagnostic } from '@/lib/engine/types';
import {
  formatScopeShortName,
  GOOGLE_INTEGRATIONS,
  GOOGLE_INTEGRATION_BY_ID,
  GOOGLE_SERVICE_IDS,
  type GoogleConnectionStatus,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  authorizeGoogleServiceWithOAuthPopup,
  checkGoogleServiceConnection,
  disconnectGoogleService,
  fetchGoogleConnectionCentreState,
  type GoogleConnectionCentreState,
} from '@/lib/integrations/google/oauth-client';
import {
  removeUserIntegrationConnection,
  saveUserIntegrationConnection,
} from '@/lib/firebase/users';
import { useHydrated } from '@/hooks/useHydrated';

function formatTimestamp(ms?: number, hydrated = false): string {
  if (!ms || !Number.isFinite(ms)) return 'Never';
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      ...(hydrated ? {} : { timeZone: 'UTC' }),
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}

function formatTokenExpiry(
  expiresAt?: number,
  hasRefreshToken?: boolean,
  hydrated = false
): string {
  if (!expiresAt) {
    return hasRefreshToken
      ? 'Auto-refresh active · Offline session stored on server'
      : 'No active access token';
  }
  if (!hydrated) {
    return hasRefreshToken
      ? 'Token active · Auto-refresh enabled'
      : 'Token active';
  }
  const diffMs = expiresAt - Date.now();
  if (diffMs <= 0) {
    return hasRefreshToken
      ? 'Auto-refresh active · Access token renews automatically'
      : 'Access token expired · Reconnect required';
  }
  const mins = Math.max(1, Math.round(diffMs / 60_000));
  if (hasRefreshToken) {
    return `Token active (${mins}m) · Auto-refresh enabled`;
  }
  return `Token active (${mins}m)`;
}

function getStatusBadgeMeta(status: GoogleConnectionStatus): {
  label: string;
  className: string;
  dotClass: string;
} {
  switch (status) {
    case 'connected':
      return {
        label: 'Connected',
        className:
          'bg-surface-sage text-sage border-sage-border',
        dotClass: 'bg-sage',
      };
    case 'expired':
      return {
        label: 'Token expired',
        className:
          'bg-surface-accent text-accent-hover border-[#F2D1C4]',
        dotClass: 'bg-accent',
      };
    case 'revoked':
      return {
        label: 'Access revoked',
        className:
          'bg-[#FDF2F2] text-[#A93226] border-[#F5C6CB]',
        dotClass: 'bg-[#A93226]',
      };
    case 'failed':
      return {
        label: 'Connection failed',
        className:
          'bg-[#FDF2F2] text-[#A93226] border-[#F5C6CB]',
        dotClass: 'bg-[#A93226]',
      };
    case 'not_connected':
    default:
      return {
        label: 'Not connected',
        className:
          'bg-surface-subtle text-ink-muted border-border',
        dotClass: 'bg-border-strong',
      };
  }
}

export interface GoogleConnectionCentreProps {
  initialState?: GoogleConnectionCentreState;
  onStatusChange?: (
    connections: Record<GoogleServiceId, PublicGoogleIntegrationStatus>
  ) => void;
  compactHeader?: boolean;
}

export function GoogleConnectionCentre({
  initialState,
  onStatusChange,
  compactHeader = false,
}: GoogleConnectionCentreProps) {
  const { user, setIntegrationsState } = useAuth();
  const hydrated = useHydrated();

  const [oauthConfigured, setOauthConfigured] = React.useState<boolean>(
    initialState?.oauthConfigured ?? true
  );
  const [callbackUrl, setCallbackUrl] = React.useState<string>(
    initialState?.callbackUrl ?? '/api/integrations/google/callback'
  );
  const [connections, setConnections] = React.useState<
    Record<GoogleServiceId, PublicGoogleIntegrationStatus> | null
  >(initialState?.connections ?? null);

  const [loadingInitial, setLoadingInitial] = React.useState<boolean>(
    !initialState
  );
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [copiedCallback, setCopiedCallback] = React.useState(false);

  const [reviewingService, setReviewingService] =
    React.useState<GoogleServiceId | null>(null);
  const [authorizingService, setAuthorizingService] =
    React.useState<GoogleServiceId | null>(null);
  const [oauthError, setOauthError] = React.useState<string | null>(null);

  const [checkingService, setCheckingService] =
    React.useState<GoogleServiceId | null>(null);
  const [disconnectTarget, setDisconnectTarget] =
    React.useState<GoogleServiceId | null>(null);
  const [disconnectingService, setDisconnectingService] =
    React.useState<GoogleServiceId | null>(null);
  const [gmailSync, setGmailSync] = React.useState<GmailSyncDiagnostic | null>(
    null
  );
  const [gmailSyncBusy, setGmailSyncBusy] = React.useState(false);
  const [gmailSyncFeedback, setGmailSyncFeedback] = React.useState<{
    tone: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);
  const [actionBanner, setActionBanner] = React.useState<{
    tone: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  const onStatusChangeRef = React.useRef(onStatusChange);
  React.useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  const refreshFromBackend = React.useCallback(async () => {
    try {
      const state = await fetchGoogleConnectionCentreState();
      setLoadError(null);
      setOauthConfigured(state.oauthConfigured);
      setCallbackUrl(state.callbackUrl);
      setConnections(state.connections);
      onStatusChangeRef.current?.(state.connections);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : 'Could not load Google Workspace connection status.'
      );
    } finally {
      setLoadingInitial(false);
    }
  }, []);

  React.useEffect(() => {
    let active = true;
    fetchGoogleConnectionCentreState()
      .then((state) => {
        if (!active) return;
        setLoadError(null);
        setOauthConfigured(state.oauthConfigured);
        setCallbackUrl(state.callbackUrl);
        setConnections(state.connections);
        onStatusChangeRef.current?.(state.connections);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(
          err instanceof Error
            ? err.message
            : 'Could not load Google Workspace connection status.'
        );
      })
      .finally(() => {
        if (active) setLoadingInitial(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const gmailConnectionStatus = connections?.gmail?.status;
  React.useEffect(() => {
    if (gmailConnectionStatus !== 'connected') return;
    let active = true;
    fetch('/api/integrations/google/gmail/watch', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { sync?: GmailSyncDiagnostic } | null) => {
        if (active && data?.sync) {
          setGmailSync(data.sync);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [gmailConnectionStatus]);

  const syncSessionMap = React.useCallback(
    async (nextMap: Record<GoogleServiceId, PublicGoogleIntegrationStatus>) => {
      const connectedServices: Partial<Record<GoogleServiceId, string>> = {};
      for (const id of GOOGLE_SERVICE_IDS) {
        const item = nextMap[id];
        if (item?.status === 'connected' && item.accountEmail) {
          connectedServices[id] = item.accountEmail;
        }
      }
      const idToken = user
        ? await user.getIdToken().catch(() => undefined)
        : undefined;
      await fetch('/api/auth/session', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          idToken,
          connectedServices,
        }),
      }).catch(() => undefined);
    },
    [user]
  );

  const handleConfirmAuthorize = async (
    serviceId: GoogleServiceId,
    selectedAutomationIds: string[]
  ) => {
    setOauthError(null);
    setActionBanner(null);
    setAuthorizingService(serviceId);

    try {
      const updatedStatus = await authorizeGoogleServiceWithOAuthPopup(
        serviceId,
        selectedAutomationIds
      );

      setConnections((prev) => {
        if (!prev) return prev;
        const next = { ...prev, [serviceId]: updatedStatus };
        onStatusChange?.(next);
        void syncSessionMap(next);
        return next;
      });

      if (user && updatedStatus.accountEmail) {
        await saveUserIntegrationConnection(
          user.uid,
          serviceId,
          updatedStatus.accountEmail,
          updatedStatus.grantedScopes
        );
        setIntegrationsState((prev) => ({
          ...prev,
          [serviceId]: {
            uid: user.uid,
            serviceId,
            status: 'connected',
            accountEmail: updatedStatus.accountEmail,
            scopes: updatedStatus.grantedScopes,
          },
        }));
      }

      setReviewingService(null);
      setActionBanner({
        tone: 'success',
        message: `${GOOGLE_INTEGRATION_BY_ID[serviceId].name} connected as ${updatedStatus.accountEmail}.`,
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'Google authorization did not complete.';
      setOauthError(message);
      await refreshFromBackend();
    } finally {
      setAuthorizingService(null);
    }
  };

  const handleCheckConnection = async (serviceId: GoogleServiceId) => {
    setActionBanner(null);
    setCheckingService(serviceId);
    const serviceName = GOOGLE_INTEGRATION_BY_ID[serviceId].name;

    try {
      const result = await checkGoogleServiceConnection(serviceId);
      if (result.integration) {
        setConnections((prev) => {
          if (!prev) return prev;
          const next = { ...prev, [serviceId]: result.integration! };
          onStatusChange?.(next);
          void syncSessionMap(next);
          return next;
        });
      }

      if (result.ok) {
        setActionBanner({
          tone: 'success',
          message: `${serviceName} connection verified with Google.`,
        });
      } else {
        setActionBanner({
          tone: 'error',
          message:
            result.error ||
            `${serviceName} connection check failed. Reconnect your Google account to restore access.`,
        });
      }
    } catch (err) {
      setActionBanner({
        tone: 'error',
        message:
          err instanceof Error
            ? err.message
            : `Could not verify ${serviceName}.`,
      });
    } finally {
      setCheckingService(null);
    }
  };

  const handleConfirmDisconnect = async () => {
    if (!disconnectTarget) return;
    const serviceId = disconnectTarget;
    const serviceName = GOOGLE_INTEGRATION_BY_ID[serviceId].name;

    setDisconnectingService(serviceId);
    setActionBanner(null);

    try {
      const result = await disconnectGoogleService(serviceId);

      setConnections((prev) => {
        if (!prev) return prev;
        const next = { ...prev, [serviceId]: result.integration };
        onStatusChange?.(next);
        void syncSessionMap(next);
        return next;
      });

      if (user) {
        await removeUserIntegrationConnection(user.uid, serviceId);
        setIntegrationsState((prev) => {
          const next = { ...prev };
          delete next[serviceId];
          return next;
        });
      }

      if (serviceId === 'gmail') {
        setGmailSync(null);
      }

      setDisconnectTarget(null);
      setActionBanner({
        tone: 'info',
        message: result.revokedWithGoogle
          ? `${serviceName} disconnected and OAuth token revoked with Google.`
          : `${serviceName} disconnected and removed from FlowPilot.`,
      });
    } catch (err) {
      setActionBanner({
        tone: 'error',
        message:
          err instanceof Error
            ? err.message
            : `Could not disconnect ${serviceName}.`,
      });
    } finally {
      setDisconnectingService(null);
    }
  };

  const handleToggleGmailWatch = async (mode: 'start' | 'stop') => {
    setGmailSyncBusy(true);
    setActionBanner(null);
    setGmailSyncFeedback({
      tone: 'info',
      message:
        mode === 'start'
          ? 'Registering real-time Gmail Push Watch with Google...'
          : 'Stopping Gmail Push Watch and switching to background polling...',
    });

    try {
      const res = await fetch('/api/integrations/google/gmail/watch', {
        method: mode === 'start' ? 'POST' : 'DELETE',
        headers: {
          'X-Requested-With': 'FlowPilot',
        },
      });
      const data = (await res.json().catch(() => ({}))) as {
        sync?: GmailSyncDiagnostic;
        error?: string;
      };
      if (data.sync) {
        setGmailSync(data.sync);
      }

      if (!res.ok) {
        const errMsg =
          data.error || 'Could not update Gmail push watch settings.';
        setGmailSyncFeedback({
          tone: 'error',
          message: `${errMsg} Background polling remains active.`,
        });
        setActionBanner({
          tone: 'error',
          message: errMsg,
        });
        return;
      }

      if (mode === 'start') {
        const isActuallyPushActive = Boolean(
          data.sync?.mode === 'push_active' && data.sync?.watchActive
        );
        if (!isActuallyPushActive) {
          const msg =
            data.sync?.lastError ||
            'Google Push Watch did not activate. Background polling remains active.';
          setGmailSyncFeedback({
            tone: 'error',
            message: msg,
          });
          setActionBanner({
            tone: 'error',
            message: msg,
          });
          return;
        }

        const expiryText = data.sync?.watchExpirationMs
          ? ` (expires ${formatTimestamp(data.sync.watchExpirationMs, hydrated)})`
          : '';
        const historyText = data.sync?.lastHistoryId
          ? ` · History ID ${data.sync.lastHistoryId}`
          : '';
        const successMsg = `Push Watch active with Google Gmail${expiryText}${historyText}.`;
        setGmailSyncFeedback({
          tone: 'success',
          message: successMsg,
        });
        setActionBanner({
          tone: 'success',
          message: successMsg,
        });
      } else {
        const stopMsg =
          'Push Watch disabled. Background polling fallback is active.';
        setGmailSyncFeedback({
          tone: 'info',
          message: stopMsg,
        });
        setActionBanner({
          tone: 'info',
          message: stopMsg,
        });
      }
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Could not update Gmail sync mode.';
      setGmailSyncFeedback({
        tone: 'error',
        message: `${msg} Background polling remains active.`,
      });
      setActionBanner({
        tone: 'error',
        message: msg,
      });
    } finally {
      setGmailSyncBusy(false);
    }
  };

  const handleCopyCallback = async () => {
    try {
      await navigator.clipboard.writeText(callbackUrl);
      setCopiedCallback(true);
      window.setTimeout(() => setCopiedCallback(false), 2000);
    } catch {
      // Clipboard API unavailable
    }
  };

  const connectedCount = connections
    ? GOOGLE_SERVICE_IDS.filter(
        (id) => connections[id]?.status === 'connected'
      ).length
    : 0;

  return (
    <div className="space-y-5">
      {/* Header Summary */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          {!compactHeader ? (
            <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] text-ink">
              Google Workspace Connections
            </h2>
          ) : (
            <h3 className="text-[18px] font-semibold tracking-[-0.015em] text-ink">
              Google Workspace Connection Centre
            </h3>
          )}
          <p className="text-[14px] text-ink-secondary max-w-2xl leading-relaxed">
            Connect Gmail, Google Drive, Google Sheets, and Google Calendar
            independently using official Google OAuth 2.0. Tokens stay encrypted
            on the server with automatic refresh and one-tap revocation.
          </p>
        </div>

        <div className="flex items-center gap-2 text-[13px] font-medium text-ink-muted">
          <ShieldCheck className="h-4 w-4 text-sage" aria-hidden="true" />
          <span className="font-mono tabular-nums">
            {connectedCount}/{GOOGLE_INTEGRATIONS.length} connected
          </span>
        </div>
      </div>

      {/* Honest Server OAuth Setup Notice when Client Credentials Are Not Yet Set */}
      {!oauthConfigured && (
        <Surface tone="accent" padding="md" className="space-y-3">
          <div className="flex items-start gap-2.5">
            <ShieldAlert
              className="h-5 w-5 shrink-0 text-accent mt-0.5"
              aria-hidden="true"
            />
            <div className="space-y-1.5 min-w-0 flex-1">
              <p className="text-[14px] font-semibold text-ink">
                Server OAuth 2.0 credentials required to authorize Google accounts
              </p>
              <p className="text-[13px] text-ink-secondary leading-relaxed">
                Add <code className="font-mono text-[12px]">GOOGLE_OAUTH_CLIENT_ID</code>{' '}
                and{' '}
                <code className="font-mono text-[12px]">
                  GOOGLE_OAUTH_CLIENT_SECRET
                </code>{' '}
                in your server Secrets, and register this Authorized Redirect URI
                in Google Cloud Console:
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <code className="flex-1 min-w-0 truncate rounded-lg border border-border bg-surface px-3 py-2 font-mono text-[12px] text-ink">
                  {callbackUrl}
                </code>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCopyCallback()}
                  leftIcon={
                    copiedCallback ? (
                      <Check className="h-3.5 w-3.5 text-sage" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )
                  }
                >
                  {copiedCallback ? 'Copied' : 'Copy URI'}
                </Button>
              </div>
            </div>
          </div>
        </Surface>
      )}

      {loadError && <AuthAlert tone="error" message={loadError} />}

      {actionBanner && (
        <AuthAlert tone={actionBanner.tone} message={actionBanner.message} />
      )}

      {/* Integration Cards */}
      {loadingInitial && !connections ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {GOOGLE_INTEGRATIONS.map((service) => (
            <Surface
              key={service.id}
              tone="paper"
              padding="md"
              className="h-[220px] animate-pulse bg-surface-subtle/60"
            >
              <span className="sr-only">Loading {service.name} status</span>
            </Surface>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {GOOGLE_INTEGRATIONS.map((service) => {
            const state: PublicGoogleIntegrationStatus = connections?.[
              service.id
            ] ?? {
              serviceId: service.id,
              status: 'not_connected',
              selectedAutomationIds: [],
              grantedScopes: [],
              hasRefreshToken: false,
            };

            const badge = getStatusBadgeMeta(state.status);
            const isChecking = checkingService === service.id;
            const hasStoredRecord = state.status !== 'not_connected';
            const canCheckConnection =
              state.status === 'connected' ||
              (state.status === 'expired' && state.hasRefreshToken);

            const connectLabel =
              state.status === 'connected'
                ? 'Switch Account'
                : state.status === 'expired' ||
                  state.status === 'revoked' ||
                  state.status === 'failed'
                ? 'Reconnect Google Account'
                : 'Connect Google Account';

            return (
              <Surface
                key={service.id}
                tone="paper"
                padding="md"
                className="flex flex-col justify-between gap-4"
              >
                <div className="space-y-3.5">
                  {/* Top Row: Official Service Icon + Name + Status Indicator */}
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <GoogleServiceIcon
                        serviceId={service.id}
                        size="md"
                        variant="logo"
                      />
                      <div className="min-w-0">
                        <h4 className="text-[16px] font-semibold text-ink leading-tight">
                          {service.name}
                        </h4>
                        <p className="mt-0.5 text-[12px] font-medium text-ink-muted">
                          {service.shortLabel}
                        </p>
                      </div>
                    </div>

                    <span
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-semibold',
                        badge.className
                      )}
                    >
                      <span
                        className={cn('h-1.5 w-1.5 rounded-full', badge.dotClass)}
                        aria-hidden="true"
                      />
                      <span>{badge.label}</span>
                    </span>
                  </div>

                  {/* Purpose Explanation */}
                  <p className="text-[14px] text-ink-secondary leading-relaxed">
                    {service.purpose}
                  </p>

                  {/* Real Account / Scope / Connection Check Metadata */}
                  <div className="rounded-xl border border-border bg-surface-subtle/50 px-3.5 py-3 space-y-2 text-[13px]">
                    {state.accountEmail && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink-muted shrink-0">
                          Google Account
                        </span>
                        <span className="font-medium text-ink truncate">
                          {state.accountEmail}
                        </span>
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-ink-muted shrink-0">
                        <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Last check</span>
                      </span>
                      <span className="font-mono text-[12px] tabular-nums text-ink-secondary">
                        {formatTimestamp(state.lastCheckedAt, hydrated)}
                      </span>
                    </div>

                    {hasStoredRecord && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink-muted shrink-0">
                          Token lifecycle
                        </span>
                        <span className="text-[12px] font-medium text-ink-secondary text-right">
                          {formatTokenExpiry(
                            state.tokenExpiresAt,
                            state.hasRefreshToken,
                            hydrated
                          )}
                        </span>
                      </div>
                    )}

                    {state.grantedScopes.length > 0 && (
                      <div className="pt-1 flex flex-wrap items-center gap-1.5 border-t border-border/70">
                        <span className="text-[11px] font-semibold text-ink-muted mr-0.5">
                          Scopes:
                        </span>
                        {state.grantedScopes.map((scope) => (
                          <code
                            key={scope}
                            className="font-mono text-[11px] text-ink-secondary bg-surface border border-border rounded px-1.5 py-0.5"
                          >
                            {formatScopeShortName(scope)}
                          </code>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Honest Error Banner When Connection Failed / Revoked / Expired */}
                    {state.lastError &&
                    (state.status === 'failed' ||
                      state.status === 'revoked' ||
                      state.status === 'expired') && (
                      <div
                        role="alert"
                        className="flex items-start gap-2 rounded-lg border border-[#F5C6CB] bg-[#FDF2F2] px-3 py-2.5 text-[13px] text-[#8E2A20]"
                      >
                        <AlertCircle
                          className="h-4 w-4 shrink-0 mt-0.5"
                          aria-hidden="true"
                        />
                        <p className="leading-snug">{state.lastError}</p>
                      </div>
                    )}

                  {service.id === 'gmail' &&
                    state.status === 'connected' &&
                    gmailSync && (
                      <div className="rounded-xl border border-border bg-surface px-3.5 py-3 space-y-2.5 text-[12px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                            <Mail className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                            <span>Inbox sync mode</span>
                          </span>
                          <span
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-semibold',
                              gmailSync.mode === 'push_active' && gmailSync.watchActive
                                ? 'bg-surface-sage text-sage border-sage-border'
                                : 'bg-surface-subtle text-ink-secondary border-border'
                            )}
                          >
                            <span
                              className={cn(
                                'h-1.5 w-1.5 rounded-full',
                                gmailSync.mode === 'push_active' && gmailSync.watchActive
                                  ? 'bg-sage'
                                  : 'bg-accent'
                              )}
                              aria-hidden="true"
                            />
                            {gmailSync.mode === 'push_active' && gmailSync.watchActive
                              ? 'Push Watch Active'
                              : 'Polling Active (Fallback)'}
                          </span>
                        </div>

                        <p className="text-ink-secondary leading-relaxed">
                          {gmailSync.summary}
                        </p>

                        {(gmailSync.watchExpirationMs ||
                          gmailSync.lastHistoryId ||
                          gmailSync.lastSyncedAtMs) && (
                          <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-ink-muted">
                            {gmailSync.mode === 'push_active' &&
                              gmailSync.watchActive &&
                              gmailSync.watchExpirationMs && (
                                <span>
                                  Expires: {formatTimestamp(gmailSync.watchExpirationMs, hydrated)}
                                </span>
                              )}
                            {gmailSync.lastHistoryId && (
                              <span>History ID: {gmailSync.lastHistoryId}</span>
                            )}
                            {gmailSync.lastSyncedAtMs && (
                              <span>
                                Synced: {formatTimestamp(gmailSync.lastSyncedAtMs, hydrated)}
                              </span>
                            )}
                          </div>
                        )}

                        {gmailSync.lastError &&
                          !(gmailSync.mode === 'push_active' && gmailSync.watchActive) && (
                            <div
                              role="alert"
                              className="flex items-start gap-2 rounded-lg border border-[#F5C6CB] bg-[#FDF2F2] px-2.5 py-2 text-[12px] text-[#8E2A20]"
                            >
                              <AlertCircle
                                className="h-3.5 w-3.5 shrink-0 mt-0.5"
                                aria-hidden="true"
                              />
                              <p className="leading-snug">{gmailSync.lastError}</p>
                            </div>
                          )}

                        {gmailSyncFeedback && (
                          <div
                            role={
                              gmailSyncFeedback.tone === 'error' ? 'alert' : 'status'
                            }
                            className={cn(
                              'flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[12px]',
                              gmailSyncFeedback.tone === 'success'
                                ? 'border-sage-border bg-surface-sage text-sage'
                                : gmailSyncFeedback.tone === 'error'
                                  ? 'border-[#F5C6CB] bg-[#FDF2F2] text-[#8E2A20]'
                                  : 'border-border bg-surface-subtle text-ink-secondary'
                            )}
                          >
                            {gmailSyncFeedback.tone === 'success' ? (
                              <CheckCircle2
                                className="h-3.5 w-3.5 shrink-0 mt-0.5"
                                aria-hidden="true"
                              />
                            ) : gmailSyncFeedback.tone === 'error' ? (
                              <AlertCircle
                                className="h-3.5 w-3.5 shrink-0 mt-0.5"
                                aria-hidden="true"
                              />
                            ) : (
                              <Clock
                                className="h-3.5 w-3.5 shrink-0 mt-0.5"
                                aria-hidden="true"
                              />
                            )}
                            <p className="leading-snug font-medium">
                              {gmailSyncFeedback.message}
                            </p>
                          </div>
                        )}

                        {gmailSync.pubsubConfigured && (
                          <div className="flex flex-wrap items-center gap-2 pt-0.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              loading={gmailSyncBusy}
                              onClick={() => void handleToggleGmailWatch('start')}
                            >
                              {gmailSync.mode === 'push_active' && gmailSync.watchActive
                                ? 'Renew Push Watch'
                                : 'Enable Push Watch'}
                            </Button>
                            {gmailSync.mode === 'push_active' &&
                              gmailSync.watchActive && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={gmailSyncBusy}
                                  onClick={() => void handleToggleGmailWatch('stop')}
                                >
                                  Switch to Polling Only
                                </Button>
                              )}
                          </div>
                        )}
                      </div>
                    )}
                </div>

                {/* Independent Actions Row */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant={
                        state.status === 'connected' ? 'outline' : 'secondary'
                      }
                      size="sm"
                      onClick={() => {
                        setOauthError(null);
                        setReviewingService(service.id);
                      }}
                      className={cn(
                        'rounded-full',
                        state.status !== 'connected' &&
                          'bg-[#141413] hover:bg-[#262523]'
                      )}
                    >
                      {connectLabel}
                    </Button>

                    {canCheckConnection && (
                      <Button
                        variant="ghost"
                        size="sm"
                        loading={isChecking}
                        leftIcon={
                          !isChecking ? (
                            <RefreshCw className="h-3.5 w-3.5" />
                          ) : undefined
                        }
                        onClick={() => void handleCheckConnection(service.id)}
                        className="rounded-full text-ink-secondary"
                      >
                        Check
                      </Button>
                    )}

                    {service.id === 'sheets' &&
                      state.status === 'connected' && (
                        <Link
                          href="/sheets"
                          className="inline-flex h-8 items-center gap-1.5 rounded-full border border-accent/30 bg-surface-accent px-3 text-[12px] font-semibold text-accent hover:bg-accent hover:text-white transition-colors"
                        >
                          <FileSpreadsheet
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>Open Sheets Studio</span>
                        </Link>
                      )}
                  </div>

                  {hasStoredRecord ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      leftIcon={<Unplug className="h-3.5 w-3.5" />}
                      onClick={() => setDisconnectTarget(service.id)}
                      className="rounded-full text-ink-muted hover:text-[#A93226]"
                    >
                      Disconnect
                    </Button>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[12px] text-ink-muted">
                      <CheckCircle2
                        className="h-3.5 w-3.5 opacity-40"
                        aria-hidden="true"
                      />
                      <span>Optional</span>
                    </span>
                  )}
                </div>
              </Surface>
            );
          })}
        </div>
      )}

      {/* Least-Privilege Automation & Permissions Review Sheet */}
      <GooglePermissionSheet
        key={reviewingService ?? 'closed'}
        serviceId={reviewingService}
        open={Boolean(reviewingService)}
        initialSelectedAutomations={
          reviewingService
            ? connections?.[reviewingService]?.selectedAutomationIds
            : undefined
        }
        loading={Boolean(authorizingService)}
        error={oauthError}
        onClose={() => {
          setOauthError(null);
          setReviewingService(null);
        }}
        onConfirmAuthorize={(serviceId, selectedIds) =>
          void handleConfirmAuthorize(serviceId, selectedIds)
        }
      />

      {/* Explicit Revoke & Disconnect Confirmation Sheet */}
      <BottomSheet
        open={Boolean(disconnectTarget)}
        onClose={() => {
          if (!disconnectingService) setDisconnectTarget(null);
        }}
        title={
          disconnectTarget
            ? `Disconnect ${GOOGLE_INTEGRATION_BY_ID[disconnectTarget].name}?`
            : 'Disconnect integration'
        }
        subtitle="Revokes OAuth tokens with Google and removes stored credentials from the server."
        footer={
          disconnectTarget ? (
            <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2.5">
              <Button
                variant="outline"
                size="md"
                disabled={Boolean(disconnectingService)}
                onClick={() => setDisconnectTarget(null)}
                className="w-full sm:w-auto rounded-full"
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="md"
                loading={Boolean(disconnectingService)}
                leftIcon={<Unplug className="h-4 w-4" />}
                onClick={() => void handleConfirmDisconnect()}
                className="w-full sm:w-auto rounded-full"
              >
                Revoke & Disconnect
              </Button>
            </div>
          ) : null
        }
      >
        {disconnectTarget && (
          <div className="space-y-3 text-[14px] text-ink-secondary leading-relaxed">
            <p>
              Disconnecting{' '}
              <strong className="text-ink">
                {GOOGLE_INTEGRATION_BY_ID[disconnectTarget].name}
              </strong>{' '}
              immediately revokes FlowPilot&apos;s access and refresh tokens with
              Google and deletes the encrypted credentials stored for your user
              account.
            </p>
            <p>
              Your FlowPilot login session and any other connected Google tools
              will remain active. You can reconnect anytime.
            </p>
          </div>
        )}
      </BottomSheet>
    </div>
  );
}
