'use client';

import { RequireAuth } from '@/components/auth/RequireAuth';
import { RepositorySettingsPage } from '@/components/repositories/RepositorySettingsPage';

export default function RepositorySettingsRoute({ params }: { params: { id: string } }) {
  return (
    <RequireAuth>
      <RepositorySettingsPage repositoryId={params.id} />
    </RequireAuth>
  );
}
