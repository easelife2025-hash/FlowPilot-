import { redirect } from 'next/navigation';
import { AutomationLibraryClient } from '@/components/library/AutomationLibraryClient';
import {
  isGoogleOAuthConfigured,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
import { listPublicIntegrationStatuses } from '@/lib/server/oauth-vault';
import { getServerSession } from '@/lib/server/session';

export default async function AutomationLibraryPage() {
  const session = await getServerSession();

  if (!session) {
    redirect('/login');
  }

  if (!session.onboardingCompleted) {
    redirect('/onboarding');
  }

  const connections = await listPublicIntegrationStatuses(session.uid);

  return (
    <AutomationLibraryClient
      initialSession={session}
      initialConnectionsState={{
        oauthConfigured: isGoogleOAuthConfigured(),
        callbackUrl: resolveGoogleCallbackUrl(),
        connections,
      }}
    />
  );
}
