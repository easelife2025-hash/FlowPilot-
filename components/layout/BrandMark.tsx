import * as React from 'react';
import { FlowPilotLogo } from '@/components/brand/FlowPilotLogo';

export interface BrandMarkProps {
  compact?: boolean;
  className?: string;
}

export function BrandMark({ compact = false, className }: BrandMarkProps) {
  return (
    <FlowPilotLogo
      variant={compact ? 'nav' : 'login'}
      className={className}
    />
  );
}
