'use client';

import * as React from 'react';
import { motion } from 'motion/react';
import { ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  SNAPPY_SPRING,
  TapRippleLayer,
  useTapRipple,
} from '@/components/ui/MotionPrimitives';

export interface ListRowProps {
  title: string;
  subtitle?: string;
  trailingText?: string;
  leadingIcon?: React.ReactNode;
  iconTone?: 'neutral' | 'sage' | 'accent' | 'white';
  onClick?: () => void;
  rightSlot?: React.ReactNode;
  showChevron?: boolean;
  divider?: boolean;
  className?: string;
}

const iconToneClasses = {
  neutral: 'bg-surface-subtle text-ink-secondary border-border',
  sage: 'bg-surface-sage text-sage border-sage-border',
  accent: 'bg-surface-accent text-accent border-[#F2D5C9]',
  white: 'bg-white border-border shadow-[0_1px_2px_rgba(20,20,19,0.04)]',
};

export function ListRow({
  title,
  subtitle,
  trailingText,
  leadingIcon,
  iconTone = 'neutral',
  onClick,
  rightSlot,
  showChevron = false,
  divider = true,
  className,
}: ListRowProps) {
  const { ripples, triggerRipple } = useTapRipple(!onClick);

  const content = (
    <>
      {leadingIcon && (
        <span
          className={cn(
            'relative z-10 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border',
            iconToneClasses[iconTone]
          )}
          aria-hidden="true"
        >
          {leadingIcon}
        </span>
      )}

      <div className="relative z-10 min-w-0 flex-1 text-left">
        <p className="truncate text-[15px] font-semibold text-ink leading-snug">
          {title}
        </p>
        {subtitle && (
          <p className="truncate text-[13px] text-ink-muted leading-snug mt-0.5">
            {subtitle}
          </p>
        )}
      </div>

      {trailingText && (
        <span className="relative z-10 shrink-0 font-mono text-xs tabular-nums text-ink-muted whitespace-nowrap">
          {trailingText}
        </span>
      )}

      {rightSlot && <div className="relative z-10 shrink-0">{rightSlot}</div>}

      {showChevron && (
        <ChevronRight
          className="relative z-10 h-4 w-4 shrink-0 text-ink-muted transition-transform duration-150 group-hover:translate-x-0.5"
          aria-hidden="true"
        />
      )}
    </>
  );

  const rowClasses = cn(
    'group relative overflow-hidden flex w-full min-h-[60px] items-center gap-3.5 px-4 py-3 text-left',
    divider && 'border-b border-border last:border-b-0',
    onClick &&
      'cursor-pointer touch-manipulation select-none transition-colors duration-150 hover:bg-surface-subtle/60 active:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent',
    className
  );

  if (onClick) {
    return (
      <motion.button
        type="button"
        onClick={onClick}
        onPointerDown={triggerRipple}
        whileTap={{ scale: 0.99 }}
        transition={SNAPPY_SPRING}
        className={rowClasses}
      >
        <TapRippleLayer ripples={ripples} tone="dark" />
        {content}
      </motion.button>
    );
  }

  return <div className={rowClasses}>{content}</div>;
}
