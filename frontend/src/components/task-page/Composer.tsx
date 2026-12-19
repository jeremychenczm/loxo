'use client';

import { forwardRef, useImperativeHandle, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Controls';

export interface ComposerHandle {
  /** Focuses the box with "Ask for changes" ticked. */
  askForChanges(): void;
}

const MAX_HEIGHT = 192;

/**
 * Where the user writes to the crew. With "Ask for changes" ticked, the text
 * goes out as a change request instead of a plain reply.
 */
export const Composer = forwardRef<
  ComposerHandle,
  {
    placeholder: string;
    disabled: boolean;
    /** Present when the task is waiting for an approval that changes can answer. */
    onAskForChanges?: (text: string) => void;
    onSend: (text: string) => void;
  }
>(function Composer({ placeholder, disabled, onAskForChanges, onSend }, ref) {
  const [text, setText] = useState('');
  const [asking, setAsking] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const changes = asking && onAskForChanges !== undefined;

  useImperativeHandle(ref, () => ({
    askForChanges() {
      setAsking(true);
      box.current?.focus();
    },
  }));

  const fit = (el: HTMLTextAreaElement) => {
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const body = text.trim();
    if (!body || disabled) return;
    if (changes) onAskForChanges(body);
    else onSend(body);
    setText('');
    setAsking(false);
    if (box.current) {
      box.current.style.height = 'auto';
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <form
      onSubmit={submit}
      className="rounded-3xl border border-line-strong bg-white pb-3 pl-[18px] pr-3.5 pt-3.5 shadow-[0_4px_18px_rgba(0,0,0,0.05)] focus-within:border-[#D4D4D4]"
    >
      <textarea
        ref={box}
        value={text}
        rows={2}
        onChange={(e) => {
          setText(e.target.value);
          fit(e.target);
        }}
        onKeyDown={onKeyDown}
        placeholder={changes ? 'What should change?' : placeholder}
        aria-label={changes ? 'What should change' : 'Message'}
        className="block w-full resize-none bg-transparent text-[15px] leading-6 text-fg outline-none placeholder:text-fg-3 focus-visible:outline-none"
      />
      <div className="mt-1.5 flex items-center gap-3">
        <span className="hidden text-meta text-fg-3 sm:inline">Shift + Enter for a new line</span>
        {onAskForChanges && (
          <label className="ml-auto flex cursor-pointer items-center gap-2 text-small text-fg-2">
            <Checkbox checked={asking} onChange={setAsking} label="Ask for changes" />
            Ask for changes
          </label>
        )}
        <Button
          type="submit"
          variant="primary"
          disabled={disabled || !text.trim()}
          className={onAskForChanges ? 'h-9 px-[18px] text-ui' : 'ml-auto h-9 px-[18px] text-ui'}
        >
          {changes ? 'Ask for changes' : 'Send'}
        </Button>
      </div>
    </form>
  );
});
