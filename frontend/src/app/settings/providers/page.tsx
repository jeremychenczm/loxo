'use client';

import { RequireAuth } from '@/components/auth/RequireAuth';
import { ProvidersPage } from '@/components/providers/ProvidersPage';

export default function ProvidersRoute() {
  return (
    <RequireAuth>
      <ProvidersPage />
    </RequireAuth>
  );
}
