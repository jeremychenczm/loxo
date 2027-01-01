import { fileURLToPath } from 'node:url';
import { run } from './cli';

// Agents run loxo inside repositories anyone on the team can write to; a git.exe
// committed there must not run in place of the real one.
if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

const scriptPath = import.meta.url.startsWith('file:') ? fileURLToPath(import.meta.url) : null;
const INPUT_TIMEOUT_MS = 2_000;

/** All of stdin, or what arrived before the timeout; a terminal gives nothing. */
function readStdin(): Promise<string> {
  const stdin = process.stdin;
  if (stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const finish = () => {
      clearTimeout(timer);
      stdin.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, INPUT_TIMEOUT_MS);
    stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    stdin.once('end', finish);
    stdin.once('error', finish);
  });
}

process.exitCode = await run(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  // Only the bundle can install itself; running from source has no single file to copy.
  scriptPath: scriptPath?.endsWith('.mjs') ? scriptPath : null,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  readInput: readStdin,
  write: (text) => new Promise((resolve) => process.stdout.write(text, () => resolve())),
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
});
