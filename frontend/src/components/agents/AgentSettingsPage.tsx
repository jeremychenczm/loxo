'use client';

import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Check, ChevronRight, ImageUp } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { AgentAvatar } from '@/components/ui/Avatar';
import { Button } from '@/components/ui/Button';
import { Field, Input, Select, Textarea } from '@/components/ui/Field';
import {
  avatarUrl,
  fetchAgent,
  fetchDiagnostics,
  RUNTIME_LABELS,
  updateAgent,
  updateAgentConfig,
  uploadAvatar,
  VENDORS_FOR_RUNTIME,
  type Agent,
  type Diagnostics,
} from '@/lib/agents';
import { placeOf } from '@/lib/agent-activity';
import { readinessOf } from '@/lib/agent-checks';
import { ApiError } from '@/lib/api';
import { usePageTitle } from '@/lib/page-title';
import { fetchProviders, type ProviderView } from '@/lib/providers';
import { CheckList } from './CheckList';

function Section({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="border-t border-line py-6">
      <h2 className="text-[15px] font-semibold">{title}</h2>
      {hint && <p className="mt-1 text-small text-fg-2">{hint}</p>}
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </section>
  );
}

function Saved({ show }: { show: boolean }) {
  return show ? (
    <span role="status" className="flex items-center gap-1 text-small text-fg-2">
      <Check size={14} className="text-accent" /> Saved
    </span>
  ) : null;
}

export function AgentSettingsPage({ agentId }: { agentId: string }) {
  const { refresh } = useShellData();
  const [agent, setAgent] = useState<Agent | null>(null);
  const [missing, setMissing] = useState(false);
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState<'profile' | 'model' | 'avatar' | 'check' | null>(null);
  const [saved, setSaved] = useState<'profile' | 'model' | null>(null);
  const [error, setError] = useState('');
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetchAgent(agentId).then(
      (a) => {
        setAgent(a);
        setName(a.name);
        setDescription(a.description);
      },
      (err: unknown) => (err instanceof ApiError && err.status === 404 ? setMissing(true) : setError(messageOf(err)))
    );
    fetchProviders().then(setProviders, () => setProviders([]));
  }, [agentId]);

  const eligible = useMemo(
    () => (agent ? providers.filter((p) => VENDORS_FOR_RUNTIME[agent.runtime].includes(p.vendor)) : []),
    [agent, providers]
  );
  const provider = providers.find((p) => p.id === agent?.providerId) ?? null;
  usePageTitle(missing ? 'Agent not found' : agent && `${agent.name} settings`);

  if (missing) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 pb-24 text-center">
        <p className="text-[16px] font-semibold">This agent does not exist</p>
        <Link href="/agents" className="mt-2 text-small text-accent-ink hover:underline">
          Back to people and agents
        </Link>
      </div>
    );
  }
  if (!agent) return <p className="px-6 py-5 text-small text-fg-3">{error || 'Loading...'}</p>;

  const profileChanged = name.trim() !== agent.name || description !== agent.description;

  const run = async <T,>(what: NonNullable<typeof busy>, task: () => Promise<T>): Promise<T | undefined> => {
    setBusy(what);
    setError('');
    setSaved(null);
    try {
      return await task();
    } catch (err) {
      setError(messageOf(err));
      return undefined;
    } finally {
      setBusy(null);
    }
  };

  const saveProfile = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !profileChanged) return;
    const updated = await run('profile', () => updateAgent(agent.id, { name: name.trim(), description }));
    if (updated) {
      setAgent(updated);
      setName(updated.name);
      setSaved('profile');
      void refresh();
    }
  };

  const changeConfig = async (input: { providerId?: string | null; model?: string | null }) => {
    const updated = await run('model', () => updateAgentConfig(agent.id, input));
    if (updated) {
      setAgent(updated);
      setDiagnostics(null);
      setSaved('model');
    }
  };

  const changeAvatar = async (file: File | undefined) => {
    if (!file) return;
    const done = await run('avatar', () => uploadAvatar(agent.id, file));
    if (done) {
      // The upload bumps updatedAt, which versions the picture URL here and in the shell.
      setAgent(await fetchAgent(agent.id));
      void refresh();
    }
  };

  const check = async () => {
    const result = await run('check', () => fetchDiagnostics(agent.id));
    if (result) setDiagnostics(result);
  };

  return (
    <div className="h-full overflow-y-auto">
      <header className="flex h-14 items-center gap-1.5 px-4 text-ui md:pl-6 md:pr-5">
        <Link href="/agents" className="truncate text-fg-2 hover:text-fg">
          People and agents
        </Link>
        <ChevronRight size={14} className="shrink-0 text-fg-3" />
        <Link href={`/agents/${agent.id}`} className="truncate text-fg-2 hover:text-fg">
          {agent.name}
        </Link>
        <ChevronRight size={14} className="shrink-0 text-fg-3" />
        <h1 className="shrink-0 font-semibold">Settings</h1>
      </header>

      <div className="mx-auto max-w-[640px] px-4 pb-16 pt-4 md:px-6">
        <div className="flex items-center gap-4 pb-6">
          <AgentAvatar agentId={agent.id} name={agent.name} src={avatarUrl(agent)} size={56} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[18px] font-semibold">{agent.name}</p>
            <p className="text-small text-fg-3">{placeOf(agent.runtime)}</p>
          </div>
          <input
            ref={picker}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              void changeAvatar(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <Button icon={<ImageUp size={15} />} onClick={() => picker.current?.click()} disabled={busy === 'avatar'}>
            {busy === 'avatar' ? 'Uploading...' : 'Change picture'}
          </Button>
        </div>

        {error && (
          <div role="alert" className="mb-4 rounded-[10px] bg-danger-soft px-3 py-2 text-small text-danger">
            {error}
          </div>
        )}

        <Section title="Profile">
          <form onSubmit={(e) => void saveProfile(e)} className="flex flex-col gap-4">
            <Field label="Name">
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
            </Field>
            <Field label="Description" hint="What this agent is good at. Other agents and people see it.">
              <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} maxLength={2000} />
            </Field>
            <div className="flex items-center gap-3">
              <Button type="submit" variant="primary" disabled={!profileChanged || !name.trim() || busy === 'profile'}>
                {busy === 'profile' ? 'Saving...' : 'Save'}
              </Button>
              <Saved show={saved === 'profile' && !profileChanged} />
            </div>
          </form>
        </Section>

        <Section
          title="Model"
          hint={
            agent.runtime === 'api'
              ? 'A hosted agent calls the provider below with its key.'
              : `${RUNTIME_LABELS[agent.runtime]} can sign in on the server by itself, or use a provider key you add here.`
          }
        >
          <Field
            label="Provider"
            hint={
              eligible.length === 0 ? (
                <>
                  No provider works with {RUNTIME_LABELS[agent.runtime]} yet.{' '}
                  <Link href="/settings/providers" className="text-accent-ink hover:underline">
                    Add one
                  </Link>
                </>
              ) : undefined
            }
          >
            <Select
              value={agent.providerId ?? ''}
              onChange={(e) => void changeConfig({ providerId: e.target.value || null, model: null })}
              disabled={busy === 'model'}
            >
              <option value="">{agent.runtime === 'api' ? 'None' : "None, use the server's sign-in"}</option>
              {eligible.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.vendor})
                </option>
              ))}
            </Select>
          </Field>
          {provider && provider.models.length > 0 && (
            <Field label="Model">
              <Select
                value={agent.model ?? ''}
                onChange={(e) => void changeConfig({ model: e.target.value || null })}
                disabled={busy === 'model'}
              >
                <option value="">Provider default</option>
                {provider.models.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Saved show={saved === 'model'} />
        </Section>

        <Section title="Ready to work" hint="Checks that the tool is installed and the provider key fits this agent.">
          <div>
            <Button onClick={() => void check()} disabled={busy === 'check'}>
              {busy === 'check' ? 'Checking...' : 'Run check'}
            </Button>
          </div>
          {diagnostics && <CheckList label="Check results" items={readinessOf(agent.runtime, diagnostics, provider?.name)} />}
        </Section>
      </div>
    </div>
  );
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}
