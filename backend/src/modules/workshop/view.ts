import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/client';
import {
  agents,
  candidates,
  checkRuns,
  dispatchReports,
  dispatches,
  findings,
  phaseTransitions,
  plans,
  signoffs,
  taskMembers,
  tasks,
  workPackages,
  type Task,
  type WorkshopPhase,
} from '../../db/schema';
import { badRequest, conflict, notFound } from '../../http/errors';
import { localGitDriver } from '../code-workspaces/local-git-driver';
import { findRepository } from '../code-workspaces/workspace.service';
import type { PlanReport } from './reports';
import { liveRoster, snapshotOf } from './state';

/**
 * What a person sees of a workshop: its phase, each member and what they are
 * doing, the plan and its packages, the candidates with their checks, the
 * findings, the signatures, and every report. Blindness binds the members;
 * a person sees everything.
 */

const LOG_TAIL_CHARS = 4_000;
const MAX_DIFF_BYTES = 256 * 1024;

const REPORTED_PURPOSES = ['explore', 'plan', 'plan_review', 'build', 'resolve', 'fix', 'verify', 'triage', 'sign_off'] as const;

export interface WorkshopView {
  playbook: 'build' | 'solo';
  phase: WorkshopPhase | null;
  cycle: number;
  round: number;
  members: {
    agentId: string;
    name: string;
    lead: boolean;
    skipped: boolean;
    activity: { phase: WorkshopPhase; purpose: string; packageKey: string; status: string } | null;
  }[];
  plan: { version: number; source: string; summary: string; integration: string; verification: string } | null;
  packages: {
    key: string;
    title: string;
    ownerAgentId: string | null;
    area: string;
    dependsOn: string[];
    acceptance: string[];
    status: string;
    cycle: number;
    attempt: number;
    branch: string | null;
    startCommit: string | null;
    headCommit: string | null;
  }[];
  candidates: {
    id: string;
    version: number;
    cycle: number;
    commit: string;
    status: string;
    checks: { name: string; status: string; exitCode: number | null; durationMs: number; log: string }[];
  }[];
  findings: {
    id: string;
    cycle: number;
    source: string;
    authorAgentId: string | null;
    packageKey: string | null;
    severity: string;
    title: string;
    body: string;
    status: string;
    triageReason: string | null;
  }[];
  signoffs: { candidateId: string; agentId: string | null }[];
  reports: {
    agentId: string | null;
    phase: WorkshopPhase;
    purpose: string;
    cycle: number;
    packageKey: string;
    status: string;
    report: Record<string, unknown> | null;
  }[];
  transitions: { toPhase: WorkshopPhase; cycle: number; createdAt: Date }[];
}

async function ownedWorkshop(userId: string, taskId: string): Promise<Task> {
  const [task] = await db.select().from(tasks).where(and(eq(tasks.id, taskId), eq(tasks.userId, userId)));
  if (!task) throw notFound('Task not found');
  if (task.playbook === 'legacy') throw conflict('not_a_workshop', 'This task is not a workshop');
  return task;
}

export async function workshopView(userId: string, taskId: string): Promise<WorkshopView> {
  const task = await ownedWorkshop(userId, taskId);
  const snapshot = snapshotOf(task);
  const roster = snapshot?.roster ?? (await liveRoster(db, task.id));
  const lead = snapshot?.leadAgentId ?? task.leadAgentId;
  const names = roster.length ? await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, roster)) : [];
  const skipped = new Set(
    (await db.select({ agentId: taskMembers.agentId }).from(taskMembers).where(and(eq(taskMembers.taskId, task.id), eq(taskMembers.state, 'skipped')))).map(
      (r) => r.agentId
    )
  );
  const allDispatches = await db.select().from(dispatches).where(eq(dispatches.taskId, task.id)).orderBy(asc(dispatches.createdAt));
  const unfinished = allDispatches.filter((d) => d.status === 'pending' || d.status === 'running');

  const [pinned] = task.planHash
    ? await db.select().from(plans).where(and(eq(plans.taskId, task.id), eq(plans.hash, task.planHash)))
    : [];
  const content = pinned?.content as unknown as PlanReport | undefined;

  const packageRows = await db.select().from(workPackages).where(eq(workPackages.taskId, task.id)).orderBy(asc(workPackages.cycle), asc(workPackages.createdAt));
  const order = (content?.packages ?? []).map((p) => p.key);
  const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  packageRows.sort((a, b) => a.cycle - b.cycle || rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));

  const candidateRows = await db.select().from(candidates).where(eq(candidates.taskId, task.id)).orderBy(asc(candidates.version));
  const checkRows = candidateRows.length
    ? await db.select().from(checkRuns).where(inArray(checkRuns.candidateId, candidateRows.map((c) => c.id))).orderBy(asc(checkRuns.name))
    : [];

  const reportRows = allDispatches.length
    ? await db.select().from(dispatchReports).where(inArray(dispatchReports.dispatchId, allDispatches.map((d) => d.id)))
    : [];
  const reportOf = new Map(reportRows.map((r) => [r.dispatchId, r.report]));

  return {
    playbook: task.playbook === 'solo' ? 'solo' : 'build',
    phase: task.phase,
    cycle: task.cycle,
    round: task.round,
    members: roster.map((agentId) => {
      const doing = unfinished.filter((d) => d.agentId === agentId).at(-1);
      return {
        agentId,
        name: names.find((n) => n.id === agentId)?.name ?? 'a removed agent',
        lead: agentId === lead,
        skipped: skipped.has(agentId),
        activity: doing ? { phase: doing.phase, purpose: doing.purpose, packageKey: doing.packageKey, status: doing.status } : null,
      };
    }),
    plan:
      pinned && content
        ? { version: pinned.version, source: pinned.source, summary: content.summary, integration: content.integration, verification: content.verification }
        : null,
    packages: packageRows.map((p) => ({
      key: p.key,
      title: p.title,
      ownerAgentId: p.ownerAgentId,
      area: p.area,
      dependsOn: p.dependsOn,
      acceptance: p.acceptance,
      status: p.status,
      cycle: p.cycle,
      attempt: p.attempt,
      branch: p.branch,
      startCommit: p.startCommit,
      headCommit: p.headCommit,
    })),
    candidates: candidateRows.map((c) => ({
      id: c.id,
      version: c.version,
      cycle: c.cycle,
      commit: c.commit,
      status: c.status,
      checks: checkRows
        .filter((k) => k.candidateId === c.id)
        .map((k) => ({ name: k.name, status: k.status, exitCode: k.exitCode, durationMs: k.durationMs, log: k.log.slice(-LOG_TAIL_CHARS) })),
    })),
    findings: (await db.select().from(findings).where(eq(findings.taskId, task.id)).orderBy(asc(findings.createdAt), asc(findings.ordinal))).map((f) => ({
      id: f.id,
      cycle: f.cycle,
      source: f.source,
      authorAgentId: f.authorAgentId,
      packageKey: f.packageKey,
      severity: f.severity,
      title: f.title,
      body: f.body,
      status: f.status,
      triageReason: f.triageReason,
    })),
    signoffs: (await db.select().from(signoffs).where(eq(signoffs.taskId, task.id))).map((s) => ({ candidateId: s.candidateId, agentId: s.agentId })),
    reports: allDispatches
      .filter((d) => (REPORTED_PURPOSES as readonly string[]).includes(d.purpose) && (reportOf.has(d.id) || d.status !== 'pending'))
      .map((d) => ({
        agentId: d.agentId,
        phase: d.phase,
        purpose: d.purpose,
        cycle: d.cycle,
        packageKey: d.packageKey,
        status: d.status,
        report: reportOf.get(d.id) ?? null,
      })),
    transitions: (await db.select().from(phaseTransitions).where(eq(phaseTransitions.taskId, task.id)).orderBy(asc(phaseTransitions.createdAt))).map((t) => ({
      toPhase: t.toPhase,
      cycle: t.cycle,
      createdAt: t.createdAt,
    })),
  };
}

/**
 * A package's changes since its start, or the latest candidate against the
 * base the workshop built on, read from the repository itself.
 */
export async function workshopDiff(
  userId: string,
  taskId: string,
  packageKey: string | undefined
): Promise<{ from: string; to: string; diff: string; truncated: boolean }> {
  const task = await ownedWorkshop(userId, taskId);
  const repository = await findRepository(userId, task.repositoryId);
  if (!repository) throw conflict('no_repository', 'This workshop has no repository to diff');
  let from: string | null;
  let to: string | null;
  if (packageKey) {
    const [pkg] = await db.select().from(workPackages).where(and(eq(workPackages.taskId, task.id), eq(workPackages.key, packageKey)));
    if (!pkg) throw notFound('Package not found');
    from = pkg.startCommit;
    to = pkg.headCommit;
  } else {
    const all = await db.select().from(candidates).where(eq(candidates.taskId, task.id)).orderBy(asc(candidates.version));
    from = snapshotOf(task)?.baseCommit ?? null;
    to = all.at(-1)?.commit ?? null;
  }
  if (!from || !to) throw badRequest('nothing_to_diff', 'There is nothing to diff yet');
  return { from, to, ...(await localGitDriver.diffCommits(repository.rootPath, from, to, MAX_DIFF_BYTES)) };
}
