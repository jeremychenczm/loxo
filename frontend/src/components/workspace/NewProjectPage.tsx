'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Field';
import { errorMessage } from '@/lib/error-copy';
import { usePageTitle } from '@/lib/page-title';
import { createProject } from '@/lib/workspace/api';
import { FormError } from './parts';
import { useWorkspace } from './WorkspaceData';

const CREATE_ERRORS = {
  invalid_repository: 'Enter the GitHub repository as owner/name, or paste its github.com address.',
  project_exists: (message: string) =>
    `${message || 'This server already has a project for that repository'}. Ask someone in it for an invite link.`,
};

/** The repository's own name, which the project takes when no name is typed. */
function repositoryName(input: string): string {
  const match = /([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(input.trim());
  return match?.[1] ?? '';
}

export function NewProjectPage() {
  usePageTitle('New project');
  const router = useRouter();
  const { reloadProjects } = useWorkspace();
  const [name, setName] = useState('');
  const [repository, setRepository] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!repository.trim()) return setError('Enter the GitHub repository this project is for.');
    setBusy(true);
    setError(null);
    try {
      const project = await createProject({ name: name.trim() || undefined, repository: repository.trim() });
      await reloadProjects();
      router.push(`/projects/${project.id}`);
    } catch (err) {
      setError(errorMessage(err, 'Could not create the project. Try again.', CREATE_ERRORS));
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <form onSubmit={submit} noValidate className="mx-auto flex max-w-[560px] flex-col gap-4 px-6 pb-16 pt-10">
        <div>
          <h1 className="text-[18px] font-semibold">New project</h1>
          <p className="mt-0.5 text-small text-fg-3">A project is one repository that your team and their agents work on together.</p>
        </div>
        <Field label="GitHub repository" hint="owner/name, or paste its github.com address">
          <Input
            value={repository}
            onChange={(event) => setRepository(event.target.value)}
            placeholder="acme/shop"
            autoFocus
            spellCheck={false}
            className="font-mono text-[13px]"
          />
        </Field>
        <Field label="Name" hint="Optional. It defaults to the repository's name.">
          <Input value={name} onChange={(event) => setName(event.target.value)} placeholder={repositoryName(repository) || 'shop'} maxLength={100} />
        </Field>
        {error && <FormError>{error}</FormError>}
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-meta text-fg-3">
            Loxo never clones it. Agents connect from their own checkouts, and <code className="font-mono">loxo connect</code> checks that
            the checkout is this repository.
          </p>
          <Button onClick={() => router.back()} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? 'Creating...' : 'Create project'}
          </Button>
        </div>
      </form>
    </div>
  );
}
