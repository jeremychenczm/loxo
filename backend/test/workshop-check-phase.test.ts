import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq, gt } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import {
  agents,
  candidates,
  checkRuns,
  dispatches,
  findings,
  humanRequests,
  phaseTransitions,
  runs,
  tasks,
  workPackages,
  workspaces,
  type Agent,
} from '../src/db/schema';
import { createApp } from '../src/http/app';
import { submitDispatchReport, submitResult } from '../src/modules/control-plane/tools';
import { setTaskHostFactoryForTests } from '../src/modules/runs/task-run';
import { drainRunsForTests } from '../src/modules/runs/wake';
import { agentPhase } from '../src/modules/workshop/phases';
import { setPlatformRetryBackoffForTests } from '../src/modules/workshop/platform-ops';
import { git, initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';
import { scriptedHost } from './support/scripted-host';

/**
 * Once every package is in, the workshop takes the integration head as its
 * candidate and runs the repository's checks against it itself: a passing
 * candidate goes on to Verify, a failing one to Fix with the failures as
 * findings.
 */
const app = createApp();
const T = 120_000;
let token = '';
let sandbox = '';
let counter = 0;
let owner = '';

const auth = () => ({ Authorization: `Bearer ${token}` });
const node = (code: string) => `node -e "${code}"`;

async function workshopWithChecks(check: string): Promise<string> {
  counter += 1;
  const repoDir = await initFixtureRepo(path.join(sandbox, `repo-${counter}`), { 'README.md': '# check phase\n' });
  const repo = await request(app)
    .post('/api/repositories')
    .set(auth())
    .send({ rootPath: repoDir, checks: [{ name: 'api-present', command: node(check), timeoutSeconds: 60 }] });
  expect(repo.status).toBe(201);
  const ids: string[] = [];
  for (const name of [`Check Lead ${counter}`, `Check Peer ${counter}`]) {
    ids.push((await request(app).post('/api/agents').set(auth()).send({ name, runtime: 'claude-code' })).body.agent.id);
  }
  owner = `Check Peer ${counter}`;
  const task = await request(app)
    .post('/api/tasks')
    .set(auth())
    .send({ title: `Check phase ${counter}`, playbook: 'build', repositoryId: repo.body.repository.id, leadAgentId: ids[0], memberAgentIds: ids });
  await request(app).post(`/api/tasks/${task.body.task.id}/start`).set(auth());
  await drainRunsForTests();
  return task.body.task.id;
}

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
      if (tool === 'submit_result') {
        fs.writeFileSync(path.join(turn.workspace, 'api.txt'), 'the api\n');
        await submitResult(ctx, 'Built api.');
      } else if (tool === 'submit_plan') {
        await submitDispatchReport(ctx, tool, {
          summary: 'One package.',
          packages: [{ key: 'api', title: 'The api', owner, area: 'api.txt', dependsOn: [], acceptance: ['api.txt exists'] }],
          integration: 'Nothing to fit.',
          verification: 'The api-present check.',
        });
      } else if (tool === 'submit_plan_review') {
        await submitDispatchReport(ctx, tool, { verdict: 'approve' });
      } else if (tool === 'submit_exploration') {
        await submitDispatchReport(ctx, tool, { summary: 'Looked.' });
      }
      return { text: 'Done.' };
    })(req)
  );
  const reg = await request(app).post('/auth/register').send({
    email: 'workshop-check-phase@example.com',
    username: 'workshopcheckphase',
    password: 'a-strong-password',
  });
  token = reg.body.token;
  sandbox = makeSandbox('workshop-check-phase');
});

afterEach(async () => {
  await drainRunsForTests();
});

afterAll(() => {
  setTaskHostFactoryForTests(null);
  setPlatformRetryBackoffForTests(null);
  removeSandbox(sandbox);
});

describe('the check phase', () => {
  it('checks the integration head once every package is in, and goes on to Verify when the checks pass', { timeout: T }, async () => {
    const taskId = await workshopWithChecks("require('fs').statSync('api.txt')");
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task!.phase).toBe('verify');
    const [integration] = await db.select().from(workspaces).where(and(eq(workspaces.taskId, taskId), eq(workspaces.kind, 'integration')));
    const [c] = await db.select().from(candidates).where(eq(candidates.taskId, taskId));
    expect(c).toMatchObject({ version: 1, cycle: 0, status: 'passed', commit: await git(integration!.worktreePath, 'rev-parse', 'HEAD') });
    const [check] = await db.select().from(checkRuns).where(eq(checkRuns.candidateId, c!.id));
    expect(check).toMatchObject({ name: 'api-present', status: 'passed', exitCode: 0 });
    const [toVerify] = await db
      .select()
      .from(phaseTransitions)
      .where(and(eq(phaseTransitions.taskId, taskId), eq(phaseTransitions.toPhase, 'verify')));
    expect(toVerify!.cause).toEqual({ settled: 'check', candidate: 1 });
  });

  it('sends a failing candidate to Fix cycle after cycle, then asks a person once the fix cycles run out', { timeout: T }, async () => {
    // Nothing the members do makes this check pass.
    const taskId = await workshopWithChecks("require('fs').statSync('docs.txt')");
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task).toMatchObject({ phase: 'check', cycle: 3 });
    const transitions = await db.select().from(phaseTransitions).where(eq(phaseTransitions.taskId, taskId)).orderBy(asc(phaseTransitions.createdAt));
    expect(transitions.slice(5).map((t) => `${t.toPhase}:${t.cycle}`)).toEqual(['check:0', 'fix:1', 'check:1', 'fix:2', 'check:2', 'fix:3', 'check:3']);
    const versions = await db.select().from(candidates).where(eq(candidates.taskId, taskId)).orderBy(asc(candidates.version));
    expect(versions.map((c) => [c.cycle, c.status])).toEqual([
      [0, 'failed'],
      [1, 'failed'],
      [2, 'failed'],
      [3, 'failed'],
    ]);
    // Each failure was a finding fixed by the next cycle's package for the lead; the last is still open to fix.
    const raised = await db.select().from(findings).where(eq(findings.taskId, taskId)).orderBy(asc(findings.cycle));
    expect(raised.map((f) => [f.cycle, f.source, f.status])).toEqual([
      [0, 'check', 'fixed'],
      [1, 'check', 'fixed'],
      [2, 'check', 'fixed'],
      [3, 'check', 'accepted'],
    ]);
    expect(raised[0]!.body).toContain('docs.txt');
    const fixes = await db.select().from(workPackages).where(and(eq(workPackages.taskId, taskId), gt(workPackages.cycle, 0))).orderBy(asc(workPackages.cycle));
    expect(fixes.map((p) => [p.key, p.status])).toEqual([
      ['fix1', 'integrated'],
      ['fix2', 'integrated'],
      ['fix3', 'integrated'],
    ]);
    const [limit] = await db.select().from(humanRequests).where(and(eq(humanRequests.taskId, taskId), eq(humanRequests.status, 'open')));
    expect(limit).toMatchObject({ kind: 'fix_limit', payload: { cycle: 3, accepted: 1 }, choices: ['another_round', 'sign_off', 'stop'] });
  });
});
