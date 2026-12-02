import * as React from 'react';
import { cn } from '@/lib/utils';

export type SurfaceTone = 'paper' | 'subtle' | 'sage' | 'accent';
export type SurfacePadding = 'none' | 'sm' | 'md' | 'lg';

export interface SurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  tone?: SurfaceTone;
  padding?: SurfacePadding;
  bordered?: boolean;
}

const toneClasses: Record<SurfaceTone, string> = {
  paper: 'bg-surface border-border',
  subtle: 'bg-surface-subtle border-border',
  sage: 'bg-surface-sage border-sage-border',
  accent: 'bg-surface-accent border-[#F2D5C9]',
};

const paddingClasses: Record<SurfacePadding, string> = {
  none: 'p-0',
  sm: 'p-4',
  md: 'p-4 sm:p-5',
  lg: 'p-5 sm:p-6',
};

export function Surface({
  tone = 'paper',
  padding = 'md',
  bordered = true,
  className,
  children,
  ...props
}: SurfaceProps) {
  return (
    <div
      className={cn(
        'rounded-xl',
        bordered && 'border',
        toneClasses[tone],
        paddingClasses[padding],
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
}
