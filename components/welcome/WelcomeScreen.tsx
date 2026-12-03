'use client';

import * as React from 'react';
import Link from 'next/link';
import { MotionConfig, motion } from 'motion/react';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';
import { WorkflowIllustration } from '@/components/brand/WorkflowIllustration';

export function WelcomeScreen() {
  return (
    <MotionConfig reducedMotion="user">
      <div className="relative min-h-dvh w-full overflow-hidden bg-gradient-to-b from-[#FAF9F6] via-[#EFF2EE] to-[#F3F1EC] text-ink flex flex-col items-center">
        {/* Soft studio radial glow behind the 3D centerpiece */}
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_at_50%_54%,rgba(232,237,232,0.7)_0%,rgba(250,249,246,0)_70%)]"
        />

        {/* Mobile-first full-screen vertical layout */}
        <main className="relative z-10 flex min-h-dvh w-full max-w-[460px] flex-col justify-between px-5 pt-[max(env(safe-area-inset-top),28px)] pb-[max(env(safe-area-inset-bottom),24px)]">
          {/* Upper region: Brand lockup + Bold Headline + Supporting Copy */}
          <motion.header
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
            className="flex flex-col items-center text-center pt-4 sm:pt-6"
          >
            <FlowPilotLogo variant="login" />

            <h1 className="mt-6 sm:mt-7 text-[31px] sm:text-[34px] font-bold tracking-[-0.03em] leading-[1.08] text-ink text-balance">
              Your busywork.
              <br />
              Handled automatically.
            </h1>

            <p className="mt-3 max-w-[33ch] text-[14px] sm:text-[15px] font-normal leading-[1.5] text-ink-secondary text-balance">
              Connect your Google tools. Tell us what to automate. Let FlowPilot
              handle the repetitive work.
            </p>
          </motion.header>

          {/* Center visual stage: Reusable 3D connected workflows asset (24 KB WebP) */}
          <motion.div
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.36, delay: 0.05, ease: [0.16, 1, 0.3, 1] }}
            className="-mx-5 my-2 flex-1 flex items-center justify-center min-h-[210px]"
          >
            <WorkflowIllustration priority className="max-w-[500px] mx-auto" />
          </motion.div>

          {/* Bottom Thumb Zone: Primary Black CTA + Secondary Outlined CTA */}
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.28, delay: 0.1, ease: [0.16, 1, 0.3, 1] }}
            className="w-full space-y-3 pt-2"
          >
            <Link
              href="/register"
              className="flex w-full min-h-[52px] items-center justify-center rounded-full bg-[#141413] px-6 text-[15px] font-semibold tracking-[-0.01em] text-white whitespace-nowrap transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] hover:bg-[#262523] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-[#F3F1EC]"
            >
              Get Started
            </Link>

            <Link
              href="/login"
              className="flex w-full min-h-[52px] items-center justify-center rounded-full border border-[#CFCBC2] bg-[#FAF9F6]/85 backdrop-blur-sm px-6 text-[15px] font-semibold tracking-[-0.01em] text-ink whitespace-nowrap transition-[background-color,border-color,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] hover:bg-surface-subtle hover:border-border-strong active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-[#F3F1EC]"
            >
              I Already Have an Account
            </Link>

            <div className="flex items-center justify-center gap-3 pt-1 text-[12px] text-ink-muted">
              <Link
                href="/privacy"
                className="hover:text-ink underline underline-offset-4 transition-colors"
              >
                Privacy Policy
              </Link>
              <span aria-hidden="true">·</span>
              <Link
                href="/terms"
                className="hover:text-ink underline underline-offset-4 transition-colors"
              >
                Terms of Service
              </Link>
            </div>
          </motion.div>
        </main>
      </div>
    </MotionConfig>
  );
}
