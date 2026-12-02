'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { MotionConfig, motion } from 'motion/react';
import { BrandMark } from '@/components/layout/BrandMark';

export interface AuthShellProps {
  title: string;
  subtitle: string;
  children: React.ReactNode;
  footerNote?: React.ReactNode;
}

export function AuthShell({
  title,
  subtitle,
  children,
  footerNote,
}: AuthShellProps) {
  return (
    <MotionConfig reducedMotion="user">
      <div className="min-h-dvh bg-canvas text-ink flex flex-col items-center">
        <div className="flex min-h-dvh w-full max-w-[440px] flex-col px-5 pt-[max(env(safe-area-inset-top),20px)] pb-[max(env(safe-area-inset-bottom),24px)]">
          {/* Unobstructed Mobile Top Navigation */}
          <header className="flex h-12 items-center justify-between">
            <Link
              href="/"
              aria-label="Back to welcome screen"
              className="flex min-h-[44px] min-w-[44px] -ml-2 items-center justify-center rounded-lg text-ink-secondary hover:bg-surface-subtle hover:text-ink transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <ArrowLeft className="h-5 w-5" aria-hidden="true" />
            </Link>

            <BrandMark compact />

            <div className="w-[44px]" aria-hidden="true" />
          </header>

          {/* Main Content */}
          <motion.main
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            className="flex-1 flex flex-col justify-center py-6"
          >
            <div className="space-y-2 mb-6">
              <h1 className="text-[26px] sm:text-[28px] font-bold tracking-[-0.025em] leading-[1.15] text-ink">
                {title}
              </h1>
              <p className="text-[15px] text-ink-secondary leading-relaxed">
                {subtitle}
              </p>
            </div>

            {children}

            {footerNote && (
              <div className="mt-6 text-center text-[14px] text-ink-muted">
                {footerNote}
              </div>
            )}
          </motion.main>
        </div>
      </div>
    </MotionConfig>
  );
}
