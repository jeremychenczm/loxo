import { apiFetch } from './api';
import { cliVersion, type CheckItem } from './check-items';

export const VENDORS = ['anthropic', 'openai'] as const;
export type Vendor = (typeof VENDORS)[number];

export const VENDOR_LABELS: Record<Vendor, string> = { anthropic: 'Anthropic', openai: 'OpenAI' };

/** Most models one provider may list, matching the server. */
export const MAX_MODELS = 32;

export interface ProviderView {
  id: string;
  name: string;
  vendor: Vendor;
  apiKeyPrefix: string;
  baseUrl: string | null;
  models: string[];
}

export interface PlatformHealth {
  platform: string;
  label: string;
  vendor: string;
  cli: { available: boolean; version: string; error?: string };
  credentials: { providerCount: number; envConfigured: boolean };
  ready: boolean;
  installHint: string;
  /** `transport` is null while Loxo cannot start sessions for this tool; `note` says why. */
  session: { transport: string | null; note: string | null };
}

export interface ProviderInput {
  name: string;
  vendor: Vendor;
  apiKey?: string;
  baseUrl?: string | null;
  models?: string[];
}

export const fetchProviders = () => apiFetch<{ providers: ProviderView[] }>('/api/providers').then((r) => r.providers);

export const fetchRuntimeHealth = () =>
  apiFetch<{ health: { checkedAt: string; platforms: PlatformHealth[] } }>('/api/providers/runtime-health').then((r) => r.health);

export const createProvider = (input: ProviderInput & { apiKey: string }) =>
  apiFetch<{ provider: ProviderView }>('/api/providers', {
    method: 'POST',
    body: JSON.stringify(input),
  }).then((r) => r.provider);

export const updateProvider = (id: string, input: Partial<ProviderInput>) =>
  apiFetch<{ provider: ProviderView }>(`/api/providers/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  }).then((r) => r.provider);

export const deleteProvider = (id: string) => apiFetch<{ ok: boolean }>(`/api/providers/${id}`, { method: 'DELETE' });

/** Model names typed one per line or separated by commas or spaces, in order, without repeats. */
export function parseModels(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

export function modelsError(models: string[]): string {
  return models.length > MAX_MODELS ? `List at most ${MAX_MODELS} models` : '';
}

/** Empty means the vendor's own endpoint. */
export function baseUrlError(text: string): string {
  const value = text.trim();
  if (!value) return '';
  try {
    const { protocol } = new URL(value);
    if (protocol === 'https:' || protocol === 'http:') return '';
  } catch {
    // Falls through to the message below.
  }
  return 'Enter a full address, such as https://api.example.com/v1';
}

/** Whether Loxo can run a coding tool on its server: the tool itself, its session adapter, then a key. */
export function runtimeChecks(platform: PlatformHealth): CheckItem[] {
  const { label, cli, credentials, session } = platform;
  const vendor = VENDOR_LABELS[platform.vendor as Vendor] ?? platform.vendor;
  const items: CheckItem[] = [];
  if (cli.available) {
    items.push({ tone: 'ok', text: `${[label, cliVersion(cli.version)].filter(Boolean).join(' ')} is installed` });
    if (session.transport === null) {
      items.push({ tone: 'bad', text: session.note ?? `Loxo cannot start ${label} sessions yet` });
    }
  } else if (!cli.error || cli.error.endsWith('is not on PATH')) {
    items.push({ tone: 'bad', text: `${label} is not installed. ${platform.installHint}` });
  } else {
    items.push({ tone: 'bad', text: `${label} did not start: ${cli.error}` });
  }
  const count = credentials.providerCount;
  items.push(
    count > 0
      ? { tone: 'ok', text: `${count} ${vendor} ${count === 1 ? 'provider' : 'providers'} to choose from` }
      : credentials.envConfigured
        ? { tone: 'neutral', text: `No ${vendor} provider yet; agents use the server's own ${vendor} key` }
        : { tone: 'bad', text: `No ${vendor} provider, and the server has no ${vendor} key of its own` }
  );
  return items;
}
