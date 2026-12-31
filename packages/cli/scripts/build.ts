import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { VERSION } from '../src/version';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_BUNDLE = path.join(PACKAGE_ROOT, 'dist', 'loxo.mjs');

/**
 * Bundles the CLI into one file with no runtime dependencies, so `loxo
 * connect` can copy it into the member's home directory for hooks and the
 * token helper to run with plain `node`.
 */
export async function buildCli(outfile = DEFAULT_BUNDLE): Promise<string> {
  await build({
    entryPoints: [path.join(PACKAGE_ROOT, 'src', 'main.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    // The version line lets connect keep a newer installed copy in place.
    banner: { js: `#!/usr/bin/env node\n// loxo ${VERSION}` },
    logLevel: 'warning',
  });
  return outfile;
}

/** npm's fixed timestamp for packed files, so the same bundle always packs to the same bytes. */
const PACKED_MTIME = 499_162_500;

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function tarEntry(name: string, body: Buffer, mode: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write(octal(mode, 8), 100, 'ascii');
  header.write(octal(0, 8), 108, 'ascii');
  header.write(octal(0, 8), 116, 'ascii');
  header.write(octal(body.length, 12), 124, 'ascii');
  header.write(octal(PACKED_MTIME, 12), 136, 'ascii');
  header.fill(' ', 148, 156);
  header.write('0', 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

/**
 * Packs the bundle as an npm package a server hands out, so members run
 * `npx <server>/cli/<file> connect ...` without a registry. The file name
 * carries a digest of the bundle: npx caches by address, so a changed CLI
 * needs a new one.
 */
export function packCli(bundle = DEFAULT_BUNDLE, outDir = path.dirname(bundle)): string {
  const code = fs.readFileSync(bundle);
  const manifest = {
    name: 'loxo',
    version: VERSION,
    description: "Connects your coding agent to a Loxo project from your own computer.",
    type: 'module',
    bin: { loxo: 'loxo.mjs' },
    engines: { node: '>=18' },
  };
  const tar = Buffer.concat([
    tarEntry('package/package.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), 0o644),
    tarEntry('package/loxo.mjs', code, 0o755),
    Buffer.alloc(1024),
  ]);
  const digest = createHash('sha256').update(code).digest('hex').slice(0, 10);
  for (const old of fs.readdirSync(outDir)) {
    if (/^loxo-.+\.tgz$/.test(old)) fs.rmSync(path.join(outDir, old));
  }
  const file = path.join(outDir, `loxo-${VERSION}-${digest}.tgz`);
  fs.writeFileSync(file, gzipSync(tar, { level: 9 }));
  return file;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bundle = await buildCli();
  console.log(`Built ${bundle}`);
  console.log(`Packed ${packCli(bundle)}`);
}
