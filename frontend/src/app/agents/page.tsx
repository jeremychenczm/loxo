'use client';

import { AgentsPage } from '@/components/agents/AgentsPage';
import { RequireAuth } from '@/components/auth/RequireAuth';

export default function AgentsRoute() {
  return (
    <RequireAuth>
      <AgentsPage />
    </RequireAuth>
  );
}
