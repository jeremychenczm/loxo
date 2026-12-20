'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useShellData } from '@/components/shell/ShellData';
import { Button } from '@/components/ui/Button';
import { RadioCards } from '@/components/ui/Controls';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { CrumbHeader, ErrorNote, errorText } from '@/components/ui/Settings';
import { createAgent, RUNTIME_LABELS, RUNTIMES, type Runtime } from '@/lib/agents';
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
      setError(errorText(err, 'Could not create the agent.'));
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <CrumbHeader trail={[{ href: '/agents', label: 'People and agents' }]} title="New agent" />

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

        <RadioCards
          name="runtime"
          legend="Runs on"
          options={RUNTIMES.map((option) => ({ value: option, label: RUNTIME_LABELS[option], note: RUNTIME_NOTES[option] }))}
          value={runtime}
          onChange={setRuntime}
        />

        {error && <ErrorNote>{error}</ErrorNote>}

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
