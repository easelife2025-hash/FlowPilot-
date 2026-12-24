'use client';

import * as React from 'react';
import { Download, Share, X } from 'lucide-react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const subscribeNoop = () => () => {};

export function PWAInstallButton({ className }: { className?: string }) {
  const isClient = React.useSyncExternalStore(
    subscribeNoop,
    () => true,
    () => false
  );

  const [deferredPrompt, setDeferredPrompt] =
    React.useState<BeforeInstallPromptEvent | null>(null);
  const [installedNow, setInstalledNow] = React.useState(false);
  const [showIosGuide, setShowIosGuide] = React.useState(false);

  const isStandalone = isClient
    ? window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true
    : false;

  const isIOS = isClient
    ? /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase())
    : false;

  React.useEffect(() => {
    if (!isClient) return;

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    const handleAppInstalled = () => {
      setInstalledNow(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
    };
  }, [isClient]);

  if (!isClient || isStandalone || installedNow) {
    return null;
  }

  const handleInstall = async () => {
    if (!deferredPrompt) return;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      setInstalledNow(true);
    }
    setDeferredPrompt(null);
  };

  if (deferredPrompt) {
    return (
      <button
        type="button"
        onClick={() => void handleInstall()}
        className={
          className ||
          'inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-border-strong bg-surface px-4 text-[14px] font-semibold text-ink hover:bg-surface-subtle transition-colors cursor-pointer touch-manipulation'
        }
      >
        <Download className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
        <span>Install FlowPilot</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIosGuide(true)}
          className={
            className ||
            'inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-border-strong bg-surface px-4 text-[14px] font-semibold text-ink hover:bg-surface-subtle transition-colors cursor-pointer touch-manipulation'
          }
        >
          <Share className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
          <span>Install on iPhone / iPad</span>
        </button>

        {showIosGuide && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Install FlowPilot on iPhone or iPad"
            className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 backdrop-blur-[2px] p-4"
          >
            <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-6 space-y-4 shadow-xl">
              <div className="flex items-start justify-between gap-3">
                <h3 className="text-[16px] font-semibold text-ink">
                  Install on iPhone or iPad
                </h3>
                <button
                  type="button"
                  onClick={() => setShowIosGuide(false)}
                  aria-label="Close instructions"
                  className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted hover:bg-surface-subtle hover:text-ink cursor-pointer"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
              <ol className="list-decimal pl-5 space-y-1.5 text-[14px] leading-relaxed text-ink-secondary">
                <li>
                  Tap the <strong className="font-semibold text-ink">Share</strong> button in Safari&apos;s toolbar.
                </li>
                <li>
                  Scroll down and tap <strong className="font-semibold text-ink">Add to Home Screen</strong>.
                </li>
                <li>
                  Tap <strong className="font-semibold text-ink">Add</strong> to launch FlowPilot full-screen.
                </li>
              </ol>
              <button
                type="button"
                onClick={() => setShowIosGuide(false)}
                className="inline-flex min-h-[44px] w-full items-center justify-center rounded-lg bg-ink px-4 text-[14px] font-semibold text-white hover:opacity-90 cursor-pointer"
              >
                Got it
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
}
