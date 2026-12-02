'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowLeft,
  ArrowRight,
  Calendar,
  Check,
  CheckCircle2,
  FileSpreadsheet,
  FolderOpen,
  LockKeyhole,
  Mail,
  MailWarning,
  ShieldCheck,
  Sparkles,
  Unplug,
} from 'lucide-react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { cn } from '@/lib/utils';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { WorkflowIllustration } from '@/components/brand/WorkflowIllustration';
import { AuthAlert } from '@/components/auth/AuthAlert';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { useAuth } from '@/components/auth/AuthProvider';
import { GooglePermissionSheet } from '@/components/integrations/GooglePermissionSheet';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Surface } from '@/components/ui/Surface';
import { ListRow } from '@/components/ui/ListRow';
import {
  GOOGLE_INTEGRATIONS,
  GOOGLE_SERVICE_IDS,
  ONBOARDING_PURPOSE_OPTIONS,
  type GoogleServiceId,
} from '@/lib/integrations/google/catalog';
import {
  authorizeGoogleServiceWithOAuthPopup,
  disconnectGoogleService,
} from '@/lib/integrations/google/oauth-client';
import {
  completeUserOnboarding,
  removeUserIntegrationConnection,
  saveOnboardingProgress,
  saveUserIntegrationConnection,
} from '@/lib/firebase/users';
import type { ServerSession } from '@/lib/server/session';

const TOTAL_STEPS = 5;

const STEP_LABELS: Record<number, string> = {
  1: 'Welcome',
  2: 'Your purpose',
  3: 'Supported tools',
  4: 'Connect accounts',
  5: 'Ready to start',
};

const SERVICE_ICONS: Record<
  GoogleServiceId,
  React.ComponentType<{ className?: string }>
> = {
  gmail: Mail,
  drive: FolderOpen,
  sheets: FileSpreadsheet,
  calendar: Calendar,
};

function clampStep(step: number | undefined): number {
  if (typeof step !== 'number' || !Number.isFinite(step)) return 1;
  return Math.min(Math.max(Math.round(step), 1), TOTAL_STEPS);
}

export function OnboardingClient({
  initialSession,
}: {
  initialSession: ServerSession;
}) {
  const router = useRouter();
  const {
    user,
    profile,
    integrations,
    firestorePermissionWarning,
    setProfileState,
    setIntegrationsState,
  } = useAuth();

  const [stepOverride, setStepOverride] = React.useState<number | null>(null);
  const [purposeOverride, setPurposeOverride] = React.useState<string | null>(
    null
  );
  const [purposeDetailOverride, setPurposeDetailOverride] = React.useState<
    string | null
  >(null);
  const [connectionOverrides, setConnectionOverrides] = React.useState<
    Partial<Record<GoogleServiceId, string | null>>
  >({});
  const [skippedOverride, setSkippedOverride] = React.useState<
    GoogleServiceId[] | null
  >(null);

  const step = clampStep(
    stepOverride ?? initialSession.onboardingStep ?? profile?.onboardingStep
  );
  const selectedPurpose =
    purposeOverride ??
    initialSession.primaryGoal ??
    profile?.primaryGoal ??
    'Business operations';
  const purposeDetail =
    purposeDetailOverride ??
    initialSession.onboardingPurposeDetail ??
    profile?.onboardingPurposeDetail ??
    '';
  const skippedServices = React.useMemo(
    () =>
      skippedOverride ??
      initialSession.skippedIntegrations ??
      profile?.skippedIntegrations ??
      [],
    [
      skippedOverride,
      initialSession.skippedIntegrations,
      profile?.skippedIntegrations,
    ]
  );

  const connectedEmails = React.useMemo(() => {
    const merged: Partial<Record<GoogleServiceId, string>> = {
      ...(initialSession.connectedServices ?? {}),
    };
    for (const [id, rec] of Object.entries(integrations)) {
      if (rec?.status === 'connected' && rec.accountEmail) {
        merged[id as GoogleServiceId] = rec.accountEmail;
      }
    }
    for (const [id, val] of Object.entries(connectionOverrides)) {
      if (val === null) {
        delete merged[id as GoogleServiceId];
      } else if (typeof val === 'string') {
        merged[id as GoogleServiceId] = val;
      }
    }
    return merged;
  }, [initialSession.connectedServices, integrations, connectionOverrides]);

  const [reviewingService, setReviewingService] =
    React.useState<GoogleServiceId | null>(null);
  const [authorizingService, setAuthorizingService] =
    React.useState<GoogleServiceId | null>(null);
  const [oauthError, setOauthError] = React.useState<string | null>(null);

  const [savingStep, setSavingStep] = React.useState(false);
  const [saveIndicator, setSaveIndicator] = React.useState<string | null>(null);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  const displayName =
    user?.displayName || profile?.displayName || initialSession.displayName;
  const email = user?.email || initialSession.email;
  const isEmailVerified = user ? user.emailVerified : initialSession.emailVerified;

  const connectedCount = GOOGLE_SERVICE_IDS.filter((id) =>
    Boolean(connectedEmails[id])
  ).length;

  const persistProgress = React.useCallback(
    async (overrides: {
      nextStep?: number;
      nextGoal?: string;
      nextDetail?: string;
      nextConnected?: Partial<Record<GoogleServiceId, string>>;
      nextSkipped?: GoogleServiceId[];
    }) => {
      const targetStep = overrides.nextStep ?? step;
      const targetGoal = overrides.nextGoal ?? selectedPurpose;
      const targetDetail = overrides.nextDetail ?? purposeDetail;
      const targetConnected = overrides.nextConnected ?? connectedEmails;
      const targetSkipped = overrides.nextSkipped ?? skippedServices;

      const uid = user?.uid || initialSession.uid;

      if (user) {
        await saveOnboardingProgress(uid, {
          onboardingStep: targetStep,
          primaryGoal: targetGoal,
          onboardingPurposeDetail:
            targetGoal === 'Other' ? targetDetail : undefined,
          skippedIntegrations: targetSkipped,
        });

        setProfileState((prev) =>
          prev
            ? {
                ...prev,
                onboardingStep: targetStep,
                primaryGoal: targetGoal,
                onboardingPurposeDetail:
                  targetGoal === 'Other' ? targetDetail : prev.onboardingPurposeDetail,
                skippedIntegrations: targetSkipped,
              }
            : prev
        );
      }

      const idToken = user ? await user.getIdToken().catch(() => undefined) : undefined;
      await fetch('/api/auth/session', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          idToken,
          onboardingStep: targetStep,
          primaryGoal: targetGoal,
          onboardingPurposeDetail:
            targetGoal === 'Other' ? targetDetail : '',
          connectedServices: targetConnected,
          skippedIntegrations: targetSkipped,
        }),
      }).catch(() => undefined);

      setSaveIndicator('Progress saved');
    },
    [
      step,
      selectedPurpose,
      purposeDetail,
      connectedEmails,
      skippedServices,
      user,
      initialSession.uid,
      setProfileState,
    ]
  );

  React.useEffect(() => {
    if (!saveIndicator) return;
    const timer = window.setTimeout(() => setSaveIndicator(null), 2200);
    return () => window.clearTimeout(timer);
  }, [saveIndicator]);

  const goToStep = async (nextStep: number) => {
    setErrorMessage(null);
    setSavingStep(true);
    try {
      await persistProgress({ nextStep });
      setStepOverride(nextStep);
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Could not save your onboarding progress.'
      );
    } finally {
      setSavingStep(false);
    }
  };

  const handleOpenPermissionReview = (serviceId: GoogleServiceId) => {
    setOauthError(null);
    setReviewingService(serviceId);
  };

  const handleAuthorizeService = async (
    serviceId: GoogleServiceId,
    selectedAutomationIds: string[]
  ) => {
    setOauthError(null);
    setAuthorizingService(serviceId);
    try {
      const status = await authorizeGoogleServiceWithOAuthPopup(
        serviceId,
        selectedAutomationIds
      );
      const accountEmail = status.accountEmail;
      if (!accountEmail) {
        throw new Error('Google authorization did not return an account email.');
      }

      const nextConnected = {
        ...connectedEmails,
        [serviceId]: accountEmail,
      };
      const nextSkipped = skippedServices.filter((id) => id !== serviceId);

      setConnectionOverrides((prev) => ({
        ...prev,
        [serviceId]: accountEmail,
      }));
      setSkippedOverride(nextSkipped);

      const uid = user?.uid || initialSession.uid;
      if (user) {
        await saveUserIntegrationConnection(
          uid,
          serviceId,
          accountEmail,
          status.grantedScopes
        );
        setIntegrationsState((prev) => ({
          ...prev,
          [serviceId]: {
            uid,
            serviceId,
            status: 'connected',
            accountEmail,
            scopes: status.grantedScopes,
          },
        }));
      }

      await persistProgress({
        nextConnected,
        nextSkipped,
      });

      setReviewingService(null);
    } catch (error) {
      setOauthError(
        error instanceof Error
          ? error.message
          : 'Google authorization did not complete. You can try again or skip for now.'
      );
    } finally {
      setAuthorizingService(null);
    }
  };

  const handleDisconnectService = async (serviceId: GoogleServiceId) => {
    await disconnectGoogleService(serviceId).catch(() => undefined);
    const nextConnected = { ...connectedEmails };
    delete nextConnected[serviceId];
    setConnectionOverrides((prev) => ({
      ...prev,
      [serviceId]: null,
    }));

    const uid = user?.uid || initialSession.uid;
    if (user) {
      await removeUserIntegrationConnection(uid, serviceId);
      setIntegrationsState((prev) => {
        const updated = { ...prev };
        delete updated[serviceId];
        return updated;
      });
    }

    await persistProgress({ nextConnected });
  };

  const handleSkipIntegrations = async () => {
    const remainingUnconnected = GOOGLE_SERVICE_IDS.filter(
      (id) => !connectedEmails[id]
    );
    setSkippedOverride(remainingUnconnected);
    setErrorMessage(null);
    setSavingStep(true);
    try {
      await persistProgress({
        nextStep: 5,
        nextSkipped: remainingUnconnected,
      });
      setStepOverride(5);
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } finally {
      setSavingStep(false);
    }
  };

  const handleContinueFromConnect = async () => {
    const remainingUnconnected = GOOGLE_SERVICE_IDS.filter(
      (id) => !connectedEmails[id]
    );
    setSkippedOverride(remainingUnconnected);
    setErrorMessage(null);
    setSavingStep(true);
    try {
      await persistProgress({
        nextStep: 5,
        nextSkipped: remainingUnconnected,
      });
      setStepOverride(5);
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } finally {
      setSavingStep(false);
    }
  };

  const handleCompleteOnboarding = async () => {
    setErrorMessage(null);
    setSavingStep(true);
    try {
      const uid = user?.uid || initialSession.uid;
      const finalSkipped = GOOGLE_SERVICE_IDS.filter(
        (id) => !connectedEmails[id]
      );
      const goalSummary =
        selectedPurpose === 'Other' && purposeDetail.trim()
          ? `Other: ${purposeDetail.trim()}`
          : selectedPurpose;

      if (user) {
        const res = await completeUserOnboarding(uid, goalSummary, {
          onboardingPurposeDetail:
            selectedPurpose === 'Other' ? purposeDetail : undefined,
          skippedIntegrations: finalSkipped,
        });
        if (res.ok) {
          setProfileState((prev) =>
            prev
              ? {
                  ...prev,
                  onboardingCompleted: true,
                  onboardingStep: 5,
                  primaryGoal: goalSummary,
                  skippedIntegrations: finalSkipped,
                }
              : prev
          );
        }
      }

      const idToken = user ? await user.getIdToken(true) : undefined;
      const sessionRes = await fetch('/api/auth/session', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FlowPilot',
        },
        body: JSON.stringify({
          idToken,
          onboardingCompleted: true,
          onboardingStep: 5,
          primaryGoal: goalSummary,
          onboardingPurposeDetail:
            selectedPurpose === 'Other' ? purposeDetail.trim() : '',
          connectedServices: connectedEmails,
          skippedIntegrations: finalSkipped,
        }),
      });

      if (!sessionRes.ok) {
        throw new Error('Could not save your onboarding session.');
      }

      router.replace('/dashboard');
      router.refresh();
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : 'Could not complete onboarding. Please try again.'
      );
    } finally {
      setSavingStep(false);
    }
  };

  const progressPercent = Math.round((step / TOTAL_STEPS) * 100);

  return (
    <MotionConfig reducedMotion="user">
      <div className="min-h-dvh bg-canvas text-ink flex flex-col items-center">
        <div className="flex min-h-dvh w-full max-w-[540px] flex-col px-5 pt-[max(env(safe-area-inset-top),18px)] pb-[max(env(safe-area-inset-bottom),24px)]">
          {/* Top Navigation Bar */}
          <header className="flex h-12 items-center justify-between gap-3">
            {step > 1 ? (
              <button
                type="button"
                disabled={savingStep}
                onClick={() => void goToStep(step - 1)}
                aria-label="Go to previous step"
                className="flex min-h-[44px] min-w-[44px] -ml-2 items-center justify-center rounded-lg text-ink-secondary hover:bg-surface-subtle hover:text-ink transition-colors disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <ArrowLeft className="h-5 w-5" aria-hidden="true" />
              </button>
            ) : (
              <FlowPilotLogo variant="nav" />
            )}

            {step > 1 && <FlowPilotLogo variant="nav" showWordmark={false} />}

            <div className="flex items-center gap-2">
              {saveIndicator && (
                <span className="hidden sm:inline-flex items-center gap-1 text-[12px] font-medium text-sage">
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{saveIndicator}</span>
                </span>
              )}
              <LogoutButton variant="ghost" size="sm" className="-mr-2" />
            </div>
          </header>

          {/* Guided Progress Indicator */}
          <div className="mt-3 space-y-2">
            <div className="flex items-center justify-between gap-2 text-[13px]">
              <span className="font-mono font-medium text-ink-muted tabular-nums">
                Step {step} of {TOTAL_STEPS} ·{' '}
                <span className="font-sans font-semibold text-ink">
                  {STEP_LABELS[step]}
                </span>
              </span>
              <span className="font-mono text-xs tabular-nums text-accent font-medium">
                {progressPercent}%
              </span>
            </div>

            <div
              role="progressbar"
              aria-valuemin={1}
              aria-valuemax={TOTAL_STEPS}
              aria-valuenow={step}
              aria-label={`Onboarding progress: Step ${step} of ${TOTAL_STEPS}`}
              className="h-1.5 w-full overflow-hidden rounded-full bg-border"
            >
              <motion.div
                className="h-full rounded-full bg-accent"
                initial={false}
                animate={{ width: `${progressPercent}%` }}
                transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
              />
            </div>
          </div>

          {/* Alerts */}
          <div className="mt-4 space-y-3">
            {!isEmailVerified && (
              <AuthAlert
                tone="info"
                title="Verify your email when ready"
                message={`You can complete setup now, and confirm ${email} in your inbox anytime before sending automated emails.`}
                action={
                  <Link
                    href="/verify-email"
                    className="inline-flex items-center gap-1.5 font-semibold underline underline-offset-4 hover:opacity-80"
                  >
                    <MailWarning className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Manage email verification</span>
                  </Link>
                }
              />
            )}

            {firestorePermissionWarning && (
              <AuthAlert
                tone="info"
                message="Your session progress is saved. Publish the latest firestore.rules in Firebase Console to also sync detailed integration records to Firestore."
              />
            )}

            {errorMessage && <AuthAlert tone="error" message={errorMessage} />}
          </div>

          {/* Step Content */}
          <main className="flex-1 flex flex-col justify-between py-5">
            <AnimatePresence mode="wait" initial={false}>
              {step === 1 && (
                <motion.section
                  key="step-1"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  className="flex-1 flex flex-col justify-between gap-6"
                >
                  <div className="space-y-4">
                    <p className="text-[13px] font-semibold text-sage">
                      Welcome to FlowPilot, {displayName}
                    </p>
                    <h1 className="text-[28px] sm:text-[32px] font-bold tracking-[-0.025em] leading-[1.12] text-ink text-balance">
                      Automate repetitive Google Workspace work, safely.
                    </h1>
                    <p className="text-[15px] text-ink-secondary leading-relaxed">
                      FlowPilot connects with Gmail, Google Drive, Google Sheets,
                      and Google Calendar to handle routine sorting, logging, and
                      scheduling—while always asking your permission before any
                      important action.
                    </p>

                    <div className="py-2">
                      <WorkflowIllustration
                        priority
                        className="max-w-[380px] mx-auto"
                      />
                    </div>

                    <Surface tone="sage" padding="sm">
                      <div className="flex items-start gap-2.5">
                        <ShieldCheck
                          className="h-4 w-4 shrink-0 text-sage mt-0.5"
                          aria-hidden="true"
                        />
                        <p className="text-[13px] text-ink-secondary leading-relaxed">
                          Takes about a minute. Your choices save automatically so
                          you can stop and pick up later anytime.
                        </p>
                      </div>
                    </Surface>
                  </div>

                  <Button
                    variant="secondary"
                    size="lg"
                    fullWidth
                    loading={savingStep}
                    rightIcon={<ArrowRight className="h-4 w-4" />}
                    onClick={() => void goToStep(2)}
                    className="rounded-full bg-[#141413] hover:bg-[#262523]"
                  >
                    Let&apos;s Get Started
                  </Button>
                </motion.section>
              )}

              {step === 2 && (
                <motion.section
                  key="step-2"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  className="flex-1 flex flex-col justify-between gap-6"
                >
                  <div className="space-y-5">
                    <div className="space-y-2">
                      <h1 className="text-[26px] sm:text-[28px] font-bold tracking-[-0.025em] leading-[1.15] text-ink text-balance">
                        What is your primary purpose?
                      </h1>
                      <p className="text-[15px] text-ink-secondary leading-relaxed">
                        This helps FlowPilot suggest relevant Google Workspace
                        workflows for your day-to-day routine.
                      </p>
                    </div>

                    <Surface tone="paper" padding="none" className="overflow-hidden">
                      {ONBOARDING_PURPOSE_OPTIONS.map((option, idx) => {
                        const active = selectedPurpose === option.id;
                        return (
                          <ListRow
                            key={option.id}
                            title={option.label}
                            subtitle={option.description}
                            iconTone={active ? 'accent' : 'neutral'}
                            divider={idx < ONBOARDING_PURPOSE_OPTIONS.length - 1}
                            onClick={() => setPurposeOverride(option.id)}
                            className={active ? 'bg-surface-accent/45' : undefined}
                            rightSlot={
                              <span
                                className={cn(
                                  'flex h-5 w-5 items-center justify-center rounded-full border transition-colors',
                                  active
                                    ? 'border-accent bg-accent text-white'
                                    : 'border-border-strong bg-surface'
                                )}
                                aria-hidden="true"
                              >
                                {active && <Check className="h-3 w-3" />}
                              </span>
                            }
                          />
                        );
                      })}
                    </Surface>

                    {selectedPurpose === 'Other' && (
                      <Input
                        label="Tell us a little more (optional)"
                        placeholder="e.g. Non-profit volunteer coordination"
                        maxLength={120}
                        value={purposeDetail}
                        onChange={(e) => setPurposeDetailOverride(e.target.value)}
                      />
                    )}
                  </div>

                  <Button
                    variant="secondary"
                    size="lg"
                    fullWidth
                    loading={savingStep}
                    rightIcon={<ArrowRight className="h-4 w-4" />}
                    onClick={() => void goToStep(3)}
                    className="rounded-full bg-[#141413] hover:bg-[#262523]"
                  >
                    Continue
                  </Button>
                </motion.section>
              )}

              {step === 3 && (
                <motion.section
                  key="step-3"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  className="flex-1 flex flex-col justify-between gap-6"
                >
                  <div className="space-y-5">
                    <div className="space-y-2">
                      <h1 className="text-[26px] sm:text-[28px] font-bold tracking-[-0.025em] leading-[1.15] text-ink text-balance">
                        Four Google tools you can automate
                      </h1>
                      <p className="text-[15px] text-ink-secondary leading-relaxed">
                        Here is what each supported integration helps you handle.
                        Next, you can connect only the ones you want.
                      </p>
                    </div>

                    <div className="grid grid-cols-1 gap-3">
                      {GOOGLE_INTEGRATIONS.map((service) => {
                        const Icon = SERVICE_ICONS[service.id];
                        return (
                          <Surface
                            key={service.id}
                            tone="paper"
                            padding="md"
                            className="space-y-2"
                          >
                            <div className="flex items-center gap-3">
                              <span
                                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-subtle text-accent"
                                aria-hidden="true"
                              >
                                <Icon className="h-4 w-4" />
                              </span>
                              <div className="min-w-0">
                                <h2 className="text-[15px] font-semibold text-ink">
                                  {service.name}
                                </h2>
                                <p className="text-[12px] font-medium text-ink-muted">
                                  {service.shortLabel}
                                </p>
                              </div>
                            </div>
                            <p className="text-[14px] text-ink-secondary leading-relaxed">
                              {service.step3Summary}
                            </p>
                          </Surface>
                        );
                      })}
                    </div>
                  </div>

                  <Button
                    variant="secondary"
                    size="lg"
                    fullWidth
                    loading={savingStep}
                    rightIcon={<ArrowRight className="h-4 w-4" />}
                    onClick={() => void goToStep(4)}
                    className="rounded-full bg-[#141413] hover:bg-[#262523]"
                  >
                    Choose Accounts to Connect
                  </Button>
                </motion.section>
              )}

              {step === 4 && (
                <motion.section
                  key="step-4"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  className="flex-1 flex flex-col justify-between gap-6"
                >
                  <div className="space-y-5">
                    <div className="space-y-2">
                      <h1 className="text-[26px] sm:text-[28px] font-bold tracking-[-0.025em] leading-[1.15] text-ink text-balance">
                        Connect your Google accounts
                      </h1>
                      <p className="text-[15px] text-ink-secondary leading-relaxed">
                        Connect each service individually—or skip any you do not
                        need right now. You will review permissions first before
                        Google asks you to approve.
                      </p>
                    </div>

                    <Surface tone="subtle" padding="sm">
                      <div className="flex items-start gap-2.5">
                        <LockKeyhole
                          className="h-4 w-4 shrink-0 text-accent mt-0.5"
                          aria-hidden="true"
                        />
                        <p className="text-[13px] text-ink-secondary leading-relaxed">
                          Tapping <strong className="text-ink">Connect</strong>{' '}
                          shows the exact permissions requested for that tool
                          before Google authorization opens.
                        </p>
                      </div>
                    </Surface>

                    <div className="space-y-3">
                      {GOOGLE_INTEGRATIONS.map((service) => {
                        const Icon = SERVICE_ICONS[service.id];
                        const connectedAccount = connectedEmails[service.id];
                        const isConnected = Boolean(connectedAccount);

                        return (
                          <Surface
                            key={service.id}
                            tone="paper"
                            padding="md"
                            className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5"
                          >
                            <div className="flex items-start gap-3 min-w-0">
                              <span
                                className={cn(
                                  'flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border',
                                  isConnected
                                    ? 'bg-surface-sage text-sage border-sage-border'
                                    : 'bg-surface-subtle text-ink-secondary border-border'
                                )}
                                aria-hidden="true"
                              >
                                <Icon className="h-4 w-4" />
                              </span>
                              <div className="min-w-0">
                                <p className="text-[15px] font-semibold text-ink">
                                  {service.name}
                                </p>
                                {isConnected ? (
                                  <p className="mt-0.5 flex items-center gap-1.5 text-[13px] font-medium text-sage truncate">
                                    <CheckCircle2
                                      className="h-3.5 w-3.5 shrink-0"
                                      aria-hidden="true"
                                    />
                                    <span className="truncate">
                                      Connected · {connectedAccount}
                                    </span>
                                  </p>
                                ) : (
                                  <p className="mt-0.5 text-[13px] text-ink-muted">
                                    {service.shortLabel} · Optional
                                  </p>
                                )}
                              </div>
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              {isConnected ? (
                                <>
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() =>
                                      handleOpenPermissionReview(service.id)
                                    }
                                    className="rounded-full"
                                  >
                                    Switch
                                  </Button>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    leftIcon={<Unplug className="h-3.5 w-3.5" />}
                                    onClick={() =>
                                      void handleDisconnectService(service.id)
                                    }
                                    className="rounded-full text-ink-muted"
                                  >
                                    Disconnect
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() =>
                                    handleOpenPermissionReview(service.id)
                                  }
                                  className="w-full sm:w-auto rounded-full border-border-strong font-semibold"
                                >
                                  Connect
                                </Button>
                              )}
                            </div>
                          </Surface>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-2.5 pt-2">
                    <Button
                      variant="secondary"
                      size="lg"
                      fullWidth
                      loading={savingStep}
                      rightIcon={<ArrowRight className="h-4 w-4" />}
                      onClick={() => void handleContinueFromConnect()}
                      className="rounded-full bg-[#141413] hover:bg-[#262523]"
                    >
                      {connectedCount > 0
                        ? `Continue (${connectedCount} connected)`
                        : 'Continue'}
                    </Button>

                    {connectedCount < GOOGLE_INTEGRATIONS.length && (
                      <Button
                        variant="ghost"
                        size="md"
                        fullWidth
                        disabled={savingStep}
                        onClick={() => void handleSkipIntegrations()}
                        className="rounded-full text-ink-secondary"
                      >
                        {connectedCount === 0
                          ? 'Skip all for now — connect later'
                          : 'Skip remaining — connect later'}
                      </Button>
                    )}
                  </div>
                </motion.section>
              )}

              {step === 5 && (
                <motion.section
                  key="step-5"
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                  className="flex-1 flex flex-col justify-between gap-6"
                >
                  <div className="space-y-5">
                    <div className="space-y-2">
                      <div className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-sage">
                        <Sparkles className="h-4 w-4" aria-hidden="true" />
                        <span>Setup Complete</span>
                      </div>
                      <h1 className="text-[26px] sm:text-[30px] font-bold tracking-[-0.025em] leading-[1.15] text-ink text-balance">
                        You&apos;re ready to enter FlowPilot
                      </h1>
                      <p className="text-[15px] text-ink-secondary leading-relaxed">
                        Review your workspace preferences below. You can adjust
                        your integrations anytime from the main dashboard.
                      </p>
                    </div>

                    <Surface tone="paper" padding="none" className="overflow-hidden">
                      <ListRow
                        title="Primary Purpose"
                        subtitle={
                          selectedPurpose === 'Other' && purposeDetail.trim()
                            ? `Other · ${purposeDetail.trim()}`
                            : selectedPurpose
                        }
                        iconTone="accent"
                        leadingIcon={<Sparkles className="h-4 w-4" />}
                        trailingText="Edit"
                        onClick={() => void goToStep(2)}
                      />

                      {GOOGLE_INTEGRATIONS.map((service, idx) => {
                        const Icon = SERVICE_ICONS[service.id];
                        const connectedAccount = connectedEmails[service.id];
                        const isConnected = Boolean(connectedAccount);
                        return (
                          <ListRow
                            key={service.id}
                            title={service.name}
                            subtitle={
                              isConnected
                                ? `Connected as ${connectedAccount}`
                                : 'Skipped · Connect anytime from Dashboard'
                            }
                            leadingIcon={<Icon className="h-4 w-4" />}
                            iconTone={isConnected ? 'sage' : 'neutral'}
                            trailingText={isConnected ? 'Ready' : 'Later'}
                            divider={idx < GOOGLE_INTEGRATIONS.length - 1}
                            onClick={() => void goToStep(4)}
                          />
                        );
                      })}
                    </Surface>
                  </div>

                  <div className="space-y-2.5">
                    <Button
                      variant="secondary"
                      size="lg"
                      fullWidth
                      loading={savingStep}
                      rightIcon={<ArrowRight className="h-4 w-4" />}
                      onClick={() => void handleCompleteOnboarding()}
                      className="rounded-full bg-[#141413] hover:bg-[#262523]"
                    >
                      Go to Main Dashboard
                    </Button>
                  </div>
                </motion.section>
              )}
            </AnimatePresence>
          </main>
        </div>

        {/* Step 5: Clear Pre-Authorization Permission Review Sheet */}
        <GooglePermissionSheet
          key={reviewingService ?? 'closed'}
          serviceId={reviewingService}
          open={Boolean(reviewingService)}
          loading={Boolean(authorizingService)}
          error={oauthError}
          onClose={() => {
            setOauthError(null);
            setReviewingService(null);
          }}
          onConfirmAuthorize={(serviceId, selectedIds) =>
            void handleAuthorizeService(serviceId, selectedIds)
          }
        />
      </div>
    </MotionConfig>
  );
}
