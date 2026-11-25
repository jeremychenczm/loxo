import { z } from 'zod';
import { badRequest } from '../../http/errors';

/** Most questions one exploration may put to a person. */
export const MAX_EXPLORATION_QUESTIONS = 5;
/** Most work packages one plan may have. */
export const MAX_PACKAGES = 8;
const MAX_ACCEPTANCE = 10;

/** submit_exploration's arguments, shared by the MCP tool and the service. */
export const explorationShape = {
  summary: z.string().trim().min(1).max(20_000),
  questions: z.array(z.string().trim().min(1).max(2_000)).max(MAX_EXPLORATION_QUESTIONS).optional(),
};

export interface ExplorationReport {
  summary: string;
  questions: string[];
}

const packageShape = z
  .object({
    key: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'use lowercase letters, digits and dashes, at most 32 characters'),
    title: z.string().trim().min(1).max(200),
    /** A member's name, as the prompt lists them. */
    owner: z.string().trim().min(1).max(200),
    /** The files or area the package owns, so parallel packages do not collide. */
    area: z.string().trim().min(1).max(2_000),
    dependsOn: z.array(z.string().trim().min(1)).max(MAX_PACKAGES).optional(),
    acceptance: z.array(z.string().trim().min(1).max(1_000)).min(1).max(MAX_ACCEPTANCE),
  })
  .strict();

/** submit_plan's arguments. */
export const planShape = {
  summary: z.string().trim().min(1).max(20_000),
  packages: z.array(packageShape).min(1).max(MAX_PACKAGES),
  integration: z.string().trim().min(1).max(5_000),
  verification: z.string().trim().min(1).max(5_000),
};

export interface PlanPackage {
  key: string;
  title: string;
  /** The owner's agent id. */
  owner: string;
  area: string;
  dependsOn: string[];
  acceptance: string[];
}

export interface PlanReport {
  summary: string;
  packages: PlanPackage[];
  integration: string;
  verification: string;
}

/** submit_plan_review's arguments. */
export const planReviewShape = {
  verdict: z.enum(['approve', 'object']),
  comments: z.string().trim().max(10_000).optional(),
};

export interface PlanReviewReport {
  verdict: 'approve' | 'object';
  comments: string;
}

/** Most findings one verification may raise. */
export const MAX_FINDINGS = 20;

const findingShape = z
  .object({
    /** The package it is about, by key; omitted for the result as a whole. */
    package: z.string().trim().min(1).max(40).optional(),
    severity: z.enum(['blocker', 'major', 'minor']),
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(10_000),
  })
  .strict();

/** submit_verification's arguments. */
export const verificationShape = {
  summary: z.string().trim().min(1).max(20_000),
  findings: z.array(findingShape).max(MAX_FINDINGS).optional(),
};

export interface ReportedFinding {
  package: string | null;
  severity: 'blocker' | 'major' | 'minor';
  title: string;
  body: string;
}

export interface VerificationReport {
  summary: string;
  findings: ReportedFinding[];
}

/** submit_triage's arguments. */
export const triageShape = {
  decisions: z
    .array(
      z
        .object({
          finding: z.string().uuid(),
          decision: z.enum(['accept', 'reject']),
          reason: z.string().trim().max(5_000).optional(),
          /** The package an accepted finding is fixed in, when the reviewer named none or the wrong one. */
          package: z.string().trim().min(1).max(40).optional(),
        })
        .strict()
    )
    .max(100),
  summary: z.string().trim().max(10_000).optional(),
};

/** submit_sign_off's arguments. */
export const signOffShape = {
  decision: z.enum(['sign', 'refuse']),
  /** A refusal names the finding it stands on: one already raised, by id, or a new one. */
  finding: z.string().uuid().optional(),
  raise: findingShape.optional(),
  comments: z.string().trim().max(10_000).optional(),
};

export interface SignOffReport {
  decision: 'sign' | 'refuse';
  /** The finding a refusal cites; null for a signature or a refusal that raised its own. */
  finding: string | null;
  /** A finding raised with the refusal, in the shape verifications report them. */
  findings: ReportedFinding[];
  comments: string;
}

export interface TriageDecision {
  finding: string;
  decision: 'accept' | 'reject';
  reason: string;
  package: string | null;
}

export interface TriageReport {
  summary: string;
  decisions: TriageDecision[];
}

/**
 * What a report is checked against: the members still taking part (plan
 * owners), the plan's package keys (findings), and the findings waiting on
 * triage.
 */
export interface ReportContext {
  members: { agentId: string; name: string }[];
  packageKeys?: string[];
  openFindings?: string[];
  /** Every finding of the task, which a refusal may cite. */
  taskFindings?: string[];
}

const REPORT_SCHEMAS: Readonly<Record<string, z.ZodTypeAny>> = {
  submit_exploration: z
    .object(explorationShape)
    .strict()
    .transform((r): ExplorationReport => ({ summary: r.summary, questions: r.questions ?? [] })),
  submit_plan: z.object(planShape).strict(),
  submit_plan_review: z
    .object(planReviewShape)
    .strict()
    .refine((r) => r.verdict === 'approve' || Boolean(r.comments), {
      message: 'an objection needs comments saying what to change',
      path: ['comments'],
    })
    .transform((r): PlanReviewReport => ({ verdict: r.verdict, comments: r.comments ?? '' })),
  submit_verification: z
    .object(verificationShape)
    .strict()
    .transform(
      (r): VerificationReport => ({
        summary: r.summary,
        findings: (r.findings ?? []).map((f) => ({ package: f.package ?? null, severity: f.severity, title: f.title, body: f.body })),
      })
    ),
  submit_sign_off: z
    .object(signOffShape)
    .strict()
    .refine((r) => r.decision === 'sign' || r.finding !== undefined || r.raise !== undefined, {
      message: 'a refusal cites a finding by id or raises one',
      path: ['finding'],
    })
    .transform(
      (r): SignOffReport => ({
        decision: r.decision,
        finding: r.decision === 'refuse' ? (r.finding ?? null) : null,
        findings:
          r.decision === 'refuse' && r.raise
            ? [{ package: r.raise.package ?? null, severity: r.raise.severity, title: r.raise.title, body: r.raise.body }]
            : [],
        comments: r.comments ?? '',
      })
    ),
  submit_triage: z
    .object(triageShape)
    .strict()
    .transform(
      (r): TriageReport => ({
        summary: r.summary ?? '',
        decisions: r.decisions.map((d) => ({ finding: d.finding, decision: d.decision, reason: d.reason ?? '', package: d.package ?? null })),
      })
    ),
};

/**
 * Validates and normalizes a phase report. A plan is also checked against
 * the members taking part: owners must be among them, package keys unique,
 * and dependencies must name other packages without a cycle; owners are
 * stored by agent id. Reports without a schema are stored as given.
 */
export function parseReport(
  tool: string,
  input: Record<string, unknown>,
  context: ReportContext = { members: [] }
): Record<string, unknown> {
  const schema = REPORT_SCHEMAS[tool];
  if (!schema) return input;
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.') || 'report'}: ${i.message}`).join('; ');
    throw badRequest('invalid_report', detail);
  }
  if (tool === 'submit_verification') return checkVerification(parsed.data as VerificationReport, context) as unknown as Record<string, unknown>;
  if (tool === 'submit_triage') return checkTriage(parsed.data as TriageReport, context) as unknown as Record<string, unknown>;
  if (tool === 'submit_sign_off') return checkSignOff(parsed.data as SignOffReport, context) as unknown as Record<string, unknown>;
  if (tool !== 'submit_plan') return parsed.data as Record<string, unknown>;
  return checkPlan(parsed.data as z.infer<z.ZodObject<typeof planShape>>, context) as unknown as Record<string, unknown>;
}

function unknownPackage(key: string | null, context: ReportContext): string | null {
  if (key === null || !context.packageKeys || context.packageKeys.includes(key)) return null;
  return `package "${key}" is not in the plan; use one of ${context.packageKeys.join(', ')}, or leave it out for the result as a whole`;
}

function checkVerification(report: VerificationReport, context: ReportContext): VerificationReport {
  const problems = report.findings.map((f, i) => {
    const problem = unknownPackage(f.package, context);
    return problem ? `finding ${i + 1}: ${problem}` : null;
  });
  const found = problems.filter((p): p is string => p !== null);
  if (found.length > 0) throw badRequest('invalid_report', found.join('; '));
  return report;
}

function checkSignOff(report: SignOffReport, context: ReportContext): SignOffReport {
  const problems: string[] = [];
  if (report.finding && context.taskFindings && !context.taskFindings.includes(report.finding)) {
    problems.push(`finding ${report.finding} is not one of this task's findings`);
  }
  const problem = report.findings[0] ? unknownPackage(report.findings[0].package, context) : null;
  if (problem) problems.push(`raise: ${problem}`);
  if (problems.length > 0) throw badRequest('invalid_report', problems.join('; '));
  return report;
}

/** Every finding waiting on triage is decided once; a rejection says why. */
function checkTriage(report: TriageReport, context: ReportContext): TriageReport {
  const open = context.openFindings ?? [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const d of report.decisions) {
    if (seen.has(d.finding)) problems.push(`finding ${d.finding} is decided twice`);
    seen.add(d.finding);
    if (!open.includes(d.finding)) problems.push(`finding ${d.finding} is not waiting on triage`);
    if (d.decision === 'reject' && !d.reason) problems.push(`rejecting finding ${d.finding} needs a reason`);
    const problem = d.decision === 'accept' ? unknownPackage(d.package, context) : null;
    if (problem) problems.push(`finding ${d.finding}: ${problem}`);
  }
  const missing = open.filter((id) => !seen.has(id));
  if (missing.length > 0) problems.push(`decide every open finding; missing ${missing.join(', ')}`);
  if (problems.length > 0) throw badRequest('invalid_report', problems.join('; '));
  return report;
}

function checkPlan(plan: z.infer<z.ZodObject<typeof planShape>>, context: ReportContext): PlanReport {
  const problems: string[] = [];
  const keys = plan.packages.map((p) => p.key);
  for (const key of new Set(keys.filter((k, i) => keys.indexOf(k) !== i))) problems.push(`package key "${key}" is used twice`);

  const packages: PlanPackage[] = plan.packages.map((p) => {
    const owner = context.members.find(
      (m) => m.agentId === p.owner || m.name.toLowerCase() === p.owner.toLowerCase()
    );
    if (!owner) {
      problems.push(`package "${p.key}": owner "${p.owner}" is not a member; use one of ${context.members.map((m) => m.name).join(', ')}`);
    }
    const dependsOn = [...new Set(p.dependsOn ?? [])];
    for (const dep of dependsOn) {
      if (dep === p.key) problems.push(`package "${p.key}" depends on itself`);
      else if (!keys.includes(dep)) problems.push(`package "${p.key}" depends on "${dep}", which is not in the plan`);
    }
    return { key: p.key, title: p.title, owner: owner?.agentId ?? p.owner, area: p.area, dependsOn, acceptance: p.acceptance };
  });

  const cycle = dependencyCycle(packages);
  if (cycle) problems.push(`dependencies form a cycle: ${cycle.join(' -> ')}`);
  if (problems.length > 0) throw badRequest('invalid_plan', problems.join('; '));
  return { summary: plan.summary, packages, integration: plan.integration, verification: plan.verification };
}

/** A dependency cycle as a list of keys ending where it started, or null. */
function dependencyCycle(packages: PlanPackage[]): string[] | null {
  const deps = new Map(packages.map((p) => [p.key, p.dependsOn.filter((d) => d !== p.key)]));
  const state = new Map<string, 'open' | 'done'>();
  const path: string[] = [];
  const visit = (key: string): string[] | null => {
    if (state.get(key) === 'done') return null;
    if (state.get(key) === 'open') return [...path.slice(path.indexOf(key)), key];
    state.set(key, 'open');
    path.push(key);
    for (const dep of deps.get(key) ?? []) {
      const found = visit(dep);
      if (found) return found;
    }
    path.pop();
    state.set(key, 'done');
    return null;
  };
  for (const key of deps.keys()) {
    const found = visit(key);
    if (found) return found;
  }
  return null;
}

/** The questions an exploration report put to a person; empty for anything else. */
export function questionsOf(report: Record<string, unknown> | null): string[] {
  const questions = report?.questions;
  return Array.isArray(questions) ? questions.filter((q): q is string => typeof q === 'string') : [];
}
