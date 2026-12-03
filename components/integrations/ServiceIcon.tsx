'use client';

import * as React from 'react';
import Image, { type StaticImageData } from 'next/image';
import {
  Calendar,
  FileSpreadsheet,
  HardDrive,
  Mail,
  ShieldCheck,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { GoogleServiceId } from '@/lib/integrations/google/catalog';
import gmailLogo from '@/public/integrations/gmail.svg';
import driveLogo from '@/public/integrations/drive.svg';
import sheetsLogo from '@/public/integrations/sheets.svg';
import calendarLogo from '@/public/integrations/calendar.svg';

const SERVICE_ICON_MAP: Record<
  GoogleServiceId,
  {
    Icon: React.ComponentType<{ className?: string }>;
    accentClass: string;
    logoSrc: StaticImageData;
    logoAlt: string;
  }
> = {
  gmail: {
    Icon: Mail,
    accentClass: 'bg-[#FDF2ED] text-[#C2481B] border-[#F2D1C4]',
    logoSrc: gmailLogo,
    logoAlt: 'Gmail logo',
  },
  drive: {
    Icon: HardDrive,
    accentClass: 'bg-[#EEF2F7] text-[#28538A] border-[#D4DFEE]',
    logoSrc: driveLogo,
    logoAlt: 'Google Drive logo',
  },
  sheets: {
    Icon: FileSpreadsheet,
    accentClass: 'bg-[#EEF2EE] text-[#355E43] border-[#CDD9CF]',
    logoSrc: sheetsLogo,
    logoAlt: 'Google Sheets logo',
  },
  calendar: {
    Icon: Calendar,
    accentClass: 'bg-[#F5F1EB] text-[#6B4F2A] border-[#E4DACB]',
    logoSrc: calendarLogo,
    logoAlt: 'Google Calendar logo',
  },
};

export function GoogleServiceIcon({
  serviceId,
  size = 'md',
  muted = false,
  variant = 'logo',
  bare = false,
  className,
}: {
  serviceId?: GoogleServiceId | null;
  size?: 'sm' | 'md' | 'lg';
  muted?: boolean;
  variant?: 'icon' | 'logo';
  bare?: boolean;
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

  const logoSize =
    size === 'sm' ? 'h-4 w-4' : size === 'lg' ? 'h-6 w-6' : 'h-[22px] w-[22px]';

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

  if (variant === 'logo') {
    const logoImg = (
      <Image
        src={config.logoSrc}
        alt={config.logoAlt}
        width={24}
        height={24}
        className={cn(
          'object-contain transition-opacity',
          logoSize,
          muted && 'opacity-75',
          bare && className
        )}
        referrerPolicy="no-referrer"
      />
    );

    if (bare) {
      return logoImg;
    }

    return (
      <span
        className={cn(
          'flex shrink-0 items-center justify-center border transition-colors',
          sizeClasses,
          muted
            ? 'bg-surface-subtle/70 border-border'
            : 'bg-white border-border shadow-[0_1px_2px_rgba(20,20,19,0.04)]',
          className
        )}
        aria-hidden="true"
      >
        {logoImg}
      </span>
    );
  }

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
