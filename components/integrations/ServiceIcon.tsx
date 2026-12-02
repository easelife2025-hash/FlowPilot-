'use client';

import * as React from 'react';
import {
  Calendar,
  FileSpreadsheet,
  HardDrive,
  Mail,
  ShieldCheck,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';

const SERVICE_ICON_MAP: Record<
  GoogleServiceId,
  {
    Icon: React.ComponentType<{ className?: string }>;
    accentClass: string;
  }
> = {
  gmail: {
    Icon: Mail,
    accentClass: 'bg-[#FDF2ED] text-[#C2481B] border-[#F2D1C4]',
  },
  drive: {
    Icon: HardDrive,
    accentClass: 'bg-[#EEF2F7] text-[#28538A] border-[#D4DFEE]',
  },
  sheets: {
    Icon: FileSpreadsheet,
    accentClass: 'bg-[#EEF2EE] text-[#355E43] border-[#CDD9CF]',
  },
  calendar: {
    Icon: Calendar,
    accentClass: 'bg-[#F5F1EB] text-[#6B4F2A] border-[#E4DACB]',
  },
};

export function GoogleServiceIcon({
  serviceId,
  size = 'md',
  muted = false,
  className,
}: {
  serviceId?: GoogleServiceId | null;
  size?: 'sm' | 'md' | 'lg';
  muted?: boolean;
  className?: string;
}) {
  const sizeClasses =
    size === 'sm'
      ? 'h-8 w-8 rounded-lg'
      : size === 'lg'
      ? 'h-11 w-11 rounded-xl'
      : 'h-10 w-10 rounded-lg';

  const iconSize =
    size === 'sm' ? 'h-4 w-4' : size === 'lg' ? 'h-5 w-5' : 'h-[18px] w-[18px]';

  if (!serviceId) {
    return (
      <span
        className={cn(
          'flex shrink-0 items-center justify-center border bg-surface-subtle text-ink-secondary border-border',
          sizeClasses,
          className
        )}
        aria-hidden="true"
      >
        <ShieldCheck className={iconSize} />
      </span>
    );
  }

  const config = SERVICE_ICON_MAP[serviceId];
  const IconComponent = config.Icon;

  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center border transition-colors',
        sizeClasses,
        muted
          ? 'bg-surface-subtle text-ink-secondary border-border'
          : config.accentClass,
        className
      )}
      aria-hidden="true"
    >
      <IconComponent className={iconSize} />
    </span>
  );
}
