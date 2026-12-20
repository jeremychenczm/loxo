'use client';

import { RequireAuth } from '@/components/auth/RequireAuth';
import { NewRepositoryPage } from '@/components/repositories/NewRepositoryPage';

export default function NewRepositoryRoute() {
  return (
    <RequireAuth>
      <NewRepositoryPage />
    </RequireAuth>
  );
}
