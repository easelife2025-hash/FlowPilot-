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
  Clock,
  ExternalLink,
  FileSpreadsheet,
  Folder,
  History,
  Home,
  Layers,
  Link2,
  Loader2,
  Lock,
  MessageSquare,
  Mic,
  MicOff,
  MinusCircle,
  RotateCcw,
  Settings,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  Workflow,
  X,
  XCircle,
} from 'lucide-react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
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
  type AssistantConversationRecord,
  type AssistantConversationSummary,
  type AssistantErrorSource,
  type AssistantExecutionBreakdown,
  type AssistantExecutionRecord,
  type AssistantExecutionStage,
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
import {
  buildSpokenOutcomeSummary,
  SUPPORTED_VOICE_LANGUAGES,
} from '@/lib/assistant/voice-speech';
import { useVoiceAssistant } from '@/components/assistant/useVoiceAssistant';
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

const ERROR_SOURCE_LABELS: Record<AssistantErrorSource, string> = {
  gemini_ai: 'Gemini AI',
  gmail_api: 'Gmail API',
  drive_api: 'Google Drive API',
  sheets_api: 'Google Sheets API',
  calendar_api: 'Google Calendar API',
  oauth: 'OAuth Permissions',
  network: 'Network / Timeout',
  validation: 'Validation',
};

function isSpreadsheetSendApprovalItem(approval: AssistantApprovalRequest): boolean {
  if (approval.actionType !== 'gmail_send_email') return false;
  const text = `${approval.label} ${approval.summary}`.toLowerCase();
  const isThanks =
    /\b(thank|thanks|thanking|thank[- ]you|appreciation|grateful)\b/.test(text) &&
    !/\b(attach|attached|attachment|spreadsheet|workbook|xlsx|csv|excel)\b/.test(text);
  if (isThanks) return false;
  return /\b(spreadsheet|google\s+sheet|sheet|workbook|tracker|xlsx|csv|excel|attach)\b/.test(
    text
  );
}

function isThankYouFollowUpApprovalItem(approval: AssistantApprovalRequest): boolean {
  if (approval.actionType !== 'gmail_send_email') return false;
  const text = `${approval.label} ${approval.summary}`.toLowerCase();
  return (
    /\b(thank|thanks|thanking|thank[- ]you|appreciation|grateful)\b/.test(text) &&
    !/\b(attach|attached|attachment|spreadsheet|workbook|xlsx|csv|excel)\b/.test(text)
  );
}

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

function mergeStageUpdate(
  existing: AssistantExecutionStage[] | undefined,
  incoming: AssistantExecutionStage
): AssistantExecutionStage[] {
  const list = existing ? [...existing] : [];
  const idx = list.findIndex((item) => item.stageKey === incoming.stageKey);
  if (idx >= 0) {
    list[idx] = { ...list[idx], ...incoming };
    return list;
  }
  list.push(incoming);
  return list;
}

function mergeBreakdown(
  existing: AssistantExecutionBreakdown | undefined,
  incoming: AssistantExecutionBreakdown
): AssistantExecutionBreakdown {
  if (!existing) return incoming;

  const completedMap = new Map<string, AssistantExecutionBreakdown['completedActions'][number]>();
  for (const item of existing.completedActions) {
    completedMap.set(`${item.serviceId}:${item.label}`, item);
  }
  for (const item of incoming.completedActions) {
    completedMap.set(`${item.serviceId}:${item.label}`, item);
  }
  const newlyCompletedLabels = new Set(incoming.completedActions.map((i) => i.label));

  const failedMap = new Map<string, AssistantExecutionBreakdown['failedActions'][number]>();
  for (const item of existing.failedActions) {
    if (!newlyCompletedLabels.has(item.label)) {
      failedMap.set(`${item.serviceId}:${item.label}`, item);
    }
  }
  for (const item of incoming.failedActions) {
    failedMap.set(`${item.serviceId}:${item.label}`, item);
  }

  const skippedMap = new Map<string, AssistantExecutionBreakdown['skippedDuplicates'][number]>();
  for (const item of [...existing.skippedDuplicates, ...incoming.skippedDuplicates]) {
    skippedMap.set(`${item.serviceId}:${item.title}:${item.reason}`, item);
  }

  const allCompletedLabels = new Set(Array.from(completedMap.values()).map((i) => i.label));
  const pendingMap = new Map<string, AssistantExecutionBreakdown['pendingApprovals'][number]>();
  for (const item of [...existing.pendingApprovals, ...incoming.pendingApprovals]) {
    if (!allCompletedLabels.has(item.label)) {
      pendingMap.set(`${item.serviceId}:${item.label}`, item);
    }
  }

  const folderMap = new Map<string, AssistantExecutionBreakdown['destinationFolders'][number]>();
  for (const item of [...existing.destinationFolders, ...incoming.destinationFolders]) {
    folderMap.set(item.path, item);
  }

  const linkMap = new Map<string, AssistantExecutionBreakdown['resourceLinks'][number]>();
  for (const item of [...existing.resourceLinks, ...incoming.resourceLinks]) {
    if (!linkMap.has(item.href)) {
      linkMap.set(item.href, item);
    }
  }

  return {
    completedActions: Array.from(completedMap.values()),
    skippedDuplicates: Array.from(skippedMap.values()),
    failedActions: Array.from(failedMap.values()),
    pendingApprovals: Array.from(pendingMap.values()),
    destinationFolders: Array.from(folderMap.values()),
    resourceLinks: Array.from(linkMap.values()).slice(0, 10),
  };
}

function mergeVerificationForApprovalRun(params: {
  existingRequirements?: AssistantMessage['requirements'];
  existingOutcome?: AssistantMessage['outcome'];
  incomingRequirements: NonNullable<AssistantMessage['requirements']>;
  incomingOutcome: NonNullable<AssistantMessage['outcome']>;
  mergedResults?: AssistantResultItem[];
}): {
  requirements: NonNullable<AssistantMessage['requirements']>;
  outcome: NonNullable<AssistantMessage['outcome']>;
} {
  const existingReqs = params.existingRequirements ?? [];
  const mergedMap = new Map<string, NonNullable<AssistantMessage['requirements']>[number]>();

  for (const req of existingReqs) {
    mergedMap.set(req.requirement.toLowerCase(), req);
  }
  for (const req of params.incomingRequirements) {
    const key = req.requirement.toLowerCase();
    const prev = mergedMap.get(key);
    // Preserve an already-verified requirement when a subsequent incremental
    // approval run executes only the remaining steps.
    if (prev?.status === 'verified' && req.status !== 'verified') {
      continue;
    }
    mergedMap.set(key, req);
  }

  const requirements = Array.from(mergedMap.values());
  const completed = requirements
    .filter((r) => r.status === 'verified')
    .map((r) => (r.evidence ? `${r.requirement} (${r.evidence})` : r.requirement));
  const incomplete = requirements
    .filter((r) => r.status !== 'verified')
    .map((r) => (r.evidence ? `${r.requirement} — ${r.evidence}` : r.requirement));

  const linkMap = new Map<string, { label: string; href: string }>();
  for (const link of [
    ...(params.existingOutcome?.links ?? []),
    ...params.incomingOutcome.links,
  ]) {
    if (!linkMap.has(link.href)) {
      linkMap.set(link.href, link);
    }
  }
  for (const item of params.mergedResults ?? []) {
    const safe = sanitizeExternalHttpsUrl(item.href);
    if (!safe || linkMap.has(safe)) continue;
    const prefix =
      item.kind === 'sheet_summary'
        ? 'Open Sheet: '
        : item.kind === 'file'
          ? 'Open File: '
          : item.kind === 'email'
            ? 'Open Email: '
            : item.kind === 'calendar_event'
              ? 'Open Event: '
              : 'Open: ';
    linkMap.set(safe, { label: `${prefix}${item.title}`, href: safe });
  }

  return {
    requirements,
    outcome: {
      requested: params.incomingOutcome.requested || params.existingOutcome?.requested || '',
      completed,
      ...(params.incomingOutcome.savedLocation || params.existingOutcome?.savedLocation
        ? {
            savedLocation:
              params.incomingOutcome.savedLocation || params.existingOutcome?.savedLocation,
          }
        : {}),
      links: Array.from(linkMap.values()).slice(0, 6),
      incomplete,
      allRequirementsVerified: incomplete.length === 0 && completed.length > 0,
    },
  };
}

function formatRelativeTime(timestampMs: number): string {
  const diffMs = Math.max(0, Date.now() - timestampMs);
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(timestampMs));
  } catch {
    return new Date(timestampMs).toISOString().slice(0, 16).replace('T', ' ');
  }
}

function hasBreakdownContent(breakdown?: AssistantExecutionBreakdown): boolean {
  if (!breakdown) return false;
  return (
    breakdown.completedActions.length > 0 ||
    breakdown.skippedDuplicates.length > 0 ||
    breakdown.failedActions.length > 0 ||
    breakdown.pendingApprovals.length > 0 ||
    breakdown.destinationFolders.length > 0 ||
    breakdown.resourceLinks.length > 0
  );
}

function renderStageIcon(status: AssistantExecutionStage['status']) {
  switch (status) {
    case 'in_progress':
      return <Loader2 className="h-4 w-4 text-accent animate-spin shrink-0" aria-hidden="true" />;
    case 'completed':
      return <CheckCircle2 className="h-4 w-4 text-sage shrink-0" aria-hidden="true" />;
    case 'failed':
      return <XCircle className="h-4 w-4 text-danger shrink-0" aria-hidden="true" />;
    case 'skipped':
      return <MinusCircle className="h-4 w-4 text-ink-muted shrink-0" aria-hidden="true" />;
  }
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

const EXECUTION_STATUS_META: Record<
  AssistantExecutionRecord['status'],
  { label: string; className: string }
> = {
  completed: { label: 'Completed', className: 'text-sage' },
  awaiting_approval: { label: 'Approval needed', className: 'text-accent' },
  blocked: { label: 'Blocked', className: 'text-ink-muted' },
  error: { label: 'Failed', className: 'text-danger' },
};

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
  const [conversationId, setConversationId] = React.useState<string | null>(null);
  const [input, setInput] = React.useState(initialPrompt);
  const [isStreaming, setIsStreaming] = React.useState(false);
  const [liveStatus, setLiveStatus] = React.useState<string>('');
  const [errorBanner, setErrorBanner] = React.useState<string | null>(null);
  const [busyApprovalKeys, setBusyApprovalKeys] = React.useState<Set<string>>(
    () => new Set()
  );

  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [historyTab, setHistoryTab] = React.useState<'conversations' | 'executions'>(
    'conversations'
  );
  const [historyLoading, setHistoryLoading] = React.useState(false);
  const [historyError, setHistoryError] = React.useState<string | null>(null);
  const [conversationList, setConversationList] = React.useState<
    AssistantConversationSummary[]
  >([]);
  const [executionList, setExecutionList] = React.useState<
    AssistantExecutionRecord[]
  >([]);
  const [loadingConversationId, setLoadingConversationId] = React.useState<string | null>(
    null
  );
  const [deletingConversationId, setDeletingConversationId] = React.useState<
    string | null
  >(null);

  const abortRef = React.useRef<AbortController | null>(null);
  const abortReasonRef = React.useRef<'user' | 'timeout' | null>(null);
  const streamWatchdogRef = React.useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const bottomRef = React.useRef<HTMLDivElement | null>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const pendingAutoSpeakMsgIdRef = React.useRef<string | null>(null);
  const sendMessageRef = React.useRef<((rawText?: string) => Promise<void>) | null>(null);

  const handleVoiceTranscriptChange = React.useCallback((nextText: string) => {
    setInput(nextText);
  }, []);

  const handleVoiceUtteranceComplete = React.useCallback((spokenText: string) => {
    void sendMessageRef.current?.(spokenText);
  }, []);

  const voice = useVoiceAssistant({
    currentInput: input,
    maxLength: MAX_INPUT_LENGTH,
    disabled: isStreaming,
    onTranscriptChange: handleVoiceTranscriptChange,
    onUtteranceComplete: handleVoiceUtteranceComplete,
  });
  const {
    speakReplies: voiceSpeakReplies,
    synthesisSupported: voiceSynthesisSupported,
    speakText: voiceSpeakText,
    cancelListening: voiceCancelListening,
    stopSpeaking: voiceStopSpeaking,
  } = voice;

  const clearStreamWatchdog = React.useCallback(() => {
    if (streamWatchdogRef.current) {
      clearTimeout(streamWatchdogRef.current);
      streamWatchdogRef.current = null;
    }
  }, []);

  const armStreamWatchdog = React.useCallback(
    (controller: AbortController, timeoutMs = 35_000) => {
      clearStreamWatchdog();
      streamWatchdogRef.current = setTimeout(() => {
        if (abortRef.current === controller) {
          abortReasonRef.current = 'timeout';
          controller.abort();
        }
      }, timeoutMs);
    },
    [clearStreamWatchdog]
  );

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
      clearStreamWatchdog();
      abortReasonRef.current = 'user';
      abortRef.current?.abort();
    };
  }, [clearStreamWatchdog]);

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

  const fetchHistory = React.useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const response = await fetch('/api/assistant/history', {
        method: 'GET',
        cache: 'no-store',
      });
      if (!response.ok) {
        let msg = 'Could not load assistant history.';
        try {
          const data = (await response.json()) as { error?: string };
          if (typeof data?.error === 'string' && data.error.trim()) msg = data.error;
        } catch {
          // Ignore non-JSON error body
        }
        throw new Error(msg);
      }
      const data = (await response.json()) as {
        conversations?: AssistantConversationSummary[];
        executions?: AssistantExecutionRecord[];
      };
      setConversationList(Array.isArray(data.conversations) ? data.conversations : []);
      setExecutionList(Array.isArray(data.executions) ? data.executions : []);
    } catch (err) {
      setHistoryError(
        formatUserFriendlyError(err, 'Could not load previous conversations right now.')
      );
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const handleOpenHistory = React.useCallback(() => {
    setHistoryOpen(true);
    void fetchHistory();
  }, [fetchHistory]);

  const handleLoadConversation = React.useCallback(async (targetId: string) => {
    setLoadingConversationId(targetId);
    setHistoryError(null);
    try {
      const response = await fetch(
        `/api/assistant/history?conversationId=${encodeURIComponent(targetId)}`,
        { method: 'GET', cache: 'no-store' }
      );
      if (!response.ok) {
        throw new Error('Could not open that conversation.');
      }
      const data = (await response.json()) as {
        conversation?: AssistantConversationRecord;
      };
      if (data.conversation && Array.isArray(data.conversation.messages)) {
        clearStreamWatchdog();
        abortReasonRef.current = 'user';
        abortRef.current?.abort();
        abortRef.current = null;
        setIsStreaming(false);
        setLiveStatus('');
        setErrorBanner(null);
        setConversationId(data.conversation.id);
        setMessages(data.conversation.messages);
        setHistoryOpen(false);
      }
    } catch (err) {
      setHistoryError(
        formatUserFriendlyError(err, 'Could not open that conversation right now.')
      );
    } finally {
      setLoadingConversationId(null);
    }
  }, [clearStreamWatchdog]);

  const handleDeleteConversation = React.useCallback(
    async (targetId: string) => {
      setDeletingConversationId(targetId);
      setHistoryError(null);
      try {
        const response = await fetch(
          `/api/assistant/history?conversationId=${encodeURIComponent(targetId)}`,
          { method: 'DELETE' }
        );
        if (!response.ok) {
          throw new Error('Could not delete that conversation.');
        }
        setConversationList((prev) => prev.filter((item) => item.id !== targetId));
        if (conversationId === targetId) {
          setConversationId(null);
          setMessages([]);
        }
      } catch (err) {
        setHistoryError(
          formatUserFriendlyError(err, 'Could not delete that conversation right now.')
        );
      } finally {
        setDeletingConversationId(null);
      }
    },
    [conversationId]
  );

  const consumeNdjsonStream = React.useCallback(
    async (
      response: Response,
      assistantMsgId: string,
      options?: { isApprovalRun?: boolean; onChunk?: () => void }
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
          case 'conversation':
            setConversationId(event.conversationId);
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              conversationId: event.conversationId,
            }));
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
          case 'stage':
            setLiveStatus(event.stage.label);
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              stages: mergeStageUpdate(msg.stages, event.stage),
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
          case 'breakdown':
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              breakdown: options?.isApprovalRun
                ? mergeBreakdown(msg.breakdown, event.breakdown)
                : event.breakdown,
            }));
            break;
          case 'verification':
            updateAssistantMessage(assistantMsgId, (msg) => {
              if (!options?.isApprovalRun) {
                return {
                  ...msg,
                  requirements: event.requirements,
                  outcome: event.outcome,
                };
              }
              const merged = mergeVerificationForApprovalRun({
                existingRequirements: msg.requirements,
                existingOutcome: msg.outcome,
                incomingRequirements: event.requirements,
                incomingOutcome: event.outcome,
                mergedResults: msg.results,
              });
              return {
                ...msg,
                requirements: merged.requirements,
                outcome: merged.outcome,
              };
            });
            break;
          case 'done':
            sawTerminalEvent = true;
            if (event.conversationId) {
              setConversationId(event.conversationId);
            }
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
              const allStepsDone =
                Boolean(options?.isApprovalRun) &&
                (msg.steps?.length ?? 0) > 0 &&
                (msg.steps ?? []).every((s) => s.status === 'completed') &&
                !(updatedApprovals ?? []).some((a) => a.status === 'pending' || a.status === 'failed');
              const allVerifiedAfterMerge =
                allStepsDone &&
                (!msg.outcome || msg.outcome.allRequirementsVerified);
              return {
                ...msg,
                status: allVerifiedAfterMerge ? 'completed' : event.status,
                text:
                  allVerifiedAfterMerge && event.status === 'error'
                    ? `Done — completed all ${msg.steps?.length ?? 0} steps and verified ${msg.outcome?.completed.length ?? msg.results?.length ?? 0} results.`
                    : event.summary || msg.text,
                approvals: updatedApprovals,
                ...(event.executionId ? { executionId: event.executionId } : {}),
                ...(event.conversationId ? { conversationId: event.conversationId } : {}),
                ...(typeof event.deduplicatedFromExisting === 'boolean'
                  ? { deduplicatedFromExisting: event.deduplicatedFromExisting }
                  : {}),
                ...(typeof event.occurrenceCount === 'number'
                  ? { occurrenceCount: event.occurrenceCount }
                  : {}),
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
        options?.onChunk?.();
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
      abortReasonRef.current = null;
      abortRef.current = controller;
      armStreamWatchdog(controller, 35_000);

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
            ...(conversationId ? { conversationId } : {}),
          }),
          signal: controller.signal,
        });

        armStreamWatchdog(controller, 40_000);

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

        await consumeNdjsonStream(response, assistantMsgId, {
          onChunk: () => armStreamWatchdog(controller, 40_000),
        });
        if (historyOpen) {
          void fetchHistory();
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') {
          if (abortReasonRef.current === 'timeout') {
            const timeoutMessage =
              'FlowPilot took too long to respond on this connection. No unverified action was marked done — please check your internet connection and retry safely.';
            setErrorBanner(timeoutMessage);
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              status: 'error',
              text: timeoutMessage,
            }));
          } else {
            updateAssistantMessage(assistantMsgId, (msg) => ({
              ...msg,
              status: 'blocked',
              text: msg.text || 'Stopped before finishing.',
            }));
          }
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
        clearStreamWatchdog();
        if (abortRef.current === controller) {
          abortRef.current = null;
          abortReasonRef.current = null;
        }
        pendingAutoSpeakMsgIdRef.current = assistantMsgId;
        setIsStreaming(false);
        setLiveStatus('');
      }
    },
    [
      input,
      isStreaming,
      messages,
      conversationId,
      historyOpen,
      fetchHistory,
      consumeNdjsonStream,
      updateAssistantMessage,
      armStreamWatchdog,
      clearStreamWatchdog,
    ]
  );

  React.useEffect(() => {
    sendMessageRef.current = sendMessage;
  }, [sendMessage]);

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
      abortReasonRef.current = null;
      abortRef.current = controller;
      armStreamWatchdog(controller, 45_000);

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
            ...(msg.conversationId || conversationId
              ? { conversationId: msg.conversationId || conversationId }
              : {}),
          }),
          signal: controller.signal,
        });

        armStreamWatchdog(controller, 45_000);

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

        await consumeNdjsonStream(response, msg.id, {
          isApprovalRun: true,
          onChunk: () => armStreamWatchdog(controller, 45_000),
        });
        if (historyOpen) {
          void fetchHistory();
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') {
          if (abortReasonRef.current === 'timeout') {
            const timeoutMessage =
              'The approved action took too long to respond on this connection. Check your Sent folder or Google Sheets before retrying safely.';
            setErrorBanner(timeoutMessage);
            updateAssistantMessage(msg.id, (current) => ({
              ...current,
              status: 'error',
              text: timeoutMessage,
              approvals: (current.approvals ?? []).map((a) =>
                stepNumbers.includes(a.stepNumber) ? { ...a, status: 'failed' } : a
              ),
            }));
          } else {
            updateAssistantMessage(msg.id, (current) => ({
              ...current,
              status: 'blocked',
            }));
          }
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
        clearStreamWatchdog();
        if (abortRef.current === controller) {
          abortRef.current = null;
          abortReasonRef.current = null;
        }
        setBusyApprovalKeys((prev) => {
          const next = new Set(prev);
          next.delete(approvalKey);
          return next;
        });
        pendingAutoSpeakMsgIdRef.current = msg.id;
        setIsStreaming(false);
        setLiveStatus('');
      }
    },
    [
      busyApprovalKeys,
      isStreaming,
      conversationId,
      historyOpen,
      fetchHistory,
      consumeNdjsonStream,
      updateAssistantMessage,
      armStreamWatchdog,
      clearStreamWatchdog,
    ]
  );

  // Speak completed live turns automatically when Voice replies is turned on.
  React.useEffect(() => {
    if (isStreaming || !pendingAutoSpeakMsgIdRef.current) return;
    const targetId = pendingAutoSpeakMsgIdRef.current;
    pendingAutoSpeakMsgIdRef.current = null;
    if (!voiceSpeakReplies || !voiceSynthesisSupported) return;
    const targetMsg = messages.find((m) => m.id === targetId);
    if (!targetMsg || targetMsg.role !== 'assistant' || targetMsg.status === 'streaming') {
      return;
    }
    const spoken = buildSpokenOutcomeSummary(targetMsg);
    if (spoken) {
      voiceSpeakText(spoken, targetMsg.id);
    }
  }, [isStreaming, messages, voiceSpeakReplies, voiceSynthesisSupported, voiceSpeakText]);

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
    clearStreamWatchdog();
    pendingAutoSpeakMsgIdRef.current = null;
    voiceCancelListening();
    voiceStopSpeaking();
    abortReasonRef.current = 'user';
    abortRef.current?.abort();
    abortRef.current = null;
    setMessages([]);
    setConversationId(null);
    setInput('');
    setLiveStatus('');
    setErrorBanner(null);
    setIsStreaming(false);
    setBusyApprovalKeys(new Set());
  }, [clearStreamWatchdog, voiceCancelListening, voiceStopSpeaking]);

  const handleStopStreaming = React.useCallback(() => {
    clearStreamWatchdog();
    pendingAutoSpeakMsgIdRef.current = null;
    voiceStopSpeaking();
    abortReasonRef.current = 'user';
    abortRef.current?.abort();
  }, [clearStreamWatchdog, voiceStopSpeaking]);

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

            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={handleOpenHistory}
                aria-label="Open history"
                className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-ink-secondary hover:bg-surface-subtle hover:text-ink cursor-pointer touch-manipulation"
              >
                <History className="h-4.5 w-4.5" aria-hidden="true" />
              </button>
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
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg px-2 text-[13px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap touch-manipulation"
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

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleOpenHistory}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors cursor-pointer"
              >
                <History className="h-3.5 w-3.5" aria-hidden="true" />
                <span>History</span>
              </button>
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
                          Type or tap the microphone to speak an instruction. I&apos;ll get it done using smart defaults for sheet names, columns, and folders, and only ask when something needs your input or approval.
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
                            <div className="flex items-center justify-between gap-2 text-[12px] font-semibold text-ink-muted">
                              <div className="flex items-center gap-2 min-w-0">
                                <MessageSquare className="h-3.5 w-3.5 text-accent shrink-0" aria-hidden="true" />
                                <span className="text-ink">AI Assistant</span>
                                {serviceNames && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span className="truncate">{serviceNames}</span>
                                  </>
                                )}
                              </div>
                              {voice.synthesisSupported &&
                                msg.status !== 'streaming' &&
                                buildSpokenOutcomeSummary(msg).length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (voice.speakingMessageId === msg.id) {
                                        voice.stopSpeaking();
                                      } else {
                                        voice.speakText(buildSpokenOutcomeSummary(msg), msg.id);
                                      }
                                    }}
                                    aria-label={
                                      voice.speakingMessageId === msg.id
                                        ? 'Stop reading response aloud'
                                        : 'Read response aloud'
                                    }
                                    className="inline-flex min-h-[32px] items-center gap-1 rounded-lg px-2 text-[12px] font-medium text-ink-muted hover:bg-surface-subtle hover:text-ink transition-colors cursor-pointer touch-manipulation shrink-0"
                                  >
                                    {voice.speakingMessageId === msg.id ? (
                                      <>
                                        <Square className="h-3 w-3 fill-current text-accent" aria-hidden="true" />
                                        <span className="text-accent">Stop</span>
                                      </>
                                    ) : (
                                      <>
                                        <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                                        <span className="hidden sm:inline">Listen</span>
                                      </>
                                    )}
                                  </button>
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

                            {/* Real-Time Backend Progress Stages */}
                            {msg.stages && msg.stages.length > 0 && (
                              <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
                                <div className="px-4 py-2.5 bg-surface-subtle/60 flex items-center justify-between gap-2 text-[12px] font-semibold text-ink-muted">
                                  <span>Live execution progress</span>
                                  <span className="font-mono tabular-nums whitespace-nowrap">
                                    {msg.stages.filter((s) => s.status === 'completed').length}/
                                    {msg.stages.length}
                                  </span>
                                </div>
                                <ol className="divide-y divide-border">
                                  {msg.stages.map((stage, idx) => (
                                    <li
                                      key={stage.id || `${stage.stageKey}_${idx}`}
                                      className="px-4 py-2.5 flex items-start gap-3"
                                    >
                                      <div className="pt-0.5">{renderStageIcon(stage.status)}</div>
                                      <div className="flex-1 min-w-0 space-y-0.5">
                                        <p className="text-[13px] font-medium text-ink leading-[1.35]">
                                          <span className="font-mono tabular-nums text-ink-muted mr-1.5">
                                            {idx + 1}.
                                          </span>
                                          {stage.label}
                                        </p>
                                        {stage.detail && (
                                          <p
                                            className={cn(
                                              'text-[12px] leading-[1.4] break-words',
                                              stage.status === 'failed'
                                                ? 'text-danger'
                                                : 'text-ink-secondary'
                                            )}
                                          >
                                            {stage.detail}
                                          </p>
                                        )}
                                      </div>
                                    </li>
                                  ))}
                                </ol>
                              </div>
                            )}

                            {/* Step Execution Breakdown */}
                            {msg.steps && msg.steps.length > 0 && (
                              <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
                                <div className="px-4 py-2.5 bg-surface-subtle/60 flex items-center justify-between text-[12px] font-semibold text-ink-muted">
                                  <span>Action steps</span>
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
                                        {step.status === 'failed' && step.errorSource && (
                                          <p className="text-[11px] font-medium text-ink-muted pt-0.5">
                                            Source: {ERROR_SOURCE_LABELS[step.errorSource] ?? step.errorSource}
                                            {typeof step.errorStatus === 'number'
                                              ? ` · HTTP ${step.errorStatus}`
                                              : ''}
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
                                {(() => {
                                  const allApprovals = msg.approvals ?? [];
                                  const unverifiedSpreadsheetApproval = allApprovals.find(
                                    (a) => {
                                      if (!isSpreadsheetSendApprovalItem(a)) return false;
                                      const matched = msg.steps?.find(
                                        (s) => s.stepNumber === a.stepNumber
                                      );
                                      const effectiveStatus = matched?.status ?? a.status;
                                      return effectiveStatus !== 'completed';
                                    }
                                  );

                                  return allApprovals.map((approval) => {
                                    const isPending = approval.status === 'pending';
                                    const isFailed = approval.status === 'failed';
                                    const isBusy = busyApprovalKeys.has(
                                      `${msg.id}:${approval.stepNumber}`
                                    );
                                    const blockedBySpreadsheetSend =
                                      isPending &&
                                      isThankYouFollowUpApprovalItem(approval) &&
                                      Boolean(unverifiedSpreadsheetApproval) &&
                                      unverifiedSpreadsheetApproval?.stepNumber !==
                                        approval.stepNumber;
                                    const matchedStep = msg.steps?.find(
                                      (s) => s.stepNumber === approval.stepNumber
                                    );

                                    return (
                                      <div
                                        key={approval.id}
                                        className={cn(
                                          'rounded-xl border p-4 space-y-3',
                                          isFailed
                                            ? 'border-danger/35 bg-surface-subtle/60'
                                            : blockedBySpreadsheetSend
                                              ? 'border-border bg-surface-subtle/60'
                                              : isPending
                                                ? 'border-accent/35 bg-surface-accent/55'
                                                : 'border-border bg-surface-subtle/50'
                                        )}
                                      >
                                        <div className="flex items-start gap-2.5">
                                          <ShieldAlert
                                            className={cn(
                                              'h-4 w-4 mt-0.5 shrink-0',
                                              isFailed
                                                ? 'text-danger'
                                                : blockedBySpreadsheetSend
                                                  ? 'text-ink-muted'
                                                  : isPending
                                                    ? 'text-accent'
                                                    : 'text-ink-muted'
                                            )}
                                            aria-hidden="true"
                                          />
                                          <div className="min-w-0 space-y-1 flex-1">
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                              <p className="text-[14px] font-semibold text-ink">
                                                {approval.label}
                                              </p>
                                              <span
                                                className={cn(
                                                  'text-[12px] font-semibold capitalize',
                                                  isFailed ? 'text-danger' : 'text-ink-muted'
                                                )}
                                              >
                                                {blockedBySpreadsheetSend
                                                  ? 'Waiting'
                                                  : approval.status === 'pending'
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
                                            {blockedBySpreadsheetSend && (
                                              <p className="text-[12px] text-ink-secondary pt-0.5 leading-[1.45]">
                                                Blocked until &ldquo;{unverifiedSpreadsheetApproval?.label}&rdquo; succeeds and is verified.
                                              </p>
                                            )}
                                            {isFailed && matchedStep?.errorSource && (
                                              <p className="text-[11px] font-medium text-ink-muted pt-0.5">
                                                Source: {ERROR_SOURCE_LABELS[matchedStep.errorSource] ?? matchedStep.errorSource}
                                                {typeof matchedStep.errorStatus === 'number'
                                                  ? ` · HTTP ${matchedStep.errorStatus}`
                                                  : ''}
                                              </p>
                                            )}
                                          </div>
                                        </div>

                                        {isPending && (
                                          <div className="flex flex-wrap items-center gap-2 pt-1">
                                            <button
                                              type="button"
                                              disabled={
                                                isStreaming ||
                                                isBusy ||
                                                blockedBySpreadsheetSend
                                              }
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

                                        {isFailed && msg.turnId && msg.plannedSteps && (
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
                                              {isBusy ? (
                                                <Loader2
                                                  className="h-4 w-4 animate-spin"
                                                  aria-hidden="true"
                                                />
                                              ) : (
                                                <RotateCcw
                                                  className="h-4 w-4"
                                                  aria-hidden="true"
                                                />
                                              )}
                                              <span>Retry safely</span>
                                            </button>
                                          </div>
                                        )}
                                      </div>
                                    );
                                  });
                                })()}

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

                            {/* Execution Breakdown Card */}
                            {hasBreakdownContent(msg.breakdown) && msg.breakdown && (
                              <div className="rounded-xl border border-border bg-surface divide-y divide-border overflow-hidden">
                                <div className="px-4 py-2.5 bg-surface-subtle/60 flex flex-wrap items-center justify-between gap-2 text-[12px] font-semibold text-ink-muted">
                                  <span>Execution summary</span>
                                  {msg.deduplicatedFromExisting &&
                                    typeof msg.occurrenceCount === 'number' &&
                                    msg.occurrenceCount > 1 && (
                                      <span className="text-[11px] font-medium text-ink-muted">
                                        Checked {msg.occurrenceCount}× · existing history entry updated
                                      </span>
                                    )}
                                </div>

                                <div className="px-4 py-3.5 space-y-3.5 text-[13px]">
                                  {msg.breakdown.completedActions.length > 0 && (
                                    <div className="space-y-1.5">
                                      <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-sage">
                                        Completed actions
                                      </p>
                                      <ul className="space-y-1.5">
                                        {msg.breakdown.completedActions.map((item, idx) => (
                                          <li
                                            key={`${msg.id}:done:${idx}`}
                                            className="flex items-start gap-2 leading-[1.4]"
                                          >
                                            <CheckCircle2
                                              className="h-4 w-4 text-sage mt-0.5 shrink-0"
                                              aria-hidden="true"
                                            />
                                            <div className="min-w-0 flex-1">
                                              <p className="font-medium text-ink break-words">
                                                {item.label}
                                                {typeof item.count === 'number' && item.count > 0 && (
                                                  <span className="ml-1.5 font-mono text-[12px] text-ink-muted tabular-nums">
                                                    ({item.count})
                                                  </span>
                                                )}
                                              </p>
                                              {item.detail && (
                                                <p className="text-[12px] text-ink-secondary break-words">
                                                  {item.detail}
                                                </p>
                                              )}
                                            </div>
                                          </li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}

                                  {msg.breakdown.skippedDuplicates.length > 0 && (
                                    <div className="space-y-1.5">
                                      <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-muted">
                                        Skipped duplicate items ({msg.breakdown.skippedDuplicates.length})
                                      </p>
                                      <ul className="space-y-1.5">
                                        {msg.breakdown.skippedDuplicates.map((item, idx) => (
                                          <li
                                            key={`${msg.id}:skip:${idx}`}
                                            className="flex items-start gap-2 leading-[1.4]"
                                          >
                                            <MinusCircle
                                              className="h-4 w-4 text-ink-muted mt-0.5 shrink-0"
                                              aria-hidden="true"
                                            />
                                            <div className="min-w-0 flex-1">
                                              <p className="font-medium text-ink break-words">
                                                {item.title}
                                              </p>
                                              <p className="text-[12px] text-ink-secondary break-words">
                                                {item.reason}
                                              </p>
                                            </div>
                                          </li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}

                                  {msg.breakdown.failedActions.length > 0 && (
                                    <div className="space-y-1.5">
                                      <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-danger">
                                        Failed actions ({msg.breakdown.failedActions.length})
                                      </p>
                                      <ul className="space-y-1.5">
                                        {msg.breakdown.failedActions.map((item, idx) => (
                                          <li
                                            key={`${msg.id}:fail:${idx}`}
                                            className="flex items-start gap-2 leading-[1.4]"
                                          >
                                            <XCircle
                                              className="h-4 w-4 text-danger mt-0.5 shrink-0"
                                              aria-hidden="true"
                                            />
                                            <div className="min-w-0 flex-1">
                                              <p className="font-medium text-ink break-words">
                                                {item.label}
                                              </p>
                                              <p className="text-[12px] text-danger break-words">
                                                {item.detail}
                                              </p>
                                              {item.errorSource && (
                                                <p className="text-[11px] font-medium text-ink-muted">
                                                  Source: {ERROR_SOURCE_LABELS[item.errorSource] ?? item.errorSource}
                                                  {typeof item.errorStatus === 'number'
                                                    ? ` · HTTP ${item.errorStatus}`
                                                    : ''}
                                                </p>
                                              )}
                                              {item.recoveryHint && (
                                                <p className="text-[12px] text-ink-secondary break-words">
                                                  {item.recoveryHint}
                                                </p>
                                              )}
                                            </div>
                                          </li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}

                                  {msg.breakdown.pendingApprovals.length > 0 && (
                                    <div className="space-y-1.5">
                                      <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-accent">
                                        Pending approvals ({msg.breakdown.pendingApprovals.length})
                                      </p>
                                      <ul className="space-y-1.5">
                                        {msg.breakdown.pendingApprovals.map((item, idx) => (
                                          <li
                                            key={`${msg.id}:pend:${idx}`}
                                            className="flex items-start gap-2 leading-[1.4]"
                                          >
                                            <ShieldAlert
                                              className="h-4 w-4 text-accent mt-0.5 shrink-0"
                                              aria-hidden="true"
                                            />
                                            <div className="min-w-0 flex-1">
                                              <p className="font-medium text-ink break-words">
                                                {item.label}
                                              </p>
                                              <p className="text-[12px] text-ink-secondary break-words">
                                                Target: {item.targetResource} · {item.riskLevel} risk
                                              </p>
                                            </div>
                                          </li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}

                                  {msg.breakdown.destinationFolders.length > 0 && (
                                    <div className="space-y-1.5">
                                      <p className="text-[11px] font-semibold uppercase tracking-[0.05em] text-ink-muted">
                                        Destination folders
                                      </p>
                                      <ul className="space-y-1.5">
                                        {msg.breakdown.destinationFolders.map((folder, idx) => {
                                          const safeFolderHref = sanitizeExternalHttpsUrl(
                                            folder.href
                                          );
                                          return (
                                            <li
                                              key={`${msg.id}:dir:${idx}`}
                                              className="flex items-start gap-2 leading-[1.4]"
                                            >
                                              <Folder
                                                className="h-4 w-4 text-accent mt-0.5 shrink-0"
                                                aria-hidden="true"
                                              />
                                              <div className="min-w-0 flex-1 flex flex-wrap items-center justify-between gap-2">
                                                <span className="font-medium text-ink break-words">
                                                  {folder.path}
                                                  <span className="ml-1.5 font-mono text-[12px] text-ink-muted tabular-nums">
                                                    ({folder.count})
                                                  </span>
                                                </span>
                                                {safeFolderHref && (
                                                  <a
                                                    href={safeFolderHref}
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                    className="inline-flex min-h-[32px] items-center gap-1 text-[12px] font-semibold text-accent hover:underline"
                                                  >
                                                    <span>Open folder</span>
                                                    <ExternalLink
                                                      className="h-3 w-3"
                                                      aria-hidden="true"
                                                    />
                                                  </a>
                                                )}
                                              </div>
                                            </li>
                                          );
                                        })}
                                      </ul>
                                    </div>
                                  )}

                                  {msg.breakdown.resourceLinks.length > 0 && (
                                    <div className="flex flex-wrap gap-2 pt-0.5">
                                      {msg.breakdown.resourceLinks.map((link) => {
                                        const safeHref = sanitizeExternalHttpsUrl(link.href);
                                        if (!safeHref) return null;
                                        return (
                                          <a
                                            key={`${msg.id}:rlink:${safeHref}`}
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
                                  onClick={() => {
                                    const failedApprovalSteps = (msg.approvals ?? [])
                                      .filter((a) => a.status === 'failed')
                                      .map((a) => a.stepNumber);
                                    if (
                                      failedApprovalSteps.length > 0 &&
                                      msg.turnId &&
                                      msg.plannedSteps
                                    ) {
                                      void handleApproveSteps(msg, failedApprovalSteps);
                                    } else {
                                      void sendMessage(msg.originalPrompt);
                                    }
                                  }}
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
                  <AnimatePresence initial={false}>
                    {voice.isListening && (
                      <motion.div
                        key="voice-listening-bar"
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 6 }}
                        transition={{ duration: 0.16 }}
                        role="status"
                        aria-live="polite"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/35 bg-surface-accent/65 px-3 py-2 text-[12px]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="h-2.5 w-2.5 rounded-full bg-accent animate-pulse shrink-0"
                            aria-hidden="true"
                          />
                          <span className="font-semibold text-ink">
                            Listening…
                          </span>
                          <span className="truncate text-ink-secondary">
                            {voice.interimTranscript || 'Speak your request clearly'}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => voice.stopListening(true)}
                            className="inline-flex min-h-[32px] items-center gap-1 rounded-lg bg-accent px-2.5 text-[12px] font-semibold text-white hover:bg-accent-hover transition-colors cursor-pointer touch-manipulation"
                          >
                            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Done &amp; send</span>
                          </button>
                          <button
                            type="button"
                            onClick={voice.cancelListening}
                            className="inline-flex min-h-[32px] items-center rounded-lg border border-border-strong bg-surface px-2.5 text-[12px] font-semibold text-ink-secondary hover:text-ink transition-colors cursor-pointer touch-manipulation"
                          >
                            Cancel
                          </button>
                        </div>
                      </motion.div>
                    )}

                    {voice.voiceError && !voice.isListening && (
                      <motion.div
                        key="voice-error-bar"
                        initial={{ opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 6 }}
                        transition={{ duration: 0.16 }}
                        role="alert"
                        className="flex items-start justify-between gap-2 rounded-xl border border-danger/30 bg-surface px-3 py-2 text-[12px] text-danger"
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <MicOff className="h-3.5 w-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                          <span className="leading-[1.4]">{voice.voiceError}</span>
                        </div>
                        <button
                          type="button"
                          onClick={voice.clearVoiceError}
                          aria-label="Dismiss voice message"
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-ink-muted hover:text-ink cursor-pointer shrink-0"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </motion.div>
                    )}
                  </AnimatePresence>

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
                      if (voice.isListening) {
                        voice.stopListening(true);
                        return;
                      }
                      void sendMessage();
                    }}
                    className={cn(
                      'flex items-end gap-2 rounded-2xl border bg-surface p-2 transition-[border-color,box-shadow]',
                      voice.isListening
                        ? 'border-accent ring-2 ring-accent/20'
                        : 'border-border-strong focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15'
                    )}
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
                      onChange={(e) => {
                        if (voice.voiceError) voice.clearVoiceError();
                        setInput(e.target.value);
                      }}
                      onKeyDown={handleKeyDown}
                      placeholder={
                        voice.isListening
                          ? 'Listening… speak your request'
                          : 'Ask by typing or tap the mic to speak…'
                      }
                      className="flex-1 min-h-[44px] max-h-[148px] resize-none bg-transparent px-2.5 py-2.5 text-[15px] leading-[1.45] text-ink placeholder:text-ink-muted focus:outline-none"
                    />

                    {!isStreaming && (
                      <button
                        type="button"
                        onClick={() => {
                          if (voice.isListening) {
                            voice.stopListening(false);
                          } else {
                            voice.startListening();
                          }
                        }}
                        aria-label={
                          voice.isListening
                            ? 'Stop voice recording'
                            : 'Speak your request'
                        }
                        aria-pressed={voice.isListening}
                        title={
                          voice.hasCheckedSupport && !voice.recognitionSupported
                            ? 'Voice input requires Chrome, Edge, or Safari'
                            : voice.isListening
                              ? 'Stop listening'
                              : 'Speak your request'
                        }
                        className={cn(
                          'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition-[background-color,color,transform] active:scale-[0.95] cursor-pointer touch-manipulation',
                          voice.isListening
                            ? 'bg-accent text-white ring-2 ring-accent/35'
                            : 'border border-border bg-surface-subtle text-ink-secondary hover:border-border-strong hover:text-ink'
                        )}
                      >
                        {voice.isListening ? (
                          <Square className="h-4 w-4 fill-current" aria-hidden="true" />
                        ) : (
                          <Mic className="h-5 w-5" aria-hidden="true" />
                        )}
                      </button>
                    )}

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
                        disabled={input.trim().length < 2 && !voice.isListening}
                        aria-label="Send message"
                        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-accent text-white hover:bg-accent-hover disabled:bg-surface-subtle disabled:text-ink-muted active:scale-[0.95] transition-[background-color,color,transform] cursor-pointer disabled:cursor-not-allowed touch-manipulation"
                      >
                        <ArrowUp className="h-5 w-5" aria-hidden="true" />
                      </button>
                    )}
                  </form>

                  <div className="px-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-[11px] text-ink-muted">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      {voice.synthesisSupported && (
                        <button
                          type="button"
                          onClick={voice.toggleSpeakReplies}
                          aria-pressed={voice.speakReplies}
                          className={cn(
                            'inline-flex min-h-[28px] items-center gap-1 font-medium transition-colors cursor-pointer touch-manipulation',
                            voice.speakReplies ? 'text-accent' : 'text-ink-muted hover:text-ink'
                          )}
                        >
                          {voice.speakReplies ? (
                            <Volume2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <VolumeX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          )}
                          <span>Voice replies {voice.speakReplies ? 'on' : 'off'}</span>
                        </button>
                      )}

                      {voice.hasCheckedSupport && voice.recognitionSupported && (
                        <>
                          <button
                            type="button"
                            onClick={voice.toggleAutoSend}
                            aria-pressed={voice.autoSend}
                            className={cn(
                              'inline-flex min-h-[28px] items-center gap-1 font-medium transition-colors cursor-pointer touch-manipulation',
                              voice.autoSend ? 'text-ink' : 'text-ink-muted hover:text-ink'
                            )}
                          >
                            <span>Auto-send {voice.autoSend ? 'on' : 'off'}</span>
                          </button>

                          <label className="inline-flex min-h-[28px] items-center gap-1 font-medium text-ink-muted">
                            <span className="sr-only">Speech language</span>
                            <select
                              value={voice.language}
                              onChange={(e) => voice.setLanguage(e.target.value)}
                              aria-label="Speech recognition language"
                              className="bg-transparent text-[11px] font-medium text-ink-secondary hover:text-ink focus:outline-none cursor-pointer"
                            >
                              {SUPPORTED_VOICE_LANGUAGES.map((opt) => (
                                <option key={opt.code} value={opt.code}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </label>
                        </>
                      )}

                      <span className="hidden sm:inline text-border-strong" aria-hidden="true">
                        ·
                      </span>
                      <span className="hidden sm:inline">
                        Sensitive Google actions always ask for approval first.
                      </span>
                    </div>

                    <span className="font-mono tabular-nums shrink-0 ml-auto">
                      {input.length}/{MAX_INPUT_LENGTH}
                    </span>
                  </div>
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

        {/* History Slide-Over Drawer (Separate Conversations & Executions) */}
        {historyOpen && (
          <div
            className="fixed inset-0 z-50 flex justify-end"
            role="dialog"
            aria-modal="true"
            aria-label="AI Assistant history"
          >
            <button
              type="button"
              aria-label="Close history"
              onClick={() => setHistoryOpen(false)}
              className="fixed inset-0 bg-ink/30 backdrop-blur-[2px] cursor-pointer"
            />
            <div className="relative z-10 flex h-full w-full max-w-md flex-col bg-surface border-l border-border shadow-xl">
              <div className="flex h-14 items-center justify-between gap-3 border-b border-border px-4 shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <History className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
                  <h2 className="text-[15px] font-semibold text-ink truncate">
                    History
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => setHistoryOpen(false)}
                  aria-label="Close history panel"
                  className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-ink-secondary hover:bg-surface-subtle hover:text-ink cursor-pointer touch-manipulation"
                >
                  <X className="h-4.5 w-4.5" aria-hidden="true" />
                </button>
              </div>

              <div className="flex border-b border-border px-4 shrink-0" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={historyTab === 'conversations'}
                  onClick={() => setHistoryTab('conversations')}
                  className={cn(
                    'flex-1 min-h-[44px] text-[13px] font-semibold border-b-2 transition-colors cursor-pointer touch-manipulation',
                    historyTab === 'conversations'
                      ? 'border-accent text-ink'
                      : 'border-transparent text-ink-muted hover:text-ink'
                  )}
                >
                  Conversations ({conversationList.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={historyTab === 'executions'}
                  onClick={() => setHistoryTab('executions')}
                  className={cn(
                    'flex-1 min-h-[44px] text-[13px] font-semibold border-b-2 transition-colors cursor-pointer touch-manipulation',
                    historyTab === 'executions'
                      ? 'border-accent text-ink'
                      : 'border-transparent text-ink-muted hover:text-ink'
                  )}
                >
                  Executions ({executionList.length})
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-4 space-y-3">
                {historyError && (
                  <AuthAlert
                    tone="error"
                    title="History unavailable"
                    message={historyError}
                  />
                )}

                {historyLoading ? (
                  <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-ink-muted">
                    <Loader2 className="h-4 w-4 animate-spin text-accent" aria-hidden="true" />
                    <span>Loading saved history…</span>
                  </div>
                ) : historyTab === 'conversations' ? (
                  conversationList.length === 0 ? (
                    <div className="py-12 text-center space-y-1">
                      <p className="text-[14px] font-semibold text-ink">
                        No saved conversations yet
                      </p>
                      <p className="text-[13px] text-ink-muted">
                        Your past chats appear here separately from execution records.
                      </p>
                    </div>
                  ) : (
                    <ul className="space-y-2">
                      {conversationList.map((conv) => {
                        const isActive = conv.id === conversationId;
                        const isLoadingThis = loadingConversationId === conv.id;
                        const isDeletingThis = deletingConversationId === conv.id;
                        return (
                          <li
                            key={conv.id}
                            className={cn(
                              'rounded-xl border transition-colors flex items-stretch overflow-hidden',
                              isActive
                                ? 'border-accent/45 bg-surface-accent/40'
                                : 'border-border bg-canvas hover:border-border-strong'
                            )}
                          >
                            <button
                              type="button"
                              disabled={isLoadingThis || isDeletingThis}
                              onClick={() => void handleLoadConversation(conv.id)}
                              className="flex-1 min-w-0 min-h-[56px] px-3.5 py-3 text-left space-y-1 cursor-pointer touch-manipulation"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <p className="truncate text-[13px] font-semibold text-ink">
                                  {conv.title}
                                </p>
                                {isLoadingThis && (
                                  <Loader2
                                    className="h-3.5 w-3.5 animate-spin text-accent shrink-0"
                                    aria-hidden="true"
                                  />
                                )}
                              </div>
                              <p className="line-clamp-2 text-[12px] text-ink-secondary leading-[1.4]">
                                {conv.lastPreview}
                              </p>
                              <p className="flex items-center gap-2 text-[11px] text-ink-muted">
                                <span className="font-mono tabular-nums">
                                  {conv.messageCount} msgs
                                </span>
                                <span aria-hidden="true">·</span>
                                <span className="inline-flex items-center gap-1">
                                  <Clock className="h-3 w-3" aria-hidden="true" />
                                  {formatRelativeTime(conv.updatedAtMs)}
                                </span>
                              </p>
                            </button>
                            <button
                              type="button"
                              disabled={isDeletingThis}
                              onClick={() => void handleDeleteConversation(conv.id)}
                              aria-label={`Delete conversation ${conv.title}`}
                              className="inline-flex w-11 items-center justify-center border-l border-border text-ink-muted hover:text-danger hover:bg-surface-subtle transition-colors cursor-pointer touch-manipulation shrink-0"
                            >
                              {isDeletingThis ? (
                                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                              ) : (
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                              )}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )
                ) : executionList.length === 0 ? (
                  <div className="py-12 text-center space-y-1">
                    <p className="text-[14px] font-semibold text-ink">
                      No execution records yet
                    </p>
                    <p className="text-[13px] text-ink-muted">
                      Completed runs, skipped duplicates, and failures are logged here without duplicating repeated checks.
                    </p>
                  </div>
                ) : (
                  <ul className="space-y-2.5">
                    {executionList.map((exec) => {
                      const meta = EXECUTION_STATUS_META[exec.status];
                      return (
                        <li
                          key={exec.id}
                          className="rounded-xl border border-border bg-canvas p-3.5 space-y-2 text-[12px]"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <p className="text-[13px] font-semibold text-ink leading-[1.35] break-words">
                              {exec.requestedPrompt}
                            </p>
                            <span
                              className={cn(
                                'font-semibold whitespace-nowrap shrink-0',
                                meta.className
                              )}
                            >
                              {meta.label}
                            </span>
                          </div>
                          <p className="text-ink-secondary leading-[1.45] break-words">
                            {exec.summary}
                          </p>
                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-ink-muted">
                            <span className="inline-flex items-center gap-1">
                              <Clock className="h-3 w-3" aria-hidden="true" />
                              {formatRelativeTime(exec.lastCheckedAtMs)}
                            </span>
                            {exec.occurrenceCount > 1 && (
                              <span className="font-mono tabular-nums text-ink-secondary">
                                Checked {exec.occurrenceCount}×
                              </span>
                            )}
                            {exec.breakdown.skippedDuplicates.length > 0 && (
                              <span className="font-mono tabular-nums">
                                {exec.breakdown.skippedDuplicates.length} skipped
                              </span>
                            )}
                            {exec.breakdown.failedActions.length > 0 && (
                              <span className="font-mono tabular-nums text-danger">
                                {exec.breakdown.failedActions.length} failed
                              </span>
                            )}
                          </div>
                          {exec.breakdown.destinationFolders.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 pt-0.5">
                              {exec.breakdown.destinationFolders.map((folder, idx) => (
                                <span
                                  key={`${exec.id}:f:${idx}`}
                                  className="inline-flex items-center gap-1 text-[11px] text-ink-secondary"
                                >
                                  <Folder className="h-3 w-3 text-accent shrink-0" aria-hidden="true" />
                                  <span>{folder.path}</span>
                                </span>
                              ))}
                            </div>
                          )}
                          {exec.breakdown.resourceLinks.length > 0 && (
                            <div className="flex flex-wrap gap-2 pt-0.5">
                              {exec.breakdown.resourceLinks.slice(0, 3).map((link) => {
                                const safeHref = sanitizeExternalHttpsUrl(link.href);
                                if (!safeHref) return null;
                                return (
                                  <a
                                    key={`${exec.id}:l:${safeHref}`}
                                    href={safeHref}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex min-h-[32px] items-center gap-1 text-[11px] font-semibold text-accent hover:underline"
                                  >
                                    <span className="truncate max-w-[180px]">{link.label}</span>
                                    <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                                  </a>
                                );
                              })}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </MotionConfig>
  );
}
