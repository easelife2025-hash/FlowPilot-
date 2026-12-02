import { redirect } from 'next/navigation';
import { getServerSession } from '@/lib/server/session';
import { WelcomeScreen } from '@/components/welcome/WelcomeScreen';

export default async function HomePage() {
  const session = await getServerSession();

  if (session) {
    redirect(session.onboardingCompleted ? '/dashboard' : '/onboarding');
  }

  return <WelcomeScreen />;
}
