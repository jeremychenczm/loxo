'use client';

import { Suspense } from 'react';
import { RequireAuth } from '@/components/auth/RequireAuth';
import { NewTaskPage } from '@/components/new-task/NewTaskPage';

export default function NewTaskRoute() {
  return (
    <RequireAuth>
      <Suspense fallback={null}>
        <NewTaskPage />
      </Suspense>
    </RequireAuth>
  );
}
