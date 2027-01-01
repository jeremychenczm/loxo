'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { WorkspaceShell } from '@/components/workspace/WorkspaceShell';
import { useAuthStore } from '@/store/auth';

const PUBLIC_PATHS = new Set(['/', '/login', '/register', '/setup']);

/** Invite pages open the same way signed in or out, so they skip the shell too. */
const isPublic = (pathname: string) => PUBLIC_PATHS.has(pathname) || pathname.startsWith('/invite/');

export function ClientLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { token, hasHydrated } = useAuthStore();

  // Auth pages and signed-out visitors render without the shell;
  // protected pages redirect on their own through RequireAuth.
  if (isPublic(pathname) || !hasHydrated || !token) {
    return <>{children}</>;
  }

  return <WorkspaceShell>{children}</WorkspaceShell>;
}
