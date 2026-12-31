'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Plus } from 'lucide-react';
import { LinkButton } from '@/components/ui/Button';
import { usePageTitle } from '@/lib/page-title';
import { useWorkspace } from './WorkspaceData';

/** Opens the first project; with none yet, offers to create one. */
export function ProjectsIndexPage() {
  usePageTitle('Projects');
  const router = useRouter();
  const { projects, projectsError } = useWorkspace();
  const first = projects?.[0];

  useEffect(() => {
    if (first) router.replace(`/projects/${first.id}`);
  }, [first, router]);

  if (projectsError) {
    return (
      <p role="alert" className="p-6 text-small text-danger">
        {projectsError}
      </p>
    );
  }
  if (!projects || first) return null;
  return (
    <div className="grid h-full place-items-center px-6 pb-24 text-center">
      <div className="max-w-[420px]">
        <p className="text-[16px] font-semibold">No projects yet</p>
        <p className="mt-1 text-small text-fg-2">
          A project is one repository that your team and their agents work on together. Create one, or open the invite link a
          teammate sent you.
        </p>
        <LinkButton href="/projects/new" variant="primary" icon={<Plus size={16} />} className="mt-4">
          New project
        </LinkButton>
      </div>
    </div>
  );
}
