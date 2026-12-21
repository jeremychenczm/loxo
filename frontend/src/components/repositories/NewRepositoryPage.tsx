'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useShellData } from '@/components/shell/ShellData';
import { Button, LinkButton } from '@/components/ui/Button';
import { Segmented } from '@/components/ui/Controls';
import { Field, Input } from '@/components/ui/Field';
import { CrumbHeader, ErrorNote } from '@/components/ui/Settings';
import { errorMessage } from '@/lib/error-copy';
import { usePageTitle } from '@/lib/page-title';
import { checkGithubUrl, createRepository, type Repository } from '@/lib/repositories';
import { canAddRepositories, useServerInfo, type RepositorySource } from '@/lib/server';
import { useAuthStore } from '@/store/auth';

const NOT_ALLOWED = 'Only the server operator can add repositories. Ask a repository admin for an invite link.';
const CREATE_ERRORS = { forbidden: NOT_ALLOWED };

const SOURCE_OPTIONS: ReadonlyArray<{ value: RepositorySource; label: string }> = [
  { value: 'github', label: 'Clone from GitHub' },
  { value: 'directory', label: 'Register a directory' },
];

function Optional({ children }: { children: ReactNode }) {
  return (
    <>
      {children} <span className="font-normal text-fg-3">(optional)</span>
    </>
  );
}

function FormActions({ busy, label, busyLabel, disabled }: { busy: boolean; label: string; busyLabel: string; disabled: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <Button
        type="submit"
        variant="primary"
        disabled={disabled || busy}
        icon={busy ? <Loader2 size={15} className="animate-spin" aria-hidden /> : undefined}
      >
        {busy ? busyLabel : label}
      </Button>
      {!busy && (
        <Link href="/repositories" className="px-2 text-small text-fg-2 hover:text-fg">
          Cancel
        </Link>
      )}
    </div>
  );
}

function CloneForm({
  isOperator,
  onCreated,
}: {
  isOperator: boolean;
  onCreated: (repository: Repository, ownerEmail: string | null) => void;
}) {
  const [url, setUrl] = useState('');
  const [urlChecked, setUrlChecked] = useState(false);
  const [accessToken, setAccessToken] = useState('');
  const [name, setName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [defaultBranch, setDefaultBranch] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const address = checkGithubUrl(url);
  const shownName = nameEdited ? name : address.ok ? address.name : '';
  const urlProblem = urlChecked && !address.ok ? address.problem : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setUrlChecked(true);
    if (!address.ok || busy) return;
    setBusy(true);
    setError('');
    const owner = isOperator && ownerEmail.trim() ? ownerEmail.trim() : null;
    try {
      const repository = await createRepository({
        source: 'github',
        url: address.url,
        ...(accessToken.trim() ? { token: accessToken.trim() } : {}),
        ...(shownName.trim() ? { name: shownName.trim() } : {}),
        ...(defaultBranch.trim() ? { defaultBranch: defaultBranch.trim() } : {}),
        ...(owner ? { ownerEmail: owner } : {}),
      });
      onCreated(repository, owner);
    } catch (err) {
      setError(errorMessage(err, 'Could not clone the repository.', CREATE_ERRORS));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-5">
      <p className="text-small text-fg-2">
        Loxo clones the repository onto this server. Agents work on branches of that copy, and merges happen there.
      </p>

      <fieldset disabled={busy} className="flex flex-col gap-5">
        <Field label="Repository URL" error={urlProblem}>
          <Input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onBlur={() => setUrlChecked(true)}
            placeholder="https://github.com/owner/name"
            className="font-mono"
            maxLength={300}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={urlProblem ? true : undefined}
            autoFocus
          />
        </Field>

        <Field
          label={<Optional>Access token</Optional>}
          hint="Needed for private repositories. Stored encrypted and used only to clone and fetch."
        >
          <Input
            type="password"
            value={accessToken}
            onChange={(e) => setAccessToken(e.target.value)}
            className="font-mono"
            maxLength={500}
            spellCheck={false}
            autoComplete="new-password"
          />
        </Field>

        <Field label={<Optional>Name</Optional>} hint="Shown in the sidebar and on tasks. Defaults to the name in the URL.">
          <Input
            value={shownName}
            onChange={(e) => {
              setName(e.target.value);
              setNameEdited(true);
            }}
            placeholder={address.ok ? address.name : undefined}
            maxLength={120}
            autoComplete="off"
          />
        </Field>

        <Field
          label={<Optional>Default branch</Optional>}
          hint="Tasks start from this branch. Leave empty to use the repository's default branch on GitHub."
        >
          <Input
            value={defaultBranch}
            onChange={(e) => setDefaultBranch(e.target.value)}
            placeholder="main"
            className="font-mono"
            maxLength={200}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>

        {isOperator && (
          <Field
            label={<Optional>Owner</Optional>}
            hint="Email of the account that will own the repository and invite its team. Leave empty to own it yourself."
          >
            <Input
              type="email"
              value={ownerEmail}
              onChange={(e) => setOwnerEmail(e.target.value)}
              placeholder="owner@example.com"
              maxLength={254}
              autoComplete="off"
            />
          </Field>
        )}
      </fieldset>

      {busy && (
        <p role="status" className="text-small text-fg-2">
          Cloning {address.ok ? `${address.owner}/${address.name}` : 'the repository'}. Large repositories can take a few
          minutes; keep this page open.
        </p>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}

      <FormActions busy={busy} label="Clone repository" busyLabel="Cloning..." disabled={!url.trim()} />
    </form>
  );
}

function DirectoryForm({ onCreated }: { onCreated: (repository: Repository) => void }) {
  const [rootPath, setRootPath] = useState('');
  const [name, setName] = useState('');
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!rootPath.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const repository = await createRepository({
        source: 'directory',
        rootPath: rootPath.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        defaultBranch: defaultBranch.trim() || 'main',
      });
      onCreated(repository);
    } catch (err) {
      setError(errorMessage(err, 'Could not add the repository.', CREATE_ERRORS));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-5">
      <p className="text-small text-fg-2">
        Register a git checkout that already exists on the machine Loxo runs on. It needs at least one commit. Loxo
        never changes the folder itself.
      </p>

      <fieldset disabled={busy} className="flex flex-col gap-5">
        <Field label="Folder" hint="The top folder of the checkout, as an absolute path.">
          <Input
            value={rootPath}
            onChange={(e) => setRootPath(e.target.value)}
            placeholder="/home/you/code/my-app"
            className="font-mono"
            maxLength={1024}
            spellCheck={false}
            autoComplete="off"
            required
            autoFocus
          />
        </Field>

        <Field label={<Optional>Name</Optional>} hint="Shown in the sidebar and on tasks. Defaults to the folder name.">
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoComplete="off" />
        </Field>

        <Field label="Default branch" hint="Tasks start from this branch. It has to exist in the checkout.">
          <Input
            value={defaultBranch}
            onChange={(e) => setDefaultBranch(e.target.value)}
            className="font-mono"
            maxLength={200}
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
      </fieldset>

      {error && <ErrorNote>{error}</ErrorNote>}

      <FormActions busy={busy} label="Add repository" busyLabel="Adding..." disabled={!rootPath.trim()} />
    </form>
  );
}

function Notice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-[10px] bg-side px-4 py-5">
      <p className="text-[14px] font-medium">{title}</p>
      <div className="mt-1 text-small text-fg-2">{children}</div>
    </div>
  );
}

export function NewRepositoryPage() {
  const router = useRouter();
  const { refresh } = useShellData();
  const user = useAuthStore((s) => s.user);
  const { info: server, failed } = useServerInfo();
  const [picked, setPicked] = useState<RepositorySource | null>(null);
  const [handedOver, setHandedOver] = useState<{ name: string; ownerEmail: string } | null>(null);
  usePageTitle('Add repository');

  // Without the server's answer, offer both and let the server refuse what it does not allow.
  const sources: RepositorySource[] = server?.repositorySources ?? (failed ? ['github', 'directory'] : []);
  const offered = SOURCE_OPTIONS.filter((option) => sources.includes(option.value));
  const source = picked && sources.includes(picked) ? picked : offered[0]?.value;
  const allowed = canAddRepositories(user, server);

  const created = (repository: Repository, ownerEmail: string | null = null) => {
    void refresh();
    // No role means the viewer is not a member, e.g. an operator who named someone else as owner.
    if (repository.role) router.push(`/repositories/${repository.id}`);
    else setHandedOver({ name: repository.name, ownerEmail: ownerEmail ?? 'The owner' });
  };

  let body: ReactNode;
  if (!server && !failed) {
    body = <p className="text-small text-fg-3">Loading...</p>;
  } else if (!allowed) {
    body = <Notice title="You cannot add repositories here">{NOT_ALLOWED}</Notice>;
  } else if (handedOver) {
    body = (
      <Notice title={`${handedOver.name} is on the server`}>
        <p>
          {handedOver.ownerEmail} owns it and can invite the team. You are not a member, so it does not show in your list.
        </p>
        <div className="mt-3 flex gap-2">
          <Button variant="primary" onClick={() => setHandedOver(null)}>
            Add another
          </Button>
          <LinkButton href="/repositories">Back to repositories</LinkButton>
        </div>
      </Notice>
    );
  } else if (!source) {
    body = <Notice title="This server does not accept new repositories">Ask the server operator to turn on a source.</Notice>;
  } else {
    body = (
      <>
        {offered.length > 1 && (
          <div>
            <Segmented label="Where the repository comes from" options={offered} value={source} onChange={setPicked} />
          </div>
        )}
        {source === 'github' ? (
          <CloneForm isOperator={user?.isOperator === true} onCreated={created} />
        ) : (
          <DirectoryForm onCreated={created} />
        )}
      </>
    );
  }

  return (
    <div className="h-full overflow-y-auto">
      <CrumbHeader trail={[{ href: '/repositories', label: 'Repositories' }]} title="Add repository" />
      <div className="mx-auto flex max-w-[640px] flex-col gap-5 px-4 pb-16 pt-4 md:px-6">{body}</div>
    </div>
  );
}
