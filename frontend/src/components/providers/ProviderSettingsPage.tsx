'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { useShellData } from '@/components/shell/ShellData';
import { AgentAvatar } from '@/components/ui/Avatar';
import { Button } from '@/components/ui/Button';
import { Tag } from '@/components/ui/Chip';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { CrumbHeader, ErrorNote, errorText, SavedNote, SettingsSection } from '@/components/ui/Settings';
import { RUNTIME_LABELS } from '@/lib/agents';
import { usePageTitle } from '@/lib/page-title';
import {
  baseUrlError,
  deleteProvider,
  fetchProviders,
  modelsError,
  parseModels,
  updateProvider,
  VENDOR_LABELS,
  type ProviderInput,
  type ProviderView,
} from '@/lib/providers';
import { agentsUsing, ProviderTile, runtimesFor } from './ProviderParts';

type Part = 'general' | 'key' | 'remove';

const MIN_KEY_LENGTH = 8;

export function ProviderSettingsPage({ providerId }: { providerId: string }) {
  const router = useRouter();
  const { agents, refresh } = useShellData();
  const [provider, setProvider] = useState<ProviderView | null>(null);
  const [missing, setMissing] = useState(false);
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [modelText, setModelText] = useState('');
  const [newKey, setNewKey] = useState('');
  const [busy, setBusy] = useState<Part | null>(null);
  const [saved, setSaved] = useState<Part | null>(null);
  const [error, setError] = useState<{ part: Part | 'load'; text: string } | null>(null);

  const show = (p: ProviderView) => {
    setProvider(p);
    setName(p.name);
    setBaseUrl(p.baseUrl ?? '');
    setModelText(p.models.join('\n'));
  };

  // The API has no single-provider read; the list is short.
  useEffect(() => {
    fetchProviders().then(
      (all) => {
        const found = all.find((p) => p.id === providerId);
        if (found) show(found);
        else setMissing(true);
      },
      (err: unknown) => setError({ part: 'load', text: errorText(err) })
    );
  }, [providerId]);

  usePageTitle(missing ? 'Provider not found' : provider?.name);

  if (missing) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 pb-24 text-center">
        <p className="text-[16px] font-semibold">This provider does not exist</p>
        <Link href="/settings/providers" className="mt-2 text-small text-accent-ink hover:underline">
          Back to providers
        </Link>
      </div>
    );
  }
  if (!provider) return <p className="px-6 py-5 text-small text-fg-3">{error?.text || 'Loading...'}</p>;

  const users = agentsUsing(agents, provider.id);
  const models = parseModels(modelText);
  const urlProblem = baseUrlError(baseUrl);
  const modelProblem = modelsError(models);
  const generalChanged =
    name.trim() !== provider.name ||
    (baseUrl.trim() || null) !== provider.baseUrl ||
    models.join('\n') !== provider.models.join('\n');
  const keyProblem =
    newKey.trim() && newKey.trim().length < MIN_KEY_LENGTH ? `A key has at least ${MIN_KEY_LENGTH} characters` : '';

  const save = async (part: Part, input: Partial<ProviderInput>): Promise<boolean> => {
    setBusy(part);
    setError(null);
    setSaved(null);
    try {
      show(await updateProvider(provider.id, input));
      setSaved(part);
      void refresh();
      return true;
    } catch (err) {
      setError({ part, text: errorText(err) });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const saveGeneral = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || urlProblem || modelProblem || !generalChanged) return;
    void save('general', { name: name.trim(), baseUrl: baseUrl.trim() || null, models });
  };

  const replaceKey = async (event: FormEvent) => {
    event.preventDefault();
    if (!newKey.trim() || keyProblem) return;
    if (await save('key', { apiKey: newKey.trim() })) setNewKey('');
  };

  const remove = async () => {
    const note =
      users.length === 0
        ? ''
        : ` ${users.length === 1 ? 'One agent uses' : `${users.length} agents use`} it and will have no provider until you pick another.`;
    if (!window.confirm(`Delete ${provider.name}?${note}`)) return;
    setBusy('remove');
    setError(null);
    try {
      await deleteProvider(provider.id);
      await refresh();
      router.push('/settings/providers');
    } catch (err) {
      setError({ part: 'remove', text: errorText(err) });
      setBusy(null);
    }
  };

  /** A change to a part clears the error its last save left. */
  const editing = (part: Part, set: (value: string) => void) => (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    set(event.target.value);
    if (error?.part === part) setError(null);
  };

  const errorFor = (part: Part) => (error?.part === part ? <ErrorNote>{error.text}</ErrorNote> : null);

  return (
    <div className="h-full overflow-y-auto">
      <CrumbHeader trail={[{ href: '/settings/providers', label: 'Providers' }]} title={provider.name} />

      <div className="mx-auto max-w-[640px] px-4 pb-16 pt-4 md:px-6">
        <div className="flex items-start gap-4 pb-6">
          <ProviderTile size={48} />
          <div className="min-w-0 flex-1">
            <p className="flex min-w-0 items-center gap-2">
              <span className="truncate text-[18px] font-semibold">{provider.name}</span>
              <Tag className="shrink-0">{VENDOR_LABELS[provider.vendor]}</Tag>
            </p>
            <p className="mt-0.5 text-small text-fg-2">For {runtimesFor(provider.vendor)}</p>
          </div>
        </div>

        <SettingsSection title="General">
          <form onSubmit={saveGeneral} className="flex flex-col gap-4">
            <Field label="Name" error={name.trim() ? '' : 'Give the provider a name'}>
              <Input value={name} onChange={editing('general', setName)} maxLength={64} required autoComplete="off" />
            </Field>
            <Field label="Base URL" hint="Leave empty to call the vendor's own API." error={urlProblem}>
              <Input
                value={baseUrl}
                onChange={editing('general', setBaseUrl)}
                placeholder="https://"
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Field
              label="Models"
              hint="Agents that use this provider pick one of these. One per line, or separated by commas."
              error={modelProblem}
            >
              <Textarea
                value={modelText}
                onChange={editing('general', setModelText)}
                rows={Math.min(Math.max(models.length, 2), 8)}
                className="font-mono"
                spellCheck={false}
              />
            </Field>
            {errorFor('general')}
            <div className="flex items-center gap-3">
              <Button
                type="submit"
                variant="primary"
                disabled={!generalChanged || !name.trim() || !!urlProblem || !!modelProblem || busy === 'general'}
              >
                {busy === 'general' ? 'Saving...' : 'Save'}
              </Button>
              <SavedNote show={saved === 'general' && !generalChanged} />
            </div>
          </form>
        </SettingsSection>

        <SettingsSection
          title="API key"
          hint={
            <>
              Loxo never shows the full key. The current one starts with{' '}
              <span className="font-mono text-fg">{provider.apiKeyPrefix}</span>
            </>
          }
        >
          <form onSubmit={(e) => void replaceKey(e)} className="flex flex-col gap-4">
            <Field label="New key" error={keyProblem}>
              <Input
                type="password"
                value={newKey}
                onChange={editing('key', setNewKey)}
                className="font-mono"
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            {errorFor('key')}
            <div className="flex items-center gap-3">
              <Button type="submit" variant="primary" disabled={!newKey.trim() || !!keyProblem || busy === 'key'}>
                {busy === 'key' ? 'Replacing...' : 'Replace key'}
              </Button>
              <SavedNote show={saved === 'key' && !newKey} />
            </div>
          </form>
        </SettingsSection>

        <SettingsSection title="Used by" hint="Pick a provider in an agent's settings.">
          {users.length === 0 ? (
            <p className="text-small text-fg-3">No agent uses this provider yet.</p>
          ) : (
            <ul className="-mx-2">
              {users.map((agent) => (
                <li key={agent.id}>
                  <Link
                    href={`/agents/${agent.id}/settings`}
                    className="flex h-10 items-center gap-2.5 rounded-[10px] px-2 hover:bg-side"
                  >
                    <AgentAvatar agentId={agent.id} name={agent.name} size={24} />
                    <span className="min-w-0 truncate text-ui font-medium">{agent.name}</span>
                    <span className="shrink-0 text-small text-fg-3">{RUNTIME_LABELS[agent.runtime]}</span>
                    {agent.model && <span className="ml-auto min-w-0 truncate font-mono text-meta text-fg-3">{agent.model}</span>}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </SettingsSection>

        <SettingsSection
          title="Delete provider"
          hint="Loxo deletes the stored key. Agents that use this provider are left without one until you pick another."
        >
          {errorFor('remove')}
          <div>
            <Button variant="danger" onClick={() => void remove()} disabled={busy === 'remove'}>
              {busy === 'remove' ? 'Deleting...' : 'Delete provider'}
            </Button>
          </div>
        </SettingsSection>
      </div>
    </div>
  );
}
