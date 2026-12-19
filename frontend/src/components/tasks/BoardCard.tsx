'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { Ban, Check, Clock, GitMerge } from 'lucide-react';
import { AgentAvatar } from '@/components/ui/Avatar';
import { Dot } from '@/components/ui/StatusIcon';
import type { Agent } from '@/lib/agents';
import type { CardNote } from '@/lib/board';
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

/**
 * A task on the board. The title is a stretched link so the whole card opens
 * the task, while `action` stays separately clickable.
 */
export function BoardCard({
  task,
  href,
  note,
  repositoryName,
  agents,
  dragging = false,
  action,
}: {
  task: Task;
  href: string;
  note: CardNote;
  repositoryName?: string;
  agents: ReadonlyMap<string, Agent>;
  dragging?: boolean;
  action?: ReactNode;
}) {
  return (
    <div
      className={cx(
        'group relative flex flex-col gap-1.5 rounded-xl border bg-white px-3 pb-2.5 pt-[11px] transition-[border-color,box-shadow]',
        dragging ? 'border-line-strong shadow-pop' : 'border-[#E8E8E8] hover:border-[#D9D9D9]'
      )}
    >
      <Link
        href={href}
        scroll={false}
        className="text-ui font-medium leading-5 text-fg before:absolute before:inset-0 before:rounded-xl focus-visible:outline-none focus-visible:before:outline focus-visible:before:outline-2 focus-visible:before:outline-accent"
      >
        {task.title}
      </Link>
      {repositoryName && <span className="truncate text-[12.5px] text-fg-3"># {repositoryName}</span>}
      <NoteLine note={note} />
      <div className="mt-0.5 flex items-center gap-2">
        <CrewFaces task={task} agents={agents} />
        {action && <span className="relative z-10">{action}</span>}
        <span className="ml-auto text-meta text-fg-3" title={new Date(task.updatedAt).toLocaleString()}>
          {shortAge(task.updatedAt)}
        </span>
      </div>
    </div>
  );
}
