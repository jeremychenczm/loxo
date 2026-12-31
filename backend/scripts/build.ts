import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Bundles the server and the migration entry into self-contained files for a
 * deployment image, dependencies included, so the image needs no node_modules.
 * Optional native add-ons stay external; their packages fall back without them.
 */
await build({
  entryPoints: {
    server: path.join(BACKEND, 'src', 'index.ts'),
    migrate: path.join(BACKEND, 'src', 'migrate.ts'),
  },
  outdir: path.join(BACKEND, 'dist'),
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['pg-native', 'bufferutil', 'utf-8-validate'],
  // CommonJS dependencies inside an ES module bundle still call require.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: 'warning',
});
console.log(`Built ${path.join(BACKEND, 'dist')}`);
