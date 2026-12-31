'use client';

import type { ReactNode } from 'react';
import { RequireAuth } from '@/components/auth/RequireAuth';

export default function ProjectsLayout({ children }: { children: ReactNode }) {
  return <RequireAuth>{children}</RequireAuth>;
}
