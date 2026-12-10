'use client';

import * as React from 'react';
import { motion, type HTMLMotionProps } from 'motion/react';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  SNAPPY_SPRING,
  TapRippleLayer,
  useTapRipple,
} from '@/components/ui/MotionPrimitives';

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'sage'
  | 'outline'
  | 'ghost'
  | 'destructive';

export type ButtonSize = 'sm' | 'md' | 'lg' | 'icon';

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  fullWidth?: boolean;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
}

const variantClasses: Record<ButtonVariant, string> = {
  primary:
    'bg-accent text-white hover:bg-accent-hover active:bg-accent-hover border border-transparent',
  secondary:
    'bg-ink text-white hover:bg-ink/90 active:bg-ink/90 border border-transparent',
  sage:
    'bg-surface-sage text-sage hover:bg-[#E2EAE3] active:bg-[#DCE6DD] border border-sage-border',
  outline:
    'bg-surface text-ink hover:bg-surface-subtle active:bg-surface-subtle border border-border-strong',
  ghost:
    'bg-transparent text-ink-secondary hover:text-ink hover:bg-surface-subtle active:bg-surface-subtle border border-transparent',
  destructive:
    'bg-danger text-white hover:bg-[#991B1B] active:bg-[#991B1B] border border-transparent',
};

const sizeClasses: Record<ButtonSize, string> = {
  sm: 'min-h-[44px] sm:min-h-[38px] px-3.5 text-[13px] gap-1.5 rounded-lg',
  md: 'min-h-[46px] sm:min-h-[44px] px-5 text-[14px] gap-2 rounded-lg',
  lg: 'min-h-[50px] px-6 text-[15px] gap-2.5 rounded-xl',
  icon: 'min-h-[44px] min-w-[44px] p-0 rounded-lg justify-center',
};

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant = 'primary',
      size = 'md',
      loading = false,
      fullWidth = false,
      disabled,
      leftIcon,
      rightIcon,
      children,
      type = 'button',
      onPointerDown,
      ...props
    },
    ref
  ) => {
    const isDisabled = Boolean(disabled || loading);
    const { ripples, triggerRipple } = useTapRipple(isDisabled);
    const rippleTone =
      variant === 'primary' || variant === 'secondary' || variant === 'destructive'
        ? 'light'
        : 'dark';

    const motionSafeProps = props as Omit<
      HTMLMotionProps<'button'>,
      'ref' | 'type' | 'disabled' | 'children'
    >;

    return (
      <motion.button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        whileTap={isDisabled ? undefined : { scale: 0.965 }}
        whileHover={isDisabled ? undefined : { y: -0.5 }}
        transition={SNAPPY_SPRING}
        onPointerDown={(event) => {
          triggerRipple(event);
          onPointerDown?.(event);
        }}
        className={cn(
          'relative overflow-hidden inline-flex items-center justify-center font-semibold tracking-[-0.01em] whitespace-nowrap shrink-0 select-none touch-manipulation',
          'transition-[background-color,border-color,color,box-shadow] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]',
          'disabled:pointer-events-none disabled:opacity-45',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas',
          variantClasses[variant],
          sizeClasses[size],
          fullWidth && 'w-full',
          className
        )}
        {...motionSafeProps}
      >
        <TapRippleLayer ripples={ripples} tone={rippleTone} />
        {loading ? (
          <Loader2 className="relative z-10 h-4 w-4 animate-spin shrink-0" aria-hidden="true" />
        ) : (
          leftIcon && (
            <span className="relative z-10 shrink-0 flex items-center">
              {leftIcon}
            </span>
          )
        )}
        {children && <span className="relative z-10 truncate">{children}</span>}
        {!loading && rightIcon && (
          <span className="relative z-10 shrink-0 flex items-center">
            {rightIcon}
          </span>
        )}
      </motion.button>
    );
  }
);

Button.displayName = 'Button';
