import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import {
  agents,
  approvals,
  candidates,
  dispatches,
  findings,
  humanRequests,
  integrations,
  phaseTransitions,
  runs,
  signoffs,
  tasks,
  workspaces,
  type Agent,
  type HumanRequest,
} from '../src/db/schema';
import { createApp } from '../src/http/app';
import { getTaskSnapshot, submitDispatchReport, submitResult } from '../src/modules/control-plane/tools';
import { setTaskHostFactoryForTests } from '../src/modules/runs/task-run';
import { drainRunsForTests } from '../src/modules/runs/wake';
import { agentPhase } from '../src/modules/workshop/phases';
import { armCrashPointForTests } from '../src/modules/ownership/crash-points';
import { setPlatformRetryBackoffForTests } from '../src/modules/workshop/platform-ops';
import { checkInvariants, type InvariantId } from '../scripts/chaos/invariants';
import { git, initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';
import { scriptedHost } from './support/scripted-host';

/**
 * Delivery on a real repository: every member signs the same candidate, a
 * person approves it, and the platform merges it into the base branch. A
 * refusal goes back through triage and a fix; a base that moved is brought
 * in and the result signed again; a person's request for changes is fixed
 * before they approve.
 */
const app = createApp();
const T = 240_000;
let token = '';
let sandbox = '';
let counter = 0;
let names: [string, string] = ['', ''];
/** How each member signs, in order of their sign-offs; the last repeats, and signing is the default. */
let signing: Record<string, Record<string, unknown>[]> = {};
const signOffs: Record<string, number> = {};

const auth = () => ({ Authorization: `Bearer ${token}` });
const SIGN = { decision: 'sign' };

async function workshop(): Promise<{ taskId: string; ids: string[]; number: number; repoDir: string }> {
  counter += 1;
  names = [`Ship Lead ${counter}`, `Ship Peer ${counter}`];
  const repoDir = await initFixtureRepo(path.join(sandbox, `repo-${counter}`), { 'README.md': '# delivery\n' });
  const repo = await request(app).post('/api/repositories').set(auth()).send({ rootPath: repoDir });
  const ids: string[] = [];
  for (const name of names) ids.push((await request(app).post('/api/agents').set(auth()).send({ name, runtime: 'claude-code' })).body.agent.id);
  const task = await request(app)
    .post('/api/tasks')
    .set(auth())
    .send({ title: `Ship ${counter}`, playbook: 'build', repositoryId: repo.body.repository.id, leadAgentId: ids[0], memberAgentIds: ids });
  await request(app).post(`/api/tasks/${task.body.task.id}/start`).set(auth());
  await drainRunsForTests();
  return { taskId: task.body.task.id, ids, number: task.body.task.number, repoDir };
}

async function openRequest(taskId: string, kind: HumanRequest['kind']): Promise<HumanRequest | undefined> {
  const [row] = await db
    .select()
    .from(humanRequests)
    .where(and(eq(humanRequests.taskId, taskId), eq(humanRequests.kind, kind), eq(humanRequests.status, 'open')));
  return row;
}

async function answer(requestId: string, choice: string, note?: string) {
  const res = await request(app)
    .post(`/api/human-requests/${requestId}/answer`)
    .set(auth())
    .send({ choice, ...(note ? { note } : {}) });
  expect(res.status).toBe(200);
  await drainRunsForTests();
}

const phasesOf = async (taskId: string) =>
  (await db.select().from(phaseTransitions).where(eq(phaseTransitions.taskId, taskId)).orderBy(asc(phaseTransitions.createdAt))).map(
    (t) => `${t.toPhase}:${t.cycle}`
  );
const RUN_INVARIANTS: InvariantId[] = ['INV-1', 'INV-2', 'INV-3', 'INV-4', 'INV-5', 'INV-6', 'INV-7', 'INV-8', 'INV-9', 'INV-10'];
const violations = async (taskId: string) =>
  (await checkInvariants({ db: pool, cycleMs: 1_000, maxAttempts: 3, skip: RUN_INVARIANTS })).filter((v) => v.subject === taskId);

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  setPlatformRetryBackoffForTests(0);
  setTaskHostFactoryForTests((req) =>
    scriptedHost(async (turn) => {
      const [run] = await db.select().from(runs).where(and(eq(runs.status, 'running'), eq(runs.agentId, req.agent.id)));
      const [dispatch] = await db.select().from(dispatches).where(eq(dispatches.id, run!.dispatchId!));
      const [agent] = await db.select().from(agents).where(eq(agents.id, req.agent.id));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, run!.taskId!));
      const ctx = { run: run!, epoch: run!.ownerEpoch, agent: agent as Agent, task: task!, phase: dispatch!.phase };
      const tool = agentPhase(dispatch!.phase)!.reportTool;
      const key = dispatch!.packageKey;
      if (tool === 'submit_result') {
        const target = dispatch!.phase === 'fix' ? (key.startsWith('fix') ? 'api' : key.replace(/-fix\d+$/, '')) : key;
        fs.appendFileSync(path.join(turn.workspace, `${target}.txt`), dispatch!.phase === 'fix' ? `fixed by ${agent!.name}\n` : `${key} by ${agent!.name}\n`);
        await submitResult(ctx, `Done with ${key}.`);
      } else if (tool === 'submit_plan') {
        await submitDispatchReport(ctx, tool, {
          summary: 'Two packages.',
          packages: [
            { key: 'api', title: 'The api', owner: names[0], area: 'api.txt', dependsOn: [], acceptance: ['api.txt exists'] },
            { key: 'ui', title: 'The ui', owner: names[1], area: 'ui.txt', dependsOn: [], acceptance: ['ui.txt exists'] },
          ],
          integration: 'One file each.',
          verification: 'Read them.',
        });
      } else if (tool === 'submit_sign_off') {
        const n = (signOffs[agent!.name] = (signOffs[agent!.name] ?? 0) + 1);
        const plan = signing[agent!.name] ?? [SIGN];
        await submitDispatchReport(ctx, tool, plan[Math.min(n, plan.length) - 1]!);
      } else if (tool === 'submit_triage') {
        const snapshot = (await getTaskSnapshot(ctx)) as unknown as { workshop: { materials: { findings?: { id: string }[] } } };
        await submitDispatchReport(ctx, tool, { decisions: (snapshot.workshop.materials.findings ?? []).map((f) => ({ finding: f.id, decision: 'accept' })) });
      } else if (tool === 'submit_verification') {
        await submitDispatchReport(ctx, tool, { summary: 'Read my packages.' });
      } else if (tool === 'submit_plan_review') {
        await submitDispatchReport(ctx, tool, { verdict: 'approve' });
      } else {
        await submitDispatchReport(ctx, tool, { summary: 'Looked.' });
      }
      return { text: 'Done.' };
    })(req)
  );
  const reg = await request(app).post('/auth/register').send({
    email: 'workshop-delivery@example.com',
    username: 'workshopdelivery',
    password: 'a-strong-password',
  });
  token = reg.body.token;
  sandbox = makeSandbox('workshop-delivery');
});

afterEach(async () => {
  await drainRunsForTests();
  signing = {};
  for (const k of Object.keys(signOffs)) delete signOffs[k];
});

afterAll(() => {
  setTaskHostFactoryForTests(null);
  setPlatformRetryBackoffForTests(null);
  removeSandbox(sandbox);
});

describe('sign-off, approval and merge', () => {
  it('has every member sign, a person approve, and merges the very candidate into the base branch', { timeout: T }, async () => {
    const { taskId, ids, number, repoDir } = await workshop();
    const asked = await openRequest(taskId, 'approval');
    const [c] = await db.select().from(candidates).where(eq(candidates.taskId, taskId));
    expect(asked).toMatchObject({ payload: { candidateId: c!.id, version: 1, status: 'passed', knownIssues: 0 }, choices: ['approve', 'request_changes', 'stop'] });
    const signed = await db.select().from(signoffs).where(eq(signoffs.candidateId, c!.id));
    expect(signed.map((s) => s.agentId).sort()).toEqual([...ids].sort());
    // The legacy delivery endpoints are not for a workshop.
    const legacy = await request(app).post(`/api/tasks/${taskId}/workspace/merge`).set(auth()).send({});
    expect(legacy.status).toBe(409);
    expect(legacy.body.code).toBe('workshop_task');

    // What a person sees before approving: everything, with names, and the diffs from the repository.
    const view = (await request(app).get(`/api/tasks/${taskId}/workshop`).set(auth())).body.workshop;
    expect(view).toMatchObject({ playbook: 'build', phase: 'approval', cycle: 0, plan: { version: 1, summary: 'Two packages.' } });
    expect(view.members.map((m: { name: string; lead: boolean; activity: unknown }) => [m.name, m.lead, m.activity])).toEqual([
      [names[0], true, null],
      [names[1], false, null],
    ]);
    expect(view.packages.map((p: { key: string; status: string }) => [p.key, p.status])).toEqual([
      ['api', 'integrated'],
      ['ui', 'integrated'],
    ]);
    expect(view.candidates).toMatchObject([{ id: c!.id, version: 1, status: 'passed', checks: [] }]);
    expect(view.signoffs).toHaveLength(2);
    expect(view.reports.map((r: { purpose: string }) => r.purpose)).toEqual(
      expect.arrayContaining(['explore', 'plan', 'plan_review', 'build', 'verify', 'sign_off'])
    );
    const apiDiff = (await request(app).get(`/api/tasks/${taskId}/workshop/diff?package=api`).set(auth())).body;
    expect(apiDiff).toMatchObject({ truncated: false });
    expect(apiDiff.diff).toContain(`+api by ${names[0]}`);
    expect(apiDiff.diff).not.toContain('ui.txt');
    const whole = (await request(app).get(`/api/tasks/${taskId}/workshop/diff`).set(auth())).body;
    expect(whole.to).toBe(c!.commit);
    expect(whole.diff).toContain('api.txt');
    expect(whole.diff).toContain('ui.txt');

    await answer(asked!.id, 'approve', 'Looks good.');
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task).toMatchObject({ phase: 'done', status: 'done' });
    expect(await phasesOf(taskId)).toEqual(['brief:0', 'explore:0', 'plan:0', 'plan_review:0', 'build:0', 'check:0', 'verify:0', 'sign_off:0', 'approval:0', 'merge:0', 'done:0']);

    // main has a merge whose integration side is the candidate itself.
    const head = await git(repoDir, 'rev-parse', 'main');
    expect(await git(repoDir, 'rev-parse', `${head}^2`)).toBe(c!.commit);
    expect(await git(repoDir, 'rev-parse', `${head}^{tree}`)).toBe(c!.treeId);
    expect(await git(repoDir, 'show', 'main:api.txt')).toBe(`api by ${names[0]}`);
    expect(await git(repoDir, 'show', 'main:ui.txt')).toBe(`ui by ${names[1]}`);
    expect((await db.select().from(candidates).where(eq(candidates.id, c!.id)))[0]!.status).toBe('merged');
    const [approval] = await db.select().from(approvals).where(eq(approvals.candidateId, c!.id));
    expect(approval).toMatchObject({ decision: 'approved', body: 'Looks good.' });

    // The integration worktree is merged and gone; the members' and check worktrees are cleaned up.
    const trees = await db.select().from(workspaces).where(eq(workspaces.taskId, taskId));
    const integration = trees.find((w) => w.kind === 'integration')!;
    expect(integration.status).toBe('merged');
    expect(fs.existsSync(integration.worktreePath)).toBe(false);
    expect(trees.filter((w) => w.kind !== 'integration').map((w) => w.status)).toEqual(['abandoned', 'abandoned']);
    expect(await git(repoDir, 'rev-parse', '--verify', `loxo/t${number}/integration`)).toBe(c!.commit);
    expect(await violations(taskId)).toEqual([]);
  });

  it('sends a refusal back through triage and a fix, and asks for approval once both sign the new candidate', { timeout: T }, async () => {
    signing = {
      // The peer refuses the first candidate with a new finding, then signs.
      [`Ship Peer ${counter + 1}`]: [
        { decision: 'refuse', raise: { package: 'api', severity: 'blocker', title: 'api.txt is unsigned', body: 'Add a sign line.' } },
        SIGN,
      ],
    };
    const { taskId, ids } = await workshop();
    expect(await phasesOf(taskId)).toEqual([
      'brief:0', 'explore:0', 'plan:0', 'plan_review:0', 'build:0', 'check:0', 'verify:0', 'sign_off:0',
      'triage:0', 'fix:1', 'check:1', 'verify:1', 'sign_off:1', 'approval:1',
    ]);
    const [raised] = await db.select().from(findings).where(eq(findings.taskId, taskId));
    expect(raised).toMatchObject({ source: 'sign_off', authorAgentId: ids[1], packageKey: 'api', status: 'fixed' });
    const [, c2] = await db.select().from(candidates).where(eq(candidates.taskId, taskId)).orderBy(asc(candidates.version));
    expect((await db.select().from(signoffs).where(eq(signoffs.candidateId, c2!.id))).length).toBe(2);
    expect((await openRequest(taskId, 'approval'))!.payload).toMatchObject({ candidateId: c2!.id, version: 2 });
  });

  it('brings in a base that moved before the merge, has the result signed again, then merges it', { timeout: T }, async () => {
    const { taskId, repoDir } = await workshop();
    const first = await openRequest(taskId, 'approval');
    // Someone pushes to main meanwhile.
    fs.writeFileSync(path.join(repoDir, 'changelog.txt'), 'outside the workshop\n');
    await git(repoDir, 'add', 'changelog.txt');
    await git(repoDir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'outside change');
    const outside = await git(repoDir, 'rev-parse', 'main');

    await answer(first!.id, 'approve');
    const [c1, c2] = await db.select().from(candidates).where(eq(candidates.taskId, taskId)).orderBy(asc(candidates.version));
    expect(c1!.status).toBe('void');
    expect(c2).toMatchObject({ status: 'passed', cycle: 0 });
    const brought = await db.select().from(integrations).where(and(eq(integrations.taskId, taskId), eq(integrations.packageKey, 'base:main')));
    expect(brought).toHaveLength(1);
    const second = await openRequest(taskId, 'approval');
    expect(second!.payload).toMatchObject({ candidateId: c2!.id });

    await answer(second!.id, 'approve');
    expect((await db.select().from(tasks).where(eq(tasks.id, taskId)))[0]!.phase).toBe('done');
    const head = await git(repoDir, 'rev-parse', 'main');
    expect(await git(repoDir, 'rev-parse', `${head}^1`)).toBe(outside);
    expect(await git(repoDir, 'rev-parse', `${head}^2`)).toBe(c2!.commit);
    expect(await git(repoDir, 'show', 'main:changelog.txt')).toBe('outside the workshop');
    expect(await violations(taskId)).toEqual([]);
  });

  it('merges once when the merge landed but its run died before recording it', { timeout: T }, async () => {
    const { taskId, repoDir } = await workshop();
    const asked = await openRequest(taskId, 'approval');
    const before = await git(repoDir, 'rev-parse', 'main');
    let crashed = 0;
    const disarm = armCrashPointForTests('merge.after_merge', () => {
      crashed += 1;
      disarm();
      throw new Error('crash point merge.after_merge');
    });
    try {
      await answer(asked!.id, 'approve');
    } finally {
      disarm();
    }
    expect(crashed).toBe(1);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task!.phase).toBe('done');
    const [c] = await db.select().from(candidates).where(eq(candidates.taskId, taskId));
    // One merge, by the first attempt; the retry found the candidate already in the base.
    const head = await git(repoDir, 'rev-parse', 'main');
    expect(await git(repoDir, 'rev-parse', `${head}^1`)).toBe(before);
    expect(await git(repoDir, 'rev-parse', `${head}^2`)).toBe(c!.commit);
    expect(c!.status).toBe('merged');
    expect(await violations(taskId)).toEqual([]);
  });

  it('voids a candidate whose integration worktree was changed by hand, and asks a person before checking again', { timeout: T }, async () => {
    const { taskId } = await workshop();
    const first = await openRequest(taskId, 'approval');
    const [integration] = await db.select().from(workspaces).where(and(eq(workspaces.taskId, taskId), eq(workspaces.kind, 'integration')));
    const stray = path.join(integration!.worktreePath, 'edited-by-hand.txt');
    fs.writeFileSync(stray, 'not from the workshop\n');

    await answer(first!.id, 'approve');
    const [c1] = await db.select().from(candidates).where(eq(candidates.taskId, taskId)).orderBy(asc(candidates.version));
    expect(c1!.status).toBe('void');
    // Nothing was merged; the changed worktree cannot be a candidate, so a person decides.
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task!.phase).toBe('check');
    const stuck = await openRequest(taskId, 'engine_error');
    expect(stuck!.payload).toMatchObject({ operation: 'record_candidate' });

    fs.rmSync(stray);
    await answer(stuck!.id, 'retry');
    const second = await openRequest(taskId, 'approval');
    const [, c2] = await db.select().from(candidates).where(eq(candidates.taskId, taskId)).orderBy(asc(candidates.version));
    expect(second!.payload).toMatchObject({ candidateId: c2!.id, version: 2 });
    expect((await db.select().from(signoffs).where(eq(signoffs.candidateId, c2!.id))).length).toBe(2);
  });

  it("fixes a person's request for changes before asking again, and stops on request", { timeout: T }, async () => {
    const { taskId, ids } = await workshop();
    const first = await openRequest(taskId, 'approval');
    await answer(first!.id, 'request_changes', 'Mention the release in api.txt.');
    const [asked] = await db.select().from(findings).where(and(eq(findings.taskId, taskId), eq(findings.source, 'person')));
    expect(asked).toMatchObject({ requestId: first!.id, status: 'fixed', body: 'Mention the release in api.txt.', title: 'Changes requested before approval' });
    const second = await openRequest(taskId, 'approval');
    expect(second!.payload).toMatchObject({ version: 2 });
    // The answer and the move it causes read the same clock, so a timeline never shows the move first.
    const [answered] = await db.select().from(humanRequests).where(eq(humanRequests.id, first!.id));
    const [fixMove] = await db
      .select()
      .from(phaseTransitions)
      .where(and(eq(phaseTransitions.taskId, taskId), eq(phaseTransitions.toPhase, 'fix'), eq(phaseTransitions.cycle, 1)));
    expect(answered!.answeredAt!.getTime()).toBeLessThanOrEqual(fixMove!.createdAt.getTime());
    // No member raised it, so no one verifies again; both sign the fixed candidate.
    expect(await phasesOf(taskId)).toEqual(expect.arrayContaining(['approval:0', 'fix:1', 'check:1', 'verify:1', 'sign_off:1', 'approval:1']));
    expect(
      (await db.select().from(dispatches).where(and(eq(dispatches.taskId, taskId), eq(dispatches.purpose, 'verify'), eq(dispatches.cycle, 1)))).length
    ).toBe(0);
    expect(ids).toHaveLength(2);

    const stopped = await request(app).post(`/api/tasks/${taskId}/stop`).set(auth());
    expect(stopped.status).toBe(200);
    expect(stopped.body.task.phase).toBe('stopped');
    expect((await request(app).post(`/api/tasks/${taskId}/stop`).set(auth())).body.code).toBe('workshop_finished');
  });
});
