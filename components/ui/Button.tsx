'use client';

import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';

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
  sm: 'min-h-[40px] sm:min-h-[38px] px-3.5 text-[13px] gap-1.5 rounded-lg',
  md: 'min-h-[44px] px-5 text-[14px] gap-2 rounded-lg',
  lg: 'min-h-[48px] px-6 text-[15px] gap-2.5 rounded-xl',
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
      ...props
    },
    ref
  ) => {
    const isDisabled = disabled || loading;

    return (
      <button
        ref={ref}
        type={type}
        disabled={isDisabled}
        aria-busy={loading || undefined}
        className={cn(
          'inline-flex items-center justify-center font-semibold tracking-[-0.01em] whitespace-nowrap shrink-0 select-none',
          'transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]',
          'active:scale-[0.98] disabled:pointer-events-none disabled:opacity-45',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas',
          variantClasses[variant],
          sizeClasses[size],
          fullWidth && 'w-full',
          className
        )}
        {...props}
      >
        {loading ? (
          <Loader2 className="h-4 w-4 animate-spin shrink-0" aria-hidden="true" />
        ) : (
          leftIcon && <span className="shrink-0 flex items-center">{leftIcon}</span>
        )}
        {children && <span className="truncate">{children}</span>}
        {!loading && rightIcon && (
          <span className="shrink-0 flex items-center">{rightIcon}</span>
        )}
      </button>
    );
  }
);

Button.displayName = 'Button';
