'use client';

import { useEffect, useState, type CSSProperties } from 'react';
import { ArrowUp } from 'lucide-react';
import { creatureVectorSrc, type Creature } from '@/lib/avatars';
import { advanceTypewriter, type TypewriterState } from '@/lib/typewriter';

const PROMPTS: ReadonlyArray<{ agent: string; creature: Creature; text: string }> = [
  { agent: 'Scout', creature: 'search', text: 'where does request auth happen today?' },
  { agent: 'Atlas', creature: 'laptop', text: 'add a rate limiter after the auth check' },
  { agent: 'Quill', creature: 'pencil', text: 'write release notes for the counter store' },
  { agent: 'Reviewer', creature: 'checklist', text: 'what changed since your last review?' },
];
const FULL = PROMPTS.map((prompt) => `@${prompt.agent} ${prompt.text}`);
const LENGTHS = FULL.map((text) => text.length);
const TIMING = { type: 42, hold: 1800, erase: 16, gap: 380 };

const PANEL: CSSProperties = {
  background: [
    'radial-gradient(55% 45% at 18% 12%, rgba(167, 243, 208, 0.95) 0%, rgba(167, 243, 208, 0) 70%)',
    'radial-gradient(50% 45% at 88% 22%, rgba(147, 197, 253, 0.9) 0%, rgba(147, 197, 253, 0) 70%)',
    'radial-gradient(80% 60% at 30% 105%, rgba(13, 148, 136, 1) 0%, rgba(13, 148, 136, 0) 70%)',
    'radial-gradient(70% 55% at 95% 100%, rgba(30, 64, 175, 0.95) 0%, rgba(30, 64, 175, 0) 70%)',
    'linear-gradient(180deg, #EEF6F5 0%, #5FB8AE 55%, #1D5F7A 100%)',
  ].join(', '),
};

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return reduced;
}

/** The signed-out pages' right half: someone typing @-questions to agents. Decoration only. */
export function AskPreview() {
  const reduced = useReducedMotion();
  const [state, setState] = useState<TypewriterState>({ index: 0, shown: 0, deleting: false });

  useEffect(() => {
    if (reduced) return;
    const { next, delay } = advanceTypewriter(state, LENGTHS, TIMING);
    // Uneven keystrokes read as a person typing rather than a ticker.
    const jitter = next.shown > state.shown ? Math.random() * 40 : 0;
    const timer = window.setTimeout(() => setState(next), delay + jitter);
    return () => window.clearTimeout(timer);
  }, [state, reduced]);

  const index = reduced ? 0 : state.index;
  const prompt = PROMPTS[index]!;
  const text = FULL[index]!.slice(0, reduced ? LENGTHS[0] : state.shown);
  const mentionLength = prompt.agent.length + 1;

  return (
    <div aria-hidden className="hidden p-4 pl-0 lg:block">
      <div className="grid h-full place-items-center overflow-hidden rounded-xl" style={PANEL}>
        <div className="relative w-[440px] max-w-[calc(100%-48px)]">
          <img
            key={index}
            src={creatureVectorSrc(prompt.creature)}
            alt=""
            width={104}
            height={90}
            draggable={false}
            className="absolute right-[26px] top-[-62px] h-auto w-[104px] select-none motion-safe:animate-perch"
          />
          <div className="relative flex min-h-[60px] items-center gap-3 rounded-2xl bg-white py-3.5 pl-[18px] pr-3.5 text-ui shadow-[0_2px_4px_rgba(0,30,40,0.10),0_20px_50px_rgba(0,30,40,0.22)]">
            <p className="flex-1">
              <span className="font-medium text-accent-ink">{text.slice(0, mentionLength)}</span>
              {text.slice(mentionLength)}
              <span className="ml-0.5 inline-block h-[17px] w-[1.5px] translate-y-[3px] bg-fg motion-safe:animate-blink" />
            </p>
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-fg text-white">
              <ArrowUp size={14} strokeWidth={2.5} />
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
