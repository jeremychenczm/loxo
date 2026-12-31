'use client';

import { ProjectInvitePage } from '@/components/workspace/ProjectInvitePage';

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export default function InviteRoute({ params }: { params: { token: string } }) {
  return <ProjectInvitePage token={decoded(params.token)} />;
}
