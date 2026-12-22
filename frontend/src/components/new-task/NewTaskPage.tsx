'use client';

import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Check, ChevronDown, Folder } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { AgentAvatar } from '@/components/ui/Avatar';
import { Button } from '@/components/ui/Button';
import { PillButton } from '@/components/ui/Chip';
import { Checkbox, Switch } from '@/components/ui/Controls';
import { Logo } from '@/components/ui/Logo';
import { RUNTIME_LABELS, type Agent } from '@/lib/agents';
import { fetchCrews, type Crew } from '@/lib/crews';
import { cx } from '@/lib/cx';
import {
  crewProblem,
  defaultChoice,
  rosterOf,
  titleFromRequest,
  usesSavedCrew,
  withLead,
  withSavedCrew,
  type CrewChoice,
} from '@/lib/new-task';
import { usePageTitle } from '@/lib/page-title';
import { createTask, type Task } from '@/lib/tasks';
import { startWorkshop } from '@/lib/workshop';

const CHOICE_KEY = 'loxo.newTask';
const OPEN_PILL = 'border-accent shadow-[0_0_0_3px_#CCFBF1]';

function savedChoice(): Partial<CrewChoice> | null {
  try {
    const raw = window.localStorage.getItem(CHOICE_KEY);
    return raw ? (JSON.parse(raw) as Partial<CrewChoice>) : null;
  } catch {
    return null;
  }
}

/** A pill with a native select laid invisibly over it, keeping the platform's keyboard and screen reader behavior. */
function SelectPill({
  label,
  hint,
  icon,
  value,
  onChange,
  disabled,
  children,
  ariaLabel,
}: {
  label: ReactNode;
  hint?: string;
  icon?: ReactNode;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  children: ReactNode;
  ariaLabel: string;
}) {
  return (
    <span
      className={cx(
        'relative inline-flex h-8 min-w-0 shrink-0 items-center gap-1.5 rounded-full border border-[#E5E5E5] bg-white px-[11px] text-small text-fg transition-colors focus-within:border-accent focus-within:shadow-[0_0_0_3px_#CCFBF1]',
        disabled ? 'opacity-60' : 'hover:bg-side'
      )}
    >
      {icon}
      {hint && <span className="text-fg-3">{hint}</span>}
      <span className="max-w-[180px] truncate">{label}</span>
      <ChevronDown size={13} className="shrink-0 text-fg-3" />
      <select
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        className="absolute inset-0 cursor-pointer opacity-0 disabled:cursor-default"
      >
        {children}
      </select>
    </span>
  );
}

function CrewPicker({
  choice,
  agents,
  crews,
  disabled,
  onChange,
}: {
  choice: CrewChoice;
  agents: Agent[];
  crews: Crew[];
  disabled: boolean;
  onChange: (choice: CrewChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const others = agents.filter((a) => a.id !== choice.leadAgentId);
  const count = choice.crewAgentIds.length;
  const names = choice.crewAgentIds.map((id) => agents.find((a) => a.id === id)?.name ?? 'agent');

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const escape = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  const toggle = (id: string) =>
    onChange({
      ...choice,
      crewAgentIds: choice.crewAgentIds.includes(id) ? choice.crewAgentIds.filter((m) => m !== id) : [...choice.crewAgentIds, id],
    });

  return (
    <div ref={box} className="relative">
      <PillButton
        hint="Crew"
        aria-expanded={open}
        aria-label={`Crew: ${count === 0 ? 'none' : names.join(', ')}`}
        disabled={disabled}
        onClick={() => setOpen(!open)}
        className={cx(open && OPEN_PILL, disabled && 'opacity-60')}
      >
        {count === 0 ? <span className="text-fg-3">None</span> : `${count} ${count === 1 ? 'agent' : 'agents'}`}
        <ChevronDown size={13} className="text-fg-3" />
      </PillButton>
      {open && (
        <div className="absolute left-0 top-10 z-30 w-[290px] max-w-[calc(100vw-48px)] rounded-[14px] border border-line bg-white p-1.5 shadow-pop">
          {crews.length > 0 && (
            <>
              <p className="px-3 pb-1 pt-2 text-meta text-fg-3">Saved crews</p>
              {crews.map((crew) => {
                const same = usesSavedCrew(choice, crew.agentIds);
                return (
                  <button
                    key={crew.id}
                    type="button"
                    onClick={() => onChange(withSavedCrew(choice, crew.agentIds))}
                    className="flex h-11 w-full items-center gap-2.5 rounded-[10px] px-3 text-left hover:bg-side"
                  >
                    <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium">{crew.name}</span>
                    <span className="flex gap-[3px]">
                      {crew.agentIds.slice(0, 4).map((id) => (
                        <AgentAvatar key={id} agentId={id} name={agents.find((a) => a.id === id)?.name ?? 'Agent'} size={20} />
                      ))}
                    </span>
                    {same && <Check size={15} className="shrink-0 text-accent" aria-label="In use" />}
                  </button>
                );
              })}
              <div className="mx-3 my-1 h-px bg-line" />
            </>
          )}
          <p className="px-3 pb-1 pt-2 text-meta text-fg-3">Working with the lead</p>
          {others.map((agent) => (
            <label key={agent.id} className="flex h-11 cursor-pointer items-center gap-2.5 rounded-[10px] px-3 hover:bg-side">
              <Checkbox checked={choice.crewAgentIds.includes(agent.id)} onChange={() => toggle(agent.id)} label={agent.name} />
              <AgentAvatar agentId={agent.id} name={agent.name} size={30} />
              <span className="flex min-w-0 flex-col leading-[17px]">
                <span className="truncate text-[13.5px] font-medium">{agent.name}</span>
                <span className="text-meta text-fg-3">{RUNTIME_LABELS[agent.runtime]}</span>
              </span>
            </label>
          ))}
          {others.length === 0 && (
            <p className="px-3 py-2 text-small text-fg-3">
              No other agents yet.{' '}
              <Link href="/agents/new" className="text-accent-ink hover:underline">
                Create one
              </Link>
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** Two creatures lying on the composer's top edge, their lower halves behind it. Decoration only. */
function PerchedCreatures() {
  return (
    <div aria-hidden className="pointer-events-none hidden sm:block">
      <img
        src="/avatars/large/cheer.png"
        alt=""
        width={92}
        height={92}
        draggable={false}
        className="absolute left-9 top-[-65px] z-0 motion-safe:animate-bob"
      />
      <img
        src="/avatars/large/sparkle.png"
        alt=""
        width={84}
        height={84}
        draggable={false}
        className="absolute right-9 top-[-59px] z-0 motion-safe:animate-bob"
        style={{ animationDelay: '0.9s' }}
      />
    </div>
  );
}

export function NewTaskPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { agents, repositories, tasksLoaded, refresh } = useShellData();
  const [text, setText] = useState('');
  const [repositoryId, setRepositoryId] = useState(searchParams.get('repo') ?? '');
  const [choice, setChoice] = useState<CrewChoice | null>(null);
  const [crews, setCrews] = useState<Crew[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Set once the task exists, so a retry starts it again instead of creating a second one.
  const [created, setCreated] = useState<Task | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  usePageTitle('New task');

  useEffect(() => {
    if (!tasksLoaded) return;
    setChoice((prev) =>
      prev?.leadAgentId
        ? prev
        : defaultChoice(
            agents.map((a) => a.id),
            savedChoice()
          )
    );
  }, [tasksLoaded, agents]);

  useEffect(() => {
    fetchCrews().then(setCrews, () => setCrews([]));
  }, []);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  const repository = repositories.find((r) => r.id === repositoryId) ?? null;
  const title = titleFromRequest(text);
  const problem = choice ? crewProblem(choice, agents.length) : null;
  const locked = busy || created !== null;
  const ready = !!choice && !problem && !!title && !busy;
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

  const start = async () => {
    if (!ready || !choice) return;
    setBusy(true);
    setError('');
    let task = created;
    try {
      if (!task) {
        const { playbook, leadAgentId, memberAgentIds } = rosterOf(choice);
        task = (
          await createTask({
            title,
            // The whole request stays as the brief, so the task page opens with what was asked.
            brief: text.trim(),
            ...(repository ? { repositoryId: repository.id } : {}),
            playbook,
            ...(leadAgentId ? { leadAgentId } : {}),
            memberAgentIds,
          })
        ).task;
        setCreated(task);
        window.localStorage.setItem(CHOICE_KEY, JSON.stringify(choice));
      }
      await startWorkshop(task.id);
      void refresh();
      router.push(`/tasks/${task.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
      setBusy(false);
    }
  };

  const status =
    problem && choice ? (
      <span className="text-fg-2">
        {problem}
        {agents.length < 2 && (
          <>
            {' · '}
            <Link href="/agents/new" className="text-accent-ink hover:underline">
              Create an agent
            </Link>
          </>
        )}
      </span>
    ) : (
      <span className="hidden md:inline">{mac ? 'Cmd' : 'Ctrl'}+Enter to start</span>
    );

  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <header className="flex h-14 shrink-0 items-center px-4 md:pl-6 md:pr-5">
        <h1 className="text-[15px] font-semibold">New task</h1>
      </header>
      {/* Centered a little above the middle, so short pages do not leave the bottom empty. */}
      <div className="flex flex-1 flex-col items-center justify-center px-4 pb-[calc(40px+8vh)] pt-6 md:px-8">
        <div className="w-full max-w-[720px]">
          <h2 className="mb-6 flex items-center justify-center gap-2.5 text-center text-[22px] font-medium tracking-[-0.2px] sm:mb-[52px] md:text-[28px]">
            <Logo size={24} wordmark className="hidden sm:block" />
            What are we building today?
          </h2>
          <div className="relative">
            <PerchedCreatures />
            <div className="relative z-[1] rounded-[26px] border border-line-strong bg-white pb-3.5 pl-5 pr-4 pt-[18px] shadow-[0_4px_18px_rgba(0,0,0,0.05)]">
              <textarea
                ref={input}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void start();
                  }
                }}
                readOnly={locked}
                autoFocus
                rows={2}
                maxLength={10000}
                aria-label="What are we building today?"
                placeholder="Describe the change you want. The first sentence becomes the task's title."
                className="block max-h-[45vh] min-h-[52px] w-full resize-none bg-transparent pr-1 text-[16px] leading-[26px] placeholder:text-fg-3 focus-visible:outline-none"
              />
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <div className="flex min-w-0 flex-wrap gap-2">
                  <SelectPill
                    ariaLabel="Repository"
                    icon={<Folder size={13} className="shrink-0 text-fg-3" />}
                    label={repository ? repository.name : <span className="text-fg-2">No repository</span>}
                    value={repository?.id ?? ''}
                    onChange={setRepositoryId}
                    disabled={locked}
                  >
                    <option value="">No repository</option>
                    {repositories.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </SelectPill>
                  {choice && agents.length > 0 && (
                    <SelectPill
                      ariaLabel="Lead"
                      hint="Lead"
                      label={agents.find((a) => a.id === choice.leadAgentId)?.name ?? 'Choose'}
                      value={choice.leadAgentId ?? ''}
                      onChange={(id) => setChoice(withLead(choice, id))}
                      disabled={locked}
                    >
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </SelectPill>
                  )}
                  {choice && choice.planFirst && agents.length > 0 && (
                    <CrewPicker choice={choice} agents={agents} crews={crews} disabled={locked} onChange={setChoice} />
                  )}
                </div>
                <div className="ml-auto flex min-w-0 items-center gap-2.5">
                  <span className="min-w-0 text-right text-small text-fg-3">{tasksLoaded && status}</span>
                  <Button variant="primary" onClick={() => void start()} disabled={!ready} className="h-9 px-[18px] text-ui">
                    {busy ? 'Starting...' : created ? 'Try again' : 'Start'}
                  </Button>
                </div>
              </div>
            </div>
          </div>

          {choice && (
            <label className="ml-5 mt-3.5 flex cursor-pointer items-start gap-[9px]">
              <span className="mt-px">
                <Switch
                  checked={choice.planFirst}
                  onChange={(planFirst) => setChoice({ ...choice, planFirst })}
                  label="Plan it as a team first"
                  disabled={locked}
                />
              </span>
              <span className="flex flex-col">
                <span className="text-[13.5px] text-fg-2">Plan it as a team first</span>
                <span className="text-small text-fg-3">
                  {choice.planFirst
                    ? 'The crew reads the code and agrees on a plan, then builds the parts in parallel.'
                    : 'The lead builds it alone, without a planning step.'}
                </span>
              </span>
            </label>
          )}

          {error && (
            <div role="alert" className="mt-4 rounded-[10px] bg-danger-soft px-3 py-2 text-small text-danger">
              {created ? (
                <>
                  Task #{created.number} was created, but it didn&apos;t start: {error}{' '}
                  <Link href={`/tasks/${created.id}`} className="font-medium underline">
                    Open task #{created.number}
                  </Link>
                </>
              ) : (
                error
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
