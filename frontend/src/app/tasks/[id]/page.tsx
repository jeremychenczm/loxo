'use client';

import { RequireAuth } from '@/components/auth/RequireAuth';
import { TaskPage } from '@/components/task-page/TaskPage';

export default function TaskRoute({ params }: { params: { id: string } }) {
  return (
    <RequireAuth>
      <TaskPage key={params.id} taskId={params.id} />
    </RequireAuth>
  );
}
