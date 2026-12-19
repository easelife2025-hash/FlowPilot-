'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Activity,
  ArrowLeft,
  BookOpen,
  Home,
  Layers,
  Link2,
  RefreshCw,
  Settings,
  Sparkles,
  Workflow,
} from 'lucide-react';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { Surface } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import { ListRowSkeleton } from '@/components/ui/EmptyState';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary';
import { WorkflowProposalReview } from './WorkflowProposalReview';
import {
  buildStructuredSpecFromWorkflowData,
  type WorkflowApprovalTask,
} from '@/lib/automations/workflow-review';
import {
  getUserWorkflowById,
  type WorkflowItem,
} from '@/lib/firebase/workflows';
import {
  fetchGoogleConnectionCentreState,
  type GoogleConnectionCentreState,
} from '@/lib/integrations/google/oauth-client';
import type { ServerSession } from '@/lib/server/session';

export function WorkflowReviewPageClient({
  workflowId,
  initialSession,
  initialConnectionsState,
}: {
  workflowId: string;
  initialSession: ServerSession;
  initialConnectionsState: GoogleConnectionCentreState;
}) {
  const router = useRouter();
  const { user, profile } = useAuth();
  const uid = user?.uid || initialSession.uid;

  const [connectionsState, setConnectionsState] =
    React.useState<GoogleConnectionCentreState>(initialConnectionsState);
  const [workflow, setWorkflow] = React.useState<WorkflowItem | null>(null);
  const [approvalTasks, setApprovalTasks] = React.useState<
    WorkflowApprovalTask[]
  >([]);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [rulesNotice, setRulesNotice] = React.useState(false);

  const displayName =
    user?.displayName || profile?.displayName || initialSession.displayName;
  const email = user?.email || initialSession.email;

  const handleRetryLoad = async () => {
    setLoading(true);
    setLoadError(null);

    try {
      const [wfRes, connRes] = await Promise.all([
        getUserWorkflowById(uid, workflowId),
        fetchGoogleConnectionCentreState().catch(() => null),
      ]);

      if (connRes && 'connections' in connRes) {
        setConnectionsState(connRes);
      }

      setRulesNotice(wfRes.permissionError);
      setWorkflow(wfRes.workflow);
      setApprovalTasks(wfRes.approvalTasks);
      setLoadError(wfRes.workflow ? null : wfRes.error);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : 'Could not load this automation for review.'
      );
    } finally {
      setLoading(false);
    }
  };

  React.useEffect(() => {
    let cancelled = false;

    Promise.all([
      getUserWorkflowById(uid, workflowId),
      fetchGoogleConnectionCentreState().catch(() => null),
    ])
      .then(([wfRes, connRes]) => {
        if (cancelled) return;
        if (connRes && 'connections' in connRes) {
          setConnectionsState(connRes);
        }
        setRulesNotice(wfRes.permissionError);
        setWorkflow(wfRes.workflow);
        setApprovalTasks(wfRes.approvalTasks);
        setLoadError(wfRes.workflow ? null : wfRes.error);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(
          err instanceof Error
            ? err.message
            : 'Could not load this automation for review.'
        );
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [uid, workflowId]);

  const structuredProposal = React.useMemo(() => {
    if (!workflow) return null;
    return buildStructuredSpecFromWorkflowData({
      id: workflow.id,
      name: workflow.name,
      instruction: workflow.instruction,
      services: workflow.services,
      triggerType: workflow.triggerType,
      riskLevel: workflow.riskLevel,
      scheduleLabel: workflow.scheduleLabel,
      workflowPlan: workflow.workflowPlan,
    });
  }, [workflow]);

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
              href="/create"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold text-ink-secondary hover:bg-surface-subtle hover:text-ink whitespace-nowrap transition-colors"
            >
              <Sparkles
                className="h-[18px] w-[18px] shrink-0 text-accent"
                aria-hidden="true"
              />
              <span>Create with AI</span>
            </Link>

            <Link
              href="/dashboard?tab=automations"
              aria-current="page"
              className="flex w-full min-h-[44px] items-center gap-3 rounded-lg px-3.5 text-[14px] font-semibold bg-surface-accent text-accent whitespace-nowrap transition-colors"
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
          <Link
            href="/dashboard?tab=automations"
            className="inline-flex min-h-[44px] items-center gap-1.5 px-2 -mr-2 rounded-lg text-[13px] font-semibold text-ink-secondary hover:text-ink active:scale-[0.97] transition-[color,transform] duration-150 touch-manipulation"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Automations</span>
          </Link>
        </header>

        {/* Main Content */}
        <div className="flex-1 flex flex-col md:pl-60 lg:pl-64 min-w-0">
          <header className="hidden md:flex sticky top-0 z-20 h-14 items-center justify-between gap-8 border-b border-border bg-canvas/95 backdrop-blur-md px-6 lg:px-10">
            <div className="min-w-0 flex items-center gap-3">
              <h1 className="text-[15px] font-semibold text-ink truncate">
                Workflow Review &amp; Approval
              </h1>
              <span className="text-border-strong" aria-hidden="true">
                /
              </span>
              <p className="text-[13px] text-ink-muted truncate">
                {workflow?.name ?? email}
              </p>
            </div>
            <Link
              href="/dashboard?tab=automations"
              className="inline-flex min-h-[44px] sm:min-h-[38px] items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-surface-subtle active:scale-[0.97] transition-[background-color,transform] duration-150 touch-manipulation"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>All automations</span>
            </Link>
          </header>

          <main className="flex-1 w-full max-w-4xl mx-auto px-4 sm:px-6 lg:px-10 pt-5 pb-20 md:py-8 space-y-6">
            {rulesNotice && (
              <AuthAlert
                tone="info"
                title="Publish updated Firestore rules"
                message="Publish the latest firestore.rules in your Firebase Console (flowpilot-7f0de) so full workflow plans and approval tasks sync across sessions."
              />
            )}

            {loading ? (
              <Surface tone="paper" padding="lg" className="space-y-4">
                <p className="text-[14px] font-semibold text-ink">
                  Loading automation review...
                </p>
                <ListRowSkeleton rows={4} />
              </Surface>
            ) : loadError || !workflow || !structuredProposal ? (
              <Surface tone="paper" padding="lg" className="space-y-4">
                <AuthAlert
                  tone="error"
                  title="Could not open workflow review"
                  message={
                    loadError ||
                    'This automation may have been deleted or belongs to a different account.'
                  }
                />
                <div className="flex flex-wrap items-center gap-2.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    leftIcon={<RefreshCw className="h-3.5 w-3.5" />}
                    onClick={() => void handleRetryLoad()}
                  >
                    Try again
                  </Button>
                  <Link
                    href="/dashboard?tab=automations"
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-accent px-4 text-[13px] font-semibold text-white hover:bg-accent-hover active:scale-[0.97] transition-[background-color,transform] duration-150 touch-manipulation"
                  >
                    <span>Back to Automations</span>
                  </Link>
                </div>
              </Surface>
            ) : (
              <ErrorBoundary
                title="Workflow review encountered an error"
                description="Your workflow configuration is safely saved in Firestore. Try reloading this review panel."
                onReset={() => void handleRetryLoad()}
              >
                <WorkflowProposalReview
                  key={`${workflow.id}-${workflow.updatedAtMs}`}
                  uid={uid}
                  proposal={structuredProposal}
                  draftWorkflowId={workflow.id}
                  initialWorkflowStatus={workflow.status}
                  initialApprovedCategories={
                    workflow.approvedSensitiveCategories ?? []
                  }
                  initialApprovalTasks={approvalTasks}
                  connections={connectionsState.connections}
                  backButtonLabel="Back to Automations"
                  onBackToConversation={() =>
                    router.push('/dashboard?tab=automations')
                  }
                  onResetAndCreateAnother={() => router.push('/create')}
                  onSaved={(updated) => setWorkflow(updated)}
                />
              </ErrorBoundary>
            )}
          </main>
      </div>
    </div>
  );
}
