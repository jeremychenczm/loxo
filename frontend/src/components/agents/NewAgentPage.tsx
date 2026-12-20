'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ChevronRight } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { Button } from '@/components/ui/Button';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { createAgent, RUNTIME_LABELS, RUNTIMES, type Runtime } from '@/lib/agents';
import { cx } from '@/lib/cx';
import { usePageTitle } from '@/lib/page-title';

const RUNTIME_NOTES: Record<Runtime, string> = {
  'claude-code': 'Runs Claude Code on the Loxo server. Changes code and runs commands in its own worktree.',
  codex: 'Runs Codex on the Loxo server. Changes code and runs commands in its own worktree.',
  api: 'Calls a model API directly. Reads code and reviews; it cannot change files.',
};

export function NewAgentPage() {
  const router = useRouter();
  const { refresh } = useShellData();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [runtime, setRuntime] = useState<Runtime>('claude-code');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  usePageTitle('New agent');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const agent = await createAgent({ name: name.trim(), description: description.trim(), runtime });
      void refresh();
      router.push(`/agents/${agent.id}/settings`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the agent.');
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <header className="flex h-14 items-center gap-1.5 px-4 text-ui md:pl-6 md:pr-5">
        <Link href="/agents" className="truncate text-fg-2 hover:text-fg">
          People and agents
        </Link>
        <ChevronRight size={14} className="shrink-0 text-fg-3" />
        <h1 className="shrink-0 font-semibold">New agent</h1>
      </header>

      <form onSubmit={(e) => void submit(e)} className="mx-auto flex max-w-[640px] flex-col gap-5 px-4 pb-16 pt-4 md:px-6">
        <p className="text-small text-fg-2">Pick where it runs. You choose its provider and model on the next screen.</p>

        <Field label="Name">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Backend reviewer"
            maxLength={80}
            required
            autoFocus
          />
        </Field>

        <Field label="Description" hint="What this agent is good at. Other agents and people see it.">
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} maxLength={2000} />
        </Field>

        <fieldset>
          <legend className="mb-2 text-small font-medium">Runs on</legend>
          <div className="flex flex-col gap-2">
            {RUNTIMES.map((option) => (
              <label
                key={option}
                className={cx(
                  'flex cursor-pointer gap-3 rounded-[10px] border px-3.5 py-3 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent',
                  runtime === option ? 'border-accent bg-accent-wash' : 'border-line-strong hover:bg-side'
                )}
              >
                <input
                  type="radio"
                  name="runtime"
                  value={option}
                  checked={runtime === option}
                  onChange={() => setRuntime(option)}
                  className="sr-only"
                />
                <span
                  aria-hidden
                  className={cx(
                    'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                    runtime === option ? 'border-accent' : 'border-fg-3'
                  )}
                >
                  {runtime === option && <span className="h-2 w-2 rounded-full bg-accent" />}
                </span>
                <span className="min-w-0">
                  <span className="block text-ui font-medium">{RUNTIME_LABELS[option]}</span>
                  <span className="mt-0.5 block text-small text-fg-2">{RUNTIME_NOTES[option]}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {error && (
          <div role="alert" className="rounded-[10px] bg-danger-soft px-3 py-2 text-small text-danger">
            {error}
          </div>
        )}

        <div className="flex items-center gap-2">
          <Button type="submit" variant="primary" disabled={!name.trim() || busy}>
            {busy ? 'Creating...' : 'Create agent'}
          </Button>
          <Link href="/agents" className="px-2 text-small text-fg-2 hover:text-fg">
            Cancel
          </Link>
        </div>
      </form>
    </div>
  );
}
