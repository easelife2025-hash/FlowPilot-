import { redirect } from 'next/navigation';
import { WorkflowReviewPageClient } from '@/components/automations/WorkflowReviewPageClient';
import {
  isGoogleOAuthConfigured,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
import { listPublicIntegrationStatuses } from '@/lib/server/oauth-vault';
import { getServerSession } from '@/lib/server/session';

export default async function WorkflowReviewPage({
  params,
}: {
  params: Promise<{ workflowId: string }>;
}) {
  const session = await getServerSession();

  if (!session) {
    redirect('/login');
  }

  if (!session.onboardingCompleted) {
    redirect('/onboarding');
  }

  const { workflowId } = await params;
  const decodedId = decodeURIComponent(workflowId || '').trim();
  if (!decodedId) {
    redirect('/dashboard?tab=automations');
  }

  const connections = await listPublicIntegrationStatuses(session.uid);

  return (
    <WorkflowReviewPageClient
      workflowId={decodedId}
      initialSession={session}
      initialConnectionsState={{
        oauthConfigured: isGoogleOAuthConfigured(),
        callbackUrl: resolveGoogleCallbackUrl(),
        connections,
      }}
    />
  );
}
