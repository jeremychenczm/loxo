'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  CircleCheck,
  Folder,
  FolderTree,
  Hash,
  Inbox,
  KeyRound,
  LogOut,
  PanelLeft,
  Pencil,
  Plus,
  UserPlus,
  Users,
} from 'lucide-react';
import { AgentAvatar, PersonAvatar } from '@/components/ui/Avatar';
import { IconButton } from '@/components/ui/Button';
import { Tag } from '@/components/ui/Chip';
import { Logo } from '@/components/ui/Logo';
import { boardFilterOf, boardHref, sectionOf } from '@/lib/nav';
import { VENDOR_LABELS } from '@/lib/providers';
import { useAuthStore } from '@/store/auth';
import { NavRow, SectionLabel } from './NavRow';
import { useShellData } from './ShellData';

function TasksSection() {
  const pathname = usePathname();
  const filter = boardFilterOf(useSearchParams());
  const { tasks, repositories, needsYou } = useShellData();
  const onBoard = pathname === '/tasks';
  const countIn = (repo: string | null) => tasks.filter((t) => t.repositoryId === repo).length;
  const unfiled = countIn(null);
  return (
    <>
      <NavRow href="/tasks/new" icon={<Pencil size={17} />} label="New task" active={pathname === '/tasks/new'} />
      <NavRow
        href={boardHref()}
        icon={<CircleCheck size={17} />}
        label="All tasks"
        count={tasks.length}
        active={onBoard && !filter.repo && !filter.needsYou}
      />
      <NavRow
        href={boardHref({ needsYou: true })}
        icon={<Inbox size={17} />}
        label="Needs you"
        count={needsYou.size}
        hot
        active={onBoard && filter.needsYou}
      />
      {(repositories.length > 0 || unfiled > 0) && <SectionLabel>Channels</SectionLabel>}
      {repositories.map((repo) => (
        <NavRow
          key={repo.id}
          href={boardHref({ repo: repo.id })}
          icon={<Hash size={16} />}
          label={repo.name}
          count={countIn(repo.id)}
          active={onBoard && filter.repo === repo.id}
        />
      ))}
      {unfiled > 0 && (
        <NavRow
          href={boardHref({ repo: 'none' })}
          icon={<Hash size={16} className="text-fg-3" />}
          label={<span className="text-fg-2">No repository</span>}
          count={unfiled}
          active={onBoard && filter.repo === 'none'}
        />
      )}
    </>
  );
}

function TeamSection() {
  const pathname = usePathname();
  const user = useAuthStore((s) => s.user);
  const { agents } = useShellData();
  return (
    <>
      <NavRow href="/agents/new" icon={<UserPlus size={17} />} label="New agent" active={pathname === '/agents/new'} />
      <NavRow href="/agents" icon={<Users size={17} />} label="All agents" count={agents.length} active={pathname === '/agents'} />
      <SectionLabel>People</SectionLabel>
      {user && (
        <NavRow
          icon={<PersonAvatar name={user.username} size={22} />}
          label={
            <>
              {user.username} <Tag className="ml-1">You</Tag>
            </>
          }
        />
      )}
      <SectionLabel>Agents</SectionLabel>
      {agents.map((agent) => (
        <NavRow
          key={agent.id}
          href={`/agents/${agent.id}`}
          icon={<AgentAvatar agentId={agent.id} name={agent.name} size={22} />}
          label={agent.name}
          active={pathname.startsWith(`/agents/${agent.id}`)}
        />
      ))}
      {agents.length === 0 && <p className="px-2.5 py-1 text-small text-fg-3">No agents yet.</p>}
    </>
  );
}

function ReposSection() {
  const pathname = usePathname();
  const { repositories } = useShellData();
  return (
    <>
      <NavRow
        href="/repositories/new"
        icon={<Plus size={17} />}
        label="Add repository"
        active={pathname === '/repositories/new'}
      />
      <NavRow
        href="/repositories"
        icon={<FolderTree size={17} />}
        label="All repositories"
        count={repositories.length}
        active={pathname === '/repositories'}
      />
      <SectionLabel>Repositories</SectionLabel>
      {repositories.map((repo) => (
        <NavRow
          key={repo.id}
          href={`/repositories/${repo.id}`}
          icon={<Folder size={16} />}
          label={repo.name}
          hint={repo.defaultBranch}
          active={pathname === `/repositories/${repo.id}`}
        />
      ))}
      {repositories.length === 0 && <p className="px-2.5 py-1 text-small text-fg-3">No repositories yet.</p>}
    </>
  );
}

function SettingsSection() {
  const pathname = usePathname();
  const { providers } = useShellData();
  return (
    <>
      <NavRow
        href="/settings/providers/new"
        icon={<Plus size={17} />}
        label="Add provider"
        active={pathname === '/settings/providers/new'}
      />
      <NavRow
        href="/settings/providers"
        icon={<KeyRound size={17} />}
        label="All providers"
        count={providers.length}
        active={pathname === '/settings/providers'}
      />
      <SectionLabel>Providers</SectionLabel>
      {providers.map((provider) => (
        <NavRow
          key={provider.id}
          href={`/settings/providers/${provider.id}`}
          icon={<KeyRound size={16} className="text-fg-3" />}
          label={provider.name}
          hint={VENDOR_LABELS[provider.vendor]}
          active={pathname === `/settings/providers/${provider.id}`}
        />
      ))}
      {providers.length === 0 && <p className="px-2.5 py-1 text-small text-fg-3">No providers yet.</p>}
    </>
  );
}

function UserRow() {
  const router = useRouter();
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
  return (
    <div ref={ref} className="relative mt-auto pt-2">
      {open && (
        <div role="menu" className="absolute bottom-full left-0 right-0 mb-1 rounded-xl bg-white p-1 shadow-pop">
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
        className="flex h-12 w-full items-center gap-2.5 rounded-[10px] px-2.5 text-left hover:bg-sel/60"
      >
        <PersonAvatar name={user.username} size={30} />
        <span className="flex min-w-0 flex-col leading-[18px]">
          <span className="truncate text-ui font-medium">{user.username}</span>
          <span className="truncate text-meta text-fg-3">{user.email}</span>
        </span>
      </button>
    </div>
  );
}

/** Context list beside the rail; its content follows the current section. */
export function Sidebar({ onCollapse }: { onCollapse?: () => void }) {
  const section = sectionOf(usePathname());
  return (
    <div className="flex h-full w-[280px] flex-col pb-2.5 pl-1 pr-2 pt-3">
      <div className="mb-2 flex h-[34px] items-center justify-between pl-2.5 pr-0.5">
        <Logo size={20} wordmark />
        {onCollapse && (
          <IconButton label="Collapse sidebar" onClick={onCollapse}>
            <PanelLeft size={18} />
          </IconButton>
        )}
      </div>
      <nav aria-label="Section" className="-mx-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-1">
        {section === 'tasks' && <TasksSection />}
        {section === 'team' && <TeamSection />}
        {section === 'repos' && <ReposSection />}
        {section === 'settings' && <SettingsSection />}
      </nav>
      <UserRow />
    </div>
  );
}
