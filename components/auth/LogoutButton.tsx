'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { LogOut } from 'lucide-react';
import { Button, type ButtonProps } from '@/components/ui/Button';
import { useAuth } from './AuthProvider';

export interface LogoutButtonProps
  extends Omit<ButtonProps, 'onClick' | 'loading'> {
  redirectTo?: string;
}

export function LogoutButton({
  redirectTo = '/',
  children = 'Sign Out',
  variant = 'outline',
  size = 'md',
  ...props
}: LogoutButtonProps) {
  const router = useRouter();
  const { signOutAll } = useAuth();
  const [signingOut, setSigningOut] = React.useState(false);

  const handleLogout = async () => {
    setSigningOut(true);
    try {
      await signOutAll();
      router.replace(redirectTo);
      router.refresh();
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <Button
      variant={variant}
      size={size}
      loading={signingOut}
      leftIcon={<LogOut className="h-4 w-4" />}
      onClick={handleLogout}
      {...props}
    >
      {children}
    </Button>
  );
}
