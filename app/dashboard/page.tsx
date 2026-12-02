import { redirect } from 'next/navigation';
import {
  DashboardClient,
  type DashboardTab,
} from '@/components/dashboard/DashboardClient';
import {
  isGoogleOAuthConfigured,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
import { listPublicIntegrationStatuses } from '@/lib/server/oauth-vault';
import { getServerSession } from '@/lib/server/session';

function resolveInitialTab(rawTab?: string): DashboardTab {
  switch (rawTab) {
    case 'automations':
      return 'automations';
    case 'activity':
      return 'activity';
    case 'settings':
    case 'account':
      return 'settings';
    case 'home':
    case 'workspace':
    default:
      return 'home';
  }
}

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  const session = await getServerSession();

  if (!session) {
    redirect('/login');
  }

  if (!session.onboardingCompleted) {
    redirect('/onboarding');
  }

  const resolvedParams = await searchParams;
  const initialTab = resolveInitialTab(resolvedParams?.tab);
  const connections = await listPublicIntegrationStatuses(session.uid);

  return (
    <DashboardClient
      initialSession={session}
      initialTab={initialTab}
      initialConnectionsState={{
        oauthConfigured: isGoogleOAuthConfigured(),
        callbackUrl: resolveGoogleCallbackUrl(),
        connections,
      }}
    />
  );
}
