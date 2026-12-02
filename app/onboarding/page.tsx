import { redirect } from 'next/navigation';
import { getServerSession } from '@/lib/server/session';
import { OnboardingClient } from '@/components/onboarding/OnboardingClient';

export default async function OnboardingPage() {
  const session = await getServerSession();

  if (!session) {
    redirect('/login');
  }

  if (session.onboardingCompleted) {
    redirect('/dashboard');
  }

  return <OnboardingClient initialSession={session} />;
}
