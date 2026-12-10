'use client';

import * as React from 'react';
import { motion } from 'motion/react';
import { cn } from '@/lib/utils';
import { SNAPPY_SPRING } from '@/components/ui/MotionPrimitives';

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
  tone?: 'sage' | 'accent';
  id?: string;
}

export function Switch({
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
  tone = 'sage',
  id,
}: SwitchProps) {
  const generatedId = React.useId();
  const switchId = id ?? generatedId;

  return (
    <div className="flex items-center justify-between gap-4 py-1">
      <label
        htmlFor={switchId}
        className={cn(
          'flex-1 min-h-[44px] flex flex-col justify-center cursor-pointer select-none space-y-0.5 touch-manipulation',
          disabled && 'cursor-not-allowed opacity-50'
        )}
      >
        <span className="block text-[15px] font-medium text-ink leading-snug">
          {label}
        </span>
        {description && (
          <span className="block text-[13px] text-ink-muted leading-snug">
            {description}
          </span>
        )}
      </label>

      <motion.button
        id={switchId}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        whileTap={disabled ? undefined : { scale: 0.93 }}
        transition={SNAPPY_SPRING}
        onClick={() => onCheckedChange(!checked)}
        className={cn(
          'relative inline-flex min-h-[48px] min-w-[56px] items-center justify-center shrink-0 rounded-xl touch-manipulation cursor-pointer',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas',
          'disabled:cursor-not-allowed disabled:opacity-45'
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'relative inline-flex h-7 w-12 items-center rounded-full border transition-colors duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]',
            checked
              ? tone === 'accent'
                ? 'bg-accent border-accent'
                : 'bg-sage border-sage'
              : 'bg-surface-subtle border-border-strong'
          )}
        >
          <motion.span
            initial={false}
            animate={{ x: checked ? 22 : 3 }}
            transition={SNAPPY_SPRING}
            className="inline-block h-5 w-5 rounded-full bg-surface shadow-xs"
          />
        </span>
      </motion.button>
    </div>
  );
}
