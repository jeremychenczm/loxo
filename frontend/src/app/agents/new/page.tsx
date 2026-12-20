'use client';

import { NewAgentPage } from '@/components/agents/NewAgentPage';
import { RequireAuth } from '@/components/auth/RequireAuth';

export default function NewAgentRoute() {
  return (
    <RequireAuth>
      <NewAgentPage />
    </RequireAuth>
  );
}
