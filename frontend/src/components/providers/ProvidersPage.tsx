'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, Plus, RefreshCw } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { Button, LinkButton } from '@/components/ui/Button';
import { CheckList } from '@/components/ui/CheckList';
import { Tag } from '@/components/ui/Chip';
import { ErrorNote, errorText } from '@/components/ui/Settings';
import { cx } from '@/lib/cx';
import { usePageTitle } from '@/lib/page-title';
import { fetchRuntimeHealth, runtimeChecks, VENDOR_LABELS, type PlatformHealth } from '@/lib/providers';
import { agentsUsing, modelSummary, ProviderTile } from './ProviderParts';

export function ProvidersPage() {
  const { providers, agents, tasksLoaded } = useShellData();
  const [health, setHealth] = useState<PlatformHealth[] | null>(null);
  const [healthError, setHealthError] = useState('');
  const [checking, setChecking] = useState(false);
  usePageTitle('Providers');

  const check = useCallback(async () => {
    setChecking(true);
    setHealthError('');
    try {
      setHealth((await fetchRuntimeHealth()).platforms);
    } catch (err) {
      setHealthError(errorText(err, 'Could not check the server.'));
    } finally {
      setChecking(false);
    }
  }, []);

  // Provider counts feed the credential line, so look again when one is added or removed.
  useEffect(() => {
    void check();
  }, [check, providers.length]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-2 px-4 md:pl-6 md:pr-5">
        <h1 className="truncate text-[15px] font-semibold">Providers</h1>
        {tasksLoaded && providers.length > 0 && (
          <span className="hidden whitespace-nowrap text-ui text-fg-3 sm:inline">{providers.length}</span>
        )}
        <LinkButton href="/settings/providers/new" variant="primary" icon={<Plus size={15} />} className="ml-auto">
          Add provider
        </LinkButton>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-10 md:px-5">
        <div className="max-w-[760px]">
          <p className="px-3 pb-3 text-small text-fg-2">
            API keys your agents call models with. Keys are stored encrypted; Loxo shows only their first characters.
          </p>
          <ul>
            {providers.map((provider) => {
              const used = agentsUsing(agents, provider.id).length;
              return (
                <li key={provider.id}>
                  <Link
                    href={`/settings/providers/${provider.id}`}
                    className="flex min-h-[58px] items-center gap-3 rounded-[10px] px-3 py-2.5 transition-colors hover:bg-side"
                  >
                    <ProviderTile />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-4">
                      <span className="min-w-0 sm:w-[46%] sm:shrink-0">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-[14px] font-semibold">{provider.name}</span>
                          <Tag className="shrink-0">{VENDOR_LABELS[provider.vendor]}</Tag>
                        </span>
                        <span className="block truncate font-mono text-meta text-fg-3">{provider.apiKeyPrefix}</span>
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="truncate text-small text-fg-2" title={provider.models.join(', ')}>
                          {modelSummary(provider.models)}
                        </span>
                        <span className="text-meta text-fg-3">
                          {used === 0 ? 'No agent uses it' : `Used by ${used} ${used === 1 ? 'agent' : 'agents'}`}
                        </span>
                      </span>
                    </span>
                    <ChevronRight size={15} className="shrink-0 text-fg-3" />
                  </Link>
                </li>
              );
            })}
          </ul>
          {tasksLoaded && providers.length === 0 && (
            <div className="rounded-[10px] bg-side px-4 py-5">
              <p className="text-[14px] font-medium">No providers yet</p>
              <p className="mt-1 text-small text-fg-2">
                Hosted API agents need one. Claude Code and Codex agents can also use the sign-in already set up on the server.
              </p>
              <LinkButton href="/settings/providers/new" variant="primary" icon={<Plus size={15} />} className="mt-3">
                Add provider
              </LinkButton>
            </div>
          )}

          <section aria-label="Coding tools on this server" className="mt-8 border-t border-line px-3 pt-6">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <h2 className="text-[15px] font-semibold">Coding tools on this server</h2>
                <p className="mt-1 text-small text-fg-2">
                  Claude Code and Codex agents run these on the Loxo server. Hosted API agents need only a provider.
                </p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={14} className={cx(checking && 'animate-spin')} />}
                onClick={() => void check()}
                disabled={checking}
              >
                Check again
              </Button>
            </div>
            {healthError && (
              <div className="mt-4">
                <ErrorNote>{healthError}</ErrorNote>
              </div>
            )}
            {!health && !healthError && <p className="mt-4 text-small text-fg-3">Checking...</p>}
            {health && (
              <ul className="mt-4 flex flex-col gap-3">
                {health.map((platform) => (
                  <li key={platform.platform} className="rounded-[10px] border border-line px-4 py-3">
                    <div className="mb-1 flex items-center gap-3">
                      <span className="text-ui font-semibold">{platform.label}</span>
                      <span className="flex items-center gap-1.5 text-small text-fg-2">
                        <span className={cx('h-1.5 w-1.5 rounded-full', platform.ready ? 'bg-accent' : 'bg-danger')} />
                        {platform.ready ? 'Ready' : 'Not ready'}
                      </span>
                    </div>
                    <CheckList label={`${platform.label} checks`} items={runtimeChecks(platform)} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
