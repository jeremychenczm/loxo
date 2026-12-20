'use client';

import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button, IconButton } from '@/components/ui/Button';
import { Input } from '@/components/ui/Field';
import { SavedNote } from '@/components/ui/Settings';
import { cx } from '@/lib/cx';
import {
  checkDraft,
  checkDraftErrors,
  checksFromDrafts,
  MAX_CHECKS,
  sameChecks,
  type CheckDraft,
  type RepositoryCheck,
} from '@/lib/repositories';

function FieldError({ id, text }: { id: string; text?: string }) {
  return text ? (
    <span id={id} className="text-meta text-danger">
      {text}
    </span>
  ) : null;
}

/** Edits the repository's checks as one list; nothing is sent until Save. */
export function ChecksEditor({
  saved,
  busy,
  justSaved,
  onSave,
}: {
  saved: RepositoryCheck[];
  busy: boolean;
  justSaved: boolean;
  onSave: (checks: RepositoryCheck[]) => Promise<boolean>;
}) {
  const [drafts, setDrafts] = useState<CheckDraft[]>(() => saved.map(checkDraft));
  const [tried, setTried] = useState(false);
  const errors = checkDraftErrors(drafts);
  const valid = Object.keys(errors).length === 0;
  const changed = !valid || !sameChecks(checksFromDrafts(drafts), saved);

  const edit = (key: string, patch: Partial<CheckDraft>) =>
    setDrafts((list) => list.map((d) => (d.key === key ? { ...d, ...patch } : d)));

  const save = async () => {
    setTried(true);
    if (!valid) return;
    if (await onSave(checksFromDrafts(drafts))) setTried(false);
  };

  return (
    <div className="flex flex-col gap-3">
      {drafts.length === 0 && (
        <p className="rounded-[10px] bg-side px-3 py-2.5 text-small text-fg-2">
          No checks yet. Candidates go to sign-off without any commands run against them.
        </p>
      )}
      {drafts.map((draft, index) => {
        const shown = tried ? (errors[draft.key] ?? {}) : {};
        const ids = { name: `${draft.key}-name`, command: `${draft.key}-command`, timeout: `${draft.key}-timeout` };
        return (
          <fieldset key={draft.key} className="rounded-[12px] border border-line px-3 pb-3 pt-2.5">
            <legend className="sr-only">Check {index + 1}</legend>
            <div className="flex items-start gap-2">
              <label className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="text-meta font-medium text-fg-2">Name</span>
                <Input
                  value={draft.name}
                  onChange={(e) => edit(draft.key, { name: e.target.value })}
                  placeholder="tests"
                  maxLength={64}
                  autoComplete="off"
                  aria-invalid={!!shown.name}
                  aria-describedby={shown.name ? ids.name : undefined}
                  className={cx(shown.name && 'border-danger')}
                />
                <FieldError id={ids.name} text={shown.name} />
              </label>
              <label className="flex w-[116px] shrink-0 flex-col gap-1">
                <span className="text-meta font-medium text-fg-2">Time limit (s)</span>
                <Input
                  value={draft.timeout}
                  onChange={(e) => edit(draft.key, { timeout: e.target.value })}
                  inputMode="numeric"
                  aria-invalid={!!shown.timeout}
                  aria-describedby={shown.timeout ? ids.timeout : undefined}
                  className={cx(shown.timeout && 'border-danger')}
                />
                <FieldError id={ids.timeout} text={shown.timeout} />
              </label>
              <IconButton
                label={`Remove check ${draft.name.trim() || index + 1}`}
                onClick={() => setDrafts((list) => list.filter((d) => d.key !== draft.key))}
                className="mt-[22px]"
              >
                <Trash2 size={15} />
              </IconButton>
            </div>
            <label className="mt-2.5 flex flex-col gap-1">
              <span className="text-meta font-medium text-fg-2">Command</span>
              <Input
                value={draft.command}
                onChange={(e) => edit(draft.key, { command: e.target.value })}
                placeholder="npm test"
                className={cx('font-mono', shown.command && 'border-danger')}
                maxLength={2000}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={!!shown.command}
                aria-describedby={shown.command ? ids.command : undefined}
              />
              <FieldError id={ids.command} text={shown.command} />
            </label>
          </fieldset>
        );
      })}
      <div>
        <Button
          variant="secondary"
          icon={<Plus size={15} />}
          onClick={() => setDrafts((list) => [...list, checkDraft()])}
          disabled={drafts.length >= MAX_CHECKS}
        >
          Add check
        </Button>
      </div>
      <div className="flex items-center gap-3">
        <Button variant="primary" onClick={() => void save()} disabled={!changed || busy}>
          {busy ? 'Saving...' : 'Save checks'}
        </Button>
        <SavedNote show={justSaved && !changed} />
      </div>
    </div>
  );
}
