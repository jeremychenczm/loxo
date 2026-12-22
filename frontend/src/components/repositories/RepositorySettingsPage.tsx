'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { useShellData } from '@/components/shell/ShellData';
import { Button } from '@/components/ui/Button';
import { Tag } from '@/components/ui/Chip';
import { Field, Input, Textarea } from '@/components/ui/Field';
import { CrumbHeader, ErrorNote, errorText, SavedNote, SettingsSection } from '@/components/ui/Settings';
import { ApiError } from '@/lib/api';
import { errorMessage } from '@/lib/error-copy';
import { atLeast, canLeave, canManageMembers, ROLE_LABELS } from '@/lib/members';
import { boardHref } from '@/lib/nav';
import { usePageTitle } from '@/lib/page-title';
import {
  deleteRepository,
  fetchRepository,
  inspectRepository,
  updateRepository,
  type Repository,
  type RepositoryInspection,
  type RepositorySettings,
} from '@/lib/repositories';
import { useAuthStore } from '@/store/auth';
import { ChecksEditor } from './ChecksEditor';
import { InvitesSection } from './InvitesSection';
import { LeaveSection, MembersSection } from './MembersSection';
import { RepositoryHealthLine, RepositoryOrigin, RepositoryTile } from './RepositoryParts';

type Part = 'general' | 'setup' | 'checks' | 'remove';

export function RepositorySettingsPage({ repositoryId }: { repositoryId: string }) {
  const router = useRouter();
  const { tasks, refresh } = useShellData();
  const viewerId = useAuthStore((s) => s.user?.id);
  const [repository, setRepository] = useState<Repository | null>(null);
  const [missing, setMissing] = useState(false);
  const [inspection, setInspection] = useState<RepositoryInspection>();
  const [name, setName] = useState('');
  const [branch, setBranch] = useState('');
  const [setup, setSetup] = useState('');
  const [busy, setBusy] = useState<Part | null>(null);
  const [saved, setSaved] = useState<Part | null>(null);
  const [error, setError] = useState<{ part: Part | 'load'; text: string } | null>(null);

  const show = (r: Repository) => {
    setRepository(r);
    setName(r.name);
    setBranch(r.defaultBranch);
    setSetup(r.setupCommand ?? '');
  };

  useEffect(() => {
    fetchRepository(repositoryId).then(show, (err: unknown) =>
      err instanceof ApiError && err.status === 404 ? setMissing(true) : setError({ part: 'load', text: errorText(err) })
    );
    inspectRepository(repositoryId).then(setInspection, () =>
      setInspection({ valid: false, error: 'Could not check this repository' })
    );
  }, [repositoryId]);

  usePageTitle(missing ? 'Repository not found' : repository?.name);

  if (missing) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 pb-24 text-center">
        <p className="text-[16px] font-semibold">This repository does not exist</p>
        <Link href="/repositories" className="mt-2 text-small text-accent-ink hover:underline">
          Back to repositories
        </Link>
      </div>
    );
  }
  if (!repository) return <p className="px-6 py-5 text-small text-fg-3">{error?.text || 'Loading...'}</p>;

  const taskCount = tasks.filter((t) => t.repositoryId === repository.id).length;
  const role = repository.role;
  const isAdmin = atLeast(role, 'admin');
  const canChangeBranch = atLeast(role, 'maintain');
  const nameChanged = name.trim() !== repository.name;
  const branchChanged = branch.trim() !== repository.defaultBranch;
  const generalChanged = nameChanged || branchChanged;
  const setupChanged = setup.trim() !== (repository.setupCommand ?? '');

  const save = async (part: Part, input: RepositorySettings): Promise<boolean> => {
    setBusy(part);
    setError(null);
    setSaved(null);
    try {
      const updated = await updateRepository(repository.id, input);
      show(updated);
      setSaved(part);
      if (part === 'general') void refresh();
      return true;
    } catch (err) {
      setError({ part, text: errorMessage(err) });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const saveGeneral = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !branch.trim() || !generalChanged) return;
    // Each field has its own role requirement, so only what changed is sent.
    void save('general', {
      ...(nameChanged ? { name: name.trim() } : {}),
      ...(branchChanged ? { defaultBranch: branch.trim() } : {}),
    });
  };

  const saveSetup = (event: FormEvent) => {
    event.preventDefault();
    if (setupChanged) void save('setup', { setupCommand: setup.trim() || null });
  };

  const cloned = repository.source === 'github';
  const remove = async () => {
    const kept = cloned ? 'The server deletes its copy; the repository on GitHub is not touched.' : 'The folder and its git history stay on disk.';
    if (!window.confirm(`Remove ${repository.name} from Loxo? ${kept}`)) return;
    setBusy('remove');
    setError(null);
    try {
      await deleteRepository(repository.id);
      await refresh();
      router.push('/repositories');
    } catch (err) {
      setError({ part: 'remove', text: errorMessage(err) });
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
      <CrumbHeader trail={[{ href: '/repositories', label: 'Repositories' }]} title={repository.name} />

      <div className="mx-auto max-w-[640px] px-4 pb-16 pt-4 md:px-6">
        <div className="flex items-start gap-4 pb-6">
          <RepositoryTile size={48} />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <p className="truncate text-[18px] font-semibold">{repository.name}</p>
              {role && <Tag className="shrink-0">{role === 'owner' ? 'You own this' : `Your role: ${ROLE_LABELS[role]}`}</Tag>}
            </div>
            <RepositoryOrigin repository={repository} />
            <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1">
              <RepositoryHealthLine inspection={inspection} className="max-w-full" />
              <Link href={boardHref({ repo: repository.id })} className="text-small text-accent-ink hover:underline">
                {taskCount} {taskCount === 1 ? 'task' : 'tasks'}
              </Link>
            </div>
          </div>
        </div>

        <SettingsSection
          title="General"
          hint={
            isAdmin
              ? undefined
              : canChangeBranch
                ? 'Admins and the owner can rename the repository.'
                : 'Maintainers and above can change the default branch; admins can rename the repository.'
          }
        >
          <form onSubmit={saveGeneral} className="flex flex-col gap-4">
            <Field label="Name">
              <Input
                value={name}
                onChange={editing('general', setName)}
                maxLength={120}
                required
                autoComplete="off"
                disabled={!isAdmin}
              />
            </Field>
            <Field
              label="Default branch"
              hint="New tasks start from this branch. Tasks under way keep the one they started from."
            >
              <Input
                value={branch}
                onChange={editing('general', setBranch)}
                className="font-mono"
                maxLength={200}
                spellCheck={false}
                autoComplete="off"
                required
                disabled={!canChangeBranch}
              />
            </Field>
            {errorFor('general')}
            <div className={canChangeBranch ? 'flex items-center gap-3' : 'hidden'}>
              <Button
                type="submit"
                variant="primary"
                disabled={!generalChanged || !name.trim() || !branch.trim() || busy === 'general'}
              >
                {busy === 'general' ? 'Saving...' : 'Save'}
              </Button>
              <SavedNote show={saved === 'general' && !generalChanged} />
            </div>
          </form>
        </SettingsSection>

        <MembersSection repository={repository} viewerId={viewerId} />
        {canManageMembers(role) && <InvitesSection repository={repository} />}

        {isAdmin && (
          <>
            <SettingsSection
              title="Setup command"
              hint="Runs once in a fresh copy of each candidate, before its checks. Leave empty if the checks need no setup."
            >
              <form onSubmit={saveSetup} className="flex flex-col gap-4">
                <Textarea
                  aria-label="Setup command"
                  value={setup}
                  onChange={editing('setup', setSetup)}
                  placeholder="npm ci"
                  rows={2}
                  maxLength={2000}
                  spellCheck={false}
                  className="font-mono"
                />
                {errorFor('setup')}
                <div className="flex items-center gap-3">
                  <Button type="submit" variant="primary" disabled={!setupChanged || busy === 'setup'}>
                    {busy === 'setup' ? 'Saving...' : 'Save'}
                  </Button>
                  <SavedNote show={saved === 'setup' && !setupChanged} />
                </div>
              </form>
            </SettingsSection>

            <SettingsSection
              title="Checks"
              hint="Commands every candidate has to pass before sign-off. A failed check becomes a finding the crew fixes. Tasks under way keep the checks they started with."
            >
              <ChecksEditor
                saved={repository.checks}
                busy={busy === 'checks'}
                justSaved={saved === 'checks'}
                onSave={(checks) => save('checks', { checks })}
              />
              {errorFor('checks')}
            </SettingsSection>
          </>
        )}

        {canLeave(role) && <LeaveSection repository={repository} />}

        {role === 'owner' && (
          <SettingsSection
            title="Remove repository"
            hint={
              cloned
                ? 'Loxo forgets this repository and deletes its copy on the server. The repository on GitHub is not touched.'
                : 'Loxo forgets this repository. The folder and its git history stay on disk.'
            }
          >
            {errorFor('remove')}
            <div>
              <Button variant="danger" onClick={() => void remove()} disabled={busy === 'remove'}>
                {busy === 'remove' ? 'Removing...' : 'Remove repository'}
              </Button>
            </div>
          </SettingsSection>
        )}
      </div>
    </div>
  );
}
