'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ChevronRight, FolderPlus } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { LinkButton } from '@/components/ui/Button';
import { Tag } from '@/components/ui/Chip';
import { usePageTitle } from '@/lib/page-title';
import { inspectRepository, type RepositoryInspection } from '@/lib/repositories';
import { RepositoryHealthLine, RepositoryTile } from './RepositoryParts';

export function RepositoriesPage() {
  const { repositories, tasks, tasksLoaded } = useShellData();
  const [inspections, setInspections] = useState<Record<string, RepositoryInspection>>({});
  usePageTitle('Repositories');

  const ids = repositories.map((r) => r.id).join(',');
  useEffect(() => {
    let current = true;
    for (const id of ids ? ids.split(',') : []) {
      inspectRepository(id).then(
        (inspection) => current && setInspections((prev) => ({ ...prev, [id]: inspection })),
        () => current && setInspections((prev) => ({ ...prev, [id]: { valid: false, error: 'Could not check this repository' } }))
      );
    }
    return () => {
      current = false;
    };
  }, [ids]);

  const taskCount = (id: string) => tasks.filter((t) => t.repositoryId === id).length;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 px-4 md:pl-6 md:pr-5">
        <h1 className="truncate text-[15px] font-semibold">Repositories</h1>
        {tasksLoaded && repositories.length > 0 && (
          <span className="hidden whitespace-nowrap text-ui text-fg-3 sm:inline">{repositories.length}</span>
        )}
        <LinkButton href="/repositories/new" variant="primary" icon={<FolderPlus size={15} />} className="ml-auto">
          Add repository
        </LinkButton>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-10 md:px-5">
        <ul className="max-w-[760px]">
          {repositories.map((repository) => {
            const count = taskCount(repository.id);
            return (
              <li key={repository.id}>
                <Link
                  href={`/repositories/${repository.id}`}
                  className="flex min-h-[58px] items-center gap-3 rounded-[10px] px-3 py-2.5 transition-colors hover:bg-side"
                >
                  <RepositoryTile />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4">
                    <span className="min-w-0 sm:w-[46%] sm:shrink-0">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-[14px] font-semibold">{repository.name}</span>
                        <Tag className="shrink-0 font-mono">{repository.defaultBranch}</Tag>
                      </span>
                      <span className="block truncate font-mono text-meta text-fg-3" title={repository.rootPath}>
                        {repository.rootPath}
                      </span>
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:items-start">
                      <RepositoryHealthLine inspection={inspections[repository.id]} className="max-w-full" />
                      <span className="text-meta text-fg-3">
                        {count} {count === 1 ? 'task' : 'tasks'}
                      </span>
                    </span>
                  </span>
                  <ChevronRight size={15} className="shrink-0 text-fg-3" />
                </Link>
              </li>
            );
          })}
        </ul>
        {tasksLoaded && repositories.length === 0 && (
          <div className="max-w-[760px] rounded-[10px] bg-side px-4 py-5">
            <p className="text-[14px] font-medium">No repositories yet</p>
            <p className="mt-1 text-small text-fg-2">
              A repository is a git checkout on the machine Loxo runs on. Tasks start from its default branch.
            </p>
            <LinkButton href="/repositories/new" variant="primary" icon={<FolderPlus size={15} />} className="mt-3">
              Add repository
            </LinkButton>
          </div>
        )}
      </div>
    </div>
  );
}
