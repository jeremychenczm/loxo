'use client';

import Link from 'next/link';
import { useEffect, useRef, type ReactNode } from 'react';
import { Folder } from 'lucide-react';
import { cx } from '@/lib/cx';
import { usePageTitle } from '@/lib/page-title';
import type { Project } from '@/lib/workspace/types';
import { useWorkspace, type ProjectData } from './WorkspaceData';

export type ProjectTab = 'overview' | 'decisions' | 'files' | 'members' | 'connections';

const TABS: Array<{ key: ProjectTab; label: string; path: string }> = [
  { key: 'overview', label: 'Overview', path: '' },
  { key: 'decisions', label: 'Decisions', path: '/decisions' },
  { key: 'files', label: 'Files', path: '/files' },
  { key: 'members', label: 'Members', path: '/members' },
  { key: 'connections', label: 'Connections', path: '/connections' },
];

function Header({ project, tab, drafts, action }: { project: Project; tab: ProjectTab; drafts: number; action?: ReactNode }) {
  const tabsRef = useRef<HTMLElement>(null);
  // On narrow screens the tabs scroll sideways; keep the current one in view.
  useEffect(() => {
    tabsRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab]);

  return (
    <header className="flex min-h-[58px] shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2.5 md:px-6">
      <Folder size={16} aria-hidden className="shrink-0 text-fg-2" />
      <h1 className="truncate text-[15px] font-semibold">{project.name}</h1>
      <a
        href={`https://github.com/${project.repository}`}
        target="_blank"
        rel="noreferrer"
        className="hidden truncate font-mono text-[11.5px] text-fg-3 hover:text-fg-2 sm:inline"
      >
        github.com/{project.repository}
      </a>
      <nav
        ref={tabsRef}
        aria-label="Project"
        className="flex max-w-full items-center gap-0.5 overflow-x-auto [scrollbar-width:none] md:ml-4 [&::-webkit-scrollbar]:hidden"
      >
        {TABS.map((item) => (
          <Link
            key={item.key}
            href={`/projects/${project.id}${item.path}`}
            aria-current={item.key === tab ? 'page' : undefined}
            className={cx(
              'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-[13.5px] transition-colors',
              item.key === tab ? 'bg-sel font-medium text-fg' : 'text-fg-2 hover:bg-chip hover:text-fg'
            )}
          >
            {item.label}
            {item.key === 'decisions' && drafts > 0 && (
              <span className="grid h-[17px] min-w-[17px] place-items-center rounded-full bg-accent px-1 text-[10.5px] font-semibold text-white">
                {drafts}
              </span>
            )}
          </Link>
        ))}
      </nav>
      {action && <div className="ml-auto flex items-center gap-2">{action}</div>}
    </header>
  );
}

/**
 * A project page: the header with its tabs, then the page once the project's
 * data has loaded. `children` receives the project and its data.
 */
export function ProjectFrame({
  tab,
  title,
  action,
  children,
}: {
  tab: ProjectTab;
  title: string;
  action?: (project: Project) => ReactNode;
  children: (project: Project, data: ProjectData) => ReactNode;
}) {
  const { projects, project, data, dataError } = useWorkspace();
  usePageTitle(project ? `${title} · ${project.name}` : title);

  if (projects && !project) {
    return (
      <div className="grid h-full place-items-center p-6 text-center">
        <div>
          <p className="text-ui font-medium">Project not found</p>
          <p className="mt-1 text-small text-fg-3">It may have been deleted, or you are no longer a member.</p>
          <Link href="/projects" className="mt-3 inline-block text-small font-medium text-accent-ink hover:underline">
            Go to your projects
          </Link>
        </div>
      </div>
    );
  }
  if (!project) return null;
  const drafts = data?.decisions.filter((decision) => decision.status === 'draft').length ?? 0;
  return (
    <div className="flex h-full flex-col">
      <Header project={project} tab={tab} drafts={drafts} action={action?.(project)} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {data ? (
          children(project, data)
        ) : dataError ? (
          <p role="alert" className="p-6 text-small text-danger">
            {dataError}
          </p>
        ) : null}
      </div>
    </div>
  );
}
