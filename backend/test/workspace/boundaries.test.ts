import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(import.meta.dirname, '../../src');
const WORKSPACE = path.join(SRC, 'modules', 'workspace');

/**
 * The engine: removed once the workspace's first stage passes, so workspace
 * code must not reach it, directly or through shared files.
 */
const ENGINE = [
  ...['agents', 'code-workspaces', 'control-plane', 'crews', 'hosts', 'ownership', 'providers', 'runner', 'runs', 'tasks', 'workshop'].map(
    (name) => path.join(SRC, 'modules', name)
  ),
  path.join(SRC, 'ws'),
  path.join(SRC, 'engine.ts'),
];

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;

function isEngine(target: string): boolean {
  return ENGINE.some(
    (entry) => target === entry || target === entry.replace(/\.ts$/, '') || target.startsWith(entry + path.sep)
  );
}

function relativeImports(source: string): string[] {
  return [...source.matchAll(SPECIFIER)].map((match) => match[1]!).filter((specifier) => specifier.startsWith('.'));
}

/** Relative imports in `source` that resolve into the engine. */
function engineImports(file: string, source: string): string[] {
  return relativeImports(source).filter((specifier) => isEngine(path.resolve(path.dirname(file), specifier)));
}

function resolveFile(from: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(from), specifier);
  const candidates = [base, `${base}.ts`, base.replace(/\.js$/, '.ts'), path.join(base, 'index.ts')];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? null;
}

function sourceFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? sourceFiles(path.join(dir, entry.name))
        : entry.name.endsWith('.ts')
          ? [path.join(dir, entry.name)]
          : []
    );
}

/** Every engine import reachable from `roots` through relative imports, with the chain that reaches it. */
function engineReachedFrom(roots: string[]): string[] {
  const via = new Map<string, string[]>(roots.map((root) => [root, [path.relative(SRC, root)]]));
  const queue = [...roots];
  const reached: string[] = [];
  while (queue.length > 0) {
    const file = queue.shift()!;
    for (const specifier of relativeImports(fs.readFileSync(file, 'utf8'))) {
      if (isEngine(path.resolve(path.dirname(file), specifier))) {
        reached.push([...via.get(file)!, specifier].join(' -> '));
        continue;
      }
      const target = resolveFile(file, specifier);
      if (target && !via.has(target)) {
        via.set(target, [...via.get(file)!, path.relative(SRC, target)]);
        queue.push(target);
      }
    }
  }
  return reached;
}

describe('workspace module boundaries', () => {
  it('reaches nothing in the engine, directly or through shared files', () => {
    const files = sourceFiles(WORKSPACE);
    expect(files.length).toBeGreaterThan(0);
    expect(engineReachedFrom(files)).toEqual([]);
  });

  it('catches static, dynamic and side-effect imports of engine code', () => {
    const file = path.join(WORKSPACE, 'example.ts');
    const source = [
      "import { createTask } from '../tasks/tasks.service';",
      "import '../../ws/gateway';",
      "const engine = await import('../../engine');",
      "export { lease } from '../ownership/lease';",
      "import { requireAuth } from '../../http/middleware/auth';",
      "import { roleAtLeast } from '../access/roles';",
      "import { Router } from 'express';",
    ].join('\n');
    expect(engineImports(file, source)).toEqual([
      '../tasks/tasks.service',
      '../../ws/gateway',
      '../../engine',
      '../ownership/lease',
    ]);
  });

  it('follows shared files to the engine code they import', () => {
    // The access service imports the control plane's tool names.
    const accessService = path.join(SRC, 'modules', 'access', 'access.service.ts');
    expect(engineReachedFrom([accessService]).some((chain) => chain.includes('control-plane'))).toBe(true);
  });
});
