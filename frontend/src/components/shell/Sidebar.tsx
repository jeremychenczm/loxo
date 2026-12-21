'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Ellipsis,
  Folder,
  Inbox,
  LogOut,
  PanelLeft,
  Plus,
  Search,
  Settings,
  SquarePen,
  Users,
  X,
} from 'lucide-react';
import { AgentAvatar, PersonAvatar } from '@/components/ui/Avatar';
import { IconButton } from '@/components/ui/Button';
import { Logo } from '@/components/ui/Logo';
import { StatusIcon } from '@/components/ui/StatusIcon';
import { RUNTIME_LABELS, type Agent } from '@/lib/agents';
import { glyphOf, noteOf, type NoteTone } from '@/lib/board';
import { cx } from '@/lib/cx';
import type { HumanRequestKind } from '@/lib/human-requests';
import { boardFilterOf, boardHref, newTaskHref, sectionOf } from '@/lib/nav';
import { crewOf, groupTasksByRepository, taskIdOf, type TaskGroup } from '@/lib/sidebar-tree';
import type { Task } from '@/lib/tasks';
import { shortAge } from '@/lib/time';
import { useAuthStore } from '@/store/auth';
import { NavRow } from './NavRow';
import { useShellData } from './ShellData';

const REPOSITORIES_OPEN_KEY = 'loxo.sidebarRepositoriesOpen';
const CREW_ROWS = 3;

const NOTE_TONE: Record<NoteTone, string> = {
  hot: 'font-medium text-accent-ink',
  active: 'text-fg-2',
  idle: 'text-fg-3',
  done: 'text-fg-3',
  stopped: 'text-fg-3',
};

function SmallIconLink({ href, label, children }: { href: string; label: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      aria-label={label}
      title={label}
      className="grid h-6 w-6 place-items-center rounded-md text-fg-3 transition-colors hover:bg-black/[0.06] hover:text-fg"
    >
      {children}
    </Link>
  );
}

function SearchField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [shortcut] = useState(() => (/Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K'));

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
      // The desktop sidebar stays mounted but hidden on small screens; only a visible field takes focus.
      if (!input.current || input.current.offsetParent === null) return;
      event.preventDefault();
      input.current.focus();
      input.current.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <label className="mx-2.5 mb-2 flex h-8 shrink-0 items-center gap-2 rounded-lg bg-black/[0.045] pl-2.5 pr-1.5 text-fg-3 transition-colors focus-within:bg-white focus-within:shadow-[0_0_0_1px_#E3E3E3]">
      <Search size={15} aria-hidden />
      <input
        ref={input}
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          onChange('');
          event.currentTarget.blur();
        }}
        placeholder="Search tasks"
        aria-label="Search tasks"
        className="min-w-0 flex-1 bg-transparent text-[13.5px] text-fg placeholder:text-fg-3 focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden"
      />
      {value ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => onChange('')}
          className="grid h-5 w-5 place-items-center rounded text-fg-3 hover:text-fg"
        >
          <X size={14} />
        </button>
      ) : (
        <kbd className="hidden pr-1 font-mono text-[11px] text-[#A8A8A8] md:inline">{shortcut}</kbd>
      )}
    </label>
  );
}

function TaskCard({
  task,
  waitingOn,
  selected,
  crew,
}: {
  task: Task;
  waitingOn: HumanRequestKind | undefined;
  selected: boolean;
  /** Agents to list under the note; empty for finished tasks. */
  crew: Agent[];
}) {
  const note = noteOf(task, waitingOn);
  const shown = crew.slice(0, CREW_ROWS);
  return (
    <Link
      href={`/tasks/${task.id}`}
      aria-current={selected ? 'page' : undefined}
      className={cx(
        'my-0.5 ml-1.5 block rounded-[10px] border px-2 pb-[7px] pt-1.5 transition-colors',
        selected ? 'border-line-strong bg-white shadow-seg' : 'border-transparent hover:bg-black/[0.035]'
      )}
    >
      <span className="flex items-center gap-2 text-[13.5px] leading-5">
        <StatusIcon glyph={glyphOf(task)} hot={note.tone === 'hot'} size={14} />
        <span className="min-w-0 flex-1 truncate">{task.title}</span>
        <span className="shrink-0 font-mono text-[11px] text-[#A8A8A8]">{shortAge(task.updatedAt)}</span>
      </span>
      <span className={cx('block truncate pl-[22px] text-[12.5px] leading-[18px]', NOTE_TONE[note.tone])}>{note.text}</span>
      {shown.map((agent) => (
        <span key={agent.id} className="flex h-[22px] items-center gap-[7px] pl-[22px] text-[12.5px] text-fg-2">
          <AgentAvatar agentId={agent.id} name={agent.name} size={16} />
          <span className="min-w-0 flex-1 truncate">{agent.name}</span>
          <span className={cx('shrink-0 text-[#A8A8A8]', agent.model ? 'font-mono text-[11px]' : 'text-[11.5px]')}>
            {agent.model ?? RUNTIME_LABELS[agent.runtime]}
          </span>
        </span>
      ))}
      {crew.length > CREW_ROWS && (
        <span className="block pl-[45px] text-[12.5px] leading-[22px] text-fg-3">and {crew.length - CREW_ROWS} more</span>
      )}
    </Link>
  );
}

function RepositoryGroup({
  group,
  active,
  showDone,
  onToggleDone,
  selectedTaskId,
}: {
  group: TaskGroup<Task>;
  active: boolean;
  showDone: boolean;
  onToggleDone: () => void;
  selectedTaskId: string | null;
}) {
  const { agents, needsYou } = useShellData();
  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const crewFor = (task: Task) => crewOf(task).flatMap((id) => agentsById.get(id) ?? []);
  const id = group.repositoryId;
  const count = group.open.length + group.done.length;
  return (
    <div className="mt-1.5 first:mt-0">
      <div
        className={cx(
          'group flex h-[30px] items-center rounded-lg pr-1.5 transition-colors',
          active ? 'bg-sel' : 'hover:bg-black/[0.035]'
        )}
      >
        <Link
          href={boardHref({ repo: id ?? 'none' })}
          aria-current={active ? 'page' : undefined}
          className={cx(
            'flex h-full min-w-0 flex-1 items-center gap-2 pl-2 text-[13.5px]',
            id ? 'font-semibold text-fg' : 'font-medium text-fg-2'
          )}
        >
          <Folder size={15} aria-hidden className={id ? 'shrink-0 text-fg-2' : 'shrink-0 text-fg-3'} />
          <span className="truncate">{group.name}</span>
        </Link>
        {count > 0 && <span className="px-1 text-meta text-fg-3 group-focus-within:hidden group-hover:hidden">{count}</span>}
        <span className="hidden items-center group-focus-within:flex group-hover:flex">
          <SmallIconLink href={newTaskHref(id)} label={`New task in ${group.name}`}>
            <Plus size={14} />
          </SmallIconLink>
          {id && (
            <SmallIconLink href={`/repositories/${id}`} label={`${group.name} settings`}>
              <Ellipsis size={14} />
            </SmallIconLink>
          )}
        </span>
      </div>
      {group.open.map((task) => (
        <TaskCard
          key={task.id}
          task={task}
          waitingOn={needsYou.get(task.id)}
          selected={task.id === selectedTaskId}
          crew={crewFor(task)}
        />
      ))}
      {group.done.length > 0 && (
        <button
          type="button"
          aria-expanded={showDone}
          onClick={onToggleDone}
          className="flex h-[26px] items-center gap-1.5 pl-[30px] text-[12.5px] text-fg-3 hover:text-fg-2"
        >
          <ChevronRight size={13} aria-hidden className={cx('transition-transform', showDone && 'rotate-90')} />
          {group.done.length} done
        </button>
      )}
      {showDone &&
        group.done.map((task) => (
          <TaskCard key={task.id} task={task} waitingOn={undefined} selected={task.id === selectedTaskId} crew={[]} />
        ))}
    </div>
  );
}

function RepositoryTree({ query }: { query: string }) {
  const pathname = usePathname();
  const filter = boardFilterOf(useSearchParams());
  const { tasks, repositories, needsYou } = useShellData();
  const [open, setOpen] = useState(() => window.localStorage.getItem(REPOSITORIES_OPEN_KEY) !== 'closed');
  const [doneShown, setDoneShown] = useState<ReadonlySet<string>>(new Set());
  const groups = useMemo(
    () => groupTasksByRepository(tasks, repositories, needsYou, query),
    [tasks, repositories, needsYou, query]
  );
  const selectedTaskId = taskIdOf(pathname);
  const searching = query.trim() !== '';
  const onBoard = pathname === '/tasks';

  // Bring the current task or repository into view once per navigation; background
  // refreshes must not pull the list back after the user scrolls away.
  const scroller = useRef<HTMLDivElement>(null);
  const revealedFor = useRef<string | null>(null);
  const location = `${pathname}?${filter.repo ?? ''}`;
  useEffect(() => {
    if (revealedFor.current === location) return;
    const current = scroller.current?.querySelector('[aria-current="page"]');
    if (!current) return;
    current.scrollIntoView({ block: 'nearest' });
    revealedFor.current = location;
  }, [location, groups, open]);

  const toggleOpen = () => {
    setOpen(!open);
    window.localStorage.setItem(REPOSITORIES_OPEN_KEY, open ? 'closed' : 'open');
  };
  const toggleDone = (key: string) =>
    setDoneShown((shown) => {
      const next = new Set(shown);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <>
      <div className="mt-3.5 flex h-[30px] shrink-0 items-center pl-4 pr-2">
        <Link
          href="/repositories"
          className={cx(
            'text-[12.5px] font-medium transition-colors',
            pathname.startsWith('/repositories') ? 'text-fg' : 'text-fg-3 hover:text-fg-2'
          )}
        >
          Repositories
        </Link>
        <span className="ml-auto flex items-center">
          <SmallIconLink href="/repositories/new" label="Add repository">
            <Plus size={14} />
          </SmallIconLink>
          <button
            type="button"
            aria-label={open ? 'Collapse repositories' : 'Expand repositories'}
            aria-expanded={open}
            onClick={toggleOpen}
            className="grid h-6 w-6 place-items-center rounded-md text-fg-3 transition-colors hover:bg-black/[0.06] hover:text-fg"
          >
            <ChevronDown size={14} className={cx('transition-transform', !open && '-rotate-90')} />
          </button>
        </span>
      </div>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2.5">
        {(open || searching) &&
          groups.map((group) => {
            const key = group.repositoryId ?? 'none';
            const holdsSelected = group.done.some((t) => t.id === selectedTaskId);
            return (
              <RepositoryGroup
                key={key}
                group={group}
                active={onBoard && filter.repo === key}
                showDone={searching || holdsSelected || doneShown.has(key)}
                onToggleDone={() => toggleDone(key)}
                selectedTaskId={selectedTaskId}
              />
            );
          })}
        {open && !searching && groups.length === 0 && (
          <p className="px-2 py-1 text-small text-fg-3">No repositories yet.</p>
        )}
        {searching && groups.length === 0 && <p className="px-2 py-1 text-small text-fg-3">No tasks match.</p>}
      </div>
    </>
  );
}

function AccountBar() {
  const router = useRouter();
  const pathname = usePathname();
  const { user, logout } = useAuthStore();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  if (!user) return null;
  const onSettings = sectionOf(pathname) === 'settings';
  return (
    <div ref={ref} className="relative flex h-[52px] shrink-0 items-center gap-1 border-t border-line pl-1.5 pr-2">
      {open && (
        <div role="menu" className="absolute bottom-full left-1.5 right-2 mb-1 rounded-xl bg-white p-1 shadow-pop">
          <p className="truncate px-2.5 py-2 text-meta text-fg-3">{user.email}</p>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              logout();
              router.replace('/login');
            }}
            className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-ui text-fg hover:bg-side"
          >
            <LogOut size={16} className="text-fg-2" /> Sign out
          </button>
        </div>
      )}
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1.5 text-left transition-colors hover:bg-black/[0.035]"
      >
        <PersonAvatar name={user.username} size={26} />
        <span className="truncate text-[13.5px] font-medium">{user.username}</span>
      </button>
      <Link
        href="/settings/providers"
        aria-label="Settings"
        title="Settings"
        aria-current={onSettings ? 'page' : undefined}
        className={cx(
          'grid h-8 w-8 shrink-0 place-items-center rounded-lg transition-colors',
          onSettings ? 'bg-sel text-fg' : 'text-fg-2 hover:bg-black/[0.045] hover:text-fg'
        )}
      >
        <Settings size={17} />
      </Link>
    </div>
  );
}

/** The app's navigation: main pages above, repositories and their tasks below. */
export function Sidebar({ onCollapse }: { onCollapse?: () => void }) {
  const pathname = usePathname();
  const filter = boardFilterOf(useSearchParams());
  const { tasks, agents, openRequests } = useShellData();
  const [query, setQuery] = useState('');
  return (
    <div className="flex h-full w-[280px] flex-col">
      <div className="flex h-[50px] shrink-0 items-center justify-between pl-4 pr-2">
        <Link href="/tasks" aria-label="Home">
          <Logo size={20} wordmark />
        </Link>
        {onCollapse && (
          <IconButton label="Collapse sidebar" onClick={onCollapse}>
            <PanelLeft size={18} />
          </IconButton>
        )}
      </div>
      <SearchField value={query} onChange={setQuery} />
      <nav aria-label="Main" className="flex shrink-0 flex-col gap-px px-2">
        <NavRow href="/tasks/new" icon={<SquarePen size={16} />} label="New task" active={pathname === '/tasks/new'} />
        <NavRow
          href="/inbox"
          icon={<Inbox size={16} />}
          label="Needs you"
          count={openRequests.length}
          hot
          active={pathname === '/inbox'}
        />
        <NavRow
          href={boardHref()}
          icon={<CircleCheck size={16} />}
          label="All tasks"
          count={tasks.length}
          active={pathname === '/tasks' && !filter.repo}
        />
        <NavRow
          href="/agents"
          icon={<Users size={16} />}
          label="Agents"
          count={agents.length}
          active={pathname.startsWith('/agents')}
        />
      </nav>
      <RepositoryTree query={query} />
      <AccountBar />
    </div>
  );
}
