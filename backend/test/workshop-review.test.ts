import fs from 'node:fs';
import path from 'node:path';
import { and, asc, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import {
  agents,
  candidates,
  dispatches,
  findings,
  phaseTransitions,
  runs,
  tasks,
  workPackages,
  workspaces,
  type Agent,
} from '../src/db/schema';
import { createApp } from '../src/http/app';
import { getTaskSnapshot, submitDispatchReport, submitResult } from '../src/modules/control-plane/tools';
import { setTaskHostFactoryForTests } from '../src/modules/runs/task-run';
import { drainRunsForTests } from '../src/modules/runs/wake';
import { setWorkshopPhaseLimitForTests } from '../src/modules/workshop/advance';
import { agentPhase } from '../src/modules/workshop/phases';
import { setPlatformRetryBackoffForTests } from '../src/modules/workshop/platform-ops';
import { git, initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';
import { scriptedHost } from './support/scripted-host';

/**
 * Review on a real repository: each member verifies the packages they did
 * not write against the candidate, the lead triages what they found, the
 * owner fixes the accepted findings in a fix package from the integration
 * head, and after the checks pass again only the member whose finding was
 * fixed verifies again. A failing check goes to Fix directly.
 */
const app = createApp();
const T = 180_000;
let token = '';
let sandbox = '';
let counter = 0;
let names: [string, string] = ['', ''];
/** What the peer finds on its first verification. */
let peerFinds: { package: string; severity: 'major'; title: string; body: string }[] = [];
const seen: { member: string; phase: string; purpose: string; cycle: number; prompt: string; head: string; materials: Record<string, unknown> }[] = [];

const auth = () => ({ Authorization: `Bearer ${token}` });
const node = (code: string) => `node -e "${code}"`;

async function workshop(checks: { name: string; command: string; timeoutSeconds: number }[] = []): Promise<{ taskId: string; ids: string[]; number: number }> {
  counter += 1;
  names = [`Review Lead ${counter}`, `Review Peer ${counter}`];
  const repoDir = await initFixtureRepo(path.join(sandbox, `repo-${counter}`), { 'README.md': '# review\n' });
  const repo = await request(app).post('/api/repositories').set(auth()).send({ rootPath: repoDir, checks });
  const ids: string[] = [];
  for (const name of names) ids.push((await request(app).post('/api/agents').set(auth()).send({ name, runtime: 'claude-code' })).body.agent.id);
  const task = await request(app)
    .post('/api/tasks')
    .set(auth())
    .send({ title: `Review ${counter}`, playbook: 'build', repositoryId: repo.body.repository.id, leadAgentId: ids[0], memberAgentIds: ids });
  await request(app).post(`/api/tasks/${task.body.task.id}/start`).set(auth());
  await drainRunsForTests();
  return { taskId: task.body.task.id, ids, number: task.body.task.number };
}

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  setWorkshopPhaseLimitForTests('fix');
  setPlatformRetryBackoffForTests(0);
  setTaskHostFactoryForTests((req) =>
    scriptedHost(async (turn) => {
      const [run] = await db.select().from(runs).where(and(eq(runs.status, 'running'), eq(runs.agentId, req.agent.id)));
      const [dispatch] = await db.select().from(dispatches).where(eq(dispatches.id, run!.dispatchId!));
      const [agent] = await db.select().from(agents).where(eq(agents.id, req.agent.id));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, run!.taskId!));
      const ctx = { run: run!, epoch: run!.ownerEpoch, agent: agent as Agent, task: task!, phase: dispatch!.phase };
      const tool = agentPhase(dispatch!.phase)!.reportTool;
      const snapshot = (await getTaskSnapshot(ctx)) as unknown as { workshop: { materials: Record<string, unknown> } };
      seen.push({
        member: agent!.name,
        phase: dispatch!.phase,
        purpose: dispatch!.purpose,
        cycle: dispatch!.cycle,
        prompt: turn.prompt,
        head: await git(turn.workspace, 'rev-parse', 'HEAD'),
        materials: snapshot.workshop.materials,
      });
      const key = dispatch!.packageKey;
      if (tool === 'submit_result') {
        // A fix for the result as a whole goes where the failing check looks.
        const target = dispatch!.phase === 'fix' ? (key.startsWith('fix') ? 'api' : key.replace(/-fix\d+$/, '')) : key;
        const file = path.join(turn.workspace, `${target}.txt`);
        fs.appendFileSync(file, dispatch!.phase === 'fix' ? `fixed by ${agent!.name}\n` : `${key} by ${agent!.name}\n`);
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
      } else if (tool === 'submit_verification') {
        const first = dispatch!.cycle === 0 && agent!.name === names[1];
        await submitDispatchReport(ctx, tool, { summary: 'Read my packages.', findings: first ? peerFinds : [] });
      } else if (tool === 'submit_triage') {
        const open = (snapshot.workshop.materials.findings as { id: string }[]) ?? [];
        await submitDispatchReport(ctx, tool, { decisions: open.map((f) => ({ finding: f.id, decision: 'accept' })) });
      } else if (tool === 'submit_plan_review') {
        await submitDispatchReport(ctx, tool, { verdict: 'approve' });
      } else {
        await submitDispatchReport(ctx, tool, { summary: 'Looked.' });
      }
      return { text: 'Done.' };
    })(req)
  );
  const reg = await request(app).post('/auth/register').send({
    email: 'workshop-review@example.com',
    username: 'workshopreview',
    password: 'a-strong-password',
  });
  token = reg.body.token;
  sandbox = makeSandbox('workshop-review');
});

afterEach(async () => {
  await drainRunsForTests();
  seen.length = 0;
});

afterAll(() => {
  setWorkshopPhaseLimitForTests(null);
  setTaskHostFactoryForTests(null);
  setPlatformRetryBackoffForTests(null);
  removeSandbox(sandbox);
});

const phasesOf = async (taskId: string) =>
  (await db.select().from(phaseTransitions).where(eq(phaseTransitions.taskId, taskId)).orderBy(asc(phaseTransitions.createdAt))).map(
    (t) => `${t.toPhase}:${t.cycle}`
  );

describe('review, triage and fix', () => {
  it('reviews packages crosswise, fixes the accepted finding in its owner fix package, and has only its author verify again', { timeout: T }, async () => {
    peerFinds = [{ package: 'api', severity: 'major', title: 'No error handling', body: 'api.txt never says what happens on failure.' }];
    const { taskId, ids, number } = await workshop();
    expect(await phasesOf(taskId)).toEqual([
      'brief:0',
      'explore:0',
      'plan:0',
      'plan_review:0',
      'build:0',
      'check:0',
      'verify:0',
      'triage:0',
      'fix:1',
      'check:1',
      'verify:1',
    ]);
    const [c1, c2] = await db.select().from(candidates).where(eq(candidates.taskId, taskId)).orderBy(asc(candidates.version));

    // First verification: every member, on the candidate, never their own package.
    const firstReviews = seen.filter((s) => s.phase === 'verify' && s.cycle === 0);
    expect(firstReviews.map((s) => s.member).sort()).toEqual([...names].sort());
    for (const r of firstReviews) expect(r.head).toBe(c1!.commit);
    const reviewOf = (member: string) => (firstReviews.find((s) => s.member === member)!.materials.review as { packages: { key: string }[] }).packages.map((p) => p.key);
    expect(reviewOf(names[0])).toEqual(['ui']);
    expect(reviewOf(names[1])).toEqual(['api']);
    expect(firstReviews[0]!.prompt).toContain(`Candidate 1: commit ${c1!.commit}`);

    // The peer's finding was triaged by the lead and fixed by api's owner from the integration head.
    const [found] = await db.select().from(findings).where(eq(findings.taskId, taskId));
    expect(found).toMatchObject({ source: 'review', authorAgentId: ids[1], packageKey: 'api', cycle: 0, status: 'fixed', candidateId: c1!.id });
    const triage = seen.find((s) => s.phase === 'triage')!;
    expect(triage.member).toBe(names[0]);
    expect(triage.prompt).toContain(`[${found!.id}] major, package api`);
    const [fix] = await db.select().from(workPackages).where(and(eq(workPackages.taskId, taskId), eq(workPackages.cycle, 1)));
    expect(fix).toMatchObject({ key: 'api-fix1', ownerAgentId: ids[0], findingIds: [found!.id], status: 'integrated', branch: `loxo/t${number}/p/api-fix1`, startCommit: c1!.commit });
    const fixing = seen.find((s) => s.phase === 'fix')!;
    expect(fixing.purpose).toBe('fix');
    expect(fixing.prompt).toContain('Findings to fix:');
    expect(fixing.prompt).toContain('No error handling');
    const [integration] = await db.select().from(workspaces).where(and(eq(workspaces.taskId, taskId), eq(workspaces.kind, 'integration')));
    expect(fs.readFileSync(path.join(integration!.worktreePath, 'api.txt'), 'utf8')).toBe(`api by ${names[0]}\nfixed by ${names[0]}\n`);

    // A new candidate in cycle 1; only the finding's author verifies it, told what became of the finding.
    expect(c2).toMatchObject({ version: 2, cycle: 1, status: 'passed' });
    const again = seen.filter((s) => s.phase === 'verify' && s.cycle === 1);
    expect(again.map((s) => s.member)).toEqual([names[1]]);
    expect(again[0]!.head).toBe(c2!.commit);
    expect(again[0]!.prompt).toContain('What you raised last time, and what became of it:');
    expect(again[0]!.prompt).toMatch(/major, package api, review, from Review Peer \d+, fixed: No error handling/);
  });

  it('fixes a failing check in a fix package for the lead, then reviews the passing candidate in full', { timeout: T }, async () => {
    peerFinds = [];
    const { taskId, ids } = await workshop([
      { name: 'fixed-api', command: node("if (!require('fs').readFileSync('api.txt', 'utf8').includes('fixed')) process.exit(1)"), timeoutSeconds: 60 },
    ]);
    expect(await phasesOf(taskId)).toEqual(['brief:0', 'explore:0', 'plan:0', 'plan_review:0', 'build:0', 'check:0', 'fix:1', 'check:1', 'verify:1']);
    const [fix] = await db.select().from(workPackages).where(and(eq(workPackages.taskId, taskId), eq(workPackages.cycle, 1)));
    expect(fix).toMatchObject({ key: 'fix1', ownerAgentId: ids[0], status: 'integrated' });
    const checkFindings = await db.select().from(findings).where(eq(findings.taskId, taskId));
    expect(checkFindings.map((f) => [f.source, f.status])).toEqual([['check', 'fixed']]);
    // No review had happened yet, so everyone reviews.
    expect(seen.filter((s) => s.phase === 'verify').map((s) => s.member).sort()).toEqual([...names].sort());
  });
});
