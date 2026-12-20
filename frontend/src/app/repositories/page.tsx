'use client';

import { RequireAuth } from '@/components/auth/RequireAuth';
import { RepositoriesPage } from '@/components/repositories/RepositoriesPage';

export default function RepositoriesRoute() {
  return (
    <RequireAuth>
      <RepositoriesPage />
    </RequireAuth>
  );
}
