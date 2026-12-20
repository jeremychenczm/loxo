'use client';

import { RequireAuth } from '@/components/auth/RequireAuth';
import { ProviderSettingsPage } from '@/components/providers/ProviderSettingsPage';

export default function ProviderSettingsRoute({ params }: { params: { id: string } }) {
  return (
    <RequireAuth>
      <ProviderSettingsPage providerId={params.id} />
    </RequireAuth>
  );
}
