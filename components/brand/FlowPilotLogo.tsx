import * as React from 'react';
import { cn } from '@/lib/utils';

export type FlowPilotLogoVariant = 'nav' | 'login' | 'appIcon' | 'notification';

export interface FlowPilotLogoProps {
  variant?: FlowPilotLogoVariant;
  showWordmark?: boolean;
  className?: string;
}

/**
 * Original FlowPilot geometric emblem:
 * Two connected workflow paths converging into an ascending pilot chevron
 * with a focal signal-orange trigger node (or monochrome for notifications).
 */
function FlowPilotSymbol({
  monochrome = false,
  className,
}: {
  monochrome?: boolean;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={className}
    >
      {/* Primary ascending workflow spine + pilot chevron */}
      <path
        d="M8.5 23.5V14.5C8.5 11.4624 10.9624 9 14 9H22.5"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M19 5.5L23 9L19 12.5"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Connected secondary workflow branch */}
      <path
        d="M8.5 17.5H17.5"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      {/* Origin anchor node */}
      <circle cx="8.5" cy="23.5" r="2.25" fill="currentColor" />
      {/* Active automation node */}
      <circle
        cx="21.5"
        cy="17.5"
        r="2.75"
        fill={monochrome ? 'currentColor' : '#E05A2B'}
      />
    </svg>
  );
}

export function FlowPilotLogo({
  variant = 'nav',
  showWordmark,
  className,
}: FlowPilotLogoProps) {
  const shouldShowWordmark =
    showWordmark ?? (variant === 'nav' || variant === 'login');

  if (variant === 'notification') {
    return (
      <span
        className={cn(
          'inline-flex items-center justify-center shrink-0 text-current',
          className
        )}
      >
        <FlowPilotSymbol monochrome className="h-5 w-5" />
      </span>
    );
  }

  if (variant === 'appIcon') {
    return (
      <span
        className={cn(
          'inline-flex h-14 w-14 items-center justify-center rounded-[15px] bg-[#1C1B19] text-[#FAF9F6] shadow-sm border border-white/10 shrink-0',
          className
        )}
      >
        <FlowPilotSymbol className="h-9 w-9" />
      </span>
    );
  }

  const isLogin = variant === 'login';

  return (
    <span
      className={cn(
        'inline-flex items-center whitespace-nowrap shrink-0 select-none',
        isLogin ? 'gap-3' : 'gap-2.5',
        className
      )}
    >
      <span
        className={cn(
          'flex items-center justify-center bg-[#1C1B19] text-[#FAF9F6] shrink-0',
          isLogin ? 'h-9 w-9 rounded-[10px]' : 'h-7 w-7 rounded-[8px]'
        )}
        aria-hidden="true"
      >
        <FlowPilotSymbol className={isLogin ? 'h-5 w-5' : 'h-4 w-4'} />
      </span>

      {shouldShowWordmark && (
        <span
          className={cn(
            'font-bold tracking-[-0.03em] text-ink leading-none',
            isLogin ? 'text-[20px]' : 'text-[16px]'
          )}
        >
          FlowPilot
        </span>
      )}
    </span>
  );
}
