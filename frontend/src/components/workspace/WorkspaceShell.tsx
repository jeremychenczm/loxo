'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ChevronRight, Folder, Menu, PanelLeft, Plus, Search, X } from 'lucide-react';
import { AccountMenu } from '@/components/shell/Rail';
import { IconButton } from '@/components/ui/Button';
import { Logo } from '@/components/ui/Logo';
import { cx } from '@/lib/cx';
import { shortAge } from '@/lib/time';
import { agentLabel, buildOverview, workShortNote } from '@/lib/workspace/overview';
import type { Project, Work } from '@/lib/workspace/types';
import { AgentFace, WorkStatusIcon } from './parts';
import { useWorkspace, WorkspaceDataProvider } from './WorkspaceData';

const SIDEBAR_OPEN_KEY = 'loxo.sidebarOpen';

/** Paths the workspace serves; anything else, such as an engine page from an old link, goes to the projects. */
const isWorkspacePath = (pathname: string) => pathname === '/projects' || pathname.startsWith('/projects/');

function Rail({ onExpand }: { onExpand?: () => void }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Main" className="flex w-[60px] shrink-0 flex-col items-center gap-1.5 pb-2.5 pt-3">
      <Link href="/projects" aria-label="Home" className="mb-3.5 mt-1">
        <Logo size={19} wordmark />
      </Link>
      {onExpand && (
        <IconButton label="Expand sidebar" className="h-[34px] w-[34px] rounded-[9px]" onClick={onExpand}>
          <PanelLeft size={18} />
        </IconButton>
      )}
      <Link
        href="/projects"
        aria-label="Projects"
        title="Projects"
        aria-current={pathname.startsWith('/projects') ? 'page' : undefined}
        className="grid h-[34px] w-[34px] place-items-center rounded-[9px] bg-sel text-fg"
      >
        <Folder size={18} strokeWidth={1.75} />
      </Link>
      <div className="mt-auto flex flex-col items-center gap-2">
        <AccountMenu />
      </div>
    </nav>
  );
}

function WorkCard({ work, projectId, viewerId }: { work: Work; projectId: string; viewerId: string | null }) {
  const hot = work.status === 'waiting' && work.owner.userId === viewerId;
  const label = agentLabel(work.agent, work.owner, viewerId);
  return (
    <Link
      href={`/projects/${projectId}#work-${work.id}`}
      className="my-0.5 ml-1.5 block rounded-[10px] border border-transparent px-2 pb-[7px] pt-1.5 transition-colors hover:bg-black/[0.035]"
    >
      <span className="flex items-center gap-2 text-[13.5px] leading-5">
        <WorkStatusIcon status={work.status} hot={hot} />
        <span className="min-w-0 flex-1 truncate">{work.summary ?? work.branch}</span>
        <span className="shrink-0 font-mono text-[11px] text-[#A8A8A8]">{shortAge(work.lastActivityAt)}</span>
      </span>
      <span className={cx('block truncate pl-[22px] text-[12.5px] leading-[18px]', hot ? 'font-medium text-accent-ink' : 'text-fg-2')}>
        {workShortNote(work, viewerId)}
      </span>
      <span className="flex h-[22px] items-center gap-[7px] pl-[22px] text-[12.5px] text-fg-2">
        <AgentFace connectionId={work.agent.connectionId} label={label} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </span>
    </Link>
  );
}

function matches(work: Work, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [work.summary, work.branch, work.owner.username, work.agent.name].some((field) => field?.toLowerCase().includes(needle));
}

function CurrentProjectWorks({ project, query }: { project: Project; query: string }) {
  const { data, viewerId } = useWorkspace();
  const [showFinished, setShowFinished] = useState(false);
  const groups = useMemo(
    () => (data ? buildOverview({ works: data.works, goals: [], decisions: [], viewerId, role: project.role }) : null),
    [data, viewerId, project.role]
  );
  if (!groups) return null;
  const open = [...groups.needsYou, ...groups.working, ...groups.waitingOnOthers, ...groups.silent].filter((w) => matches(w, query));
  const finished = groups.finished.filter((w) => matches(w, query));
  const searching = query.trim() !== '';
  return (
    <>
      {open.map((work) => (
        <WorkCard key={work.id} work={work} projectId={project.id} viewerId={viewerId} />
      ))}
      {finished.length > 0 && (
        <button
          type="button"
          aria-expanded={showFinished || searching}
          onClick={() => setShowFinished((v) => !v)}
          className="flex h-[26px] items-center gap-1.5 pl-[30px] text-[12.5px] text-fg-3 hover:text-fg-2"
        >
          <ChevronRight size={13} aria-hidden className={cx('transition-transform', (showFinished || searching) && 'rotate-90')} />
          {finished.length} turn done or ended
        </button>
      )}
      {(showFinished || searching) &&
        finished.map((work) => <WorkCard key={work.id} work={work} projectId={project.id} viewerId={viewerId} />)}
    </>
  );
}

function Sidebar({ onCollapse, onClose }: { onCollapse?: () => void; onClose?: () => void }) {
  const pathname = usePathname();
  const { projects, projectId } = useWorkspace();
  const [query, setQuery] = useState('');
  return (
    <div className="flex h-full w-[264px] flex-col">
      <div className="flex h-[50px] shrink-0 items-center gap-0.5 pl-2.5 pr-1.5">
        <label className="mr-1 flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-black/[0.045] pl-2.5 pr-1.5 text-fg-3 transition-colors focus-within:bg-white focus-within:shadow-[0_0_0_1px_#E3E3E3]">
          <Search size={15} aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') setQuery('');
            }}
            placeholder="Search work"
            aria-label="Search work"
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-fg placeholder:text-fg-3 focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
        </label>
        {onCollapse && (
          <IconButton label="Collapse sidebar" onClick={onCollapse}>
            <PanelLeft size={18} />
          </IconButton>
        )}
        {onClose && (
          <IconButton label="Close menu" onClick={onClose}>
            <X size={18} />
          </IconButton>
        )}
      </div>
      <div className="mt-1 flex h-[30px] shrink-0 items-center pl-4 pr-2">
        <span className="text-[12.5px] font-medium text-fg-3">Projects</span>
        <Link
          href="/projects/new"
          aria-label="New project"
          title="New project"
          className={cx(
            'ml-auto grid h-6 w-6 place-items-center rounded-md transition-colors hover:bg-black/[0.06] hover:text-fg',
            pathname === '/projects/new' ? 'bg-sel text-fg' : 'text-fg-3'
          )}
        >
          <Plus size={14} />
        </Link>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2.5">
        {projects?.map((project) => {
          const current = project.id === projectId;
          return (
            <div key={project.id} className="mt-1.5 first:mt-0">
              <Link
                href={`/projects/${project.id}`}
                aria-current={current ? 'page' : undefined}
                className={cx(
                  'flex h-[30px] items-center gap-2 rounded-lg pl-2 pr-2 text-[13.5px] font-semibold transition-colors',
                  current ? 'bg-sel text-fg' : 'text-fg hover:bg-black/[0.035]'
                )}
              >
                <Folder size={15} aria-hidden className="shrink-0 text-fg-2" />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                {(project.openWorks ?? 0) > 0 && <span className="text-meta font-normal text-fg-3">{project.openWorks}</span>}
              </Link>
              {current && <CurrentProjectWorks project={project} query={query} />}
            </div>
          );
        })}
        {projects?.length === 0 && <p className="px-2 py-1 text-small text-fg-3">No projects yet.</p>}
      </div>
    </div>
  );
}

function Frame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [sidebarOpen, setSidebarOpen] = useState(() => window.localStorage.getItem(SIDEBAR_OPEN_KEY) !== 'closed');
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    if (!isWorkspacePath(pathname)) router.replace('/projects');
  }, [pathname, router]);

  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  const toggleSidebar = (open: boolean) => {
    setSidebarOpen(open);
    window.localStorage.setItem(SIDEBAR_OPEN_KEY, open ? 'open' : 'closed');
  };
  const closeDrawerOnLink = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('a')) setDrawerOpen(false);
  };

  if (!isWorkspacePath(pathname)) return null;
  return (
    <div className="flex h-dvh overflow-hidden bg-white">
      <div className="hidden shrink-0 border-r border-line bg-side md:flex">
        <Rail onExpand={sidebarOpen ? undefined : () => toggleSidebar(true)} />
        {sidebarOpen && (
          <div className="border-l border-line">
            <Sidebar onCollapse={() => toggleSidebar(false)} />
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-2 md:hidden">
          <IconButton label="Open menu" onClick={() => setDrawerOpen(true)}>
            <Menu size={20} />
          </IconButton>
          <Link href="/projects" aria-label="Home">
            <Logo size={18} wordmark />
          </Link>
        </div>
        <main className="min-h-0 flex-1 overflow-hidden">{children}</main>
      </div>
      {drawerOpen && (
        <div className="fixed inset-0 z-40 md:hidden">
          <div className="absolute inset-0 bg-black/30" onClick={() => setDrawerOpen(false)} aria-hidden />
          <div className="absolute inset-y-0 left-0 flex bg-side shadow-pop" onClickCapture={closeDrawerOnLink}>
            <Rail />
            <div className="border-l border-line">
              <Sidebar onClose={() => setDrawerOpen(false)} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Signed-in layout on a workspace server: rail, the projects with their current work, and the page. */
export function WorkspaceShell({ children }: { children: ReactNode }) {
  return (
    <WorkspaceDataProvider>
      <Frame>{children}</Frame>
    </WorkspaceDataProvider>
  );
}
