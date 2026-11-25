'use client';

import { useEffect, useState } from 'react';
import type { Agent } from '@/lib/agents';
import type { Repository } from '@/lib/repositories';
import { createTask, type Task } from '@/lib/tasks';
import { BracketButton, PAPER, Rule, TornEdge } from './task-detail-parts';

interface NewTaskModalProps {
  repositories: Repository[];
  agents: Agent[];
  /** Preselected repository, e.g. the board's active filter. */
  initialRepositoryId?: string;
  onClose: () => void;
  onCreated: (task: Task) => void;
}

const FIELD =
  'w-full border border-dashed border-pixel-gray/60 bg-transparent p-2 font-pixel text-sm text-pixel-black focus:border-pixel-black focus:outline-none';

export function NewTaskModal({
  repositories,
  agents,
  initialRepositoryId,
  onClose,
  onCreated,
}: NewTaskModalProps) {
  const [title, setTitle] = useState('');
  const [brief, setBrief] = useState('');
  const [repositoryId, setRepositoryId] = useState(initialRepositoryId ?? '');
  const [playbook, setPlaybook] = useState<'build' | 'solo'>('build');
  const [leadAgentId, setLeadAgentId] = useState('');
  const [memberAgentIds, setMemberAgentIds] = useState<string[]>([]);
  // The lead is always a member; solo has the lead alone.
  const roster = playbook === 'solo' ? (leadAgentId ? [leadAgentId] : []) : [...new Set([leadAgentId, ...memberAgentIds].filter(Boolean))];
  const ready = playbook === 'solo' ? roster.length === 1 : roster.length >= 2;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const print = async () => {
    const trimmed = title.trim();
    if (!trimmed || submitting || !ready) return;
    setSubmitting(true);
    setError('');
    try {
      const { task } = await createTask({
        title: trimmed,
        ...(brief.trim() ? { brief: brief.trim() } : {}),
        ...(repositoryId ? { repositoryId } : {}),
        playbook,
        leadAgentId,
        memberAgentIds: roster,
      });
      onCreated(task);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Create failed');
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-pixel-black/40" onClick={onClose} />
      <div
        className="relative flex max-h-[90vh] w-[470px] flex-col"
        style={{ filter: 'drop-shadow(3px 5px 0px rgba(17,17,17,0.25))' }}
      >
        <TornEdge />
        <div
          className="min-h-0 flex-1 overflow-y-auto px-6 py-3"
          style={{ backgroundColor: PAPER }}
        >
          <div className="text-center">
            <p className="font-pixel text-lg tracking-[0.3em] text-pixel-black">LOXO</p>
            <p className="mt-0.5 font-pixel text-[10px] uppercase tracking-[0.2em] text-pixel-gray">
              * new work order *
            </p>
          </div>

          <Rule />

          <p className="mb-1 font-pixel text-[10px] uppercase tracking-[0.2em] text-pixel-gray">
            Title
          </p>
          <textarea
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) =>
              e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), void print())
            }
            rows={2}
            autoFocus
            placeholder="What needs doing?"
            className={`${FIELD} resize-none`}
          />

          <p className="mb-1 mt-3 font-pixel text-[10px] uppercase tracking-[0.2em] text-pixel-gray">
            Brief
          </p>
          <textarea
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            rows={3}
            placeholder="(optional)"
            className={`${FIELD} resize-y`}
          />

          <div className="mt-3 flex gap-3">
            <div className="min-w-0 flex-1">
              <p className="mb-1 font-pixel text-[10px] uppercase tracking-[0.2em] text-pixel-gray">
                Repository
              </p>
              <select
                value={repositoryId}
                onChange={(e) => setRepositoryId(e.target.value)}
                className={FIELD}
              >
                <option value="">No repository</option>
                {repositories.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="mt-3 flex gap-3">
            <div className="min-w-0 flex-1">
              <p className="mb-1 font-pixel text-[10px] uppercase tracking-[0.2em] text-pixel-gray">Crew</p>
              <select value={playbook} onChange={(e) => setPlaybook(e.target.value as 'build' | 'solo')} className={FIELD} aria-label="Playbook">
                <option value="build">Team: explore, plan, build, review</option>
                <option value="solo">Solo: one agent builds it</option>
              </select>
            </div>
            <div className="min-w-0 flex-1">
              <p className="mb-1 font-pixel text-[10px] uppercase tracking-[0.2em] text-pixel-gray">Lead</p>
              <select value={leadAgentId} onChange={(e) => setLeadAgentId(e.target.value)} className={FIELD} aria-label="Lead">
                <option value="">Choose an agent</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {playbook === 'build' && (
            <div className="mt-3">
              <p className="mb-1 font-pixel text-[10px] uppercase tracking-[0.2em] text-pixel-gray">Members (two or more with the lead)</p>
              <div className="flex flex-wrap gap-2">
                {agents
                  .filter((a) => a.id !== leadAgentId)
                  .map((a) => (
                    <label key={a.id} className="flex items-center gap-1 font-pixel text-xs text-pixel-black">
                      <input
                        type="checkbox"
                        checked={memberAgentIds.includes(a.id)}
                        onChange={(e) =>
                          setMemberAgentIds((ids) => (e.target.checked ? [...ids, a.id] : ids.filter((id) => id !== a.id)))
                        }
                      />
                      {a.name}
                    </label>
                  ))}
                {agents.length === 0 && <span className="font-pixel text-xs text-pixel-gray">Create agents first.</span>}
              </div>
            </div>
          )}

          {error && (
            <p className="mt-2 text-center font-pixel text-[10px] uppercase text-pixel-red">
              ! {error}
            </p>
          )}

          <Rule dashed />

          <p className="text-center font-pixel text-[10px] uppercase tracking-[0.15em] text-pixel-gray">
            files to backlog
          </p>

          <div className="my-2 flex justify-center gap-4">
            <BracketButton onClick={() => void print()} disabled={!title.trim() || submitting || !ready}>
              {submitting ? 'PRINTING...' : 'PRINT TICKET'}
            </BracketButton>
            <BracketButton onClick={onClose}>DISCARD</BracketButton>
          </div>
        </div>
        <TornEdge bottom />
      </div>
    </div>
  );
}
