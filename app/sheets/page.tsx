import { redirect } from 'next/navigation';
import { getServerSession } from '@/lib/server/session';
import { SheetsWorkbenchClient } from '@/components/sheets/SheetsWorkbenchClient';

export default async function SheetsPage() {
  const session = await getServerSession();

  if (!session) {
    redirect('/login');
  }

  if (!session.onboardingCompleted) {
    redirect('/onboarding');
  }

  return <SheetsWorkbenchClient userEmail={session.email} />;
}
