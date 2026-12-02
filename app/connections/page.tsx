import { redirect } from 'next/navigation';
import { ConnectionsPageClient } from '@/components/integrations/ConnectionsPageClient';
import {
  isGoogleOAuthConfigured,
  resolveGoogleCallbackUrl,
} from '@/lib/server/google-oauth';
import { listPublicIntegrationStatuses } from '@/lib/server/oauth-vault';
import { getServerSession } from '@/lib/server/session';

export default async function ConnectionsPage() {
  const session = await getServerSession();

  if (!session) {
    redirect('/login');
  }

  const connections = await listPublicIntegrationStatuses(session.uid);

  return (
    <ConnectionsPageClient
      initialSession={session}
      initialState={{
        oauthConfigured: isGoogleOAuthConfigured(),
        callbackUrl: resolveGoogleCallbackUrl(),
        connections,
      }}
    />
  );
}
