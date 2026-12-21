'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  ExternalLink,
  FileSpreadsheet,
  Home,
  Layers,
  Link2,
  Loader2,
  Lock,
  MessageSquare,
  MinusCircle,
  RotateCcw,
  Settings,
  ShieldAlert,
  Sparkles,
  Square,
  Workflow,
  XCircle,
} from 'lucide-react';
import { MotionConfig } from 'motion/react';
import { cn } from '@/lib/utils';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import {
  ASSISTANT_EXAMPLE_PROMPTS,
  sanitizeExternalHttpsUrl,
  type AssistantApprovalRequest,
  type AssistantMessage,
  type AssistantResultItem,
  type AssistantStepProgress,
  type AssistantStreamEvent,
} from '@/lib/assistant/types';
import {
  GOOGLE_INTEGRATIONS,
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleServiceId,
  type PublicGoogleIntegrationStatus,
} from '@/lib/integrations/google/catalog';
import {
  fetchGoogleConnectionCentreState,
  type GoogleConnectionCentreState,
} from '@/lib/integrations/google/oauth-client';
import { formatUserFriendlyError } from '@/lib/ui/user-friendly-error';
import type { ServerSession } from '@/lib/server/session';

const MAX_INPUT_LENGTH = 2000;

const STEP_STATUS_META: Record<
  AssistantStepProgress['status'],
  { label: string; className: string }
> = {
  pending: { label: 'Queued', className: 'text-ink-muted' },
  running: { label: 'Running', className: 'text-accent' },
  completed: { label: 'Done', className: 'text-sage' },
  awaiting_approval: { label: 'Approval needed', className: 'text-accent' },
  blocked: { label: 'Not authorized', className: 'text-ink-muted' },
  failed: { label: 'Failed', className: 'text-danger' },
  skipped: { label: 'Skipped', className: 'text-ink-muted' },
};

const SERVICE_DISPLAY_NAMES: Record<GoogleServiceId, string> = {
  gmail: 'Gmail',
  drive: 'Google Drive',
  sheets: 'Google Sheets',
  calendar: 'Google Calendar',
};

const RESULT_KIND_LABELS: Record<AssistantResultItem['kind'], string> = {
  email: 'Email',
  invoice: 'Invoice',
  file: 'Drive file',
  folder: 'Folder',
  sheet_summary: 'Spreadsheet',
  chart: 'Chart',
  calendar_event: 'Event',
  calendar_slot: 'Open slot',
  duplicate_group: 'Duplicates',
  note: 'Result',
};

function createLocalId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function getConnectionLabel(conn?: PublicGoogleIntegrationStatus): string {
  if (!conn) return 'Not connected';
  if (conn.status === 'connected') return 'Connected';
  if (conn.status === 'expired') return 'Reconnect needed';
  if (conn.status === 'revoked') return 'Revoked';
  if (conn.status === 'failed') return 'Attention needed';
  return 'Not connected';
}

function mergeStepUpdate(
  existing: AssistantStepProgress[] | undefined,
  incoming: AssistantStepProgress
): AssistantStepProgress[] {
  const list = existing ? [...existing] : [];
  const idx = list.findIndex((item) => item.stepNumber === incoming.stepNumber);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...incoming };
    return list;
  }
  list.push(incoming);
  return list.sort((a, b) => a.stepNumber - b.stepNumber);
}

function renderStepIcon(status: AssistantStepProgress['status']) {
  switch (status) {
    case 'running':
      return <Loader2 className="h-4 w-4 text-accent animate-spin shrink-0" aria-hidden="true" />;
    case 'completed':
      return <CheckCircle2 className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />;
    case 'awaiting_approval':
      return <ShieldAlert className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />;
    case 'blocked':
      return <Lock className="h-4 w-4 text-ink-muted shrink-0" aria-hidden="true" />;
    case 'failed':
      return <XCircle className="h-4 w-4 text-danger shrink-0" aria-hidden="true" />;
    case 'skipped':
      return <MinusCircle className="h-4 w-4 text-ink-muted shrink-0" aria-hidden="true" />;
    default:
      return <span className="h-2.5 w-2.5 rounded-full bg-border-strong shrink-0 mx-[3px]" aria-hidden="true" />;
  }
}

export function AIAssistantClient({
  initialSession,
  initialPrompt = '',
  initialConnectionsState,
}: {
  initialSession: ServerSession;
  initialPrompt?: string;
  initialConnectionsState: GoogleConnectionCentreState;
}) {
  const { user, profile } = useAuth();
  const displayName =
    user?.displayName || profile?.displayName || initialSession.displayName;
  const email = user?.email || initialSession.email;
  const isEmailVerified = user ? user.emailVerified : initialSession.emailVerified;

  const [connectionsState, setConnectionsState] =
    React.useState<GoogleConnectionCentreState>(initialConnectionsState);
  const [messages, setMessages] = React.useState<AssistantMessage[]>([]);
  const [input, setInput] = React.useState(initialPrompt);
  const [isStreaming, setIsStreaming] = React.useState(false);
  const [liveStatus, setLiveStatus] = React.useState<string>('');
  const [errorBanner, setErrorBanner] = React.useState<string | null>(null);
  const [busyApprovalKeys, setBusyApprovalKeys] = React.useState<Set<string>>(
    () => new Set()
  );

  const abortRef = React.useRef<AbortController | null>(null);
  const bottomRef = React.useRef<HTMLDivElement | null>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);

  const connectedServices = React.useMemo(
    () =>
      Object.values(connectionsState.connections).filter(
        (c) => c.status === 'connected'
      ),
    [connectionsState.connections]
  );

  const connectionByService = React.useMemo(() => {
    const map = new Map<GoogleServiceId, PublicGoogleIntegrationStatus>();
    for (const conn of Object.values(connectionsState.connections)) {
      map.set(conn.serviceId, conn);
    }
    return map;
  }, [connectionsState.connections]);

  // Refresh connection statuses gently on mount so returning from /connections stays fresh.
  React.useEffect(() => {
    let cancelled = false;
    fetchGoogleConnectionCentreState()
      .then((nextState) => {
        if (!cancelled) {
          setConnectionsState(nextState);
        }
      })
      .catch(() => {
        // Keep SSR snapshot if refresh fails
      });
    return () => {
      cancelled = true;
    };
  }, []);

  React.useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  React.useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, isStreaming, liveStatus]);

  React.useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 148)}px`;
  }, [input]);

  const updateAssistantMessage = React.useCallback(
    (messageId: string, updater: (msg: AssistantMessage) => AssistantMessage) => {
      setMessages((prev) =>
        prev.map((msg) => (msg.id === messageId ? updater(msg) : msg))
      );
    },
    []
  );

  const consumeNdjsonStream = React.useCallback(
    async (
      response: Response,
      assistantMsgId: string,
      options?: { isApprovalRun?: boolean }
    ) => {
      if (!response.body) {
        throw new Error('The assistant stream closed before sending a response.');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let sawTerminalEvent = false;

      const handleEvent = (event: AssistantStreamEvent) => {
        switch (event.type) {
          case 'status':
            setLiveStatus(event.message);
            break;
          case 'plan':
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              turnId: event.turnId,
              text: event.text,
              requiredServices: event.requiredServices,
              missingServices: event.missingServices,
              clarificationQuestions: event.clarificationQuestions,
              plannedSteps: event.plannedSteps,
              steps: event.steps,
              ...(event.sheetsEnhancement
                ? { sheetsEnhancement: event.sheetsEnhancement }
                : {}),
            }));
            break;
          case 'step':
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              steps: mergeStepUpdate(msg.steps, event.step),
            }));
            break;
          case 'approval':
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              approvals: event.approvals,
            }));
            break;
          case 'results':
            updateAssistantMessage(assistantMsgId, (msg) => {
              const existingIds = new Set((msg.results ?? []).map((r) => r.id));
              const merged = [...(msg.results ?? [])];
              for (const item of event.results) {
                if (!existingIds.has(item.id)) {
                  merged.push(item);
                  existingIds.add(item.id);
                }
              }
              return { ...msg, results: merged };
            });
            break;
          case 'verification':
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              requirements: event.requirements,
              outcome: event.outcome,
            }));
            break;
          case 'done':
            sawTerminalEvent = true;
            updateAssistantMessage(assistantMsgId, (msg) => {
              const updatedApprovals = options?.isApprovalRun
                ? (msg.approvals ?? []).map((a) => {
                    const matchedStep = msg.steps?.find(
                      (s) => s.stepNumber === a.stepNumber
                    );
                    if (matchedStep?.status === 'completed') {
                      return { ...a, status: 'completed' as const };
                    }
                    if (matchedStep?.status === 'failed') {
                      return { ...a, status: 'failed' as const };
                    }
                    return a;
                  })
                : msg.approvals;
              return {
                ...msg,
                status: event.status,
                text: event.summary || msg.text,
                approvals: updatedApprovals,
              };
            });
            break;
          case 'error':
            sawTerminalEvent = true;
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              status: 'error',
              text: event.message || 'Could not complete your request.',
            }));
            break;
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          try {
            const event = JSON.parse(line) as AssistantStreamEvent;
            handleEvent(event);
          } catch {
            // Skip malformed partial chunk
          }
        }
      }

      const trailing = buffer.trim();
      if (trailing) {
        try {
          handleEvent(JSON.parse(trailing) as AssistantStreamEvent);
        } catch {
          // Ignore incomplete tail
        }
      }

      if (!sawTerminalEvent) {
        updateAssistantMessage(assistantMsgId, (msg) => ({
          ...msg,
          status: 'error',
          text:
            msg.text ||
            'The connection ended before all steps finished. Check your Google activity before retrying.',
        }));
      }
    },
    [updateAssistantMessage]
  );

  const sendMessage = React.useCallback(
    async (rawText?: string) => {
      const trimmed = (rawText ?? input).trim();
      if (trimmed.length < 2 || isStreaming) return;

      setErrorBanner(null);
      setInput('');

      const turnId = createLocalId('turn');
      const userMsg: AssistantMessage = {
        id: createLocalId('user'),
        role: 'user',
        text: trimmed,
        createdAtMs: Date.now(),
      };
      const assistantMsgId = createLocalId('asst');
      const assistantPlaceholder: AssistantMessage = {
        id: assistantMsgId,
        role: 'assistant',
        text: '',
        createdAtMs: Date.now(),
        turnId,
        status: 'streaming',
        originalPrompt: trimmed,
      };

      const historyPayload = messages
        .filter((m) => m.text.trim().length > 0)
        .slice(-10)
        .map((m) => ({
          role: m.role,
          text: m.text.slice(0, 1200),
        }));

      setMessages((prev) => [...prev, userMsg, assistantPlaceholder]);
      setIsStreaming(true);
      setLiveStatus('Connecting to FlowPilot...');

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const timeZone =
          typeof Intl !== 'undefined'
            ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
            : 'UTC';

        const response = await fetch('/api/assistant/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'chat',
            message: trimmed,
            history: historyPayload,
            timeZone,
            turnId,
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          let serverError = 'Could not reach the AI Assistant.';
          try {
            const data = (await response.json()) as { error?: string };
            if (typeof data?.error === 'string' && data.error.trim()) {
              serverError = data.error;
            }
          } catch {
            // Non-JSON error body
          }
          throw new Error(serverError);
        }

        await consumeNdjsonStream(response, assistantMsgId);
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') {
          updateAssistantMessage(assistantMsgId, (msg) => ({
            ...msg,
            status: 'blocked',
            text: msg.text || 'Stopped before finishing.',
          }));
        } else {
          const friendly = formatUserFriendlyError(
            err,
            'Could not complete your request right now. Please try again.'
          );
          setErrorBanner(friendly);
          updateAssistantMessage(assistantMsgId, (msg) => ({
            ...msg,
            status: 'error',
            text: friendly,
          }));
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setIsStreaming(false);
        setLiveStatus('');
      }
    },
    [input, isStreaming, messages, consumeNdjsonStream, updateAssistantMessage]
  );

  const handleApproveSteps = React.useCallback(
    async (msg: AssistantMessage, stepNumbers: number[]) => {
      if (!msg.turnId || !msg.plannedSteps || stepNumbers.length === 0 || isStreaming) {
        return;
      }
      const approvalKey = `${msg.id}:${stepNumbers.join(',')}`;
      if (busyApprovalKeys.has(approvalKey)) return;

      const selectedSteps = msg.plannedSteps.filter((s) =>
        stepNumbers.includes(s.stepNumber)
      );
      if (selectedSteps.length === 0) return;

      const maxApprovedStep = Math.max(...stepNumbers);
      const stepsToSubmit = msg.plannedSteps.filter(
        (s) =>
          stepNumbers.includes(s.stepNumber) ||
          (s.accessMode === 'read' &&
            !s.requiresApproval &&
            s.stepNumber < maxApprovedStep)
      );

      setErrorBanner(null);
      setBusyApprovalKeys((prev) => new Set(prev).add(approvalKey));
      setIsStreaming(true);
      setLiveStatus('Executing approved action...');

      updateAssistantMessage(msg.id, (current) => ({
        ...current,
        status: 'streaming',
        approvals: (current.approvals ?? []).map((a) =>
          stepNumbers.includes(a.stepNumber) ? { ...a, status: 'approved' } : a
        ),
      }));

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const timeZone =
          typeof Intl !== 'undefined'
            ? Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
            : 'UTC';

        const response = await fetch('/api/assistant/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'approve',
            turnId: msg.turnId,
            originalPrompt: msg.originalPrompt || 'Approved AI Assistant action',
            approvedStepNumbers: stepNumbers,
            steps: stepsToSubmit.map((s) => ({
              stepNumber: s.stepNumber,
              actionType: s.actionType,
              label: s.label,
              description: s.description,
              targetResource: s.targetResource,
              config: s.config,
            })),
            timeZone,
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          let serverError = 'Could not execute the approved action.';
          try {
            const data = (await response.json()) as { error?: string };
            if (typeof data?.error === 'string' && data.error.trim()) {
              serverError = data.error;
            }
          } catch {
            // Non-JSON error body
          }
          throw new Error(serverError);
        }

        await consumeNdjsonStream(response, msg.id, { isApprovalRun: true });
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') {
          updateAssistantMessage(msg.id, (current) => ({
            ...current,
            status: 'blocked',
          }));
        } else {
          const friendly = formatUserFriendlyError(
            err,
            'Could not run the approved action. Please check your connection and try again.'
          );
          setErrorBanner(friendly);
          updateAssistantMessage(msg.id, (current) => ({
            ...current,
            status: 'error',
            text: friendly,
            approvals: (current.approvals ?? []).map((a) =>
              stepNumbers.includes(a.stepNumber) ? { ...a, status: 'failed' } : a
            ),
          }));
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setBusyApprovalKeys((prev) => {
          const next = new Set(prev);
          next.delete(approvalKey);
          return next;
        });
        setIsStreaming(false);
        setLiveStatus('');
      }
    },
    [busyApprovalKeys, isStreaming, consumeNdjsonStream, updateAssistantMessage]
  );

  const handleDeclineApproval = React.useCallback(
    (msgId: string, approval: AssistantApprovalRequest) => {
      updateAssistantMessage(msgId, (current) => {
        const nextApprovals = (current.approvals ?? []).map((a) =>
          a.id === approval.id ? { ...a, status: 'declined' as const } : a
        );
        const stillPending = nextApprovals.some((a) => a.status === 'pending');
        return {
          ...current,
          status: stillPending ? 'awaiting_approval' : 'completed',
          approvals: nextApprovals,
          steps: mergeStepUpdate(current.steps, {
            stepNumber: approval.stepNumber,
            actionType: approval.actionType,
            serviceId: approval.serviceId,
            label: approval.label,
            accessMode: 'write',
            status: 'skipped',
            detail: 'Skipped by you — no changes were made.',
          }),
        };
      });
    },
    [updateAssistantMessage]
  );

  const handleNewChat = React.useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setMessages([]);
    setInput('');
    setLiveStatus('');
    setErrorBanner(null);
    setIsStreaming(false);
    setBusyApprovalKeys(new Set());
  }, []);

  const handleStopStreaming = React.useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  };

  const hasMessages = messages.length > 0;

  return (
    <MotionConfig reducedMotion="user">
      <div className="min-h-dvh bg-canvas text-ink flex flex-col md:flex-row">
        {/* Desktop Sidebar */}
        <aside className="hidden md:flex md:w-60 lg:w-64 md:flex-col md:fixed md:inset-y-0 md:left-0 bg-surface border-r border-border z-30">
          <div className="flex h-14 items-center px-5 border-b border-border">
            <FlowPilotLogo variant="nav" />
          </div>

          <nav className="flex-1 px-3 py-5 space-y-1" aria-label="Primary">
            <Link
              href="/dashboard"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Home className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Home</span>
            </Link>

            <Link
              href="/assistant"
              aria-current="page"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold bg-surface-accent text-accent whitespace-nowrap transition-colors"
            >
              <MessageSquare className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>AI Assistant</span>
            </Link>

            <Link
              href="/create"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Sparkles className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Create with AI</span>
            </Link>

            <Link
              href="/dashboard?tab=automations"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Workflow className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Automations</span>
            </Link>

            <Link
              href="/dashboard?tab=activity"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Activity className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Activity</span>
            </Link>

            <Link
              href="/dashboard?tab=settings"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Settings className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              <span>Settings</span>
            </Link>

            <div className="pt-4 mt-4 border-t border-border space-y-1">
              <Link
                href="/library"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <BookOpen className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                <span>Library</span>
              </Link>
              <Link
                href="/connections"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <Link2 className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                <span>Connections</span>
              </Link>
              <Link
                href="/sheets"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <FileSpreadsheet className="h-[18px] w-[18px] shrink-0 text-sage" aria-hidden="true" />
                <span>Sheets Studio</span>
              </Link>
              <Link
                href="/foundation"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <Layers className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                <span>Design System</span>
              </Link>
            </div>
          </nav>

          <div className="border-t border-border p-4 space-y-3">
            <div className="min-w-0">
              <p className="truncate text-[13px] font-semibold text-ink">{displayName}</p>
              <p className="truncate text-[12px] text-ink-muted">{email}</p>
            </div>
            <LogoutButton fullWidth size="sm" />
          </div>
        </aside>

        {/* Main Chat Shell */}
        <div className="flex-1 flex flex-col md:pl-60 lg:pl-64 min-h-dvh min-w-0">
          {/* Compact Mobile Header (48px) */}
          <header className="sticky top-0 z-30 flex h-12 items-center justify-between gap-2 border-b border-border bg-canvas/95 backdrop-blur-md px-3 md:hidden">
            <div className="flex items-center gap-1 min-w-0">
              <Link
                href="/dashboard"
                aria-label="Back to dashboard"
                className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-ink-secondary hover:bg-surface-subtle hover:text-ink shrink-0 touch-manipulation"
              >
                <ArrowLeft className="h-4.5 w-4.5" aria-hidden="true" />
              </Link>
              <span className="truncate text-[15px] font-semibold text-ink">
                AI Assistant
              </span>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {hasMessages && (
                <button
                  type="button"
                  onClick={handleNewChat}
                  className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap cursor-pointer touch-manipulation"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>New</span>
                </button>
              )}
              <Link
                href="/connections"
                aria-label="Google connections"
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap touch-manipulation"
              >
                <Link2 className="h-4 w-4 text-accent" aria-hidden="true" />
                <span className="sr-only sm:not-sr-only">Connections</span>
              </Link>
            </div>
          </header>

          {/* Desktop Header */}
          <header className="hidden md:flex sticky top-0 z-20 h-14 items-center justify-between gap-6 border-b border-border bg-canvas/95 backdrop-blur-md px-6 lg:px-8">
            <div className="flex items-center gap-3 min-w-0">
              <h1 className="text-[15px] font-semibold text-ink whitespace-nowrap">
                AI Assistant
              </h1>
              <span className="text-border-strong" aria-hidden="true">
                ·
              </span>
              <p className="text-[13px] text-ink-muted truncate">
                One-off tasks across Gmail, Drive, Sheets &amp; Calendar
              </p>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <Link
                href="/create"
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <Sparkles className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <span>Automation Builder</span>
              </Link>
              {hasMessages && (
                <button
                  type="button"
                  onClick={handleNewChat}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-surface-subtle whitespace-nowrap transition-colors cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>New chat</span>
                </button>
              )}
            </div>
          </header>

          <div className="flex-1 flex min-w-0">
            {/* Scrollable Conversation Column */}
            <div className="flex-1 flex flex-col min-w-0">
              <ErrorBoundary
                title="AI Assistant ran into a problem"
                description="Your connected Google accounts are unaffected. Reset the view to start a new request."
                onReset={handleNewChat}
              >
                <main className="flex-1 w-full max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-8 space-y-6">
                  {!isEmailVerified && (
                    <AuthAlert
                      tone="info"
                      title="Verify your email address"
                      message="Check your inbox to verify your FlowPilot account email."
                    />
                  )}

                  {errorBanner && (
                    <AuthAlert
                      tone="error"
                      title="Request could not finish"
                      message={errorBanner}
                    />
                  )}

                  {/* Empty / Welcome State */}
                  {!hasMessages && (
                    <section className="pt-4 sm:pt-10 space-y-8">
                      <div className="space-y-3">
                        <h2 className="text-[28px] sm:text-[34px] font-semibold tracking-[-0.025em] leading-[1.15] text-ink">
                          What can I take off your plate?
                        </h2>
                        <p className="text-[15px] leading-[1.6] text-ink-secondary max-w-xl">
                          Give me an instruction and I&apos;ll get it done using smart defaults for sheet names, columns, and folders. I only ask when something truly needs your input or approval.
                        </p>
                      </div>

                      {/* Quiet Connected Accounts Summary (visible < xl; desktop rail covers xl+) */}
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-y border-border py-3.5 text-[13px] xl:hidden">
                        <span className="font-semibold text-ink">
                          Connected:
                        </span>
                        {connectedServices.length > 0 ? (
                          <span className="text-sage font-medium">
                            {connectedServices
                              .map((c) => SERVICE_DISPLAY_NAMES[c.serviceId] ?? c.serviceId)
                              .join(' · ')}
                          </span>
                        ) : (
                          <span className="text-ink-muted">
                            No Google accounts connected yet
                          </span>
                        )}
                        <Link
                          href="/connections"
                          className="ml-auto inline-flex min-h-[36px] items-center gap-1 font-semibold text-accent hover:underline whitespace-nowrap"
                        >
                          <span>Manage</span>
                          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </Link>
                      </div>

                      <div className="space-y-2.5">
                        <p className="text-[12px] font-semibold uppercase tracking-[0.06em] text-ink-muted">
                          Try asking
                        </p>
                        <div className="grid grid-cols-1 gap-2">
                          {ASSISTANT_EXAMPLE_PROMPTS.map((prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              onClick={() => void sendMessage(prompt)}
                              disabled={isStreaming}
                              className="group flex w-full min-h-[52px] items-center justify-between gap-4 rounded-xl border border-border bg-surface px-4 py-3 text-left text-[14px] font-medium text-ink hover:border-border-strong hover:bg-surface-subtle active:scale-[0.99] transition-[background-color,border-color,transform] duration-150 cursor-pointer touch-manipulation"
                            >
                              <span className="leading-[1.4]">{prompt}</span>
                              <ArrowUpRight
                                className="h-4 w-4 text-ink-muted group-hover:text-accent shrink-0 transition-colors"
                                aria-hidden="true"
                              />
                            </button>
                          ))}
                        </div>
                      </div>

                      <p className="text-[13px] text-ink-muted">
                        Want this to run automatically on a schedule or new email?{' '}
                        <Link
                          href="/create"
                          className="font-semibold text-ink hover:text-accent underline underline-offset-4"
                        >
                          Use the Automation Builder
                        </Link>
                        .
                      </p>
                    </section>
                  )}

                  {/* Conversation Thread */}
                  {hasMessages && (
                    <section
                      aria-label="Conversation"
                      className="space-y-7"
                    >
                      {messages.map((msg) => {
                        if (msg.role === 'user') {
                          return (
                            <div key={msg.id} className="flex justify-end">
                              <div className="max-w-[88%] sm:max-w-[78%] rounded-2xl rounded-br-md bg-surface-subtle px-4 py-3 text-[15px] leading-[1.55] text-ink">
                                <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                              </div>
                            </div>
                          );
                        }

                        const pendingApprovals = (msg.approvals ?? []).filter(
                          (a) => a.status === 'pending'
                        );
                        const serviceNames = (msg.requiredServices ?? [])
                          .map((id) => SERVICE_DISPLAY_NAMES[id] ?? id)
                          .join(' · ');

                        return (
                          <article key={msg.id} className="space-y-4">
                            <div className="flex items-center gap-2 text-[12px] font-semibold text-ink-muted">
                              <MessageSquare className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
                              <span className="text-ink">AI Assistant</span>
                              {serviceNames && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>{serviceNames}</span>
                                </>
                              )}
                            </div>

                            {/* Assistant Text */}
                            {msg.text ? (
                              <p
                                className={cn(
                                  'text-[15px] leading-[1.6] whitespace-pre-wrap break-words',
                                  msg.status === 'error' ? 'text-danger' : 'text-ink'
                                )}
                              >
                                {msg.text}
                              </p>
                            ) : msg.status === 'streaming' ? (
                              <div className="flex items-center gap-2.5 text-[14px] text-ink-muted">
                                <Loader2 className="h-4 w-4 animate-spin text-accent shrink-0" aria-hidden="true" />
                                <span>{liveStatus || 'Working on your request...'}</span>
                              </div>
                            ) : null}

                            {/* Missing / Unauthorized Services */}
                            {msg.missingServices && msg.missingServices.length > 0 && (
                              <div className="rounded-xl border border-border-strong bg-surface p-4 space-y-2.5">
                                <div className="flex items-start gap-2.5">
                                  <AlertTriangle
                                    className="h-4 w-4 text-accent mt-0.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <div className="space-y-1 min-w-0">
                                    <p className="text-[14px] font-semibold text-ink">
                                      Additional Google access required
                                    </p>
                                    <ul className="space-y-1 text-[13px] text-ink-secondary">
                                      {msg.missingServices.map((svc) => (
                                        <li key={svc.serviceId}>
                                          <span className="font-semibold text-ink">
                                            {svc.name}
                                          </span>
                                          :{' '}
                                          {svc.reason === 'not_connected'
                                            ? 'Not connected yet'
                                            : `Missing permission (${svc.missingScopes.join(', ')})`}
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                </div>
                                <Link
                                  href="/connections"
                                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface-subtle px-3 text-[13px] font-semibold text-ink hover:bg-surface transition-colors"
                                >
                                  <Link2 className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                                  <span>Connect in Google Connections</span>
                                </Link>
                              </div>
                            )}

                            {/* Live Step Execution Timeline */}
                            {msg.steps && msg.steps.length > 0 && (
                              <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
                                <div className="px-4 py-2.5 bg-surface-subtle/60 flex items-center justify-between text-[12px] font-semibold text-ink-muted">
                                  <span>Execution progress</span>
                                  <span className="font-mono tabular-nums">
                                    {msg.steps.filter((s) => s.status === 'completed').length}/
                                    {msg.steps.length} done
                                  </span>
                                </div>
                                {msg.steps.map((step) => {
                                  const meta = STEP_STATUS_META[step.status];
                                  return (
                                    <div
                                      key={step.stepNumber}
                                      className="px-4 py-3 flex items-start gap-3"
                                    >
                                      <div className="pt-0.5">{renderStepIcon(step.status)}</div>
                                      <div className="flex-1 min-w-0 space-y-0.5">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <p className="text-[14px] font-semibold text-ink leading-[1.35]">
                                            {step.label}
                                          </p>
                                          <span
                                            className={cn(
                                              'text-[12px] font-semibold whitespace-nowrap',
                                              meta.className
                                            )}
                                          >
                                            {meta.label}
                                          </span>
                                        </div>
                                        <p className="text-[12px] text-ink-muted flex flex-wrap items-center gap-x-2">
                                          <span>
                                            {SERVICE_DISPLAY_NAMES[step.serviceId] ??
                                              step.serviceId}
                                          </span>
                                          <span aria-hidden="true">·</span>
                                          <span>
                                            {step.accessMode === 'write'
                                              ? 'Modifies data'
                                              : 'Read only'}
                                          </span>
                                          {typeof step.itemsProcessed === 'number' &&
                                            step.itemsProcessed > 0 && (
                                              <>
                                                <span aria-hidden="true">·</span>
                                                <span className="font-mono tabular-nums">
                                                  {step.itemsProcessed} items
                                                </span>
                                              </>
                                            )}
                                        </p>
                                        {step.detail && (
                                          <p
                                            className={cn(
                                              'text-[13px] pt-0.5 leading-[1.45]',
                                              step.status === 'failed'
                                                ? 'text-danger'
                                                : 'text-ink-secondary'
                                            )}
                                          >
                                            {step.detail}
                                          </p>
                                        )}
                                        {step.status === 'failed' && step.recoveryHint && (
                                          <p className="text-[12px] text-ink-secondary pt-0.5 leading-[1.45]">
                                            {step.recoveryHint}
                                          </p>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}

                            {/* Approval Requests */}
                            {msg.approvals && msg.approvals.length > 0 && (
                              <div className="space-y-3">
                                {msg.approvals.map((approval) => {
                                  const isPending = approval.status === 'pending';
                                  const isBusy = busyApprovalKeys.has(
                                    `${msg.id}:${approval.stepNumber}`
                                  );

                                  return (
                                    <div
                                      key={approval.id}
                                      className={cn(
                                        'rounded-xl border p-4 space-y-3',
                                        isPending
                                          ? 'border-accent/35 bg-surface-accent/55'
                                          : 'border-border bg-surface-subtle/50'
                                      )}
                                    >
                                      <div className="flex items-start gap-2.5">
                                        <ShieldAlert
                                          className={cn(
                                            'h-4 w-4 mt-0.5 shrink-0',
                                            isPending ? 'text-accent' : 'text-ink-muted'
                                          )}
                                          aria-hidden="true"
                                        />
                                        <div className="min-w-0 space-y-1 flex-1">
                                          <div className="flex flex-wrap items-center justify-between gap-2">
                                            <p className="text-[14px] font-semibold text-ink">
                                              {approval.label}
                                            </p>
                                            <span className="text-[12px] font-semibold text-ink-muted capitalize">
                                              {approval.status === 'pending'
                                                ? `${approval.riskLevel} risk`
                                                : approval.status}
                                            </span>
                                          </div>
                                          <p className="text-[13px] text-ink-secondary leading-[1.5]">
                                            {approval.summary}
                                          </p>
                                          <p className="text-[12px] text-ink-muted">
                                            Target:{' '}
                                            <span className="font-medium text-ink">
                                              {approval.targetResource}
                                            </span>
                                          </p>
                                        </div>
                                      </div>

                                      {isPending && (
                                        <div className="flex flex-wrap items-center gap-2 pt-1">
                                          <button
                                            type="button"
                                            disabled={isStreaming || isBusy}
                                            onClick={() =>
                                              void handleApproveSteps(msg, [
                                                approval.stepNumber,
                                              ])
                                            }
                                            className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-accent px-4 text-[14px] font-semibold text-white hover:bg-accent-hover disabled:opacity-50 active:scale-[0.98] transition-[background-color,transform] duration-150 cursor-pointer touch-manipulation"
                                          >
                                            {isBusy && (
                                              <Loader2
                                                className="h-4 w-4 animate-spin"
                                                aria-hidden="true"
                                              />
                                            )}
                                            <span>Approve &amp; run</span>
                                          </button>
                                          <button
                                            type="button"
                                            disabled={isStreaming || isBusy}
                                            onClick={() =>
                                              handleDeclineApproval(msg.id, approval)
                                            }
                                            className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-border-strong bg-surface px-4 text-[14px] font-semibold text-ink hover:bg-surface-subtle disabled:opacity-50 active:scale-[0.98] transition-[background-color,transform] duration-150 cursor-pointer touch-manipulation"
                                          >
                                            Skip
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}

                                {pendingApprovals.length > 1 && (
                                  <button
                                    type="button"
                                    disabled={isStreaming}
                                    onClick={() =>
                                      void handleApproveSteps(
                                        msg,
                                        pendingApprovals.map((a) => a.stepNumber)
                                      )
                                    }
                                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-ink px-4 text-[14px] font-semibold text-white hover:opacity-90 disabled:opacity-50 cursor-pointer touch-manipulation"
                                  >
                                    Approve all {pendingApprovals.length} actions
                                  </button>
                                )}
                              </div>
                            )}

                            {/* Verified API Results */}
                            {msg.results && msg.results.length > 0 && (
                              <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
                                <div className="px-4 py-2.5 bg-surface-sage/70 flex items-center justify-between text-[12px] font-semibold text-sage">
                                  <span>Verified results</span>
                                  <span className="font-mono tabular-nums">
                                    {msg.results.length}
                                  </span>
                                </div>
                                {msg.results.map((item) => {
                                  const safeHref = sanitizeExternalHttpsUrl(item.href);
                                  return (
                                    <div
                                      key={item.id}
                                      className="px-4 py-3.5 flex items-start gap-3"
                                    >
                                      <GoogleServiceIcon
                                        serviceId={item.serviceId}
                                        className="h-4.5 w-4.5 mt-0.5 shrink-0"
                                      />
                                      <div className="flex-1 min-w-0 space-y-0.5">
                                        <div className="flex items-start justify-between gap-3">
                                          <p className="text-[14px] font-semibold text-ink leading-[1.35] break-words">
                                            {item.title}
                                          </p>
                                          <span className="text-[11px] font-semibold text-ink-muted whitespace-nowrap shrink-0">
                                            {RESULT_KIND_LABELS[item.kind]}
                                          </span>
                                        </div>
                                        {item.subtitle && (
                                          <p className="text-[13px] text-ink-secondary leading-[1.45] break-words">
                                            {item.subtitle}
                                          </p>
                                        )}
                                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-1">
                                          {item.meta && (
                                            <span className="text-[12px] text-ink-muted font-mono tabular-nums">
                                              {item.meta}
                                            </span>
                                          )}
                                          {safeHref && (
                                            <a
                                              href={safeHref}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="inline-flex min-h-[32px] items-center gap-1 text-[12px] font-semibold text-accent hover:underline"
                                            >
                                              <span>Open in Google</span>
                                              <ExternalLink
                                                className="h-3 w-3"
                                                aria-hidden="true"
                                              />
                                            </a>
                                          )}
                                        </div>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}

                            {/* Verified Outcome & Requirement Checklist */}
                            {msg.outcome &&
                              (msg.requirements?.length ||
                                msg.outcome.savedLocation ||
                                msg.outcome.links.length > 0 ||
                                msg.outcome.incomplete.length > 0) && (
                                <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
                                  <div
                                    className={cn(
                                      'px-4 py-2.5 flex items-center justify-between gap-2 text-[12px] font-semibold',
                                      msg.outcome.allRequirementsVerified
                                        ? 'bg-surface-sage/70 text-sage'
                                        : msg.outcome.incomplete.length > 0
                                          ? 'bg-surface-accent/55 text-accent'
                                          : 'bg-surface-subtle/60 text-ink-secondary'
                                    )}
                                  >
                                    <span>
                                      {msg.outcome.allRequirementsVerified
                                        ? 'All requirements verified'
                                        : msg.outcome.incomplete.length > 0
                                          ? 'Outcome summary · items pending or incomplete'
                                          : 'Outcome summary'}
                                    </span>
                                    {msg.requirements && msg.requirements.length > 0 && (
                                      <span className="font-mono tabular-nums whitespace-nowrap">
                                        {
                                          msg.requirements.filter(
                                            (r) => r.status === 'verified'
                                          ).length
                                        }
                                        /{msg.requirements.length} verified
                                      </span>
                                    )}
                                  </div>

                                  <div className="px-4 py-3.5 space-y-3 text-[13px]">
                                    <div className="space-y-0.5">
                                      <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-muted">
                                        Requested
                                      </p>
                                      <p className="text-ink leading-[1.45] break-words">
                                        {msg.outcome.requested}
                                      </p>
                                    </div>

                                    {msg.requirements && msg.requirements.length > 0 && (
                                      <div className="space-y-1.5">
                                        <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-muted">
                                          Verification checks
                                        </p>
                                        <ul className="space-y-1.5">
                                          {msg.requirements.map((check) => (
                                            <li
                                              key={check.id}
                                              className="flex items-start gap-2.5 leading-[1.4]"
                                            >
                                              {check.status === 'verified' ? (
                                                <CheckCircle2
                                                  className="h-4 w-4 text-sage mt-0.5 shrink-0"
                                                  aria-hidden="true"
                                                />
                                              ) : check.status === 'awaiting_approval' ? (
                                                <ShieldAlert
                                                  className="h-4 w-4 text-accent mt-0.5 shrink-0"
                                                  aria-hidden="true"
                                                />
                                              ) : check.status === 'blocked' ? (
                                                <Lock
                                                  className="h-4 w-4 text-ink-muted mt-0.5 shrink-0"
                                                  aria-hidden="true"
                                                />
                                              ) : (
                                                <XCircle
                                                  className="h-4 w-4 text-danger mt-0.5 shrink-0"
                                                  aria-hidden="true"
                                                />
                                              )}
                                              <div className="min-w-0 flex-1">
                                                <p className="font-medium text-ink break-words">
                                                  {check.requirement}
                                                </p>
                                                {check.evidence && (
                                                  <p className="text-[12px] text-ink-secondary break-words">
                                                    {check.evidence}
                                                  </p>
                                                )}
                                              </div>
                                            </li>
                                          ))}
                                        </ul>
                                      </div>
                                    )}

                                    {msg.outcome.savedLocation && (
                                      <div className="space-y-0.5">
                                        <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-muted">
                                          Saved in
                                        </p>
                                        <p className="font-medium text-ink break-words">
                                          {msg.outcome.savedLocation}
                                        </p>
                                      </div>
                                    )}

                                    {msg.outcome.incomplete.length > 0 && (
                                      <div className="space-y-1">
                                        <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-danger">
                                          Could not be completed
                                        </p>
                                        <ul className="space-y-1 text-[12px] text-danger leading-[1.45]">
                                          {msg.outcome.incomplete.map((item, idx) => (
                                            <li key={`${msg.id}:inc:${idx}`} className="break-words">
                                              {item}
                                            </li>
                                          ))}
                                        </ul>
                                      </div>
                                    )}

                                    {msg.outcome.links.length > 0 && (
                                      <div className="flex flex-wrap gap-2 pt-0.5">
                                        {msg.outcome.links.map((link) => {
                                          const safeHref = sanitizeExternalHttpsUrl(
                                            link.href
                                          );
                                          if (!safeHref) return null;
                                          return (
                                            <a
                                              key={safeHref}
                                              href={safeHref}
                                              target="_blank"
                                              rel="noopener noreferrer"
                                              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface-subtle px-3 text-[12px] font-semibold text-ink hover:bg-surface transition-colors touch-manipulation"
                                            >
                                              <span className="truncate max-w-[220px]">
                                                {link.label}
                                              </span>
                                              <ExternalLink
                                                className="h-3.5 w-3.5 text-accent shrink-0"
                                                aria-hidden="true"
                                              />
                                            </a>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              )}

                            {/* Safe Recovery Actions for Failed Turns */}
                            {msg.status === 'error' && msg.originalPrompt && (
                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                <button
                                  type="button"
                                  disabled={isStreaming}
                                  onClick={() => void sendMessage(msg.originalPrompt)}
                                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3.5 text-[13px] font-semibold text-ink hover:bg-surface-subtle disabled:opacity-50 transition-colors cursor-pointer touch-manipulation"
                                >
                                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                                  <span>Retry safely</span>
                                </button>
                                {(msg.steps ?? []).some(
                                  (s) => s.status === 'failed' && s.retryable === false
                                ) && (
                                  <Link
                                    href="/connections"
                                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface-subtle px-3.5 text-[13px] font-semibold text-ink hover:bg-surface transition-colors"
                                  >
                                    <Link2 className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                                    <span>Check connections</span>
                                  </Link>
                                )}
                              </div>
                            )}

                            {/* Essential Clarification Question (at most 1) */}
                            {msg.clarificationQuestions &&
                              msg.clarificationQuestions.length > 0 && (
                                <div className="rounded-xl border border-border bg-surface-subtle/70 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                                  <p className="text-[13px] font-medium text-ink leading-[1.45] flex-1 min-w-[200px]">
                                    {msg.clarificationQuestions[0]}
                                  </p>
                                  <button
                                    type="button"
                                    disabled={isStreaming}
                                    onClick={() => textareaRef.current?.focus()}
                                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-surface-subtle transition-colors cursor-pointer touch-manipulation shrink-0"
                                  >
                                    <span>Reply</span>
                                    <ArrowUpRight
                                      className="h-3.5 w-3.5 text-accent"
                                      aria-hidden="true"
                                    />
                                  </button>
                                </div>
                              )}
                          </article>
                        );
                      })}
                    </section>
                  )}

                  <div ref={bottomRef} className="h-1" />
                </main>
              </ErrorBoundary>

              {/* Sticky Bottom Composer */}
              <div className="sticky bottom-0 z-20 border-t border-border bg-canvas/95 backdrop-blur-md pb-safe">
                <div className="max-w-3xl mx-auto px-3 sm:px-6 lg:px-8 py-3 space-y-1.5">
                  {isStreaming && liveStatus && (
                    <div className="flex items-center gap-2 px-1 text-[12px] font-medium text-ink-muted">
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin text-accent shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">{liveStatus}</span>
                    </div>
                  )}

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void sendMessage();
                    }}
                    className="flex items-end gap-2 rounded-2xl border border-border-strong bg-surface p-2 focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15 transition-[border-color,box-shadow]"
                  >
                    <label htmlFor="assistant-composer" className="sr-only">
                      Ask AI Assistant
                    </label>
                    <textarea
                      id="assistant-composer"
                      ref={textareaRef}
                      rows={1}
                      value={input}
                      maxLength={MAX_INPUT_LENGTH}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={handleKeyDown}
                      placeholder="Ask FlowPilot to search Gmail, organise Drive, check Calendar…"
                      className="flex-1 min-h-[44px] max-h-[148px] resize-none bg-transparent px-2.5 py-2.5 text-[15px] leading-[1.45] text-ink placeholder:text-ink-muted focus:outline-none"
                    />

                    {isStreaming ? (
                      <button
                        type="button"
                        onClick={handleStopStreaming}
                        aria-label="Stop current request"
                        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-ink text-white hover:opacity-90 active:scale-[0.95] transition-[opacity,transform] cursor-pointer touch-manipulation"
                      >
                        <Square className="h-4 w-4 fill-current" aria-hidden="true" />
                      </button>
                    ) : (
                      <button
                        type="submit"
                        disabled={input.trim().length < 2}
                        aria-label="Send message"
                        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-accent text-white hover:bg-accent-hover disabled:bg-surface-subtle disabled:text-ink-muted active:scale-[0.95] transition-[background-color,color,transform] cursor-pointer disabled:cursor-not-allowed touch-manipulation"
                      >
                        <ArrowUp className="h-5 w-5" aria-hidden="true" />
                      </button>
                    )}
                  </form>

                  <p className="px-1 text-[11px] text-ink-muted flex items-center justify-between gap-2">
                    <span>
                      Sensitive Google actions always ask for approval first.
                    </span>
                    <span className="font-mono tabular-nums shrink-0">
                      {input.length}/{MAX_INPUT_LENGTH}
                    </span>
                  </p>
                </div>
              </div>
            </div>

            {/* Desktop Right Context Rail */}
            <aside className="hidden xl:flex xl:w-72 shrink-0 flex-col border-l border-border bg-surface/65 p-5 space-y-6">
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-ink-muted">
                    Google accounts
                  </h2>
                  <Link
                    href="/connections"
                    className="text-[12px] font-semibold text-accent hover:underline"
                  >
                    Manage
                  </Link>
                </div>

                <div className="divide-y divide-border rounded-xl border border-border bg-surface overflow-hidden">
                  {GOOGLE_INTEGRATIONS.map((integration) => {
                    const conn = connectionByService.get(integration.id);
                    const isConnected = conn?.status === 'connected';
                    return (
                      <div
                        key={integration.id}
                        className="flex items-center gap-3 px-3.5 py-2.5"
                      >
                        <GoogleServiceIcon
                          serviceId={integration.id}
                          className="h-4 w-4 shrink-0"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="text-[13px] font-semibold text-ink truncate">
                            {SERVICE_DISPLAY_NAMES[integration.id] ?? integration.name}
                          </p>
                          <p
                            className={cn(
                              'text-[11px] truncate',
                              isConnected ? 'text-sage font-medium' : 'text-ink-muted'
                            )}
                          >
                            {getConnectionLabel(conn)}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2.5 border-t border-border pt-5">
                <h2 className="text-[12px] font-semibold uppercase tracking-[0.06em] text-ink-muted">
                  How it stays safe
                </h2>
                <ul className="space-y-2 text-[12px] leading-[1.5] text-ink-secondary">
                  <li>Only approved FlowPilot Google actions can run—never arbitrary code.</li>
                  <li>Every request verifies your live OAuth permissions on the server.</li>
                  <li>Emails, deletions, and edits pause until you approve them.</li>
                </ul>
              </div>

              <div className="space-y-2 border-t border-border pt-5">
                <p className="text-[12px] font-semibold text-ink">
                  Need it to repeat automatically?
                </p>
                <p className="text-[12px] leading-[1.5] text-ink-muted">
                  Save recurring workflows with schedules and triggers in the Automation Builder.
                </p>
                <Link
                  href="/create"
                  className="inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-surface-subtle transition-colors"
                >
                  <Sparkles className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                  <span>Open Automation Builder</span>
                </Link>
              </div>
            </aside>
          </div>
        </div>
      </div>
    </MotionConfig>
  );
}
