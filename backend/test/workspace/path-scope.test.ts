import { describe, expect, it } from 'vitest';
import {
  parseRepoPath,
  parseScopePatterns,
  patternCovers,
  patternReaches,
  scopeCovers,
  scopeReaches,
} from '../../src/modules/workspace/path-scope';

describe('path patterns of a decision', () => {
  it.each<[string, unknown[], string[]]>([
    ['kept as written', ['backend/src/orders/**'], ['backend/src/orders/**']],
    ['without a leading ./', ['./backend/src/orders'], ['backend/src/orders']],
    ['with forward slashes', ['backend\\src\\orders\\**'], ['backend/src/orders/**']],
    ['without a trailing slash', ['backend/src/orders/'], ['backend/src/orders']],
    ['trimmed', ['  frontend/src/orders/**  '], ['frontend/src/orders/**']],
    ['with repeated ** collapsed', ['src/**/**/api'], ['src/**/api']],
    ['without duplicates', ['a/**', './a/**', 'b'], ['a/**', 'b']],
    ['with brackets taken literally', ['app/[id]/page.tsx'], ['app/[id]/page.tsx']],
    ['ten at most', Array.from({ length: 10 }, (_, i) => `dir${i}/**`), Array.from({ length: 10 }, (_, i) => `dir${i}/**`)],
  ])('are normalized: %s', (_name, input, expected) => {
    expect(parseScopePatterns(input)).toEqual(expected);
  });

  it.each<[string, unknown, string]>([
    ['not a list', 'backend/**', 'paths must list 1 to 10 path patterns'],
    ['an empty list', [], 'paths must list 1 to 10 path patterns'],
    ['eleven patterns', Array.from({ length: 11 }, (_, i) => `d${i}`), 'paths must list 1 to 10 path patterns'],
    ['not text', [42], 'Path pattern 1 must be text'],
    ['empty', ['a', '  '], 'Path pattern 2 is empty'],
    ['absolute', ['/etc/passwd'], 'must be relative to the repository root'],
    ['a drive path', ['C:/repo/src'], 'must be relative to the repository root'],
    ['leaving the repository', ['src/../../secrets'], 'must not contain empty, "." or ".." parts'],
    ['an empty part', ['src//orders'], 'must not contain empty, "." or ".." parts'],
    ['** inside a name', ['src/a**b'], 'use ** only as a whole folder name'],
    ['the whole repository', ['**'], 'covers the whole repository; make the decision team-wide instead'],
    ['the whole repository, twice over', ['**/**/'], 'covers the whole repository'],
    ['too long', ['a/'.repeat(100) + 'b'], 'can be at most 200 characters'],
    ['a line break', ['src/orders\n**'], 'must be one line of text'],
  ])('are refused: %s', (_name, input, message) => {
    expect(() => parseScopePatterns(input)).toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining(message) }));
  });
});

describe('a pattern covering a path', () => {
  it.each<[string, string, string, boolean]>([
    ['a file, itself', 'backend/src/orders/export.ts', 'backend/src/orders/export.ts', true],
    ['a file, not its neighbor', 'backend/src/orders/export.ts', 'backend/src/orders/export.tsx', false],
    ['a file, not its folder', 'backend/src/orders/*.ts', 'backend/src/orders', false],
    ['a folder, itself', 'backend/src/orders', 'backend/src/orders', true],
    ['a folder, a file deep inside', 'backend/src/orders', 'backend/src/orders/csv/export.ts', true],
    ['a folder, not a sibling with a longer name', 'backend/src/orders', 'backend/src/orders2/x.ts', false],
    ['a folder, not the folder above', 'backend/src/orders', 'backend/src', false],
    ['folder/**, the folder itself', 'backend/src/orders/**', 'backend/src/orders', true],
    ['folder/**, deep inside', 'backend/src/orders/**', 'backend/src/orders/a/b/c.ts', true],
    ['**/*.sql, at the top', '**/*.sql', 'schema.sql', true],
    ['**/*.sql, deep down', '**/*.sql', 'db/migrations/0001.sql', true],
    ['**/*.sql, not another extension', '**/*.sql', 'db/data.sqlite', false],
    ['*.md stays at the top', '*.md', 'README.md', true],
    ['*.md, not further down', '*.md', 'docs/guide.md', false],
    ['* matches one folder', 'src/*/api', 'src/orders/api/routes.ts', true],
    ['* does not cross folders', 'src/*/api', 'src/orders/v2/api/routes.ts', false],
    ['** in the middle, no folders', 'src/**/api', 'src/api/routes.ts', true],
    ['** in the middle, several folders', 'src/**/api', 'src/a/b/api/routes.ts', true],
    ['? is one character', 'v?/handlers', 'v1/handlers/x.ts', true],
    ['? is not two', 'v?/handlers', 'v10/handlers/x.ts', false],
    ['brackets are literal', 'app/[id]/page.tsx', 'app/[id]/page.tsx', true],
    ['brackets are not a class', 'app/[id]/page.tsx', 'app/i/page.tsx', false],
    ['case is ignored', 'Frontend/Src/Orders/**', 'frontend/src/orders/Preview.tsx', true],
    ['a star before a literal star', '*x', '*ax', true],
    ['several stars', 'a*b*c', 'a-b-c', true],
    ['several stars, nothing between', 'a*b*c', 'abc', true],
    ['several stars, out of order', 'a*b*c', 'acb', false],
    ['a star at the end', 'export*', 'export.test.ts', true],
  ])('%s', (_name, pattern, path, covers) => {
    expect(patternCovers(pattern, path)).toBe(covers);
  });

  it('stays fast with many ** against a deep path', () => {
    const pattern = '**/a/**/a/**/a/**/a/**/a/**/a/**/b';
    const path = `${'a/'.repeat(400)}c`;
    const started = performance.now();
    expect(patternCovers(pattern, path)).toBe(false);
    expect(patternCovers('**/a/**/b', `${'a/'.repeat(400)}b`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('counts for a scope when any of its patterns does', () => {
    const scope = ['backend/src/orders/**', 'frontend/src/orders/**'];
    expect(scopeCovers(scope, 'frontend/src/orders/Preview.tsx')).toBe(true);
    expect(scopeCovers(scope, 'frontend/src/users/List.tsx')).toBe(false);
  });
});

describe('a pattern reaching into a folder', () => {
  it.each<[string, string, string, boolean]>([
    ['a file inside the folder', 'backend/src/orders/export.ts', 'backend/src', true],
    ['files of a kind inside the folder', 'backend/src/orders/*.ts', 'backend/src/orders', true],
    ['a deeper folder', 'backend/src/orders/**', 'backend', true],
    ['a match anywhere below', '**/*.sql', 'db', true],
    ['what it covers anyway', 'backend/src/orders/**', 'backend/src/orders/export.ts', true],
    ['not a sibling folder', 'backend/src/orders/**', 'frontend', false],
    ['not a folder beside the match', 'src/*/api', 'src/orders/models', false],
    ['not inside a file it names', 'backend/src/orders/export.ts', 'backend/src/orders/export.ts.bak', false],
  ])('%s', (_name, pattern, path, reaches) => {
    expect(patternReaches(pattern, path)).toBe(reaches);
  });

  it('only for searching: covering stays about the path and the folders above it', () => {
    expect(patternCovers('backend/src/orders/export.ts', 'backend/src')).toBe(false);
    expect(scopeReaches(['docs/**', 'backend/src/orders/export.ts'], 'backend/src')).toBe(true);
    expect(scopeCovers(['docs/**', 'backend/src/orders/export.ts'], 'backend/src')).toBe(false);
  });
});

describe('a path asked about', () => {
  it.each<[unknown, string]>([
    ['backend/src/orders/export.ts', 'backend/src/orders/export.ts'],
    ['./backend/src/orders/', 'backend/src/orders'],
    ['backend\\src\\orders\\export.ts', 'backend/src/orders/export.ts'],
  ])('is normalized: %s', (input, expected) => {
    expect(parseRepoPath(input)).toBe(expected);
  });

  it.each<[unknown, string]>([
    ['/home/jeremy/repo/x.ts', 'must be relative to the repository root'],
    ['../x.ts', 'must not contain empty, "." or ".." parts'],
    ['', 'is empty'],
    [42, 'must be a path relative to the repository root'],
    ['x'.repeat(1001), 'must be a path relative to the repository root'],
  ])('is refused: %s', (input, message) => {
    expect(() => parseRepoPath(input)).toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining(message) }));
  });
});
