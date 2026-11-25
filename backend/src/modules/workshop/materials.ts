import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Executor } from '../../db/client';
import {
  candidates,
  checkRuns,
  dispatchReports,
  dispatches,
  findings,
  humanRequests,
  plans,
  taskMembers,
  tasks,
  workPackages,
  type Dispatch,
  type Finding,
  type PlanSource,
  type WorkPackage,
} from '../../db/schema';
import { snapshotOf } from './state';
import { conflictOf, mergedBefore } from './conflicts';
import { assignReviews, questionsKey, REASSIGN_PREFIX } from './engine';
import type { ExplorationReport, PlanReport, PlanReviewReport } from './reports';

/** A plan as members read it: owners by name. */
export interface PlanMaterial {
  version: number;
  source: PlanSource;
  summary: string;
  packages: { key: string; title: string; owner: string; area: string; dependsOn: string[]; acceptance: string[] }[];
  integration: string;
  verification: string;
}

/** The package a build is for. */
export interface PackageMaterial {
  key: string;
  title: string;
  area: string;
  dependsOn: string[];
  /** Dependencies a person skipped, saying to go ahead without them. */
  skippedDependencies: string[];
  acceptance: string[];
  /** The branch the owner's worktree is on; null without a repository. */
  branch: string | null;
  /** What a person last decided about the package after it could not go on; null if nothing was. */
  decision: PackageDecision | null;
}

export interface PackageDecision {
  /** The member it was reassigned from, when it was. */
  reassignedFrom: string | null;
  /** What its owner gave as the reason, when they reported it blocked. */
  blockedReason: string | null;
  note: string | null;
}

/** The conflict a resolve is for: the files in conflict, the integration head merged in, and what that head already has. */
export interface ConflictMaterial {
  files: string[];
  onto: string;
  merged: { key: string; title: string; owner: string; area: string }[];
}

/** The candidate under review and how its checks came out. */
export interface CandidateMaterial {
  version: number;
  commit: string;
  /** The commit the workshop built on. */
  base: string | null;
  checks: { name: string; status: string }[];
}

/** A finding as members read it: authors by name. */
export interface FindingMaterial {
  id: string;
  source: string;
  author: string | null;
  package: string | null;
  severity: string;
  title: string;
  body: string;
  status: string;
  reason: string | null;
}

/** What a member reviews: the packages assigned to them, never their own, and what they raised before. */
export interface ReviewMaterial {
  packages: { key: string; title: string; owner: string; area: string; acceptance: string[] }[];
  /** On a review after a fix: the findings this member raised last time, and what became of them. */
  earlier: FindingMaterial[];
}

/**
 * What a phase gives its participants to work from. Plan: every member's
 * exploration and the person's answer to their questions, and when revising,
 * the plan as it stood and the objections to it. Plan review: the plan.
 * Build: the pinned plan and the member's own package, and for a resolve the
 * conflict and the packages on the other side of it.
 */
export interface WorkshopMaterials {
  explorations?: { member: string; summary: string; questions: string[] }[];
  questions?: {
    asked: { member: string; question: string }[];
    /** The person's answer; null when the request expired or is still open. */
    answer: string | null;
  };
  plan?: PlanMaterial;
  objections?: { member: string; comments: string }[];
  package?: PackageMaterial;
  conflict?: ConflictMaterial;
  candidate?: CandidateMaterial;
  review?: ReviewMaterial;
  /** Triage: the findings waiting on a decision. Fix: the findings the package fixes. */
  findings?: FindingMaterial[];
  /** Sign-off: every finding raised so far, and what became of it. */
  known?: FindingMaterial[];
}

type NameOf = (agentId: string | null) => string;

export async function phaseMaterials(dispatch: Dispatch, nameOf: NameOf, ex: Executor): Promise<WorkshopMaterials> {
  switch (dispatch.phase) {
    case 'plan': {
      const materials: WorkshopMaterials = {
        explorations: await explorations(dispatch, nameOf, ex),
        ...(await questions(dispatch, nameOf, ex)),
      };
      const latest = await latestPlan(dispatch, ex);
      if (!latest) return materials;
      return { ...materials, plan: planMaterial(latest, nameOf), objections: await objections(dispatch, latest.id, nameOf, ex) };
    }
    case 'plan_review': {
      const latest = await latestPlan(dispatch, ex);
      return latest ? { plan: planMaterial(latest, nameOf) } : {};
    }
    case 'verify':
      return {
        ...(await candidateMaterial(dispatch.taskId, ex)),
        review: await reviewMaterial(dispatch, nameOf, ex),
      };
    case 'triage': {
      const open = await ex
        .select()
        .from(findings)
        .where(and(eq(findings.taskId, dispatch.taskId), eq(findings.status, 'open')))
        .orderBy(asc(findings.createdAt), asc(findings.ordinal));
      return { ...(await candidateMaterial(dispatch.taskId, ex)), findings: open.map((f) => findingMaterial(f, nameOf)) };
    }
    case 'sign_off': {
      const all = await ex
        .select()
        .from(findings)
        .where(eq(findings.taskId, dispatch.taskId))
        .orderBy(asc(findings.createdAt), asc(findings.ordinal));
      return { ...(await candidateMaterial(dispatch.taskId, ex)), known: all.map((f) => findingMaterial(f, nameOf)) };
    }
    case 'build':
    case 'fix': {
      const [own] = await ex
        .select()
        .from(workPackages)
        .where(and(eq(workPackages.taskId, dispatch.taskId), eq(workPackages.key, dispatch.packageKey)));
      if (!own) return {};
      const [pinned] = await ex.select().from(plans).where(eq(plans.id, own.planId));
      const conflict = dispatch.purpose === 'resolve' ? await conflictOf(own, ex) : null;
      const skipped = own.dependsOn.length
        ? await ex
            .select({ key: workPackages.key })
            .from(workPackages)
            .where(and(eq(workPackages.taskId, dispatch.taskId), eq(workPackages.status, 'skipped')))
        : [];
      return {
        ...(pinned ? { plan: planMaterial(pinned, nameOf) } : {}),
        package: {
          key: own.key,
          title: own.title,
          area: own.area,
          dependsOn: own.dependsOn,
          skippedDependencies: own.dependsOn.filter((key) => skipped.some((s) => s.key === key)),
          acceptance: own.acceptance,
          branch: own.branch,
          decision: await lastDecision(own, nameOf, ex),
        },
        ...(own.findingIds.length > 0
          ? {
              findings: (await ex.select().from(findings).where(inArray(findings.id, own.findingIds))).map((f) => findingMaterial(f, nameOf)),
            }
          : {}),
        ...(conflict
          ? {
              conflict: {
                files: conflict.files,
                onto: conflict.onto,
                merged: (await mergedBefore(dispatch.taskId, conflict.id, ex)).map((p) => ({
                  key: p.key,
                  title: p.title,
                  owner: nameOf(p.ownerAgentId),
                  area: p.area,
                })),
              },
            }
          : {}),
      };
    }
    default:
      return {};
  }
}

async function candidateMaterial(taskId: string, ex: Executor): Promise<Pick<WorkshopMaterials, 'candidate'>> {
  const [candidate] = await ex.select().from(candidates).where(eq(candidates.taskId, taskId)).orderBy(desc(candidates.version)).limit(1);
  if (!candidate) return {};
  const [task] = await ex.select().from(tasks).where(eq(tasks.id, taskId));
  const checks = await ex
    .select({ name: checkRuns.name, status: checkRuns.status })
    .from(checkRuns)
    .where(eq(checkRuns.candidateId, candidate.id))
    .orderBy(asc(checkRuns.name));
  return {
    candidate: { version: candidate.version, commit: candidate.commit, base: (task && snapshotOf(task)?.baseCommit) ?? null, checks },
  };
}

function findingMaterial(f: Finding, nameOf: NameOf): FindingMaterial {
  return {
    id: f.id,
    source: f.source,
    author: f.authorAgentId ? nameOf(f.authorAgentId) : null,
    package: f.packageKey,
    severity: f.severity,
    title: f.title,
    body: f.body,
    status: f.status,
    reason: f.triageReason,
  };
}

/** The plan packages this member reviews, by the same assignment the engine uses, and their findings from the cycle before. */
async function reviewMaterial(dispatch: Dispatch, nameOf: NameOf, ex: Executor): Promise<ReviewMaterial> {
  const [task] = await ex.select().from(tasks).where(eq(tasks.id, dispatch.taskId));
  const roster = (task && snapshotOf(task)?.roster) ?? [];
  const skipped = new Set(
    (
      await ex
        .select({ agentId: taskMembers.agentId })
        .from(taskMembers)
        .where(and(eq(taskMembers.taskId, dispatch.taskId), eq(taskMembers.state, 'skipped')))
    ).map((r) => r.agentId)
  );
  const packages = await ex.select().from(workPackages).where(and(eq(workPackages.taskId, dispatch.taskId), eq(workPackages.cycle, 0)));
  const assigned = assignReviews(
    roster.map((agentId) => ({ agentId, skipped: skipped.has(agentId) })),
    packages
  ).get(dispatch.agentId ?? '') ?? [];
  const earlier = dispatch.cycle > 0 && dispatch.agentId
    ? await ex
        .select()
        .from(findings)
        .where(and(eq(findings.taskId, dispatch.taskId), eq(findings.cycle, dispatch.cycle - 1), eq(findings.authorAgentId, dispatch.agentId)))
        .orderBy(asc(findings.createdAt), asc(findings.ordinal))
    : [];
  return {
    packages: packages
      .filter((p) => assigned.includes(p.key))
      .map((p) => ({ key: p.key, title: p.title, owner: nameOf(p.ownerAgentId), area: p.area, acceptance: p.acceptance })),
    earlier: earlier.map((f) => findingMaterial(f, nameOf)),
  };
}

/** The latest answer a person gave about the package, as its owner needs to know it. */
async function lastDecision(pkg: WorkPackage, nameOf: NameOf, ex: Executor): Promise<PackageDecision | null> {
  const [request] = await ex
    .select()
    .from(humanRequests)
    .where(
      and(
        eq(humanRequests.taskId, pkg.taskId),
        eq(humanRequests.kind, 'package_blocked'),
        eq(humanRequests.status, 'answered'),
        sql`${humanRequests.payload}->>'packageKey' = ${pkg.key}`
      )
    )
    .orderBy(desc(humanRequests.answeredAt))
    .limit(1);
  if (!request) return null;
  const choice = typeof request.answer?.choice === 'string' ? request.answer.choice : '';
  const note = typeof request.answer?.note === 'string' && request.answer.note ? request.answer.note : null;
  const from = typeof request.payload.agentId === 'string' ? request.payload.agentId : null;
  const reassignedFrom = choice.startsWith(REASSIGN_PREFIX) && pkg.attempt > 0 ? nameOf(from) : null;
  const blockedReason = request.payload.cause === 'blocked' && typeof request.payload.reason === 'string' ? request.payload.reason : null;
  if (!reassignedFrom && !blockedReason && !note) return null;
  return { reassignedFrom, blockedReason, note };
}

/** Each member's latest reported exploration in the cycle. */
async function explorations(dispatch: Dispatch, nameOf: NameOf, ex: Executor): Promise<WorkshopMaterials['explorations']> {
  const rows = await ex
    .select({ agentId: dispatches.agentId, round: dispatches.round, report: dispatchReports.report })
    .from(dispatches)
    .innerJoin(dispatchReports, eq(dispatchReports.dispatchId, dispatches.id))
    .where(
      and(
        eq(dispatches.taskId, dispatch.taskId),
        eq(dispatches.phase, 'explore'),
        eq(dispatches.cycle, dispatch.cycle),
        eq(dispatches.status, 'reported')
      )
    )
    .orderBy(asc(dispatches.createdAt));
  const latest = new Map<string | null, ExplorationReport>();
  for (const row of rows) latest.set(row.agentId, row.report as unknown as ExplorationReport);
  return [...latest].map(([agentId, report]) => ({
    member: nameOf(agentId),
    summary: report.summary,
    questions: report.questions ?? [],
  }));
}

async function questions(dispatch: Dispatch, nameOf: NameOf, ex: Executor): Promise<Pick<WorkshopMaterials, 'questions'>> {
  const [request] = await ex
    .select()
    .from(humanRequests)
    .where(and(eq(humanRequests.taskId, dispatch.taskId), eq(humanRequests.dedupeKey, questionsKey(dispatch.cycle))))
    .orderBy(desc(humanRequests.createdAt))
    .limit(1);
  if (!request) return {};
  const asked = Array.isArray(request.payload.questions) ? (request.payload.questions as { agentId: string; question: string }[]) : [];
  const answer =
    request.status === 'answered' && request.answer
      ? [request.answer.choice, request.answer.note].filter((part) => typeof part === 'string' && part).join('\n')
      : null;
  return { questions: { asked: asked.map((q) => ({ member: nameOf(q.agentId), question: q.question })), answer } };
}

async function latestPlan(dispatch: Dispatch, ex: Executor) {
  const [plan] = await ex
    .select()
    .from(plans)
    .where(and(eq(plans.taskId, dispatch.taskId), eq(plans.cycle, dispatch.cycle)))
    .orderBy(desc(plans.version))
    .limit(1);
  return plan;
}

function planMaterial(plan: typeof plans.$inferSelect, nameOf: NameOf): PlanMaterial {
  const content = plan.content as unknown as PlanReport;
  return {
    version: plan.version,
    source: plan.source,
    summary: content.summary,
    packages: content.packages.map((p) => ({ ...p, owner: nameOf(p.owner) })),
    integration: content.integration,
    verification: content.verification,
  };
}

/** Objections from the review of a plan: reviews dispatched once it was recorded. */
async function objections(
  dispatch: Dispatch,
  planId: string,
  nameOf: NameOf,
  ex: Executor
): Promise<WorkshopMaterials['objections']> {
  const rows = await ex
    .select({ agentId: dispatches.agentId, report: dispatchReports.report })
    .from(dispatches)
    .innerJoin(dispatchReports, eq(dispatchReports.dispatchId, dispatches.id))
    .where(
      and(
        eq(dispatches.taskId, dispatch.taskId),
        eq(dispatches.phase, 'plan_review'),
        eq(dispatches.cycle, dispatch.cycle),
        eq(dispatches.status, 'reported'),
        // At full precision in SQL; the plan and the first reviews can share a transaction.
        gte(dispatches.createdAt, sql`(SELECT ${plans.createdAt} FROM ${plans} WHERE ${plans.id} = ${planId})`)
      )
    )
    .orderBy(asc(dispatches.createdAt));
  return rows
    .map((r) => ({ agentId: r.agentId, review: r.report as unknown as PlanReviewReport }))
    .filter((r) => r.review.verdict === 'object')
    .map((r) => ({ member: nameOf(r.agentId), comments: r.review.comments }));
}
