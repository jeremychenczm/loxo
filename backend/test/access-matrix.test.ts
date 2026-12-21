import { eq } from 'drizzle-orm';
import type { Router } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import {
  agents,
  humanRequests,
  repositories,
  repositoryMembers,
  runs,
  tasks,
  users,
  type HumanRequestKind,
  type MergeMinRole,
  type Run,
} from '../src/db/schema';
import { API_MOUNTS, createApp } from '../src/http/app';
import { HttpError } from '../src/http/errors';
import {
  authorizeFrame,
  authorizeRepository,
  authorizeRequest,
  authorizeTask,
  authorizeTool,
} from '../src/modules/access/access.service';
import { actionsForRoute, ROUTE_RULES, type RepositoryAction } from '../src/modules/access/policy';
import { CONTROL_PLANE_TOOLS } from '../src/modules/control-plane/names';

/**
 * The permission matrix, written out from the plan's role tables rather than
 * derived from the policy module, so the two are checked against each other.
 */

type Who = 'owner' | 'admin' | 'maintainer' | 'writer' | 'reader' | 'outsider';
const PEOPLE: Who[] = ['owner', 'admin', 'maintainer', 'writer', 'reader', 'outsider'];
const ROLE_OF: Record<Exclude<Who, 'outsider'>, string> = {
  owner: 'owner',
  admin: 'admin',
  maintainer: 'maintain',
  writer: 'write',
  reader: 'read',
};

const id: Record<Who, string> = {} as Record<Who, string>;
let repositoryId = '';
/** Created by the writer, so the writer is its creator. */
let writersTask = '';
/** Created by someone who has since been demoted to read. */
let readersTask = '';
/** Not on a repository; belongs to the writer alone. */
let bareTask = '';
let writersRun: Run;

type Outcome = 'allow' | 'deny' | 'hidden';

async function outcome(check: () => Promise<unknown>): Promise<Outcome> {
  try {
    await check();
    return 'allow';
  } catch (error) {
    if (error instanceof HttpError && error.status === 403) return 'deny';
    if (error instanceof HttpError && error.status === 404) return 'hidden';
    throw error;
  }
}

/** Expected outcome for everyone: allowed set, then members outside it are denied and outsiders never see it. */
function expected(allowed: Who[]): Record<Who, Outcome> {
  return Object.fromEntries(
    PEOPLE.map((who) => [who, allowed.includes(who) ? 'allow' : who === 'outsider' ? 'hidden' : 'deny'])
  ) as Record<Who, Outcome>;
}

const AT_LEAST: Record<string, Who[]> = {
  read: ['owner', 'admin', 'maintainer', 'writer', 'reader'],
  write: ['owner', 'admin', 'maintainer', 'writer'],
  maintain: ['owner', 'admin', 'maintainer'],
  admin: ['owner', 'admin'],
  owner: ['owner'],
};

async function setMergeMinRole(role: MergeMinRole): Promise<void> {
  await db.update(repositories).set({ mergeMinRole: role }).where(eq(repositories.id, repositoryId));
}

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  for (const who of PEOPLE) {
    const [row] = await db
      .insert(users)
      .values({ email: `${who}@access.test`, username: `access-${who}`, passwordHash: 'x' })
      .returning();
    id[who] = row!.id;
  }
  const [repo] = await db
    .insert(repositories)
    .values({ userId: id.owner, name: 'ledger', rootPath: '/nonexistent/access-ledger', fingerprint: 'f' })
    .returning();
  repositoryId = repo!.id;
  for (const who of PEOPLE) {
    if (who === 'outsider') continue;
    await db.insert(repositoryMembers).values({ repositoryId, userId: id[who], role: ROLE_OF[who] as never });
  }
  const [a, b, c] = await db
    .insert(tasks)
    .values([
      { userId: id.owner, createdBy: id.writer, repositoryId, number: 1, title: 'By the writer' },
      { userId: id.owner, createdBy: id.reader, repositoryId, number: 2, title: 'By a demoted member' },
      { userId: id.writer, createdBy: id.writer, repositoryId: null, number: 1, title: 'No repository' },
    ])
    .returning();
  writersTask = a!.id;
  readersTask = b!.id;
  bareTask = c!.id;
  const [agent] = await db.insert(agents).values({ userId: id.writer, name: 'Codex', runtime: 'api' }).returning();
  const [run] = await db
    .insert(runs)
    .values({ userId: id.owner, agentId: agent!.id, agentName: 'Codex', taskId: writersTask, trigger: 'manual', status: 'succeeded' })
    .returning();
  writersRun = run!;
});

afterAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
});

/** Repository actions and the least role each needs, per the plan's role table. */
const REPOSITORY_EXPECTATIONS: Record<Exclude<RepositoryAction, 'approve_merge' | 'edit_task' | 'manage_task'>, Who[]> = {
  view: AT_LEAST.read!,
  create_task: AT_LEAST.write!,
  speak: AT_LEAST.write!,
  advance_task: AT_LEAST.write!,
  review: AT_LEAST.write!,
  pool_own_agent: AT_LEAST.write!,
  change_default_branch: AT_LEAST.maintain!,
  change_settings: AT_LEAST.admin!,
  manage_members: AT_LEAST.admin!,
  delete_repository: AT_LEAST.owner!,
};

describe('repository actions by role', () => {
  for (const [action, allowed] of Object.entries(REPOSITORY_EXPECTATIONS)) {
    it(`${action}: ${allowed.join(', ')}`, async () => {
      for (const who of PEOPLE) {
        const got = await outcome(() => authorizeRepository(id[who], repositoryId, action as RepositoryAction));
        expect({ who, got }).toEqual({ who, got: expected(allowed)[who] });
      }
    });
  }

  it('hides a repository that does not exist', async () => {
    expect(await outcome(() => authorizeRepository(id.owner, '00000000-0000-4000-8000-000000000000', 'view'))).toBe('hidden');
  });
});

describe('task actions by role', () => {
  it('lets members at or above maintain, or the creator with write, manage and edit a task', async () => {
    for (const action of ['manage_task', 'edit_task'] as const) {
      for (const who of PEOPLE) {
        const got = await outcome(() => authorizeTask(id[who], writersTask, action));
        expect({ action, who, got }).toEqual({ action, who, got: expected([...AT_LEAST.maintain!, 'writer'])[who] });
      }
    }
  });

  it('does not let a creator demoted to read manage the task', async () => {
    for (const who of PEOPLE) {
      const got = await outcome(() => authorizeTask(id[who], readersTask, 'manage_task'));
      expect({ who, got }).toEqual({ who, got: expected(AT_LEAST.maintain!)[who] });
    }
  });

  it('applies the repository role to task actions', async () => {
    for (const [action, allowed] of [
      ['view', AT_LEAST.read],
      ['speak', AT_LEAST.write],
      ['advance_task', AT_LEAST.write],
    ] as const) {
      for (const who of PEOPLE) {
        const got = await outcome(() => authorizeTask(id[who], writersTask, action));
        expect({ action, who, got }).toEqual({ action, who, got: expected([...allowed!])[who] });
      }
    }
  });

  it('keeps a task with no repository to its creator', async () => {
    for (const who of PEOPLE) {
      const got = await outcome(() => authorizeTask(id[who], bareTask, 'manage_task'));
      expect({ who, got }).toEqual({ who, got: who === 'writer' ? 'allow' : 'hidden' });
    }
  });

  it('approves a merge at the repository threshold, and the owner always', async () => {
    const thresholds: [MergeMinRole, Who[]][] = [
      ['write', AT_LEAST.write!],
      ['maintain', AT_LEAST.maintain!],
      ['admin', AT_LEAST.admin!],
    ];
    for (const [threshold, allowed] of thresholds) {
      await setMergeMinRole(threshold);
      for (const who of PEOPLE) {
        const got = await outcome(() => authorizeTask(id[who], writersTask, 'approve_merge'));
        expect({ threshold, who, got }).toEqual({ threshold, who, got: expected(allowed)[who] });
      }
    }
    await setMergeMinRole('maintain');
  });
});

/** Who may answer each kind with each choice, per the plan's request table. */
type Rule = 'write' | 'maintain-or-creator' | 'merge' | 'agent-owner' | 'nobody';
const REQUEST_EXPECTATIONS: Record<HumanRequestKind, Record<string, Rule>> = {
  input: { 'any text': 'write' },
  permission: { allow: 'agent-owner', deny: 'agent-owner' },
  retry: { continue: 'write', discard: 'maintain-or-creator', stop: 'maintain-or-creator' },
  budget: { anything: 'nobody' },
  base_drift: { retry: 'write', stop: 'maintain-or-creator' },
  member_failed: { retry: 'write', skip: 'maintain-or-creator', stop: 'maintain-or-creator' },
  engine_error: { retry: 'write', stop: 'maintain-or-creator' },
  plan_dispute: { proceed: 'write', stop: 'maintain-or-creator' },
  package_blocked: {
    retry: 'write',
    proceed: 'write',
    skip: 'maintain-or-creator',
    stop: 'maintain-or-creator',
    'reassign:00000000-0000-4000-8000-0000000000aa': 'maintain-or-creator',
  },
  workspace_recovery: { keep: 'write', discard: 'maintain-or-creator', stop: 'maintain-or-creator' },
  fix_limit: { another_round: 'write', sign_off: 'write', stop: 'maintain-or-creator' },
  approval: { approve: 'merge', request_changes: 'write', stop: 'maintain-or-creator' },
};

const ALLOWED_BY_RULE: Record<Rule, Who[]> = {
  write: AT_LEAST.write!,
  'maintain-or-creator': [...AT_LEAST.maintain!, 'writer'],
  merge: AT_LEAST.maintain!,
  'agent-owner': ['writer'],
  nobody: [],
};

describe('answering requests by kind, choice and role', () => {
  for (const [kind, choices] of Object.entries(REQUEST_EXPECTATIONS) as [HumanRequestKind, Record<string, Rule>][]) {
    for (const [choice, rule] of Object.entries(choices)) {
      it(`${kind} / ${choice}: ${rule}`, async () => {
        const offered = kind === 'input' ? [] : Object.keys(choices);
        const [request] = await db
          .insert(humanRequests)
          .values({
            taskId: writersTask,
            kind,
            choices: offered,
            runId: kind === 'permission' ? writersRun.id : null,
          })
          .returning();
        for (const who of PEOPLE) {
          const got = await outcome(() => authorizeRequest(id[who], request!.id, choice));
          expect({ who, got }).toEqual({ who, got: expected(ALLOWED_BY_RULE[rule])[who] });
        }
      });
    }
  }

  it('turns down a choice the request does not offer before checking roles', async () => {
    const [request] = await db
      .insert(humanRequests)
      .values({ taskId: writersTask, kind: 'engine_error', choices: ['retry', 'stop'] })
      .returning();
    await expect(authorizeRequest(id.owner, request!.id, 'discard')).rejects.toMatchObject({ status: 400 });
  });

  it('hides requests on tasks the person cannot see', async () => {
    const [request] = await db.insert(humanRequests).values({ taskId: bareTask, kind: 'input' }).returning();
    expect(await outcome(() => authorizeRequest(id.owner, request!.id, 'hello'))).toBe('hidden');
    expect(await outcome(() => authorizeRequest(id.writer, request!.id, 'hello'))).toBe('allow');
  });
});

describe('control plane tools', () => {
  const legacy = { trigger: 'manual', dispatchId: null } as Pick<Run, 'trigger' | 'dispatchId'>;
  const workshop = { trigger: 'dispatch', dispatchId: '00000000-0000-4000-8000-0000000000dd' } as Pick<Run, 'trigger' | 'dispatchId'>;

  it('allows exactly the tools the run is offered', () => {
    const allowed = (run: Pick<Run, 'trigger' | 'dispatchId'>, phase: Parameters<typeof authorizeTool>[1]) =>
      CONTROL_PLANE_TOOLS.filter((tool) => {
        try {
          authorizeTool(run, phase, tool);
          return true;
        } catch {
          return false;
        }
      });
    expect(allowed(legacy, null)).toEqual(['get_task', 'comment_on_task', 'ask_blocker', 'submit_result']);
    expect(allowed(workshop, 'explore')).toEqual(['get_task', 'submit_exploration']);
    expect(allowed(workshop, 'plan')).toEqual(['get_task', 'comment_on_task', 'ask_blocker', 'submit_plan']);
    expect(allowed(workshop, 'verify')).toEqual(['get_task', 'submit_verification']);
  });

  it('refuses a tool the control plane does not have', () => {
    expect(() => authorizeTool(legacy, null, 'delete_repository' as never)).toThrow(HttpError);
  });
});

describe('websocket frames', () => {
  it('lets members subscribe to a task they can see, and nobody else', async () => {
    for (const who of PEOPLE) {
      const got = await outcome(() => authorizeFrame(id[who], { type: 'task.subscribe', taskId: writersTask }));
      expect({ who, got }).toEqual({ who, got: expected(AT_LEAST.read!)[who] });
    }
  });

  it('always allows ping and leaving a subscription, and refuses unknown frames', async () => {
    expect(await outcome(() => authorizeFrame(id.outsider, { type: 'ping' }))).toBe('allow');
    expect(await outcome(() => authorizeFrame(id.outsider, { type: 'task.unsubscribe', taskId: writersTask }))).toBe('allow');
    expect(await outcome(() => authorizeFrame(id.owner, { type: 'task.delete', taskId: writersTask }))).toBe('deny');
  });
});

/**
 * Member, invite and server-settings routes: who gets past the guard, per the
 * plan's role table. The finer limits (role caps, the owner, oneself) are
 * covered over HTTP in team-members and team-invites.
 */
const MEMBERSHIP_ROUTES: Record<string, Who[] | 'public' | 'signed_in'> = {
  'GET /api/repositories/:id/members': AT_LEAST.read!,
  'PATCH /api/repositories/:id/members/:userId': AT_LEAST.admin!,
  'DELETE /api/repositories/:id/members/:userId': AT_LEAST.admin!,
  'POST /api/repositories/:id/leave': AT_LEAST.read!,
  'GET /api/repositories/:id/invites': AT_LEAST.admin!,
  'POST /api/repositories/:id/invites': AT_LEAST.admin!,
  'DELETE /api/repositories/:id/invites/:inviteId': AT_LEAST.admin!,
  'GET /api/invites/:token': 'public',
  'POST /api/invites/:token/accept': 'signed_in',
  'GET /auth/server': 'public',
};

describe('member, invite and server-settings routes', () => {
  for (const [route, allowed] of Object.entries(MEMBERSHIP_ROUTES)) {
    it(`${route}: ${Array.isArray(allowed) ? allowed.join(', ') : allowed}`, async () => {
      const rule = ROUTE_RULES[route];
      if (allowed === 'public') {
        expect(rule).toEqual({ access: 'public' });
        return;
      }
      if (allowed === 'signed_in') {
        expect(rule).toEqual({ access: 'invite_link' });
        return;
      }
      expect(rule?.access).toBe('repository');
      for (const who of PEOPLE) {
        const got = await outcome(async () => {
          for (const action of actionsForRoute(rule!, { role: 'read' })) {
            await authorizeRepository(id[who], repositoryId, action);
          }
        });
        expect({ who, got }).toEqual({ who, got: expected(allowed)[who] });
      }
    });
  }
});

describe('route registry', () => {
  function registeredRoutes(): string[] {
    const app = createApp() as unknown as { _router: { stack: Layer[] } };
    type Layer = { route?: { path: string; methods: Record<string, boolean> } };
    const keys = (prefix: string, stack: Layer[]) =>
      stack.flatMap((layer) =>
        layer.route
          ? Object.keys(layer.route.methods).map(
              (m) => `${m === '_all' ? 'ALL' : m.toUpperCase()} ${prefix}${layer.route!.path === '/' && prefix ? '' : layer.route!.path}`
            )
          : []
      );
    return [
      ...keys('', app._router.stack),
      ...API_MOUNTS.flatMap(([prefix, router]) => keys(prefix, (router as Router & { stack: Layer[] }).stack)),
    ].sort();
  }

  it('has a rule for every route the app serves, and no rule for a route it does not', () => {
    const served = registeredRoutes();
    expect(served.length).toBeGreaterThan(50);
    expect(served.filter((route) => !(route in ROUTE_RULES))).toEqual([]);
    expect(Object.keys(ROUTE_RULES).filter((route) => !served.includes(route))).toEqual([]);
  });
});
