'use client';

import { AgentsPage } from '@/components/agents/AgentsPage';
import { RequireAuth } from '@/components/auth/RequireAuth';

export default function AgentRoute({ params }: { params: { id: string } }) {
  return (
    <RequireAuth>
      <AgentsPage selectedId={params.id} />
    </RequireAuth>
  );
}
