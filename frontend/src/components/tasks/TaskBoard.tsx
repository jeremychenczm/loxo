'use client';

import Link from 'next/link';
import { useMemo, useState, type ReactNode } from 'react';
import { DragDropContext, Draggable, Droppable, type DropResult } from '@hello-pangea/dnd';
import { Plus } from 'lucide-react';
import { StatusIcon } from '@/components/ui/StatusIcon';
import { BOARD_COLUMNS, COLUMN_LABEL, columnOf, dropStatus, type BoardColumn, type StatusGlyph } from '@/lib/board';
import { cx } from '@/lib/cx';
import type { Task, TaskStatus } from '@/lib/tasks';

const COLUMN_GLYPH: Record<BoardColumn, StatusGlyph> = {
  planning: 'plan',
  building: 'progress',
  review: 'review',
  done: 'done',
};

/** Workshops move through their phases on their own; only hand-run tasks are dragged. */
export function canDrag(task: Task): boolean {
  return task.playbook === 'legacy' && task.status !== 'done';
}

function Column({
  column,
  cards,
  open,
  renderCard,
  newTaskHref,
}: {
  column: BoardColumn;
  cards: Task[];
  /** False while a dragged card has no legal move into this column. */
  open: boolean;
  renderCard: (task: Task, dragging: boolean) => ReactNode;
  newTaskHref: string;
}) {
  return (
    <section
      aria-label={COLUMN_LABEL[column]}
      className={cx(
        'flex w-[82vw] max-w-[320px] shrink-0 snap-start flex-col rounded-[14px] bg-side p-1.5 transition-opacity md:w-auto md:min-w-[220px] md:max-w-none md:flex-1 md:shrink',
        !open && 'opacity-40'
      )}
    >
      <header className="flex h-[34px] shrink-0 items-center gap-2 px-2 text-[13.5px] font-semibold">
        <span aria-hidden>
          <StatusIcon glyph={COLUMN_GLYPH[column]} />
        </span>
        <h2>{COLUMN_LABEL[column]}</h2>
        <span className="font-normal text-fg-3">{cards.length}</span>
        {column === 'planning' && (
          <Link
            href={newTaskHref}
            scroll={false}
            aria-label="New task"
            title="New task"
            className="ml-auto grid h-6 w-6 place-items-center rounded-md text-fg-3 hover:bg-sel hover:text-fg"
          >
            <Plus size={15} />
          </Link>
        )}
      </header>
      <Droppable droppableId={column} isDropDisabled={!open}>
        {(provided, snapshot) => (
          <div
            ref={provided.innerRef}
            {...provided.droppableProps}
            className={cx(
              // The bottom padding is open space under the last card that still takes a drop.
              'flex min-h-[72px] flex-1 flex-col gap-1.5 rounded-[10px] pb-[22px] transition-colors',
              snapshot.isDraggingOver && 'bg-accent-wash'
            )}
          >
            {cards.map((task, index) => (
              <Draggable key={task.id} draggableId={task.id} index={index} isDragDisabled={!canDrag(task)}>
                {(drag, state) => (
                  <div ref={drag.innerRef} {...drag.draggableProps} {...drag.dragHandleProps}>
                    {renderCard(task, state.isDragging)}
                  </div>
                )}
              </Draggable>
            ))}
            {provided.placeholder}
          </div>
        )}
      </Droppable>
    </section>
  );
}

export function TaskBoard({
  columns,
  renderCard,
  onMove,
  newTaskHref,
}: {
  columns: Record<BoardColumn, Task[]>;
  renderCard: (task: Task, dragging: boolean) => ReactNode;
  onMove: (task: Task, status: TaskStatus) => void;
  newTaskHref: string;
}) {
  const [dragged, setDragged] = useState<Task | null>(null);
  const byId = useMemo(() => new Map(BOARD_COLUMNS.flatMap((c) => columns[c]).map((t) => [t.id, t])), [columns]);

  const accepts = (column: BoardColumn) =>
    !dragged || columnOf(dragged) === column || dropStatus(dragged.status, column) !== null;

  const onDragEnd = ({ draggableId, source, destination }: DropResult) => {
    setDragged(null);
    const task = byId.get(draggableId);
    if (!task || !destination || destination.droppableId === source.droppableId) return;
    const status = dropStatus(task.status, destination.droppableId as BoardColumn);
    if (status) onMove(task, status);
  };

  return (
    <DragDropContext onDragStart={(start) => setDragged(byId.get(start.draggableId) ?? null)} onDragEnd={onDragEnd}>
      {/* The only scroll container around the lists: columns grow instead of scrolling on their own. */}
      <div className="min-h-0 flex-1 snap-x snap-mandatory scroll-px-4 overflow-auto px-4 pb-4 md:snap-none md:px-6 md:pb-6">
        <div className="flex items-start gap-3 md:gap-3.5">
          {BOARD_COLUMNS.map((column) => (
            <Column
              key={column}
              column={column}
              cards={columns[column]}
              open={accepts(column)}
              renderCard={renderCard}
              newTaskHref={newTaskHref}
            />
          ))}
        </div>
      </div>
    </DragDropContext>
  );
}
