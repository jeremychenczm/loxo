'use client';

import { useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Select, Textarea } from '@/components/ui/Field';
import { cx } from '@/lib/cx';
import { errorMessage } from '@/lib/error-copy';
import { clockTime } from '@/lib/time';
import { endWork, proposeDecision, proposeGoal, withdrawDecision } from '@/lib/workspace/api';
import { authorLabel } from '@/lib/workspace/overview';
import type { Decision, Goal, Work } from '@/lib/workspace/types';
import { Dialog, FormError } from './parts';

const MAX_DECISION = 300;
const MAX_REASON = 600;
const MAX_WITHDRAW_REASON = 300;
const MAX_GOAL = 300;
const MAX_RESULT = 300;
const MAX_PATTERNS = 10;

function Counter({ value, max }: { value: string; max: number }) {
  return (
    <span className={cx('self-end font-mono text-[11px]', value.length > max ? 'text-danger' : 'text-[#A8A8A8]')}>
      {value.length} / {max}
    </span>
  );
}

function Label({ title, note }: { title: string; note?: string }) {
  return (
    <span className="text-small">
      <span className="font-medium text-fg">{title}</span>
      {note && <span className="text-fg-3"> {note}</span>}
    </span>
  );
}

/** Path patterns as removable chips; Enter, a comma or a space adds what was typed. */
function PatternInput({ patterns, onChange }: { patterns: string[]; onChange: (patterns: string[]) => void }) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const value = draft.trim().replace(/^\.?\//, '');
    if (value && !patterns.includes(value) && patterns.length < MAX_PATTERNS) onChange([...patterns, value]);
    setDraft('');
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',' || event.key === ' ') {
      event.preventDefault();
      add();
    } else if (event.key === 'Backspace' && !draft && patterns.length > 0) {
      onChange(patterns.slice(0, -1));
    }
  };
  return (
    <div className="flex min-h-9 flex-wrap items-center gap-1.5 rounded-[10px] border border-line-strong bg-white px-2 py-1.5 focus-within:border-accent focus-within:ring-2 focus-within:ring-accent-soft">
      {patterns.map((pattern) => (
        <span key={pattern} className="inline-flex h-6 items-center gap-1 rounded-md bg-chip pl-2 pr-1 font-mono text-[12px]">
          {pattern}
          <button
            type="button"
            aria-label={`Remove ${pattern}`}
            onClick={() => onChange(patterns.filter((p) => p !== pattern))}
            className="grid h-4 w-4 place-items-center rounded text-fg-3 hover:text-fg"
          >
            <X size={12} />
          </button>
        </span>
      ))}
      <input
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={add}
        placeholder={patterns.length >= MAX_PATTERNS ? '' : 'Add a path pattern'}
        disabled={patterns.length >= MAX_PATTERNS}
        aria-label="Add a path pattern"
        className="min-w-[160px] flex-1 bg-transparent font-mono text-[12.5px] placeholder:font-sans placeholder:text-fg-3 focus-visible:outline-none"
      />
    </div>
  );
}

/** Proposing a decision on the web; `replaces` preselects the decision it replaces. */
export function ProposeDecisionDialog({
  projectId,
  decisions,
  replaces: initialReplaces = null,
  onClose,
  onDone,
}: {
  projectId: string;
  decisions: Decision[];
  replaces?: number | null;
  onClose: () => void;
  onDone: (decision: Decision) => void;
}) {
  const replaceable = decisions.filter((d) => d.status === 'confirmed').sort((a, b) => b.number - a.number);
  const replacing = replaceable.find((d) => d.number === initialReplaces) ?? null;
  const [text, setText] = useState('');
  const [reason, setReason] = useState('');
  const [team, setTeam] = useState(replacing ? replacing.scope === 'team' : false);
  const [patterns, setPatterns] = useState<string[]>(replacing?.paths ?? []);
  const [replaces, setReplaces] = useState<number | null>(replacing?.number ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!text.trim()) return setError('Write the decision.');
    if (!team && patterns.length === 0) return setError('Add at least one path pattern, or choose the whole team.');
    setBusy(true);
    setError(null);
    try {
      const decision = await proposeDecision(projectId, {
        text: text.trim(),
        reason: reason.trim() || null,
        team,
        paths: patterns,
        replaces,
      });
      onDone(decision);
    } catch (err) {
      setError(errorMessage(err, 'Could not propose the decision. Try again.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Propose a decision"
      subtitle="It stays a draft until a maintainer confirms it. Agents only get confirmed decisions."
      onClose={onClose}
      busy={busy}
      width={600}
    >
      <div className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <Label title="Decision" note="Specific enough for another agent to follow" />
          <Textarea rows={3} value={text} onChange={(event) => setText(event.target.value)} maxLength={MAX_DECISION + 50} />
          <Counter value={text} max={MAX_DECISION} />
        </label>
        <label className="flex flex-col gap-1.5">
          <Label title="Reason" note="Optional" />
          <Textarea rows={2} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={MAX_REASON + 50} />
        </label>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-small font-medium">Applies to</legend>
          <label className="flex items-center gap-2 text-ui">
            <input type="radio" name="scope" checked={!team} onChange={() => setTeam(false)} className="accent-[#0D9488]" />
            Specific files and folders
          </label>
          {!team && (
            <div className="pl-6">
              <PatternInput patterns={patterns} onChange={setPatterns} />
            </div>
          )}
          <label className="flex items-center gap-2 text-ui">
            <input type="radio" name="scope" checked={team} onChange={() => setTeam(true)} className="accent-[#0D9488]" />
            The whole team
          </label>
        </fieldset>
        <label className="flex flex-col gap-1.5">
          <Label title="Replaces" note="Optional" />
          <Select value={replaces ?? ''} onChange={(event) => setReplaces(event.target.value ? Number(event.target.value) : null)}>
            <option value="">Nothing</option>
            {replaceable.map((decision) => (
              <option key={decision.id} value={decision.number}>
                #{decision.number} {decision.text}
              </option>
            ))}
          </Select>
        </label>
        {error && <FormError>{error}</FormError>}
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-meta text-fg-3">
            Patterns are relative to the repository root. <code className="font-mono">**</code> matches any folders.
          </p>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy}>
            {busy ? 'Proposing...' : 'Propose'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Withdrawing a draft or a decision in force, with the reason everyone will see. */
export function WithdrawDecisionDialog({
  projectId,
  decision,
  onClose,
  onDone,
}: {
  projectId: string;
  decision: Decision;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draft = decision.status === 'draft';

  const submit = async () => {
    if (!reason.trim()) return setError('Say why, so the proposer and their agent can find out.');
    setBusy(true);
    setError(null);
    try {
      await withdrawDecision(projectId, decision.id, reason.trim());
      onDone();
    } catch (err) {
      setError(errorMessage(err, 'Could not withdraw it. Try again.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={draft ? `Withdraw draft #${decision.number}` : `Withdraw decision #${decision.number}`}
      subtitle={
        draft
          ? 'It never takes effect. It stays in the list as withdrawn, with your reason.'
          : 'Agents stop getting it. It stays in the list as withdrawn, with your reason.'
      }
      onClose={onClose}
      busy={busy}
    >
      <div className="flex flex-col gap-4">
        <blockquote className="border-l-2 border-line-strong pl-3 text-ui text-fg-2">{decision.text}</blockquote>
        <label className="flex flex-col gap-1.5">
          <Label title="Reason" />
          <Textarea rows={3} value={reason} onChange={(event) => setReason(event.target.value)} maxLength={MAX_WITHDRAW_REASON + 50} />
          <Counter value={reason} max={MAX_WITHDRAW_REASON} />
        </label>
        {error && <FormError>{error}</FormError>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" onClick={() => void submit()} disabled={busy}>
            {busy ? 'Withdrawing...' : 'Withdraw'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Drafting the first goal or a new version of it. */
export function DraftGoalDialog({
  projectId,
  current,
  onClose,
  onDone,
}: {
  projectId: string;
  current: Goal | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [text, setText] = useState(current?.text ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!text.trim()) return setError('Write the goal.');
    setBusy(true);
    setError(null);
    try {
      await proposeGoal(projectId, text.trim());
      onDone();
    } catch (err) {
      setError(errorMessage(err, 'Could not save the draft. Try again.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={current ? 'Draft a new version of the goal' : 'Write the goal'}
      subtitle="What everyone is working toward. It stays a draft until a maintainer confirms it."
      onClose={onClose}
      busy={busy}
    >
      <div className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <Label title="Goal" />
          <Textarea rows={3} value={text} onChange={(event) => setText(event.target.value)} maxLength={MAX_GOAL + 50} />
          <Counter value={text} max={MAX_GOAL} />
        </label>
        {error && <FormError>{error}</FormError>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy}>
            {busy ? 'Saving...' : 'Save draft'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

const GOAL_STATUS_LABELS: Record<Goal['status'], string> = {
  draft: 'Draft',
  active: 'Active',
  superseded: 'Replaced',
  withdrawn: 'Withdrawn',
};

export function GoalHistoryDialog({ goals, viewerId, onClose }: { goals: Goal[]; viewerId: string | null; onClose: () => void }) {
  const ordered = [...goals].sort((a, b) => b.number - a.number);
  return (
    <Dialog title="Goal history" onClose={onClose}>
      <ol className="flex max-h-[60vh] flex-col divide-y divide-line overflow-y-auto">
        {ordered.map((goal) => (
          <li key={goal.id} className="py-3 first:pt-0">
            <div className="flex items-center gap-2 text-meta text-fg-3">
              <span className="font-mono">#{goal.number}</span>
              <span className={cx('font-medium', goal.status === 'active' ? 'text-accent-ink' : 'text-fg-2')}>
                {GOAL_STATUS_LABELS[goal.status]}
              </span>
              <span>
                {authorLabel(goal, viewerId)}, {clockTime(goal.createdAt)}
              </span>
            </div>
            <p className="mt-1 text-ui">{goal.text}</p>
          </li>
        ))}
      </ol>
    </Dialog>
  );
}

/** The owner ends their own work on the web, optionally saying what came of it. */
export function EndWorkDialog({ work, onClose, onDone }: { work: Work; onClose: () => void; onDone: () => void }) {
  const [result, setResult] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await endWork(work, result.trim() || null);
      onDone();
    } catch (err) {
      setError(errorMessage(err, 'Could not end the work. Try again.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="End this work"
      subtitle={`For when the work on ${work.branch} is finished. New activity on the branch starts a new work.`}
      onClose={onClose}
      busy={busy}
    >
      <div className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <Label title="What came of it" note="Optional" />
          <Textarea rows={2} value={result} onChange={(event) => setResult(event.target.value)} maxLength={MAX_RESULT + 50} />
        </label>
        {error && <FormError>{error}</FormError>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void submit()} disabled={busy}>
            {busy ? 'Ending...' : 'End work'}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
