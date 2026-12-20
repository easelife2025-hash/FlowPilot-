'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Check,
  Home,
  Layers,
  Link2,
  Loader2,
  MailCheck,
  MessageSquare,
  PencilLine,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  Workflow,
  X,
} from 'lucide-react';
import { motion } from 'motion/react';
import { cn } from '@/lib/utils';
import { CRISP_SPRING } from '@/components/ui/MotionPrimitives';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import { Surface } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { WorkflowProposalReview } from './WorkflowProposalReview';
import {
  SUGGESTED_AUTOMATION_PROMPTS,
  type GoogleAccountConnectionCheck,
  type PlanAutomationResponse,
  type PlannerChatMessage,
  type StructuredWorkflowSpec,
} from '@/lib/automations/planner-types';
import {
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import { createUserWorkflow } from '@/lib/firebase/workflows';
import {
  fetchGoogleConnectionCentreState,
  type GoogleConnectionCentreState,
} from '@/lib/integrations/google/oauth-client';
import type { ServerSession } from '@/lib/server/session';

const MAX_INPUT_LENGTH = 2000;

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function formatServiceNames(services: GoogleServiceId[]): string {
  return services
    .map((id) => GOOGLE_INTEGRATION_BY_ID[id]?.name ?? id)
    .join(', ');
}

export function AutomationPlannerClient({
  initialSession,
  initialConnectionsState,
  initialPrompt = '',
}: {
  initialSession: ServerSession;
  initialConnectionsState: GoogleConnectionCentreState;
  initialPrompt?: string;
}) {
  const { user, profile } = useAuth();
  const uid = user?.uid || initialSession.uid;

  const [connectionsState, setConnectionsState] =
    React.useState<GoogleConnectionCentreState>(initialConnectionsState);
  const [messages, setMessages] = React.useState<PlannerChatMessage[]>([]);
  const [inputText, setInputText] = React.useState(initialPrompt);
  const [isPlanning, setIsPlanning] = React.useState(false);
  const [plannerError, setPlannerError] = React.useState<string | null>(null);
  const [lastFailedMessages, setLastFailedMessages] = React.useState<
    PlannerChatMessage[] | null
  >(null);

  const [editingMessageId, setEditingMessageId] = React.useState<string | null>(
    null
  );
  const [editingDraft, setEditingDraft] = React.useState('');
  const [showExamplesPanel, setShowExamplesPanel] = React.useState(false);

  const [activeProposal, setActiveProposal] =
    React.useState<StructuredWorkflowSpec | null>(null);
  const [activeConnectionCheck, setActiveConnectionCheck] =
    React.useState<GoogleAccountConnectionCheck | undefined>(undefined);
  const [activeDraftId, setActiveDraftId] = React.useState<string | undefined>(
    undefined
  );
  const [reviewingProposal, setReviewingProposal] = React.useState(false);

  const inputRef = React.useRef<HTMLTextAreaElement | null>(null);
  const threadEndRef = React.useRef<HTMLDivElement | null>(null);
  const autoSubmittedPromptRef = React.useRef(false);

  const displayName =
    user?.displayName || profile?.displayName || initialSession.displayName;
  const email = user?.email || initialSession.email;
  const isEmailVerified = user ? user.emailVerified : initialSession.emailVerified;

  React.useEffect(() => {
    let cancelled = false;
    fetchGoogleConnectionCentreState()
      .then((nextState) => {
        if (!cancelled) {
          setConnectionsState(nextState);
        }
      })
      .catch(() => {
        // Retain server-rendered connection state
      });
    return () => {
      cancelled = true;
    };
  }, [uid]);

  React.useEffect(() => {
    if (!reviewingProposal && messages.length > 0) {
      threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [messages.length, isPlanning, reviewingProposal]);

  const runPlannerRequest = React.useCallback(
    async (nextThread: PlannerChatMessage[]) => {
      setIsPlanning(true);
      setPlannerError(null);
      setLastFailedMessages(null);

      try {
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), 32_000);
        let res: Response;
        try {
          res = await fetch('/api/automations/plan', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'FlowPilot',
            },
            signal: controller.signal,
            body: JSON.stringify({
              messages: nextThread.map((m) => ({
                role: m.role,
                text: m.text,
              })),
            }),
          });
        } finally {
          window.clearTimeout(timeoutId);
        }

        const payload = (await res.json().catch(() => ({}))) as Partial<
          PlanAutomationResponse & {
            error?: string;
            code?: string;
            retryable?: boolean;
          }
        >;

        if (!res.ok || !payload.decision) {
          const rawErr = typeof payload.error === 'string' ? payload.error.trim() : '';
          const looksLikeRawJsonOrHtml =
            rawErr.startsWith('{') ||
            rawErr.includes('{"error"') ||
            rawErr.startsWith('<');
          const friendlyFallback =
            'Our AI planner is experiencing heavy traffic right now. Please try again in a few seconds.';

          setPlannerError(
            !rawErr || looksLikeRawJsonOrHtml || res.status >= 500 || res.status === 429
              ? payload.code === 'API_KEY_MISSING' || payload.code === 'API_KEY_INVALID'
                ? rawErr || friendlyFallback
                : looksLikeRawJsonOrHtml || !rawErr
                ? friendlyFallback
                : rawErr
              : rawErr
          );
          setLastFailedMessages(nextThread);
          return;
        }

        if (payload.decision === 'clarify') {
          const questionText =
            payload.clarificationQuestion ||
            payload.assistantReply ||
            'Could you share a bit more detail about what triggers this workflow and where the output should go?';
          const assistantMsg: PlannerChatMessage = {
            id: createId(),
            role: 'assistant',
            text: questionText,
            createdAtMs: Date.now(),
            isClarification: true,
            missingInformation: payload.missingInformation,
          };
          setMessages([...nextThread, assistantMsg]);
          return;
        }

        if (payload.decision === 'unsupported') {
          const assistantMsg: PlannerChatMessage = {
            id: createId(),
            role: 'assistant',
            text:
              payload.unsupportedReason ||
              payload.assistantReply ||
              'That instruction requests an unsupported action or external app.',
            createdAtMs: Date.now(),
            isUnsupported: true,
            unsupportedItems: payload.unsupportedItems,
            supportedAlternatives: payload.supportedAlternatives,
          };
          setMessages([...nextThread, assistantMsg]);
          return;
        }

        if (!payload.workflow) {
          setPlannerError(
            'The AI response did not include a validated workflow specification. Please rephrase and try again.'
          );
          setLastFailedMessages(nextThread);
          return;
        }

        const workflow = payload.workflow;
        const assistantMsgId = createId();
        const assistantMsg: PlannerChatMessage = {
          id: assistantMsgId,
          role: 'assistant',
          text:
            payload.assistantReply ||
            `Validated "${workflow.workflowName}" and prepared it as a draft.`,
          createdAtMs: Date.now(),
          proposal: workflow,
          connectionCheck: payload.connectionCheck,
          savedDraftNote:
            'Saving draft... It will not execute until you explicitly approve and activate it.',
        };

        setMessages([...nextThread, assistantMsg]);
        setActiveProposal(workflow);
        setActiveConnectionCheck(payload.connectionCheck);
        setActiveDraftId(undefined);
        setShowExamplesPanel(false);
        setIsPlanning(false);

        // Persist validated structured workflow in the background so UI responds immediately
        void (async () => {
          let savedDraftId: string | undefined;
          let savedDraftNote =
            'Saved as a draft. It will not execute until you explicitly approve and activate it.';
          try {
            const draftRes = await createUserWorkflow(uid, {
              name: workflow.workflowName,
              instruction: workflow.instructionSummary,
              services: workflow.requiredGoogleIntegrations,
              status: 'draft',
              triggerType: workflow.triggerType,
              riskLevel: workflow.riskClassification.level,
              scheduleLabel: workflow.executionSchedule.intervalLabel,
              workflowPlan: workflow,
            });
            if (draftRes.workflow) {
              savedDraftId = draftRes.workflow.id;
              if (draftRes.permissionError) {
                savedDraftNote =
                  'Saved as a non-executing draft. Publish updated firestore.rules in Firebase Console to store native draft metadata.';
              }
            } else if (draftRes.error) {
              savedDraftNote = draftRes.error;
            }
          } catch {
            savedDraftNote =
              'Validated draft ready for review. Confirm below to save to Firestore.';
          }
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantMsgId
                ? { ...m, savedDraftId, savedDraftNote }
                : m
            )
          );
          if (savedDraftId) {
            setActiveDraftId((curr) => curr ?? savedDraftId);
          }
        })();
      } catch (err) {
        const isAbort =
          err instanceof Error &&
          (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'));
        const msg = err instanceof Error ? err.message.trim() : '';
        const isRawPayload =
          !msg || msg.startsWith('{') || msg.includes('{"error"') || msg.startsWith('<');
        setPlannerError(
          isAbort || isRawPayload
            ? 'Our AI planner is experiencing heavy traffic right now. Please try again in a few seconds.'
            : msg
        );
        setLastFailedMessages(nextThread);
      } finally {
        setIsPlanning(false);
      }
    },
    [uid]
  );

  // If navigated from Dashboard's "What would you like to automate?" bar with ?prompt=...
  React.useEffect(() => {
    const seeded = initialPrompt.trim();
    if (!seeded || autoSubmittedPromptRef.current) return;
    autoSubmittedPromptRef.current = true;
    const firstMsg: PlannerChatMessage = {
      id: createId(),
      role: 'user',
      text: seeded.slice(0, MAX_INPUT_LENGTH),
      createdAtMs: Date.now(),
    };
    setMessages([firstMsg]);
    setInputText('');
    void runPlannerRequest([firstMsg]);
  }, [initialPrompt, runPlannerRequest]);

  const handleSendInstruction = async (rawText?: string) => {
    const trimmed = (rawText ?? inputText).trim().slice(0, MAX_INPUT_LENGTH);
    if (!trimmed || isPlanning) return;

    const userMsg: PlannerChatMessage = {
      id: createId(),
      role: 'user',
      text: trimmed,
      createdAtMs: Date.now(),
    };

    const nextThread = [...messages, userMsg];
    setMessages(nextThread);
    if (rawText === undefined) {
      setInputText('');
    }
    setEditingMessageId(null);
    await runPlannerRequest(nextThread);
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void handleSendInstruction();
  };

  const handleComposerKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement>
  ) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSendInstruction();
    }
  };

  const handleStartInlineEdit = (msg: PlannerChatMessage) => {
    setEditingMessageId(msg.id);
    setEditingDraft(msg.text);
  };

  const handleSaveInlineEdit = async (msgId: string) => {
    const clean = editingDraft.trim().slice(0, MAX_INPUT_LENGTH);
    if (!clean || isPlanning) return;

    const idx = messages.findIndex((m) => m.id === msgId);
    if (idx === -1) return;

    const truncated = messages.slice(0, idx);
    const updatedUserMsg: PlannerChatMessage = {
      ...messages[idx],
      text: clean,
      createdAtMs: Date.now(),
    };
    const nextThread = [...truncated, updatedUserMsg];

    setMessages(nextThread);
    setEditingMessageId(null);
    setEditingDraft('');
    setActiveProposal(null);
    setActiveConnectionCheck(undefined);
    setActiveDraftId(undefined);
    setReviewingProposal(false);
    await runPlannerRequest(nextThread);
  };

  const handleRewriteIntoComposer = (text: string) => {
    setInputText(text);
    setEditingMessageId(null);
    setReviewingProposal(false);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  };

  const handleUseSuggestedPrompt = (promptText: string) => {
    setInputText(promptText);
    setShowExamplesPanel(false);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  };

  const handleRetryFailed = () => {
    if (!lastFailedMessages || isPlanning) return;
    void runPlannerRequest(lastFailedMessages);
  };

  const handleResetConversation = () => {
    setMessages([]);
    setInputText('');
    setPlannerError(null);
    setLastFailedMessages(null);
    setEditingMessageId(null);
    setEditingDraft('');
    setActiveProposal(null);
    setActiveConnectionCheck(undefined);
    setActiveDraftId(undefined);
    setReviewingProposal(false);
    setShowExamplesPanel(false);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  };

  const hasConversation = messages.length > 0;

  return (
      <div className="min-h-dvh bg-canvas text-ink flex flex-col md:flex-row">
        {/* Desktop Sidebar Rail */}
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
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <MessageSquare
                className="h-[18px] w-[18px] shrink-0"
                aria-hidden="true"
              />
              <span>AI Assistant</span>
            </Link>

            <Link
              href="/create"
              aria-current="page"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold bg-surface-accent text-accent whitespace-nowrap transition-colors"
            >
              <Sparkles
                className="h-[18px] w-[18px] shrink-0"
                aria-hidden="true"
              />
              <span>Create with AI</span>
            </Link>

            <Link
              href="/dashboard?tab=automations"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Workflow
                className="h-[18px] w-[18px] shrink-0"
                aria-hidden="true"
              />
              <span>Automations</span>
            </Link>

            <Link
              href="/dashboard?tab=activity"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Activity
                className="h-[18px] w-[18px] shrink-0"
                aria-hidden="true"
              />
              <span>Activity</span>
            </Link>

            <Link
              href="/dashboard?tab=settings"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Settings
                className="h-[18px] w-[18px] shrink-0"
                aria-hidden="true"
              />
              <span>Settings</span>
            </Link>

            <div className="pt-4 mt-4 border-t border-border space-y-1">
              <Link
                href="/library"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <BookOpen
                  className="h-[18px] w-[18px] shrink-0"
                  aria-hidden="true"
                />
                <span>Library</span>
              </Link>

              <Link
                href="/connections"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <Link2
                  className="h-[18px] w-[18px] shrink-0"
                  aria-hidden="true"
                />
                <span>Connections</span>
              </Link>

              <Link
                href="/foundation"
                className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
              >
                <Layers
                  className="h-[18px] w-[18px] shrink-0"
                  aria-hidden="true"
                />
                <span>Design System</span>
              </Link>
            </div>
          </nav>

          <div className="border-t border-border p-4 space-y-3">
            <div className="min-w-0">
              <p className="truncate text-[13px] font-semibold text-ink">
                {displayName}
              </p>
              <p className="truncate text-[12px] text-ink-muted">{email}</p>
            </div>
            <LogoutButton fullWidth size="sm" />
          </div>
        </aside>

        {/* Mobile Sticky Top Header */}
        <header className="sticky top-0 z-30 flex h-12 items-center justify-between gap-4 border-b border-border bg-canvas/95 backdrop-blur-md px-4 md:hidden">
          <FlowPilotLogo variant="nav" />
          <div className="flex items-center gap-1">
            {hasConversation && !reviewingProposal && (
              <button
                type="button"
                onClick={handleResetConversation}
                className="inline-flex min-h-[44px] items-center gap-1.5 px-2 rounded-lg text-[13px] font-semibold text-ink-secondary hover:text-ink active:scale-[0.96] transition-[color,transform] duration-150 touch-manipulation cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reset</span>
              </button>
            )}
            <Link
              href="/connections"
              className="inline-flex min-h-[44px] items-center gap-1.5 px-2 -mr-2 rounded-lg text-[13px] font-semibold text-ink-secondary hover:text-ink active:scale-[0.96] transition-[color,transform] duration-150 touch-manipulation"
            >
              <Link2 className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
              <span>Connections</span>
            </Link>
          </div>
        </header>

        {/* Main Content */}
        <div className="flex-1 flex flex-col md:pl-60 lg:pl-64 min-w-0">
          <header className="hidden md:flex sticky top-0 z-20 h-14 items-center justify-between gap-8 border-b border-border bg-canvas/95 backdrop-blur-md px-6 lg:px-10">
            <div className="min-w-0 flex items-center gap-3">
              <h1 className="text-[15px] font-semibold text-ink truncate">
                {reviewingProposal
                  ? 'Workflow Draft Review'
                  : 'Create Automation with AI'}
              </h1>
              <span className="text-border-strong" aria-hidden="true">
                /
              </span>
              <p className="text-[13px] text-ink-muted truncate">{email}</p>
            </div>
            <div className="flex items-center gap-2.5">
              {hasConversation && !reviewingProposal && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
                  onClick={handleResetConversation}
                >
                  New conversation
                </Button>
              )}
              <Link
                href="/library"
                className="inline-flex min-h-[44px] sm:min-h-[38px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3.5 text-[13px] font-semibold text-ink hover:bg-surface-subtle active:scale-[0.97] transition-[background-color,transform] duration-150 touch-manipulation"
              >
                <BookOpen className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <span>Browse templates</span>
              </Link>
            </div>
          </header>

          <main className="flex-1 w-full max-w-4xl mx-auto px-4 sm:px-6 lg:px-10 pt-5 pb-28 md:py-8 flex flex-col gap-6">
            {!isEmailVerified && (
              <AuthAlert
                tone="info"
                title="Verify your email address"
                message={`Confirm ${email} to unlock email-triggered automations and recovery notifications.`}
                action={
                  <Link
                    href="/verify-email"
                    className="inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-80"
                  >
                    <MailCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Verify Email Now</span>
                  </Link>
                }
              />
            )}

            {reviewingProposal && activeProposal ? (
              <ErrorBoundary
                title="Workflow proposal preview encountered an error"
                description="Your conversation draft is preserved. Return to conversation or try reloading the preview."
                onReset={() => setReviewingProposal(false)}
              >
                <WorkflowProposalReview
                  key={activeProposal.id}
                  uid={uid}
                  proposal={activeProposal}
                  connectionCheck={activeConnectionCheck}
                  draftWorkflowId={activeDraftId}
                  connections={connectionsState.connections}
                  onBackToConversation={() => setReviewingProposal(false)}
                  onResetAndCreateAnother={handleResetConversation}
                />
              </ErrorBoundary>
            ) : (
              <>
                {/* Intro Header */}
                <section className="space-y-1.5 border-b border-border pb-5">
                  <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] leading-[1.15] text-ink">
                    Describe what you want to automate
                  </h2>
                  <p className="text-[14px] text-ink-secondary leading-relaxed max-w-2xl">
                    Write your routine in plain English. FlowPilot validates the
                    trigger, allowed Google actions, schedule, account
                    connections, and risk level—then saves it safely as a draft
                    until you approve and activate it.
                  </p>
                </section>

                {/* Conversation History */}
                {hasConversation && (
                  <section
                    aria-label="Conversation history"
                    className="space-y-4"
                  >
                    {messages.map((msg) => {
                      const isEditing = editingMessageId === msg.id;

                      if (msg.role === 'user') {
                        return (
                          <motion.div
                            key={msg.id}
                            initial={{ opacity: 0, y: 8 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={CRISP_SPRING}
                            className="flex flex-col items-end gap-1.5"
                          >
                            <Surface
                              tone="accent"
                              padding="md"
                              className="w-full sm:max-w-[85%] border border-accent/20 space-y-3"
                            >
                              <div className="flex items-center justify-between gap-3">
                                <span className="text-[12px] font-semibold uppercase tracking-[0.04em] text-accent">
                                  Your instruction
                                </span>
                                {!isEditing && !isPlanning && (
                                  <div className="flex items-center gap-1.5 -my-1.5">
                                    <button
                                      type="button"
                                      onClick={() => handleStartInlineEdit(msg)}
                                      className="inline-flex min-h-[44px] sm:min-h-[36px] items-center gap-1 px-2 rounded-lg text-[12px] font-semibold text-ink-secondary hover:text-ink active:scale-[0.96] transition-[color,transform] duration-150 touch-manipulation cursor-pointer"
                                    >
                                      <PencilLine
                                        className="h-3.5 w-3.5"
                                        aria-hidden="true"
                                      />
                                      <span>Edit & re-plan</span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleRewriteIntoComposer(msg.text)
                                      }
                                      className="inline-flex min-h-[44px] sm:min-h-[36px] items-center gap-1 px-2 -mr-2 rounded-lg text-[12px] font-semibold text-accent hover:underline active:scale-[0.96] transition-[transform] duration-150 touch-manipulation cursor-pointer"
                                    >
                                      <span>Rewrite</span>
                                    </button>
                                  </div>
                                )}
                              </div>

                              {isEditing ? (
                                <div className="space-y-2.5">
                                  <textarea
                                    value={editingDraft}
                                    onChange={(e) =>
                                      setEditingDraft(e.target.value)
                                    }
                                    rows={3}
                                    maxLength={MAX_INPUT_LENGTH}
                                    aria-label="Edit instruction"
                                    className="w-full rounded-lg border border-border-strong bg-surface px-3 py-2 text-[14px] leading-relaxed text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                                  />
                                  <div className="flex items-center justify-end gap-2">
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      leftIcon={<X className="h-3.5 w-3.5" />}
                                      onClick={() => setEditingMessageId(null)}
                                    >
                                      Cancel
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="primary"
                                      size="sm"
                                      leftIcon={<Check className="h-3.5 w-3.5" />}
                                      disabled={!editingDraft.trim()}
                                      onClick={() => handleSaveInlineEdit(msg.id)}
                                    >
                                      Update & re-plan
                                    </Button>
                                  </div>
                                </div>
                              ) : (
                                <p className="text-[15px] text-ink leading-relaxed whitespace-pre-wrap">
                                  {msg.text}
                                </p>
                              )}
                            </Surface>
                          </motion.div>
                        );
                      }

                      // Assistant turn (clarification, unsupported limitation, or validated draft proposal)
                      return (
                        <motion.div
                          key={msg.id}
                          initial={{ opacity: 0, y: 8 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={CRISP_SPRING}
                          className="flex flex-col items-start gap-2"
                        >
                          <Surface
                            tone="paper"
                            padding="md"
                            className="w-full sm:max-w-[90%] space-y-3"
                          >
                            <div className="flex items-center gap-2">
                              {msg.isUnsupported ? (
                                <AlertTriangle
                                  className="h-4 w-4 text-accent shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Sparkles
                                  className="h-4 w-4 text-accent shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
                                {msg.isClarification
                                  ? 'Clarification needed'
                                  : msg.isUnsupported
                                    ? 'Unsupported capability'
                                    : 'Validated draft ready'}
                              </span>
                            </div>

                            <p className="text-[15px] text-ink leading-relaxed">
                              {msg.text}
                            </p>

                            {msg.isClarification && (
                              <div className="space-y-2">
                                {msg.missingInformation &&
                                  msg.missingInformation.length > 0 && (
                                    <ul className="space-y-1 text-[13px] text-ink-secondary">
                                      {msg.missingInformation.map((item, idx) => (
                                        <li
                                          key={idx}
                                          className="flex items-start gap-2"
                                        >
                                          <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-accent shrink-0" />
                                          <span>Missing: {item}</span>
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                <p className="text-[13px] text-ink-muted">
                                  Reply below with the missing details so FlowPilot
                                  can validate and draft your workflow.
                                </p>
                              </div>
                            )}

                            {msg.isUnsupported && (
                              <div className="rounded-xl border border-border bg-canvas/70 p-4 space-y-3">
                                {msg.unsupportedItems &&
                                  msg.unsupportedItems.length > 0 && (
                                    <div className="space-y-1">
                                      <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
                                        Why it cannot be scheduled
                                      </p>
                                      <ul className="space-y-1 text-[13px] text-ink-secondary">
                                        {msg.unsupportedItems.map((item, idx) => (
                                          <li
                                            key={idx}
                                            className="flex items-start gap-2"
                                          >
                                            <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-accent shrink-0" />
                                            <span>{item}</span>
                                          </li>
                                        ))}
                                      </ul>
                                    </div>
                                  )}

                                {msg.supportedAlternatives &&
                                  msg.supportedAlternatives.length > 0 && (
                                    <div className="space-y-1.5 pt-2 border-t border-border">
                                      <p className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
                                        Supported FlowPilot alternatives
                                      </p>
                                      <ul className="space-y-1.5 text-[13px] text-ink">
                                        {msg.supportedAlternatives.map(
                                          (alt, idx) => (
                                            <li
                                              key={idx}
                                              className="flex items-start justify-between gap-3"
                                            >
                                              <span>{alt}</span>
                                              <button
                                                type="button"
                                                onClick={() =>
                                                  handleRewriteIntoComposer(alt)
                                                }
                                                className="inline-flex min-h-[44px] sm:min-h-[34px] items-center px-2 -mr-2 rounded-lg shrink-0 text-[12px] font-semibold text-accent hover:underline active:scale-[0.96] touch-manipulation cursor-pointer"
                                              >
                                                Use
                                              </button>
                                            </li>
                                          )
                                        )}
                                      </ul>
                                    </div>
                                  )}
                              </div>
                            )}

                            {msg.proposal && (
                              <div className="rounded-xl border border-border bg-canvas/70 p-4 space-y-3">
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div className="space-y-1 min-w-0">
                                    <p className="text-[16px] font-semibold text-ink">
                                      {msg.proposal.workflowName}
                                    </p>
                                    <p className="text-[13px] text-ink-secondary">
                                      <span className="font-semibold text-ink">
                                        Trigger:
                                      </span>{' '}
                                      {msg.proposal.triggerLabel} (
                                      <code className="font-mono text-[12px]">
                                        {msg.proposal.triggerType}
                                      </code>
                                      )
                                    </p>
                                    <p className="text-[13px] text-ink-secondary">
                                      <span className="font-semibold text-ink">
                                        Schedule:
                                      </span>{' '}
                                      {msg.proposal.executionSchedule.frequencySummary}
                                    </p>
                                  </div>
                                  <span
                                    className={cn(
                                      'font-mono text-[12px] font-bold uppercase',
                                      msg.proposal.riskClassification.level ===
                                        'high'
                                        ? 'text-danger'
                                        : msg.proposal.riskClassification.level ===
                                            'medium'
                                          ? 'text-accent'
                                          : 'text-sage'
                                    )}
                                  >
                                    {msg.proposal.riskClassification.level} risk
                                  </span>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 pt-1">
                                  {msg.proposal.requiredGoogleIntegrations.map(
                                    (id) => {
                                      const connItem =
                                        msg.connectionCheck?.services[id];
                                      const isReady =
                                        connItem?.connected &&
                                        connItem.missingScopes.length === 0;
                                      return (
                                        <div
                                          key={id}
                                          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[12px] font-semibold text-ink"
                                        >
                                          <GoogleServiceIcon
                                            serviceId={id}
                                            size="sm"
                                          />
                                          <span>
                                            {GOOGLE_INTEGRATION_BY_ID[id]?.name ??
                                              id}
                                          </span>
                                          {connItem && (
                                            <span
                                              className={
                                                isReady
                                                  ? 'text-sage'
                                                  : 'text-accent'
                                              }
                                            >
                                              ·{' '}
                                              {isReady
                                                ? 'Connected'
                                                : connItem.connected
                                                  ? 'Needs scope'
                                                  : 'Not connected'}
                                            </span>
                                          )}
                                        </div>
                                      );
                                    }
                                  )}
                                </div>

                                {msg.savedDraftNote && (
                                  <p className="text-[12px] text-ink-muted">
                                    {msg.savedDraftNote}
                                  </p>
                                )}

                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-2 border-t border-border">
                                  <span className="text-[12px] text-ink-muted">
                                    {msg.proposal.orderedActions.length} validated
                                    actions · Saved as draft
                                  </span>
                                  <Button
                                    type="button"
                                    variant="primary"
                                    size="md"
                                    rightIcon={<ArrowRight className="h-4 w-4" />}
                                    onClick={() => {
                                      setActiveProposal(msg.proposal!);
                                      setActiveConnectionCheck(
                                        msg.connectionCheck
                                      );
                                      setActiveDraftId(msg.savedDraftId);
                                      setReviewingProposal(true);
                                    }}
                                  >
                                    Review & approve draft
                                  </Button>
                                </div>
                              </div>
                            )}
                          </Surface>
                        </motion.div>
                      );
                    })}

                    {/* AI Processing Indicator */}
                    {isPlanning && (
                      <div
                        role="status"
                        aria-live="polite"
                        className="flex items-start"
                      >
                        <Surface
                          tone="paper"
                          padding="md"
                          className="w-full sm:max-w-[90%] flex items-center gap-3"
                        >
                          <Loader2
                            className="h-4 w-4 animate-spin text-accent shrink-0"
                            aria-hidden="true"
                          />
                          <div className="space-y-0.5">
                            <p className="text-[14px] font-semibold text-ink">
                              Validating workflow intent...
                            </p>
                            <p className="text-[13px] text-ink-muted">
                              Matching allowed triggers & actions, checking Google
                              account connections, and assessing risk.
                            </p>
                          </div>
                        </Surface>
                      </div>
                    )}

                    <div ref={threadEndRef} />
                  </section>
                )}

                {/* Clear Error Message */}
                {plannerError && (
                  <AuthAlert
                    tone="error"
                    title="Could not generate workflow draft"
                    message={plannerError}
                    action={
                      lastFailedMessages && (
                        <button
                          type="button"
                          onClick={handleRetryFailed}
                          className="inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-80"
                        >
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Retry</span>
                        </button>
                      )
                    }
                  />
                )}

                {/* Suggested Example Instructions */}
                {(!hasConversation || showExamplesPanel) && (
                  <section
                    aria-label="Suggested example instructions"
                    className="space-y-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-[13px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
                        Suggested example instructions
                      </h3>
                      {hasConversation && (
                        <button
                          type="button"
                          onClick={() => setShowExamplesPanel(false)}
                          className="inline-flex min-h-[44px] sm:min-h-[36px] items-center px-2 -mr-2 rounded-lg text-[13px] font-semibold text-ink-secondary hover:text-ink active:scale-[0.96] touch-manipulation cursor-pointer"
                        >
                          Hide
                        </button>
                      )}
                    </div>

                    <Surface
                      tone="paper"
                      padding="none"
                      className="divide-y divide-border overflow-hidden"
                    >
                      {SUGGESTED_AUTOMATION_PROMPTS.map((example) => (
                        <motion.button
                          key={example.id}
                          type="button"
                          whileTap={{ scale: 0.99 }}
                          transition={CRISP_SPRING}
                          onClick={() => handleUseSuggestedPrompt(example.prompt)}
                          className="flex w-full items-start justify-between gap-3 p-4 text-left hover:bg-surface-subtle/60 active:bg-surface-subtle transition-colors touch-manipulation cursor-pointer"
                        >
                          <div className="space-y-1.5 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="text-[14px] font-semibold text-ink">
                                {example.title}
                              </p>
                              <span className="text-[12px] text-ink-muted">
                                · {formatServiceNames(example.services)}
                              </span>
                            </div>
                            <p className="text-[13px] text-ink-secondary leading-relaxed">
                              &ldquo;{example.prompt}&rdquo;
                            </p>
                          </div>
                          <span className="shrink-0 text-[12px] font-semibold text-accent pt-0.5">
                            Use
                          </span>
                        </motion.button>
                      ))}
                    </Surface>
                  </section>
                )}

                {/* Large Conversational Instruction Input & Send Button */}
                <section aria-label="Automation instruction composer" className="pt-1">
                  <Surface tone="paper" padding="md">
                    <form onSubmit={handleFormSubmit} className="space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="ai-automation-instruction"
                          className="text-[13px] font-semibold text-ink"
                        >
                          {hasConversation
                            ? 'Reply, clarify, or refine your automation'
                            : 'Your automation instruction'}
                        </label>
                        <div className="flex items-center gap-2">
                          {hasConversation && (
                            <button
                              type="button"
                              onClick={() =>
                                setShowExamplesPanel((prev) => !prev)
                              }
                              className="inline-flex min-h-[44px] sm:min-h-[34px] items-center px-2 rounded-lg text-[12px] font-semibold text-accent hover:underline active:scale-[0.96] touch-manipulation cursor-pointer"
                            >
                              {showExamplesPanel
                                ? 'Hide examples'
                                : 'Show examples'}
                            </button>
                          )}
                          <span className="font-mono text-xs tabular-nums text-ink-muted">
                            {inputText.length}/{MAX_INPUT_LENGTH}
                          </span>
                        </div>
                      </div>

                      <textarea
                        ref={inputRef}
                        id="ai-automation-instruction"
                        value={inputText}
                        onChange={(e) => setInputText(e.target.value)}
                        onKeyDown={handleComposerKeyDown}
                        rows={4}
                        maxLength={MAX_INPUT_LENGTH}
                        disabled={isPlanning}
                        placeholder="Example: Whenever I receive an invoice in Gmail, save its PDF attachment to my Drive, extract the invoice date and amount, and add the details to my expense spreadsheet."
                        className={cn(
                          'w-full min-h-[120px] rounded-xl border border-border-strong bg-canvas px-4 py-3 text-[15px] leading-relaxed text-ink placeholder:text-ink-muted/80 resize-y',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:border-accent transition-colors',
                          'disabled:cursor-not-allowed disabled:opacity-65'
                        )}
                      />

                      <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-3">
                        <p className="text-[12px] text-ink-muted">
                          Press Ctrl+Enter (or Cmd+Enter) to send. Drafts never
                          execute until you explicitly approve and activate them.
                        </p>

                        <Button
                          type="submit"
                          variant="primary"
                          size="lg"
                          loading={isPlanning}
                          disabled={!inputText.trim() || isPlanning}
                          rightIcon={<Send className="h-4 w-4" />}
                          className="w-full sm:w-auto shrink-0"
                        >
                          {isPlanning ? 'Validating...' : 'Send'}
                        </Button>
                      </div>
                    </form>
                  </Surface>
                </section>
              </>
            )}
          </main>
        </div>

        {/* Fixed Mobile Bottom Navigation (Home, Automations, Activity, Settings) */}
        <nav
          aria-label="Primary dashboard navigation"
          className="fixed bottom-0 left-0 right-0 z-40 border-t border-border bg-surface/95 backdrop-blur-md pb-safe md:hidden"
        >
          <div className="grid h-14 grid-cols-4 items-center">
            <Link
              href="/dashboard"
              className="flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink active:scale-[0.92] transition-[color,transform] duration-150 touch-manipulation"
            >
              <Home className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Home
              </span>
            </Link>

            <Link
              href="/dashboard?tab=automations"
              className="flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-accent active:scale-[0.92] transition-[color,transform] duration-150 touch-manipulation"
            >
              <Workflow className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Automations
              </span>
            </Link>

            <Link
              href="/dashboard?tab=activity"
              className="flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink active:scale-[0.92] transition-[color,transform] duration-150 touch-manipulation"
            >
              <Activity className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Activity
              </span>
            </Link>

            <Link
              href="/dashboard?tab=settings"
              className="flex h-full min-h-[56px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink active:scale-[0.92] transition-[color,transform] duration-150 touch-manipulation"
            >
              <Settings className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Settings
              </span>
            </Link>
          </div>
        </nav>
      </div>
  );
}
