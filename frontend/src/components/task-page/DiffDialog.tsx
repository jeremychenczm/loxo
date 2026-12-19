'use client';

import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { IconButton } from '@/components/ui/Button';
import { cx } from '@/lib/cx';
import { fetchWorkshopDiff, type WorkshopDiff } from '@/lib/workshop';

function lineTone(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---')) return 'font-medium text-fg';
  if (line.startsWith('diff --git'))
    return 'mt-3 border-t border-line pt-3 font-semibold text-fg first:mt-0 first:border-0 first:pt-0';
  if (line.startsWith('@@')) return 'text-fg-3';
  if (line.startsWith('+')) return 'bg-accent-wash text-accent-ink';
  if (line.startsWith('-')) return 'bg-danger-soft text-danger';
  return 'text-fg-2';
}

/** The latest candidate's changes against the base, or one work package's since it started. */
export function DiffDialog({ taskId, packageKey, onClose }: { taskId: string; packageKey?: string; onClose: () => void }) {
  const [diff, setDiff] = useState<WorkshopDiff | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    fetchWorkshopDiff(taskId, packageKey)
      .then((d) => live && setDiff(d))
      .catch((err) => live && setError(err instanceof Error ? err.message : 'The changes could not be loaded.'));
    return () => {
      live = false;
    };
  }, [taskId, packageKey]);

  useEffect(() => {
    const escape = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Changes"
        className="flex h-[80vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-pop"
      >
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line pl-5 pr-3">
          <h2 className="text-ui font-semibold">
            {packageKey ? `Changes in package ${packageKey}` : 'Changes in the latest candidate'}
          </h2>
          {diff && (
            <span className="font-mono text-meta text-fg-3">
              {diff.from.slice(0, 8)}..{diff.to.slice(0, 8)}
            </span>
          )}
          <IconButton label="Close" onClick={onClose} className="ml-auto">
            <X size={17} />
          </IconButton>
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
          {error ? (
            <p className="text-small text-danger">{error}</p>
          ) : !diff ? (
            <p className="text-small text-fg-3">Loading changes...</p>
          ) : !diff.diff ? (
            <p className="text-small text-fg-3">No changes.</p>
          ) : (
            <pre className="font-mono text-[12.5px] leading-5">
              {diff.diff.split('\n').map((line, i) => (
                <div key={i} className={cx('whitespace-pre-wrap break-all px-1', lineTone(line))}>
                  {line || ' '}
                </div>
              ))}
              {diff.truncated && <div className="mt-3 text-fg-3">The diff is too long; the rest is cut off.</div>}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
