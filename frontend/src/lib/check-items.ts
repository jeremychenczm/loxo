/** ok: check; bad: red cross; off: gray cross, for things ruled out by design; neutral: dash. */
export type CheckTone = 'ok' | 'bad' | 'off' | 'neutral';

export interface CheckItem {
  tone: CheckTone;
  text: string;
}

/** The version number alone; CLIs often print their own name after it. */
export function cliVersion(raw: string): string {
  return raw.match(/\d+(?:\.\d+)+(?:[-+][\w.]+)?/)?.[0] ?? raw.trim();
}
