import { ExternalLink, Folder } from 'lucide-react';
import { cx } from '@/lib/cx';
import {
  remoteHref,
  repositoryHealth,
  repositoryOrigin,
  type Repository,
  type RepositoryInspection,
} from '@/lib/repositories';

const DOT = { ok: 'bg-accent', warn: 'bg-fg-3', bad: 'bg-danger' } as const;

/** What Loxo found at the repository's path, or a placeholder while it looks. */
export function RepositoryHealthLine({ inspection, className }: { inspection?: RepositoryInspection; className?: string }) {
  if (!inspection) return <span className={cx('text-small text-fg-3', className)}>Checking...</span>;
  const health = repositoryHealth(inspection);
  return (
    <span className={cx('flex min-w-0 items-center gap-2 text-small', className)}>
      <span className={cx('h-1.5 w-1.5 shrink-0 rounded-full', DOT[health.tone])} />
      <span className={cx('min-w-0 truncate', health.tone === 'bad' ? 'text-danger' : 'text-fg-2')} title={health.text}>
        {health.text}
      </span>
    </span>
  );
}

export function RepositoryTile({ size = 28 }: { size?: number }) {
  return (
    <span
      aria-hidden
      className="grid shrink-0 place-items-center rounded-[9px] bg-chip text-fg-2"
      style={{ width: size, height: size }}
    >
      <Folder size={Math.round(size * 0.55)} />
    </span>
  );
}

/** Where the repository comes from: its GitHub address and token state, or its folder on the server. */
export function RepositoryOrigin({ repository }: { repository: Repository }) {
  if (repository.source !== 'github') {
    return <p className="break-all font-mono text-meta text-fg-3">{repository.rootPath}</p>;
  }
  const href = remoteHref(repository);
  const origin = repositoryOrigin(repository);
  return (
    <p className="text-meta text-fg-3">
      Cloned from{' '}
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 break-all font-mono text-fg-2 hover:text-fg hover:underline"
        >
          {origin}
          <ExternalLink size={11} aria-hidden className="shrink-0" />
        </a>
      ) : (
        <span className="break-all font-mono text-fg-2">{origin}</span>
      )}
      <span className="block">
        {repository.hasRemoteToken
          ? 'An access token is stored encrypted for fetching.'
          : 'No access token stored; fetching works while the repository is public.'}
      </span>
    </p>
  );
}
