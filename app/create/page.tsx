import { redirect } from 'next/navigation';
import { AutomationPlannerClient } from '@/components/automations/AutomationPlannerClient';
import {
  isGoogleOAuthConfigured,
  listFreshPublicIntegrationStatuses,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
import { getServerSession } from '@/lib/server/session';

export default async function CreateAutomationPage({
  searchParams,
}: {
  searchParams: Promise<{ prompt?: string }>;
}) {
  const session = await getServerSession();

  if (!session) {
    redirect('/login');
  }

  if (!session.onboardingCompleted) {
    redirect('/onboarding');
  }

  const resolvedParams = await searchParams;
  const initialPrompt =
    typeof resolvedParams?.prompt === 'string'
      ? resolvedParams.prompt.slice(0, 2000)
      : '';

  const connections = await listFreshPublicIntegrationStatuses(session.uid);

  return (
    <AutomationPlannerClient
      initialSession={session}
      initialPrompt={initialPrompt}
      initialConnectionsState={{
        oauthConfigured: isGoogleOAuthConfigured(),
        callbackUrl: resolveGoogleCallbackUrl(),
        connections,
      }}
    />
  );
}
