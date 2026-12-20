import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upgradeDatabase, type Query, type UpgradedDatabase } from './support/upgrade-db';

/** Upgrades a single-user database written before repositories had members. */
const LAST_SINGLE_USER_MIGRATION = 53;

const ids = {
  jeremy: '00000000-0000-4000-8000-000000000011',
  maya: '00000000-0000-4000-8000-000000000012',
  ledger: '00000000-0000-4000-8000-0000000000c1',
  console: '00000000-0000-4000-8000-0000000000c2',
  coded: '00000000-0000-4000-8000-0000000000d1',
  bare: '00000000-0000-4000-8000-0000000000d2',
  answered: '00000000-0000-4000-8000-0000000000a1',
  open: '00000000-0000-4000-8000-0000000000a2',
  expired: '00000000-0000-4000-8000-0000000000a3',
};

let upgraded: UpgradedDatabase;
const q: Query = (sql, params) => upgraded.q(sql, params);

async function seed(q: Query): Promise<void> {
  await q(
    `INSERT INTO users (id, email, username, password_hash) VALUES
      ($1, 'jeremy@example.com', 'jeremy', 'x'),
      ($2, 'maya@example.com', 'maya', 'x')`,
    [ids.jeremy, ids.maya]
  );
  await q(
    `INSERT INTO repositories (id, user_id, name, root_path, fingerprint) VALUES
      ($1, $3, 'ledger', '/tmp/ledger', 'f1'),
      ($2, $4, 'console', '/tmp/console', 'f2')`,
    [ids.ledger, ids.console, ids.jeremy, ids.maya]
  );
  await q(
    `INSERT INTO tasks (id, user_id, repository_id, number, title) VALUES
      ($1, $3, $4, 1, 'With code'),
      ($2, $5, NULL, 1, 'No code')`,
    [ids.coded, ids.bare, ids.jeremy, ids.ledger, ids.maya]
  );
  await q(
    `INSERT INTO human_requests (id, task_id, kind, status, answer, answered_at) VALUES
      ($1, $4, 'input', 'answered', '{"choice":"go"}', now()),
      ($2, $4, 'input', 'open', NULL, NULL),
      ($3, $5, 'input', 'expired', NULL, NULL)`,
    [ids.answered, ids.open, ids.expired, ids.coded, ids.bare]
  );
}

beforeAll(async () => {
  upgraded = await upgradeDatabase('swarmdev_migration_team', LAST_SINGLE_USER_MIGRATION, seed);
}, 60_000);

afterAll(async () => {
  await upgraded?.drop();
});

describe('upgrading a single-user database to repository members', () => {
  it('makes each repository owner its owner member and nobody else', async () => {
    const members = await q<{ repository_id: string; user_id: string; role: string }>(
      'SELECT repository_id, user_id, role FROM repository_members ORDER BY repository_id'
    );
    expect(members).toEqual([
      { repository_id: ids.ledger, user_id: ids.jeremy, role: 'owner' },
      { repository_id: ids.console, user_id: ids.maya, role: 'owner' },
    ]);
  });

  it('defaults merge approval to maintain', async () => {
    const rows = await q<{ merge_min_role: string }>('SELECT DISTINCT merge_min_role FROM repositories');
    expect(rows).toEqual([{ merge_min_role: 'maintain' }]);
  });

  it('credits every existing task to its owner as creator', async () => {
    const rows = await q<{ id: string; user_id: string; created_by: string }>(
      'SELECT id, user_id, created_by FROM tasks ORDER BY id'
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.created_by).toBe(row.user_id);
  });

  it('records the task owner as the answerer of answered requests only', async () => {
    const rows = await q<{ id: string; answered_by: string | null }>(
      'SELECT id, answered_by FROM human_requests ORDER BY id'
    );
    expect(rows).toEqual([
      { id: ids.answered, answered_by: ids.jeremy },
      { id: ids.open, answered_by: null },
      { id: ids.expired, answered_by: null },
    ]);
  });

  it('leaves presence unknown until a user is next seen', async () => {
    const rows = await q<{ last_seen_at: Date | null }>('SELECT last_seen_at FROM users');
    expect(rows.every((r) => r.last_seen_at === null)).toBe(true);
  });
});

describe('repository member constraints', () => {
  it('allows one owner and one row per person', async () => {
    await expect(
      q(`INSERT INTO repository_members (repository_id, user_id, role) VALUES ($1, $2, 'owner')`, [ids.ledger, ids.maya])
    ).rejects.toThrow(/repository_members_one_owner/);
    await q(`INSERT INTO repository_members (repository_id, user_id, role) VALUES ($1, $2, 'write')`, [ids.ledger, ids.maya]);
    await expect(
      q(`INSERT INTO repository_members (repository_id, user_id, role) VALUES ($1, $2, 'read')`, [ids.ledger, ids.maya])
    ).rejects.toThrow(/repository_members_repository_user/);
  });

  it('rejects unknown roles and an owner-only merge threshold', async () => {
    await expect(
      q(`INSERT INTO repository_members (repository_id, user_id, role) VALUES ($1, $2, 'guest')`, [ids.console, ids.jeremy])
    ).rejects.toThrow(/repository_members_role/);
    await expect(q(`UPDATE repositories SET merge_min_role = 'owner' WHERE id = $1`, [ids.ledger])).rejects.toThrow(
      /repositories_merge_min_role/
    );
  });

  it('drops members with their repository and keeps a task when its creator is deleted', async () => {
    await q('DELETE FROM repositories WHERE id = $1', [ids.console]);
    const left = await q('SELECT 1 FROM repository_members WHERE repository_id = $1', [ids.console]);
    expect(left).toHaveLength(0);

    await q('UPDATE tasks SET created_by = $1 WHERE id = $2', [ids.maya, ids.coded]);
    await q('DELETE FROM users WHERE id = $1', [ids.maya]);
    const [task] = await q<{ user_id: string; created_by: string | null }>(
      'SELECT user_id, created_by FROM tasks WHERE id = $1',
      [ids.coded]
    );
    expect(task).toEqual({ user_id: ids.jeremy, created_by: null });
  });
});
