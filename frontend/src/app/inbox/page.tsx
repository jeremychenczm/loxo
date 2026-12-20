'use client';

import { RequireAuth } from '@/components/auth/RequireAuth';
import { InboxPage } from '@/components/inbox/InboxPage';

export default function InboxRoute() {
  return (
    <RequireAuth>
      <InboxPage />
    </RequireAuth>
  );
}
