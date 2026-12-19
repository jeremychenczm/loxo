'use client';

import Link from 'next/link';
import { StatusIcon } from '@/components/ui/StatusIcon';
import type { Agent } from '@/lib/agents';
import { BOARD_COLUMNS, COLUMN_LABEL, glyphOf, type BoardColumn, type CardNote, type CodeLocation } from '@/lib/board';
import type { Task } from '@/lib/tasks';
import { shortAge } from '@/lib/time';
import { BranchLabel, CrewFaces, NoteLine, RepositoryLabel } from './BoardCard';

/** The same tasks as the board, as one list grouped by column. */
export function TaskList({
  columns,
  hrefOf,
  noteFor,
  locationOf,
  showRepository,
  agents,
}: {
  columns: Record<BoardColumn, Task[]>;
  hrefOf: (task: Task) => string;
  noteFor: (task: Task) => CardNote;
  locationOf: (task: Task) => CodeLocation | null;
  showRepository: boolean;
  agents: ReadonlyMap<string, Agent>;
}) {
  return (
    <div className="flex flex-col gap-6 px-4 pb-8 pt-1 md:px-6">
      {BOARD_COLUMNS.filter((column) => columns[column].length > 0).map((column) => (
        <section key={column} aria-label={COLUMN_LABEL[column]}>
          <h2 className="flex h-8 items-center gap-2 px-3 text-[13.5px] font-semibold">
            {COLUMN_LABEL[column]}
            <span className="font-normal text-fg-3">{columns[column].length}</span>
          </h2>
          <ul className="border-t border-line">
            {columns[column].map((task) => {
              const note = noteFor(task);
              const location = locationOf(task);
              return (
                <li key={task.id} className="border-b border-line">
                  <Link
                    href={hrefOf(task)}
                    scroll={false}
                    className="flex min-h-[44px] items-center gap-3 rounded-lg px-3 py-2 hover:bg-side"
                  >
                    <StatusIcon glyph={glyphOf(task)} hot={note.tone === 'hot'} />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5 md:flex-row md:items-center md:gap-3">
                      <span className="truncate text-ui font-medium md:max-w-[45%]">{task.title}</span>
                      {location && (
                        <span className="hidden min-w-0 items-center gap-3 lg:flex">
                          {showRepository && <RepositoryLabel name={location.repository} className="shrink-0" />}
                          <BranchLabel name={location.branch} />
                        </span>
                      )}
                      <NoteLine note={note} className="md:ml-auto md:max-w-[34%]" />
                    </span>
                    <span className="hidden w-[96px] shrink-0 justify-end sm:flex">
                      <CrewFaces task={task} agents={agents} size={20} />
                    </span>
                    <span className="w-9 shrink-0 text-right text-meta text-fg-3">{shortAge(task.updatedAt)}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
