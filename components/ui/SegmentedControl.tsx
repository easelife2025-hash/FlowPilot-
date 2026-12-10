'use client';

import * as React from 'react';
import { motion } from 'motion/react';
import { cn } from '@/lib/utils';
import { CRISP_SPRING, SNAPPY_SPRING } from '@/components/ui/MotionPrimitives';

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: SegmentOption<T>[];
  ariaLabel: string;
  className?: string;
}

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  className,
}: SegmentedControlProps<T>) {
  const indicatorId = React.useId();

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        'inline-flex items-center gap-1 rounded-xl bg-surface-subtle p-1 border border-border',
        className
      )}
    >
      {options.map((option) => {
        const isActive = option.value === value;
        return (
          <motion.button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={isActive}
            whileTap={{ scale: 0.97 }}
            transition={SNAPPY_SPRING}
            onClick={() => onChange(option.value)}
            className={cn(
              'relative min-h-[44px] sm:min-h-[38px] flex-1 px-3.5 rounded-lg text-[13px] font-semibold whitespace-nowrap shrink-0 touch-manipulation cursor-pointer',
              'transition-colors duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1',
              isActive ? 'text-ink' : 'text-ink-muted hover:text-ink'
            )}
          >
            {isActive && (
              <motion.span
                layoutId={indicatorId}
                transition={CRISP_SPRING}
                aria-hidden="true"
                className="absolute inset-0 rounded-lg bg-surface shadow-xs border border-border"
              />
            )}
            <span className="relative z-10">{option.label}</span>
          </motion.button>
        );
      })}
    </div>
  );
}
