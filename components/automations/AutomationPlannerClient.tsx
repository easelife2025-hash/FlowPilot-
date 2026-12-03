'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  Activity,
  ArrowRight,
  BookOpen,
  Check,
  Home,
  Layers,
  Link2,
  Loader2,
  MailCheck,
  PencilLine,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  Workflow,
  X,
} from 'lucide-react';
import { MotionConfig } from 'motion/react';
import { cn } from '@/lib/utils';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { GoogleServiceIcon } from '@/components/integrations/ServiceIcon';
import { Surface } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import { WorkflowProposalReview } from './WorkflowProposalReview';
import {
  SUGGESTED_AUTOMATION_PROMPTS,
  type PlanAutomationResponse,
  type PlannerChatMessage,
  type WorkflowProposal,
} from '@/lib/automations/planner-types';
import {
  GOOGLE_INTEGRATION_BY_ID,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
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
    React.useState<WorkflowProposal | null>(null);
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
        const res = await fetch('/api/automations/plan', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FlowPilot',
          },
          body: JSON.stringify({
            messages: nextThread.map((m) => ({
              role: m.role,
              text: m.text,
            })),
          }),
        });

        const payload = (await res.json().catch(() => ({}))) as Partial<
          PlanAutomationResponse & { error?: string }
        >;

        if (!res.ok || !payload.decision) {
          setPlannerError(
            payload.error ||
              'Unable to analyze your instruction right now. Please try again.'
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
          };
          setMessages([...nextThread, assistantMsg]);
          return;
        }

        if (!payload.proposal) {
          setPlannerError(
            'The AI response did not include a complete workflow proposal. Please rephrase and try again.'
          );
          setLastFailedMessages(nextThread);
          return;
        }

        const assistantMsg: PlannerChatMessage = {
          id: createId(),
          role: 'assistant',
          text:
            payload.assistantReply ||
            `Prepared a structured proposal for "${payload.proposal.workflowName}".`,
          createdAtMs: Date.now(),
          proposal: payload.proposal,
        };

        setMessages([...nextThread, assistantMsg]);
        setActiveProposal(payload.proposal);
        setShowExamplesPanel(false);
      } catch (err) {
        setPlannerError(
          err instanceof Error
            ? err.message
            : 'Network error while contacting the AI planner. Check your connection and retry.'
        );
        setLastFailedMessages(nextThread);
      } finally {
        setIsPlanning(false);
      }
    },
    []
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
    setReviewingProposal(false);
    setShowExamplesPanel(false);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  };

  const hasConversation = messages.length > 0;

  return (
    <MotionConfig reducedMotion="user">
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
          <div className="flex items-center gap-3">
            {hasConversation && !reviewingProposal && (
              <button
                type="button"
                onClick={handleResetConversation}
                className="inline-flex min-h-[36px] items-center gap-1.5 text-[13px] font-semibold text-ink-secondary hover:text-ink"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reset</span>
              </button>
            )}
            <Link
              href="/connections"
              className="inline-flex min-h-[36px] items-center gap-1.5 text-[13px] font-semibold text-ink-secondary hover:text-ink"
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
                  ? 'Workflow Review'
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
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-surface-subtle transition-colors"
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
              <WorkflowProposalReview
                key={activeProposal.id}
                uid={uid}
                proposal={activeProposal}
                connections={connectionsState.connections}
                onBackToConversation={() => setReviewingProposal(false)}
                onResetAndCreateAnother={handleResetConversation}
              />
            ) : (
              <>
                {/* Intro Header */}
                <section className="space-y-1.5 border-b border-border pb-5">
                  <div className="flex items-center justify-between gap-3">
                    <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.025em] leading-[1.15] text-ink">
                      Describe what you want to automate
                    </h2>
                  </div>
                  <p className="text-[14px] text-ink-secondary leading-relaxed max-w-2xl">
                    Write your routine in plain English. FlowPilot identifies the
                    trigger, required Google services, conditions, permissions,
                    and risks for your review—without running any Google actions
                    first.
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
                          <div
                            key={msg.id}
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
                                  <div className="flex items-center gap-3">
                                    <button
                                      type="button"
                                      onClick={() => handleStartInlineEdit(msg)}
                                      className="inline-flex min-h-[32px] items-center gap-1 text-[12px] font-semibold text-ink-secondary hover:text-ink transition-colors"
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
                                      className="inline-flex min-h-[32px] items-center gap-1 text-[12px] font-semibold text-accent hover:underline transition-colors"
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
                          </div>
                        );
                      }

                      // Assistant turn (clarification or structured proposal summary)
                      return (
                        <div
                          key={msg.id}
                          className="flex flex-col items-start gap-2"
                        >
                          <Surface
                            tone="paper"
                            padding="md"
                            className="w-full sm:max-w-[90%] space-y-3"
                          >
                            <div className="flex items-center gap-2">
                              <Sparkles
                                className="h-4 w-4 text-accent shrink-0"
                                aria-hidden="true"
                              />
                              <span className="text-[12px] font-semibold uppercase tracking-[0.04em] text-ink-muted">
                                {msg.isClarification
                                  ? 'Clarification needed'
                                  : 'Workflow proposal ready'}
                              </span>
                            </div>

                            <p className="text-[15px] text-ink leading-relaxed">
                              {msg.text}
                            </p>

                            {msg.isClarification && (
                              <p className="text-[13px] text-ink-muted">
                                Reply below with the missing details so FlowPilot
                                can assemble your exact workflow without guessing.
                              </p>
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
                                      {msg.proposal.trigger}
                                    </p>
                                    <p className="text-[13px] text-ink-secondary">
                                      <span className="font-semibold text-ink">
                                        Destination:
                                      </span>{' '}
                                      {msg.proposal.destination}
                                    </p>
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-2 pt-1">
                                  {msg.proposal.requiredServices.map((id) => (
                                    <div
                                      key={id}
                                      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[12px] font-semibold text-ink"
                                    >
                                      <GoogleServiceIcon
                                        serviceId={id}
                                        size="sm"
                                      />
                                      <span>
                                        {GOOGLE_INTEGRATION_BY_ID[id]?.name ?? id}
                                      </span>
                                    </div>
                                  ))}
                                </div>

                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-2 border-t border-border">
                                  <span className="text-[12px] text-ink-muted">
                                    {msg.proposal.actions.length} actions ·{' '}
                                    {msg.proposal.potentialRisks.length} risks
                                    flagged · 0 actions run
                                  </span>
                                  <Button
                                    type="button"
                                    variant="primary"
                                    size="md"
                                    rightIcon={<ArrowRight className="h-4 w-4" />}
                                    onClick={() => {
                                      setActiveProposal(msg.proposal!);
                                      setReviewingProposal(true);
                                    }}
                                  >
                                    Review workflow proposal
                                  </Button>
                                </div>
                              </div>
                            )}
                          </Surface>
                        </div>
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
                              Analyzing workflow intent...
                            </p>
                            <p className="text-[13px] text-ink-muted">
                              Identifying trigger, Google services, conditions,
                              permissions, and risks.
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
                    title="Could not generate workflow proposal"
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

                {/* Suggested Example Instructions (always visible on empty state, toggleable during chat) */}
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
                          className="text-[13px] font-semibold text-ink-secondary hover:text-ink"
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
                        <button
                          key={example.id}
                          type="button"
                          onClick={() => handleUseSuggestedPrompt(example.prompt)}
                          className="flex w-full items-start justify-between gap-3 p-4 text-left hover:bg-surface-subtle/60 transition-colors"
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
                        </button>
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
                        <div className="flex items-center gap-3">
                          {hasConversation && (
                            <button
                              type="button"
                              onClick={() =>
                                setShowExamplesPanel((prev) => !prev)
                              }
                              className="text-[12px] font-semibold text-accent hover:underline"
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
                          Press Ctrl+Enter (or Cmd+Enter) to send. Nothing runs
                          in Google until you confirm on the review screen.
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
                          {isPlanning ? 'Analyzing...' : 'Send'}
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
              className="flex h-full min-h-[44px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink transition-colors"
            >
              <Home className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Home
              </span>
            </Link>

            <Link
              href="/dashboard?tab=automations"
              className="flex h-full min-h-[44px] flex-col items-center justify-center gap-1 px-1 text-accent transition-colors"
            >
              <Workflow className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Automations
              </span>
            </Link>

            <Link
              href="/dashboard?tab=activity"
              className="flex h-full min-h-[44px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink transition-colors"
            >
              <Activity className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Activity
              </span>
            </Link>

            <Link
              href="/dashboard?tab=settings"
              className="flex h-full min-h-[44px] flex-col items-center justify-center gap-1 px-1 text-ink-muted hover:text-ink transition-colors"
            >
              <Settings className="h-5 w-5" aria-hidden="true" />
              <span className="text-[11px] font-semibold leading-none">
                Settings
              </span>
            </Link>
          </div>
        </nav>
      </div>
    </MotionConfig>
  );
}
