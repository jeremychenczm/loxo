import { describe, expect, it } from 'vitest';
import {
  behindHint,
  behindLabel,
  filesSummary,
  filterResources,
  formatSize,
  inputsText,
  madeFromLabel,
  publisherLabel,
  useSummary,
  usesInOrder,
  versionList,
  workFileNote,
} from './files';
import type { ResourceUse, SharedResource } from './types';

const jeremy = { userId: 'u-jeremy', username: 'jeremy' };
const mike = { userId: 'u-mike', username: 'mike' };
const sam = { userId: 'u-sam', username: 'sam' };

function use(workId: string, fields: Partial<ResourceUse> = {}): ResourceUse {
  const used = fields.used ?? [];
  const newest = fields.newest ?? 1;
  return {
    work: { workId, branch: `branch-${workId}`, endedAt: null },
    owner: jeremy,
    agent: { connectionId: `c-${workId}`, client: 'codex', name: null },
    opened: [],
    used,
    published: [],
    newest,
    reliesOn: used.length > 0 ? Math.max(...used.map((entry) => entry.version)) : newest,
    lastAt: '2026-12-25T12:00:00Z',
    ...fields,
    reminder: fields.reminder ?? null,
  };
}

function resource(name: string, latestVersion: number, uses: ResourceUse[], inputs: SharedResource['versions'][number]['inputs'] = []): SharedResource {
  return {
    id: `r-${name}`,
    name,
    description: null,
    latestVersion,
    createdBy: jeremy,
    createdAt: '2026-12-25T10:00:00Z',
    updatedAt: '2026-12-25T12:00:00Z',
    versions: [
      {
        number: latestVersion,
        files: [],
        totalSize: 0,
        commit: 'a'.repeat(40),
        ref: `refs/loxo/files/${name}/${'a'.repeat(40)}`,
        note: null,
        inputs,
        publishedBy: jeremy,
        publishedByAgent: { connectionId: 'c-pub', client: 'claude-code', name: null },
        publishedInWork: null,
        createdAt: '2026-12-25T12:00:00Z',
      },
    ],
    uses,
  };
}

describe('shared file labels', () => {
  it('says what a work took, in the order that matters most', () => {
    expect(versionList([2, 1, 2])).toBe('v1 and v2');
    expect(versionList([3, 1, 2])).toBe('v1, v2 and v3');
    expect(useSummary(use('w', { opened: [1], used: [{ version: 1, purpose: 'the import preview fixtures' }] }), 1)).toBe(
      'uses v1 for the import preview fixtures'
    );
    expect(useSummary(use('w', { published: [1, 2] }), 2)).toBe('published v1 and v2');
    expect(useSummary(use('w', { opened: [1, 2] }), 2)).toBe('opened v1 and v2');
    expect(
      useSummary(
        use('w', {
          opened: [1, 3],
          used: [
            { version: 1, purpose: 'fixtures' },
            { version: 2, purpose: 'parser tests' },
            { version: 2, purpose: 'docs' },
          ],
          published: [2],
        }),
        3
      )
    ).toBe('uses v2 for parser tests; docs, published v2, opened v3');
    const publisher = use('w', { opened: [1, 2], used: [{ version: 1, purpose: 'the CSV parser' }], published: [3] });
    expect(useSummary(publisher, 3)).toBe('published v3, opened v2; still recorded as using v1 for the CSV parser');
    expect(useSummary(publisher, 4)).toBe('uses v1 for the CSV parser, published v3, opened v2');
  });

  it('flags open works on older versions, and leaves ended works alone', () => {
    const behind = use('mike', { owner: mike, opened: [1], used: [{ version: 1, purpose: 'fixtures' }], newest: 1 });
    const current = use('sam', { owner: sam, opened: [2], newest: 2 });
    const ended = use('old', { work: { workId: 'old', branch: 'old', endedAt: '2026-12-25T11:00:00Z' }, opened: [1], newest: 1 });
    const orders = resource('orders/export-example', 2, [behind, current, ended]);
    expect(behindLabel(orders)).toBe('1 work on v1');
    expect(behindHint(orders, 'u-jeremy')).toBe("mike's Codex still uses v1");
    expect(behindLabel(resource('x', 3, [behind, current]))).toBe('2 works on older versions');
    expect(behindHint(resource('x', 3, [behind, current]), null)).toBe('2 works still use older versions');
    expect(behindLabel(resource('x', 2, [current, ended]))).toBeNull();
    expect(madeFromLabel(resource('design', 1, [], [{ name: 'orders/export-example', version: 1 }]))).toBe(
      'made from v1 of orders/export-example'
    );
    expect(madeFromLabel(orders)).toBeNull();
  });

  it('keeps a work behind while what it relies on is older, unless it published the latest version itself', () => {
    const parser = use('mike', {
      owner: mike,
      opened: [2, 1],
      used: [{ version: 1, purpose: 'the CSV parser' }],
      published: [3],
      newest: 3,
    });
    const orders = resource('orders/export-example', 3, [parser]);
    expect(behindLabel(orders)).toBeNull();
    expect(behindHint(orders, 'u-jeremy')).toBeNull();
    expect(workFileNote([orders], 'mike')).toMatchObject({
      verb: 'Published',
      rest: 'v3, opened v2; still recorded as using v1 for the CSV parser',
      behind: false,
    });
    // Once someone else publishes v4, the version it recorded counts again.
    const later = resource('orders/export-example', 4, [parser]);
    expect(behindLabel(later)).toBe('1 work on v1');
    expect(workFileNote([later], 'mike')).toMatchObject({
      verb: 'Uses',
      rest: 'v1 for the CSV parser, published v3, opened v2. v4 is out.',
      behind: true,
    });
    // Opening the latest version is not publishing it.
    const reader = use('sam', { owner: sam, opened: [3], used: [{ version: 1, purpose: 'fixtures' }], newest: 3 });
    expect(behindHint(resource('orders/export-example', 3, [parser, reader]), 'u-jeremy')).toBe("sam's Codex still uses v1");
    // Without a recorded use, the newest version it took is what it relies on.
    expect(behindLabel(resource('orders/export-example', 3, [use('ava', { published: [1, 3], newest: 3 })]))).toBeNull();
  });

  it("puts the most pressing shared file on a work's card", () => {
    const files = [
      resource('api/orders-schema', 3, [use('w1', { opened: [3], newest: 3, lastAt: '2026-12-25T12:30:00Z' })]),
      resource('orders/export-example', 2, [
        use('w1', { used: [{ version: 1, purpose: 'the import preview fixtures' }], opened: [1], newest: 1, lastAt: '2026-12-25T11:00:00Z' }),
      ]),
    ];
    expect(workFileNote(files, 'w1')).toEqual({
      verb: 'Uses',
      name: 'orders/export-example',
      rest: 'v1 for the import preview fixtures. v2 is out.',
      behind: true,
      others: 1,
    });
    expect(workFileNote([files[0]!], 'w1')).toEqual({ verb: 'Opened', name: 'api/orders-schema', rest: 'v3', behind: false, others: 0 });
    expect(workFileNote(files, 'nobody')).toBeNull();
    expect([formatSize(640), formatSize(1843), formatSize(1_677_722)]).toEqual(['640 B', '1.8 KB', '1.6 MB']);
  });
});

describe('the shared files page', () => {
  it('lists the works that use a resource with the ones behind first', () => {
    const ended = use('old', { work: { workId: 'old', branch: 'old', endedAt: '2026-12-25T11:00:00Z' }, lastAt: '2026-12-25T12:40:00Z' });
    const recent = use('sam', { owner: sam, opened: [2], newest: 2, lastAt: '2026-12-25T12:30:00Z' });
    const older = use('pub', { published: [1, 2], newest: 2, lastAt: '2026-12-25T12:10:00Z' });
    const behind = use('mike', { owner: mike, opened: [1], newest: 1, lastAt: '2026-12-25T09:00:00Z' });
    const publisher = use('ava', { used: [{ version: 1, purpose: 'fixtures' }], published: [2], newest: 2, lastAt: '2026-12-25T12:20:00Z' });
    const order = usesInOrder(resource('orders/export-example', 2, [ended, older, recent, behind, publisher])).map((u) => u.work.workId);
    expect(order).toEqual(['mike', 'sam', 'ava', 'pub', 'old']);
  });

  it('names publishers, inputs and sizes the way the page shows them', () => {
    const [version] = resource('x', 1, []).versions;
    expect(publisherLabel(version!, 'u-jeremy')).toBe('Your Claude Code');
    expect(publisherLabel(version!, 'u-mike')).toBe("jeremy's Claude Code");
    expect(publisherLabel({ publishedBy: mike, publishedByAgent: null }, 'u-jeremy')).toBe('mike');
    expect(publisherLabel({ publishedBy: null, publishedByAgent: null }, 'u-jeremy')).toBe('Someone who left');
    expect(
      inputsText([
        { name: 'orders/export-example', version: 1 },
        { name: 'api/orders-schema', version: 3 },
      ])
    ).toBe('v1 of orders/export-example and v3 of api/orders-schema');
    const path = (name: string, size: number) => ({ path: name, size, sha256: '0'.repeat(64) });
    expect(filesSummary({ files: [path('columns.md', 640)], totalSize: 640 })).toBe('1 file, 640 B');
    expect(filesSummary({ files: [path('rows.csv', 1203), path('columns.md', 640)], totalSize: 1843 })).toBe('2 files, 1.8 KB');
  });

  it('filters by every word of the query, in names and descriptions', () => {
    const orders = { ...resource('orders/export-example', 2, []), description: 'Example rows of the orders export' };
    const schema = { ...resource('api/orders-schema', 3, []), description: 'JSON Schema for the orders API' };
    const names = (query: string) => filterResources([orders, schema], query).map((r) => r.name);
    expect(names('')).toEqual(['orders/export-example', 'api/orders-schema']);
    expect(names('ORDERS')).toEqual(['orders/export-example', 'api/orders-schema']);
    expect(names('json orders')).toEqual(['api/orders-schema']);
    expect(names('orders/exp')).toEqual(['orders/export-example']);
    expect(names('refunds')).toEqual([]);
  });
});
