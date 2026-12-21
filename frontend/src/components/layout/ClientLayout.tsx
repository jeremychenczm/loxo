'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { AppShell } from '@/components/shell/AppShell';
import { useAuthStore } from '@/store/auth';

const PUBLIC_PATHS = new Set(['/', '/login', '/register', '/setup']);

/** Invite pages open the same way signed in or out, so they skip the shell too. */
const isPublic = (pathname: string) => PUBLIC_PATHS.has(pathname) || pathname.startsWith('/invite/');

export function ClientLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { token, hasHydrated } = useAuthStore();

  // Development sheets, auth pages and signed-out visitors render without the shell;
  // protected pages redirect on their own through RequireAuth.
  if (pathname.startsWith('/dev/') || isPublic(pathname) || !hasHydrated || !token) {
    return <>{children}</>;
  }

  return <AppShell>{children}</AppShell>;
}
