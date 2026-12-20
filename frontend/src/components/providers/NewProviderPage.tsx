'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useShellData } from '@/components/shell/ShellData';
import { Button } from '@/components/ui/Button';
import { RadioCards } from '@/components/ui/Controls';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { CrumbHeader, ErrorNote, errorText } from '@/components/ui/Settings';
import { usePageTitle } from '@/lib/page-title';
import { baseUrlError, createProvider, modelsError, parseModels, VENDOR_LABELS, VENDORS, type Vendor } from '@/lib/providers';
import { runtimesFor } from './ProviderParts';

/** Matches the server's shortest accepted key. */
const MIN_KEY_LENGTH = 8;

export function NewProviderPage() {
  const router = useRouter();
  const { refresh } = useShellData();
  const [vendor, setVendor] = useState<Vendor>('anthropic');
  const [name, setName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [modelText, setModelText] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  usePageTitle('Add provider');

  const models = parseModels(modelText);
  const urlProblem = baseUrlError(baseUrl);
  const modelProblem = modelsError(models);
  const nameProblem = name.trim() ? '' : 'Give the provider a name';
  const keyProblem = apiKey.trim().length < MIN_KEY_LENGTH ? `A key has at least ${MIN_KEY_LENGTH} characters` : '';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (nameProblem || keyProblem || urlProblem || modelProblem || busy) return;
    setBusy(true);
    setError('');
    try {
      await createProvider({ name: name.trim(), vendor, apiKey: apiKey.trim(), baseUrl: baseUrl.trim() || null, models });
      await refresh();
      router.push('/settings/providers');
    } catch (err) {
      setError(errorText(err, 'Could not add the provider.'));
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <CrumbHeader trail={[{ href: '/settings/providers', label: 'Providers' }]} title="Add provider" />

      <form
        onSubmit={(e) => void submit(e)}
        noValidate
        className="mx-auto flex max-w-[640px] flex-col gap-5 px-4 pb-16 pt-4 md:px-6"
      >
        <p className="text-small text-fg-2">
          Agents call their models with this key. It is stored encrypted and never shown again.
        </p>

        <RadioCards
          name="vendor"
          legend="Vendor"
          options={VENDORS.map((option) => ({
            value: option,
            label: VENDOR_LABELS[option],
            note: `${runtimesFor(option)} can use it.`,
          }))}
          value={vendor}
          onChange={setVendor}
        />

        <Field label="Name" hint="Shown when you pick a provider for an agent." error={tried ? nameProblem : ''}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={`e.g. Team ${VENDOR_LABELS[vendor]} key`}
            maxLength={64}
            autoComplete="off"
            required
          />
        </Field>

        <Field label="API key" error={tried ? keyProblem : ''}>
          <Input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
            required
          />
        </Field>

        <Field
          label="Base URL"
          hint="Leave empty to call the vendor's own API. Set it for a proxy or a compatible endpoint."
          error={tried ? urlProblem : ''}
        >
          <Input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://"
            className="font-mono"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>

        <Field
          label="Models"
          hint="Agents that use this provider pick one of these. One per line, or separated by commas."
          error={tried ? modelProblem : ''}
        >
          <Textarea
            value={modelText}
            onChange={(e) => setModelText(e.target.value)}
            rows={3}
            className="font-mono"
            spellCheck={false}
          />
        </Field>

        {error && <ErrorNote>{error}</ErrorNote>}

        <div className="flex items-center gap-2">
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? 'Adding...' : 'Add provider'}
          </Button>
          <Link href="/settings/providers" className="px-2 text-small text-fg-2 hover:text-fg">
            Cancel
          </Link>
        </div>
      </form>
    </div>
  );
}
