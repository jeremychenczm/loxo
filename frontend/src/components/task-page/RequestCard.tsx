'use client';

import { useState, type ReactNode } from 'react';
import { Button, LinkButton } from '@/components/ui/Button';
import { Textarea } from '@/components/ui/Field';
import { Dot } from '@/components/ui/StatusIcon';
import { cx } from '@/lib/cx';
import type { HumanRequest } from '@/lib/human-requests';
import { choiceCopy, noteFor, requestCopy } from '@/lib/request-copy';
import { clockTime } from '@/lib/time';

export type NameOf = (agentId: string | null) => string;

export function CardFrame({
  icon,
  title,
  className,
  children,
}: {
  icon: ReactNode;
  title: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className={cx('rounded-[14px] border border-[#E5E5E5] bg-white px-4 py-3.5', className)}>
      <div className="flex items-start gap-2.5">
        <span className="flex h-5 shrink-0 items-center">{icon}</span>
        <div className="min-w-0 flex-1">
          <h3 className="text-ui font-semibold leading-5">{title}</h3>
          {children}
        </div>
      </div>
    </section>
  );
}

/** An open request with its answers. With `reviewHref`, an approval links to the task instead of answering here. */
export function RequestCard({
  request,
  nameOf,
  busy,
  onAnswer,
  reviewHref,
  className,
}: {
  request: HumanRequest;
  nameOf: NameOf;
  busy: boolean;
  onAnswer: (request: HumanRequest, choice: string, note?: string) => void;
  reviewHref?: string;
  className?: string;
}) {
  const [noting, setNoting] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const copy = requestCopy(request, nameOf);
  const freeText = request.choices.length === 0;

  const choose = (choice: string) => {
    if (choice === 'discard' && !window.confirm('Put the worktree back the way the run found it, then run again?')) return;
    if (noteFor(choice) === 'required') {
      setNoting(choice);
      return;
    }
    onAnswer(request, choice);
  };

  const send = () => {
    const text = note.trim();
    if (!text) return;
    onAnswer(request, freeText ? text : noting!, freeText ? undefined : text);
    setNote('');
    setNoting(null);
  };

  return (
    <CardFrame icon={<Dot />} title={copy.title} className={className}>
      {copy.detail && <p className="mt-1 text-small leading-5 text-fg-2">{copy.detail}</p>}
      {copy.quote && (
        <blockquote className="mt-2 whitespace-pre-wrap break-words border-l-2 border-line-strong pl-3 text-[14px] leading-[22px]">
          {copy.quote}
        </blockquote>
      )}
      {copy.command && (
        <pre className="mt-2 overflow-x-auto rounded-[10px] bg-side px-3 py-2 font-mono text-[12.5px]">$ {copy.command}</pre>
      )}
      {copy.lines.length > 0 && (
        <ul className="mt-2 flex flex-col gap-0.5 text-small text-fg-2">
          {copy.lines.map((line) => (
            <li key={line} className="break-words">
              {line}
            </li>
          ))}
        </ul>
      )}
      {request.expiresAt && copy.timeout && (
        <p className="mt-2 text-meta text-fg-3">
          If nobody answers by {clockTime(request.expiresAt)}, it {copy.timeout}.
        </p>
      )}
      {reviewHref && request.kind === 'approval' ? (
        <LinkButton href={reviewHref} variant="primary" size="sm" className="mt-3">
          Review and approve
        </LinkButton>
      ) : freeText || noting ? (
        <div className="mt-3 flex flex-col gap-2">
          <Textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            autoFocus={noting !== null}
            aria-label={freeText ? 'Your answer' : 'What should change'}
            placeholder={freeText ? 'Your answer' : 'What should change?'}
          />
          <div className="flex gap-2">
            <Button variant="primary" size="sm" disabled={busy || !note.trim()} onClick={send}>
              {freeText ? 'Answer' : choiceCopy(noting!, nameOf).label}
            </Button>
            {noting && (
              <Button size="sm" variant="ghost" onClick={() => setNoting(null)}>
                Cancel
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {request.choices.map((choice) => {
            const choiceText = choiceCopy(choice, nameOf);
            return (
              <Button
                key={choice}
                size="sm"
                variant={choiceText.tone}
                title={choiceText.hint}
                disabled={busy}
                onClick={() => choose(choice)}
              >
                {choiceText.label}
              </Button>
            );
          })}
        </div>
      )}
    </CardFrame>
  );
}
