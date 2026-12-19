import { redirect } from 'next/navigation';
import { WorkflowReviewPageClient } from '@/components/automations/WorkflowReviewPageClient';
import {
  isGoogleOAuthConfigured,
  listFreshPublicIntegrationStatuses,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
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
  let decodedId = '';
  try {
    decodedId = decodeURIComponent(workflowId || '').trim();
  } catch {
    redirect('/dashboard?tab=automations');
  }
  if (!decodedId || !/^[a-zA-Z0-9_-]{1,128}$/.test(decodedId)) {
    redirect('/dashboard?tab=automations');
  }

  const connections = await listFreshPublicIntegrationStatuses(session.uid);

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
