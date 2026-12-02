'use client';

import * as React from 'react';
import Image from 'next/image';
import { cn } from '@/lib/utils';

export interface WorkflowIllustrationProps {
  priority?: boolean;
  className?: string;
}

/**
 * Reusable, background-independent 3D workflow asset representing
 * four connected Google Workspace concepts: Email, File Organisation,
 * Spreadsheet Processing, and Scheduling.
 *
 * Asset: /public/assets/brand/flowpilot-workflow-3d.webp (960x544, 24 KB)
 */
export function WorkflowIllustration({
  priority = false,
  className,
}: WorkflowIllustrationProps) {
  const [failed, setFailed] = React.useState(false);

  if (failed) {
    return (
      <div
        className={cn(
          'flex aspect-[960/544] w-full items-center justify-center rounded-xl border border-sage-border bg-surface-sage/60 px-6 text-center',
          className
        )}
      >
        <p className="text-[13px] font-medium text-sage">
          Email · Files · Sheets · Calendar
        </p>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'relative w-full aspect-[960/544] select-none overflow-hidden',
        className
      )}
    >
      <Image
        src="/assets/brand/flowpilot-workflow-3d.webp"
        alt="Connected 3D workflow modules representing email, file organization, spreadsheet processing, and scheduling"
        width={960}
        height={544}
        priority={priority}
        sizes="(max-width: 480px) 100vw, 480px"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="h-full w-full object-contain mix-blend-multiply [mask-image:radial-gradient(ellipse_94%_90%_at_50%_50%,black_68%,transparent_100%)]"
      />
    </div>
  );
}
