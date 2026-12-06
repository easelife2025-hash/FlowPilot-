import * as React from 'react';
import { AlertCircle, CheckCircle2, Info } from 'lucide-react';
import { cn } from '@/lib/utils';

export type AuthAlertTone = 'error' | 'success' | 'info' | 'neutral';

export interface AuthAlertProps {
  tone: AuthAlertTone;
  title?: string;
  message: string;
  action?: React.ReactNode;
  className?: string;
}

const toneStyles: Record<AuthAlertTone, string> = {
  error: 'border-danger/30 bg-danger-surface text-danger',
  success: 'border-sage-border bg-surface-sage text-sage',
  info: 'border-[#F2D5C9] bg-surface-accent text-accent',
  neutral: 'border-border-strong bg-surface-subtle text-ink-secondary',
};

export function AuthAlert({
  tone,
  title,
  message,
  action,
  className,
}: AuthAlertProps) {
  const Icon =
    tone === 'error'
      ? AlertCircle
      : tone === 'success'
      ? CheckCircle2
      : Info;

  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'rounded-xl border px-4 py-3 text-[13px] leading-snug',
        toneStyles[tone],
        className
      )}
    >
      <div className="flex items-start gap-2.5">
        <Icon className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
        <div className="flex-1 space-y-1">
          {title && <p className="font-semibold">{title}</p>}
          <p className="font-medium">{message}</p>
          {action && <div className="pt-1">{action}</div>}
        </div>
      </div>
    </div>
  );
}
