import fs from 'node:fs';
import path from 'node:path';

const RENAME_ATTEMPTS = 6;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The file's text, or null when it does not exist. */
export function readTextOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export interface AtomicWriteOptions {
  mode?: number;
  /**
   * What the file must still hold right before it is replaced, null for "must
   * not exist". When it holds something else, nothing is written.
   */
  expect?: string | null;
}

/**
 * Replaces `file` through a temporary file and a rename, so a reader sees the
 * old content or the new, never a partial write. On Windows a rename onto a
 * file another program holds open fails for a moment, so it is retried.
 * Returns false when `expect` was given and the file no longer matched it.
 */
export function writeFileAtomic(file: string, data: string | Buffer, options: AtomicWriteOptions = {}): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(temporary, data, options.mode === undefined ? undefined : { mode: options.mode });
  if (options.expect !== undefined && readTextOrNull(file) !== options.expect) {
    fs.rmSync(temporary, { force: true });
    return false;
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(temporary, file);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_ATTEMPTS || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) {
        fs.rmSync(temporary, { force: true });
        throw error;
      }
      sleepSync(20 * 2 ** attempt);
    }
  }
}
