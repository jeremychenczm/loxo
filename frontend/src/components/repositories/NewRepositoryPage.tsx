'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useShellData } from '@/components/shell/ShellData';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Field';
import { CrumbHeader, ErrorNote, errorText } from '@/components/ui/Settings';
import { usePageTitle } from '@/lib/page-title';
import { createRepository } from '@/lib/repositories';

export function NewRepositoryPage() {
  const router = useRouter();
  const { refresh } = useShellData();
  const [rootPath, setRootPath] = useState('');
  const [name, setName] = useState('');
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  usePageTitle('Add repository');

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
      void refresh();
      router.push(`/repositories/${repository.id}`);
    } catch (err) {
      setError(errorText(err, 'Could not add the repository.'));
      setBusy(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <CrumbHeader trail={[{ href: '/repositories', label: 'Repositories' }]} title="Add repository" />

      <form onSubmit={(e) => void submit(e)} className="mx-auto flex max-w-[640px] flex-col gap-5 px-4 pb-16 pt-4 md:px-6">
        <p className="text-small text-fg-2">
          Point Loxo at a git checkout on the machine it runs on. You set its setup command and checks on the next screen.
        </p>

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

        <Field label="Name" hint="Shown in the sidebar and on tasks. Leave empty to use the folder name.">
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

        {error && <ErrorNote>{error}</ErrorNote>}

        <div className="flex items-center gap-2">
          <Button type="submit" variant="primary" disabled={!rootPath.trim() || busy}>
            {busy ? 'Adding...' : 'Add repository'}
          </Button>
          <Link href="/repositories" className="px-2 text-small text-fg-2 hover:text-fg">
            Cancel
          </Link>
        </div>
      </form>
    </div>
  );
}
