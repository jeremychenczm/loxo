'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { AppShell } from '@/components/shell/AppShell';
import { useAuthStore } from '@/store/auth';

const PUBLIC_PATHS = new Set(['/', '/login', '/register']);

export function ClientLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { token, hasHydrated } = useAuthStore();

  // Development sheets, auth pages and signed-out visitors render without the shell;
  // protected pages redirect on their own through RequireAuth.
  if (pathname.startsWith('/dev/') || PUBLIC_PATHS.has(pathname) || !hasHydrated || !token) {
    return <>{children}</>;
  }

  return (
    <AppShell>
      {/* TODO(ui): drop once every page owns its own layout (U3-U7). */}
      <div className="px-4 py-5 md:px-8 md:py-6">{children}</div>
    </AppShell>
  );
}
