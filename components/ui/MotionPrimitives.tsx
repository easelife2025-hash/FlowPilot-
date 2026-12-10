'use client';

import * as React from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

export const CRISP_SPRING = {
  type: 'spring' as const,
  stiffness: 440,
  damping: 32,
  mass: 0.8,
};

export const SNAPPY_SPRING = {
  type: 'spring' as const,
  stiffness: 520,
  damping: 30,
  mass: 0.7,
};

export const MODAL_SPRING = {
  type: 'spring' as const,
  stiffness: 380,
  damping: 30,
  mass: 0.85,
};

export const FAST_EASE = {
  duration: 0.16,
  ease: [0.16, 1, 0.3, 1] as const,
};

export function AppMotionProvider({ children }: { children: React.ReactNode }) {
  return (
    <MotionConfig reducedMotion="user" transition={CRISP_SPRING}>
      {children}
    </MotionConfig>
  );
}

export interface MotionStaggerItemProps {
  index?: number;
  className?: string;
  children: React.ReactNode;
}

export function MotionStaggerItem({
  index = 0,
  className,
  children,
}: MotionStaggerItemProps) {
  const delay = Math.min(index * 0.03, 0.18);

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ ...CRISP_SPRING, delay }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

interface TapRipple {
  id: number;
  x: number;
  y: number;
  size: number;
}

export function useTapRipple(disabled = false) {
  const [ripples, setRipples] = React.useState<TapRipple[]>([]);
  const nextIdRef = React.useRef(1);
  const timersRef = React.useRef<number[]>([]);

  React.useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timerId) => window.clearTimeout(timerId));
    };
  }, []);

  const triggerRipple = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (disabled) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      const size = Math.max(rect.width, rect.height) * 1.45;
      const x =
        event.clientX > 0
          ? event.clientX - rect.left
          : rect.width / 2;
      const y =
        event.clientY > 0
          ? event.clientY - rect.top
          : rect.height / 2;

      const id = nextIdRef.current++;
      setRipples((prev) => [...prev.slice(-2), { id, x, y, size }]);

      const timerId = window.setTimeout(() => {
        setRipples((prev) => prev.filter((item) => item.id !== id));
      }, 300);
      timersRef.current.push(timerId);
    },
    [disabled]
  );

  return { ripples, triggerRipple };
}

export function TapRippleLayer({
  ripples,
  tone = 'dark',
}: {
  ripples: TapRipple[];
  tone?: 'light' | 'dark';
}) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]"
    >
      <AnimatePresence>
        {ripples.map((ripple) => (
          <motion.span
            key={ripple.id}
            initial={{ opacity: 0.28, scale: 0.15 }}
            animate={{ opacity: 0, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.26, ease: [0.16, 1, 0.3, 1] }}
            style={{
              left: ripple.x - ripple.size / 2,
              top: ripple.y - ripple.size / 2,
              width: ripple.size,
              height: ripple.size,
            }}
            className={cn(
              'absolute rounded-full',
              tone === 'light' ? 'bg-white/45' : 'bg-ink/15'
            )}
          />
        ))}
      </AnimatePresence>
    </span>
  );
}

export interface TouchCheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
  id?: string;
}

export function TouchCheckbox({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
  className,
  id,
}: TouchCheckboxProps) {
  return (
    <span
      className={cn(
        'relative inline-flex min-h-[44px] min-w-[44px] items-center justify-center shrink-0 touch-manipulation',
        className
      )}
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(event) => onChange(event.target.checked)}
        className="peer absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed"
      />
      <motion.span
        aria-hidden="true"
        animate={{ scale: checked ? 1 : 1 }}
        whileTap={disabled ? undefined : { scale: 0.88 }}
        transition={SNAPPY_SPRING}
        className={cn(
          'flex h-5 w-5 items-center justify-center rounded-md border transition-colors duration-150',
          'peer-focus-visible:ring-2 peer-focus-visible:ring-accent peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-canvas',
          checked
            ? 'bg-accent border-accent text-white'
            : 'bg-surface border-border-strong text-transparent peer-hover:border-ink-muted',
          disabled && 'opacity-45'
        )}
      >
        <AnimatePresence initial={false}>
          {checked && (
            <motion.span
              key="check"
              initial={{ opacity: 0, scale: 0.55 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.55 }}
              transition={SNAPPY_SPRING}
              className="flex items-center justify-center"
            >
              <Check className="h-3.5 w-3.5 stroke-[2.5]" />
            </motion.span>
          )}
        </AnimatePresence>
      </motion.span>
    </span>
  );
}
