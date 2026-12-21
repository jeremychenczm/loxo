'use client';

import { InvitePage } from '@/components/invites/InvitePage';

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export default function InviteRoute({ params }: { params: { token: string } }) {
  return <InvitePage token={decoded(params.token)} />;
}
