'use client';

import { RequireAuth } from '@/components/auth/RequireAuth';
import { NewProviderPage } from '@/components/providers/NewProviderPage';

export default function NewProviderRoute() {
  return (
    <RequireAuth>
      <NewProviderPage />
    </RequireAuth>
  );
}
