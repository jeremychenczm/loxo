'use client';

import { InvitePage } from '@/components/invites/InvitePage';
import { ProjectInvitePage } from '@/components/workspace/ProjectInvitePage';
import { useServerInfo } from '@/lib/server';

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export default function InviteRoute({ params }: { params: { token: string } }) {
  const { info, failed } = useServerInfo();
  // A workspace server's links invite to projects, an engine server's to repositories.
  if (!info && !failed) return null;
  const token = decoded(params.token);
  return info?.mode === 'workspace' ? <ProjectInvitePage token={token} /> : <InvitePage token={token} />;
}
