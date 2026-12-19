'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { Ban, Check, Clock, Folder, GitBranch, GitMerge } from 'lucide-react';
import { AgentAvatar } from '@/components/ui/Avatar';
import { Dot } from '@/components/ui/StatusIcon';
import type { Agent } from '@/lib/agents';
import type { CardNote, CodeLocation } from '@/lib/board';
import { cx } from '@/lib/cx';
import type { Task } from '@/lib/tasks';
import { shortAge } from '@/lib/time';

const MAX_FACES = 4;

export function NoteLine({ note, className }: { note: CardNote; className?: string }) {
  let lead: ReactNode = null;
  if (note.tone === 'hot') lead = <Dot />;
  else if (note.tone === 'active') lead = <Clock size={13} />;
  else if (note.tone === 'done') lead = note.text === 'Merged' ? <GitMerge size={13} /> : <Check size={13} />;
  else if (note.tone === 'stopped') lead = <Ban size={13} />;
  else lead = <Dot on={false} />;
  return (
    <span
      className={cx(
        'flex min-w-0 items-center gap-1.5 text-[12.5px] leading-[18px]',
        note.tone === 'hot' ? 'font-medium text-accent-ink' : 'text-fg-2',
        className
      )}
    >
      <span className="flex w-[13px] shrink-0 justify-center">{lead}</span>
      <span className="truncate">{note.text}</span>
    </span>
  );
}

/** The task's crew, lead first; falls back to the lead alone for hand-run tasks. */
export function CrewFaces({ task, agents, size = 22 }: { task: Task; agents: ReadonlyMap<string, Agent>; size?: number }) {
  const ids = task.memberAgentIds.length > 0 ? task.memberAgentIds : task.leadAgentId ? [task.leadAgentId] : [];
  const shown = ids.slice(0, MAX_FACES);
  return (
    <span className="flex items-center gap-[3px]">
      {shown.map((id) => (
        <AgentAvatar key={id} agentId={id} name={agents.get(id)?.name ?? 'Agent'} size={size} />
      ))}
      {ids.length > shown.length && <span className="pl-0.5 text-meta text-fg-3">+{ids.length - shown.length}</span>}
    </span>
  );
}

export function RepositoryLabel({ name, className }: { name: string; className?: string }) {
  return (
    <span className={cx('flex min-w-0 items-center gap-1.5', className)}>
      <Folder size={12} aria-hidden className="shrink-0 text-[#9A9A9A]" />
      <span className="truncate font-mono text-[11.5px] leading-4 text-[#3D3D3D]">{name}</span>
    </span>
  );
}

export function BranchLabel({ name, className }: { name: string; className?: string }) {
  return (
    <span className={cx('flex min-w-0 items-center gap-1.5', className)} title={name}>
      <GitBranch size={12} aria-hidden className="shrink-0 text-[#9A9A9A]" />
      <span className="truncate font-mono text-[11.5px] leading-4 text-fg-2">{name}</span>
    </span>
  );
}

function Age({ iso }: { iso: string }) {
  return (
    <span className="shrink-0 text-meta text-fg-3" title={new Date(iso).toLocaleString()}>
      {shortAge(iso)}
    </span>
  );
}

/**
 * A task on the board. The title is a stretched link so the whole card opens
 * the task, while `action` stays separately clickable.
 */
export function BoardCard({
  task,
  href,
  note,
  location,
  showRepository,
  agents,
  dragging = false,
  action,
}: {
  task: Task;
  href: string;
  note: CardNote;
  /** Null for a task without a repository. */
  location: CodeLocation | null;
  /** False when the board already shows a single repository. */
  showRepository: boolean;
  agents: ReadonlyMap<string, Agent>;
  dragging?: boolean;
  action?: ReactNode;
}) {
  const age = <Age iso={task.updatedAt} />;
  let header: ReactNode = null;
  if (location && showRepository) {
    header = (
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <RepositoryLabel name={location.repository} className="mr-auto" />
          {age}
        </div>
        {/* Indented under the repository name, past the folder icon. */}
        <BranchLabel name={location.branch} className="pl-[18px]" />
      </div>
    );
  } else if (location) {
    header = (
      <div className="flex items-center gap-2">
        <BranchLabel name={location.branch} className="mr-auto" />
        {age}
      </div>
    );
  } else if (showRepository && !task.repositoryId) {
    header = (
      <div className="flex items-center gap-2">
        <span className="mr-auto text-meta text-fg-3">No repository</span>
        {age}
      </div>
    );
  }

  return (
    <div
      className={cx(
        'group relative flex flex-col gap-1.5 rounded-xl border bg-white px-3 pb-2.5 pt-[11px] transition-[border-color,box-shadow]',
        dragging ? 'border-line-strong shadow-pop' : 'border-[#E8E8E8] hover:border-[#D9D9D9]'
      )}
    >
      {header}
      <Link
        href={href}
        scroll={false}
        className="text-ui font-medium leading-5 text-fg before:absolute before:inset-0 before:rounded-xl focus-visible:outline-none focus-visible:before:outline focus-visible:before:outline-2 focus-visible:before:outline-accent"
      >
        {task.title}
      </Link>
      <div className="mt-px flex min-h-5 items-center gap-2">
        <NoteLine note={note} className="mr-auto" />
        {action && <span className="relative z-10">{action}</span>}
        <CrewFaces task={task} agents={agents} size={20} />
        {!header && age}
      </div>
    </div>
  );
}
