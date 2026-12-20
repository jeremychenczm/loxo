'use client';

import { AgentSettingsPage } from '@/components/agents/AgentSettingsPage';
import { RequireAuth } from '@/components/auth/RequireAuth';

export default function AgentSettingsRoute({ params }: { params: { id: string } }) {
  return (
    <RequireAuth>
      <AgentSettingsPage agentId={params.id} />
    </RequireAuth>
  );
}
