import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';

/**
 * Invariants a chaos trial must hold at its check time, read straight from
 * the trial database and from logs kept outside it. Deliberately independent
 * of the platform's own recovery code: the queries restate each rule instead
 * of calling the functions under test.
 */
export type InvariantId =
  | 'INV-1'
  | 'INV-2'
  | 'INV-3'
  | 'INV-4'
  | 'INV-5'
  | 'INV-6'
  | 'INV-7'
  | 'INV-8'
  | 'INV-9'
  | 'INV-10'
  | 'INV-11'
  | 'INV-12'
  | 'INV-13'
  | 'INV-14'
  | 'INV-15'
  | 'INV-16'
  | 'INV-17';

export interface Violation {
  invariant: InvariantId;
  /** Id of the run, task, agent, or request at fault. */
  subject: string;
  detail: string;
}

export interface InvariantInput {
  db: pg.Pool | pg.ClientBase;
  /** Run each accepted wake created or merged into (INV-8). */
  wakeRuns?: string[];
  /** Fake-agent witness logs (INV-9, INV-14). */
  witnessDir?: string;
  /** Platform operation witness logs the backends wrote, in the same format (INV-9). */
  platformWitnessDir?: string;
  /** Backend instances that died, by the control-plane host:port their agents saw (INV-9). */
  deaths?: { via: string; at: number }[];
  /** How long an agent may outlive the backend it worked for; default 1 s (INV-9). */
  graceMs?: number;
  /** Reconciler period; a queued run free to start for longer than this is stuck (INV-7). */
  cycleMs: number;
  /** Attempts an automatic retry chain may reach (INV-6). */
  maxAttempts: number;
  /**
   * Runs held, as (run, epoch), by each instance when it was asked to shut
   * down gracefully and finished its handoffs (INV-10).
   */
  handoffs?: { runId: string; epoch: number }[][];
  /** INV-3 needs track_commit_timestamp; nothing else may be skipped in a real trial. */
  skip?: InvariantId[];
}

const TERMINAL_TOOLS = [
  'submit_result',
  'submit_review',
  'submit_exploration',
  'submit_plan',
  'submit_plan_review',
  'submit_verification',
  'submit_triage',
  'submit_sign_off',
];
const FINAL_RUN_STATUSES = ['succeeded', 'failed', 'cancelled'];
const LIVE_WORKSPACE_EXCLUDED = ['merged', 'retained', 'abandoned'];
const EPOCH_TABLES = ['run_events', 'turns', 'change_snapshots', 'control_plane_requests', 'dispatch_reports'] as const;

type Check = (input: InvariantInput) => Promise<Violation[]>;

async function rows<T extends pg.QueryResultRow>(db: InvariantInput['db'], text: string, values: unknown[] = []) {
  return (await db.query<T>(text, values)).rows;
}

/** INV-1: no running run holds an expired or missing lease. */
const expiredLeases: Check = async ({ db }) =>
  (
    await rows<{ id: string; lease: Date | null }>(
      db,
      `SELECT id, lease_expires_at AS lease FROM runs
       WHERE status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())`
    )
  ).map((r) => ({
    invariant: 'INV-1',
    subject: r.id,
    detail: r.lease ? `running with a lease that expired at ${r.lease.toISOString()}` : 'running without a lease',
  }));

/** INV-2: one running run per agent; one running or interrupted run per gate (a worktree, or a legacy task). */
const doubleClaims: Check = async ({ db }) => {
  const byAgent = await rows<{ subject: string; ids: string[] }>(
    db,
    `SELECT agent_id AS subject, array_agg(id ORDER BY id) AS ids FROM runs
     WHERE status = 'running' AND agent_id IS NOT NULL GROUP BY agent_id HAVING count(*) > 1`
  );
  const byGate = await rows<{ subject: string; ids: string[] }>(
    db,
    `SELECT gate_key AS subject, array_agg(id ORDER BY id) AS ids FROM runs
     WHERE status IN ('running', 'interrupted') AND gate_key IS NOT NULL GROUP BY gate_key HAVING count(*) > 1`
  );
  return [
    ...byAgent.map((r) => ({ invariant: 'INV-2' as const, subject: r.subject, detail: `agent runs ${r.ids.join(', ')} at once` })),
    ...byGate.map((r) => ({ invariant: 'INV-2' as const, subject: r.subject, detail: `gate held by runs ${r.ids.join(', ')} at once` })),
  ];
};

/**
 * INV-3: nothing written under epoch e commits after the takeover to e+1.
 * The takeover writes a run event under e+1 in its own transaction, so the
 * earliest commit among e+1 events is the takeover's commit.
 */
const staleWrites: Check = async ({ db }) => {
  const [setting] = await rows<{ track_commit_timestamp: string }>(db, 'SHOW track_commit_timestamp');
  if (setting?.track_commit_timestamp !== 'on') {
    throw new Error('INV-3 needs track_commit_timestamp = on in the trial database server');
  }
  const writes = EPOCH_TABLES.map(
    (table) =>
      `SELECT '${table}' AS source, id::text AS id, run_id, epoch, pg_xact_commit_timestamp(xmin) AS at
       FROM ${table} WHERE run_id IS NOT NULL AND epoch IS NOT NULL`
  ).join(' UNION ALL ');
  return (
    await rows<{ source: string; id: string; run_id: string; epoch: number; at: Date; taken_at: Date }>(
      db,
      `WITH takeovers AS (
         SELECT run_id, epoch, min(pg_xact_commit_timestamp(xmin)) AS at
         FROM run_events WHERE epoch IS NOT NULL GROUP BY run_id, epoch
       ), writes AS (${writes})
       SELECT w.source, w.id, w.run_id, w.epoch, w.at, t.at AS taken_at
       FROM writes w JOIN takeovers t ON t.run_id = w.run_id AND t.epoch = w.epoch + 1
       WHERE w.epoch >= 1 AND w.at > t.at`
    )
  ).map((r) => ({
    invariant: 'INV-3',
    subject: r.run_id,
    detail: `${r.source} ${r.id} written under epoch ${r.epoch} committed at ${r.at.toISOString()}, after the takeover to epoch ${r.epoch + 1} at ${r.taken_at.toISOString()}`,
  }));
};

/** INV-4: a run's terminal tool takes effect once, and no effect lands twice. */
const repeatedEffects: Check = async ({ db }) => {
  const terminal = await rows<{ run_id: string; n: number }>(
    db,
    `SELECT run_id, count(*)::int AS n FROM control_plane_requests
     WHERE tool = ANY($1) GROUP BY run_id HAVING count(*) > 1`,
    [TERMINAL_TOOLS]
  );
  const repeated = await rows<{ run_id: string; n: number; content: string }>(
    db,
    `SELECT run_id, count(*)::int AS n, left(content, 80) AS content FROM turns
     WHERE run_id IS NOT NULL GROUP BY run_id, content HAVING count(*) > 1`
  );
  return [
    ...terminal.map((r) => ({ invariant: 'INV-4' as const, subject: r.run_id, detail: `${r.n} terminal tool calls recorded` })),
    ...repeated.map((r) => ({
      invariant: 'INV-4' as const,
      subject: r.run_id,
      detail: `the same timeline entry landed ${r.n} times: "${r.content}"`,
    })),
  ];
};

/** INV-5: an interrupted run has exactly one retry request, still open, and its live worktree stays quarantined. */
const unattendedInterruptions: Check = async ({ db }) => {
  const interrupted = await rows<{ id: string; requests: number; open: number; unguarded: string | null }>(
    db,
    `SELECT r.id,
       (SELECT count(*)::int FROM human_requests h WHERE h.run_id = r.id AND h.kind = 'retry') AS requests,
       (SELECT count(*)::int FROM human_requests h WHERE h.run_id = r.id AND h.kind = 'retry' AND h.status = 'open') AS open,
       (SELECT w.status FROM workspaces w
        WHERE (w.id = r.workspace_id OR (r.workspace_id IS NULL AND w.task_id = r.task_id))
          AND w.status <> ALL($1) AND w.status <> 'quarantined' LIMIT 1) AS unguarded
     FROM runs r WHERE r.status = 'interrupted'`,
    [LIVE_WORKSPACE_EXCLUDED]
  );
  const strayRequests = await rows<{ id: string; run_id: string; status: string }>(
    db,
    `SELECT h.id, h.run_id, r.status FROM human_requests h JOIN runs r ON r.id = h.run_id
     WHERE h.kind = 'retry' AND h.status = 'open' AND r.status <> 'interrupted'`
  );
  const out: Violation[] = [];
  for (const r of interrupted) {
    if (r.requests !== 1 || r.open !== 1) {
      out.push({ invariant: 'INV-5', subject: r.id, detail: `interrupted with ${r.requests} retry request(s), ${r.open} open` });
    }
    if (r.unguarded) {
      out.push({ invariant: 'INV-5', subject: r.id, detail: `interrupted while its workspace is ${r.unguarded}, not quarantined` });
    }
  }
  for (const h of strayRequests) {
    out.push({ invariant: 'INV-5', subject: h.id, detail: `open retry request on run ${h.run_id}, which is ${h.status}` });
  }
  return out;
};

/**
 * INV-6: only runs that committed nothing and left the worktree as it was
 * are retried automatically, within the attempt cap; a run that may have
 * written is never run again without a person's answer, unless its live
 * owner handed it off (stopped it, captured it, and queued the follow-up in
 * one fenced transaction). "As it was" reads the recovery snapshot against
 * where the run started: a clean worktree, or the state an earlier capture
 * recorded for the tree the run pinned when it started (a member asked
 * again works on what their first turn left).
 */
const unsafeRetries: Check = async ({ db, maxAttempts }) => {
  const out: Violation[] = [];
  const dirtyRetries = await rows<{ id: string; reason: string }>(
    db,
    `SELECT r.id, CASE
         WHEN EXISTS (SELECT 1 FROM control_plane_requests c WHERE c.run_id = r.id) THEN 'committed control-plane writes'
         WHEN EXISTS (SELECT 1 FROM turns t WHERE t.run_id = r.id) THEN 'has timeline entries'
         WHEN EXISTS (SELECT 1 FROM change_snapshots s WHERE s.run_id = r.id AND s.kind = 'run') THEN 'had its changes captured'
         ELSE 'its worktree changed' END AS reason
     FROM runs r WHERE r.recovery_class = 'retry' AND (
       EXISTS (SELECT 1 FROM control_plane_requests c WHERE c.run_id = r.id)
       OR EXISTS (SELECT 1 FROM turns t WHERE t.run_id = r.id)
       OR EXISTS (SELECT 1 FROM change_snapshots s WHERE s.run_id = r.id AND s.kind = 'run')
       OR EXISTS (SELECT 1 FROM change_snapshots s WHERE s.run_id = r.id AND s.kind = 'recovery' AND s.changed_files > 0
         AND NOT EXISTS (SELECT 1 FROM change_snapshots e
           WHERE e.workspace_id = s.workspace_id AND e.tree_id = r.before_tree AND e.change_fingerprint = s.change_fingerprint)))`
  );
  for (const r of dirtyRetries) out.push({ invariant: 'INV-6', subject: r.id, detail: `classed retry but ${r.reason}` });

  const misclassed = await rows<{ id: string; recovery_class: string; terminal: boolean }>(
    db,
    `SELECT r.id, r.recovery_class,
       EXISTS (SELECT 1 FROM control_plane_requests c WHERE c.run_id = r.id AND c.tool = ANY($1)) AS terminal
     FROM runs r WHERE r.recovery_class IS NOT NULL`,
    [TERMINAL_TOOLS]
  );
  for (const r of misclassed) {
    if (r.terminal !== (r.recovery_class === 'known')) {
      out.push({
        invariant: 'INV-6',
        subject: r.id,
        detail: r.terminal ? `submitted its result but classed ${r.recovery_class}` : 'classed known without a terminal tool call',
      });
    }
  }

  const children = await rows<{
    id: string;
    parent: string;
    attempt: number;
    parent_class: string | null;
    handed_off: boolean;
    answer: string | null;
    child_op: string | null;
    parent_op: string | null;
  }>(
    db,
    `SELECT c.id, p.id AS parent, c.attempt, p.recovery_class AS parent_class,
       c.op_id AS child_op, p.op_id AS parent_op,
       (p.status = 'cancelled' AND p.stop_reason = 'handoff') AS handed_off,
       (SELECT h.answer->>'choice' FROM human_requests h
        WHERE h.run_id = p.id AND h.kind = 'retry' AND h.status = 'answered') AS answer
     FROM runs c JOIN runs p ON p.id = c.parent_run_id`
  );
  const perParent = new Map<string, number>();
  for (const c of children) {
    perParent.set(c.parent, (perParent.get(c.parent) ?? 0) + 1);
    // A platform operation is redone from what Git shows, so running it again needs nobody's answer;
    // it must stay the same operation, within the attempt cap.
    if (c.parent_op !== null || c.child_op !== null) {
      if (c.parent_op !== c.child_op) {
        out.push({
          invariant: 'INV-6',
          subject: c.id,
          detail: `follows ${c.parent} for operation ${c.child_op ?? 'none'}, not ${c.parent_op ?? 'none'}`,
        });
      }
      if (c.attempt > maxAttempts) {
        out.push({ invariant: 'INV-6', subject: c.id, detail: `operation retried at attempt ${c.attempt}, over the cap of ${maxAttempts}` });
      }
      continue;
    }
    if (c.parent_class === 'retry' && c.attempt > maxAttempts) {
      out.push({ invariant: 'INV-6', subject: c.id, detail: `automatic retry at attempt ${c.attempt}, over the cap of ${maxAttempts}` });
    }
    if (c.parent_class !== 'retry' && !c.handed_off && c.answer !== 'continue' && c.answer !== 'discard') {
      out.push({
        invariant: 'INV-6',
        subject: c.id,
        detail: `runs again after ${c.parent}, classed ${c.parent_class ?? 'nothing'}, without a person choosing continue or discard`,
      });
    }
  }
  for (const [parent, n] of perParent) {
    if (n > 1) out.push({ invariant: 'INV-6', subject: parent, detail: `${n} follow-up runs` });
  }
  return out;
};

/**
 * INV-7: no queued run sits free to start for longer than a reconciler cycle:
 * its agent (when it has one) and its gate (when it has one) free, and its
 * own worktree not quarantined, unless it is one of the operations that
 * release a quarantine. Platform runs, which have no agent, count too.
 */
const stuckQueue: Check = async ({ db, cycleMs }) =>
  (
    await rows<{ id: string }>(
      db,
      `SELECT q.id FROM runs q
       WHERE q.status = 'queued' AND (q.agent_id IS NOT NULL OR q.actor = 'platform')
         AND q.created_at <= clock_timestamp() - $1 * interval '1 millisecond'
         AND (q.not_before IS NULL OR q.not_before <= clock_timestamp() - $1 * interval '1 millisecond')
         AND (q.agent_id IS NULL OR NOT EXISTS (SELECT 1 FROM runs r WHERE r.status = 'running' AND r.agent_id = q.agent_id))
         AND (q.gate_key IS NULL OR NOT EXISTS (
           SELECT 1 FROM runs r WHERE r.status IN ('running', 'interrupted') AND r.gate_key = q.gate_key))
         AND (EXISTS (SELECT 1 FROM platform_ops o WHERE o.id = q.op_id AND o.kind IN ('reset_to_before', 'reconcile_worktree'))
           OR NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.status = 'quarantined'
             AND (w.id = q.workspace_id OR (q.workspace_id IS NULL AND w.task_id = q.task_id))))`,
      [cycleMs]
    )
  ).map((r) => ({ invariant: 'INV-7', subject: r.id, detail: `queued and free to start for over ${cycleMs} ms` }));

/** INV-8: every accepted wake ends, through its retries, in a final state or a person's decision. */
const unsettledWakes: Check = async ({ db, wakeRuns = [] }) => {
  const out: Violation[] = [];
  for (const runId of new Set(wakeRuns)) {
    const [last] = await rows<{ id: string; status: string; open_request: boolean }>(
      db,
      `WITH RECURSIVE chain AS (
         SELECT id, 0 AS depth FROM runs WHERE id = $1
         UNION ALL SELECT r.id, c.depth + 1 FROM runs r JOIN chain c ON r.parent_run_id = c.id
       )
       SELECT r.id, r.status, EXISTS (
         SELECT 1 FROM human_requests h WHERE h.run_id = r.id AND h.kind = 'retry' AND h.status = 'open'
       ) AS open_request
       FROM chain JOIN runs r ON r.id = chain.id ORDER BY chain.depth DESC LIMIT 1`,
      [runId]
    );
    if (!last) {
      out.push({ invariant: 'INV-8', subject: runId, detail: 'accepted wake has no run' });
    } else if (!FINAL_RUN_STATUSES.includes(last.status) && !(last.status === 'interrupted' && last.open_request)) {
      out.push({
        invariant: 'INV-8',
        subject: runId,
        detail: `wake still unsettled: its latest run ${last.id} is ${last.status}${last.status === 'interrupted' ? ' with no open request' : ''}`,
      });
    }
  }
  return out;
};

export interface Execution {
  key: string;
  run: string;
  epoch: number;
  via: string | null;
  start: number;
  end: number;
}

/** Witnessed executions, one per (pid, run, epoch), from first to last line. */
export function readExecutions(dir: string): Execution[] {
  const byKey = new Map<string, Execution>();
  for (const file of fs.readdirSync(dir)) {
    for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const w = JSON.parse(line) as { run: string | null; epoch: number | null; via?: string | null; pid: number; t: number };
      if (!w.run || w.epoch === null) continue;
      const key = `${w.pid}/${w.run}/${w.epoch}`;
      const seen = byKey.get(key);
      if (seen) {
        seen.start = Math.min(seen.start, w.t);
        seen.end = Math.max(seen.end, w.t);
      } else {
        byKey.set(key, { key, run: w.run, epoch: w.epoch, via: w.via ?? null, start: w.t, end: w.t });
      }
    }
  }
  return [...byKey.values()];
}

/**
 * INV-9: no double execution. Executions on the same gate (a worktree, or a
 * legacy task), or by the same agent, never overlap; platform operations
 * are witnessed like agents. An orphaned agent still beating next to the next
 * attempt shows up here, which a per-run check would miss. An agent also
 * stops within the grace period once the backend it worked for dies, so an
 * orphan is caught even when it happens to finish before the next attempt.
 */
const doubleExecutions: Check = async ({ db, witnessDir, platformWitnessDir, deaths = [], graceMs = 1_000 }) => {
  const executions = [witnessDir, platformWitnessDir]
    .filter((dir): dir is string => dir !== undefined && fs.existsSync(dir))
    .flatMap((dir) => readExecutions(dir));
  if (executions.length === 0) return [];
  const owners = new Map(
    (
      await rows<{ id: string; gate_key: string | null; agent_id: string | null }>(
        db,
        'SELECT id, gate_key, agent_id FROM runs WHERE id = ANY($1::uuid[])',
        [[...new Set(executions.map((e) => e.run))]]
      )
    ).map((r) => [r.id, r])
  );
  const out: Violation[] = [];
  for (const scope of ['gate_key', 'agent_id'] as const) {
    const groups = new Map<string, Execution[]>();
    for (const e of executions) {
      const owner = owners.get(e.run)?.[scope];
      if (!owner) continue;
      groups.set(owner, [...(groups.get(owner) ?? []), e]);
    }
    for (const [owner, list] of groups) {
      list.sort((a, b) => a.start - b.start);
      for (let i = 1; i < list.length; i += 1) {
        const earlier = list.slice(0, i).find((prev) => prev.end > list[i]!.start);
        if (earlier) {
          out.push({
            invariant: 'INV-9',
            subject: owner,
            detail: `${scope === 'gate_key' ? 'gate' : 'agent'} executed ${earlier.key} and ${list[i]!.key} at once (${list[i]!.start} < ${earlier.end})`,
          });
        }
      }
    }
  }
  for (const death of deaths) {
    for (const e of executions) {
      if (e.via === death.via && e.start <= death.at && e.end > death.at + graceMs) {
        out.push({
          invariant: 'INV-9',
          subject: e.run,
          detail: `agent ${e.key} kept running ${e.end - death.at} ms after the backend at ${death.via} died`,
        });
      }
    }
  }
  return out;
};

/**
 * INV-10: an instance shut down gracefully hands off every run it held: each
 * one ends under the epoch it held, either settled by the owner or handed
 * off. A run handed off after submitting its result succeeded with no
 * follow-up, as does one whose workshop dispatch was told to stop or whose
 * platform operation was no longer wanted; any other has exactly one. None
 * is taken over, interrupted, or left running.
 */
const lostHandoffs: Check = async ({ db, handoffs = [] }) => {
  const out: Violation[] = [];
  for (const { runId, epoch } of handoffs.flat()) {
    const [run] = await rows<{
      status: string;
      owner_epoch: number;
      stop_reason: string | null;
      children: number;
      terminal: boolean;
      released: boolean;
    }>(
      db,
      `SELECT r.status, r.owner_epoch, r.stop_reason,
         (SELECT count(*)::int FROM runs c WHERE c.parent_run_id = r.id) AS children,
         EXISTS (SELECT 1 FROM control_plane_requests q WHERE q.run_id = r.id AND q.tool = ANY($2)) AS terminal,
         (EXISTS (SELECT 1 FROM dispatches d WHERE d.id = r.dispatch_id AND d.cancel_requested_at IS NOT NULL)
           OR EXISTS (SELECT 1 FROM platform_ops o WHERE o.id = r.op_id AND o.status IN ('cancelled', 'failed'))) AS released
       FROM runs r WHERE r.id = $1`,
      [runId, TERMINAL_TOOLS]
    );
    const fail = (detail: string) => out.push({ invariant: 'INV-10', subject: runId, detail });
    if (!run) fail('run is gone');
    else if (run.owner_epoch !== epoch) fail(`taken over at epoch ${run.owner_epoch} instead of handed off at ${epoch}`);
    else if (!FINAL_RUN_STATUSES.includes(run.status)) fail(`${run.status} after its owner shut down`);
    else if (run.stop_reason === 'handoff') {
      const expected = run.terminal || run.released ? 0 : 1;
      if (run.terminal && run.status !== 'succeeded') fail(`submitted its result but handed off as ${run.status}`);
      if (run.children !== expected) fail(`handed off with ${run.children} follow-up runs, expected ${expected}`);
    }
  }
  return out;
};

/**
 * INV-16: the integration branch only grows, and packages go into it in
 * dependency order. A task's recorded merges form one chain from its base
 * commit, each onto the head the one before it left; a conflict, or a
 * package found already in, is recorded against a head on that chain; a
 * package that depends on another starts at or after the head that merged
 * it, and merges after it, unless a person skipped that dependency; and a
 * live integration worktree with no merge in flight sits at the end of the
 * chain. Rows are walked by commit, not by
 * time: a retried merge may record after one that went in on top of it.
 */
const integrationHistory: Check = async ({ db }) => {
  const out: Violation[] = [];
  const tasks = await rows<{ id: string; base: string | null }>(
    db,
    `SELECT t.id, t.snapshot->>'baseCommit' AS base FROM tasks t
     WHERE EXISTS (SELECT 1 FROM integrations i WHERE i.task_id = t.id)`
  );
  for (const task of tasks) {
    const fail = (detail: string) => out.push({ invariant: 'INV-16', subject: task.id, detail });
    if (!task.base) {
      fail('integrations recorded for a task without a frozen base commit');
      continue;
    }
    const recorded = await rows<{ package_key: string; outcome: string; onto_commit: string; merge_commit: string | null }>(
      db,
      'SELECT package_key, outcome, onto_commit, merge_commit FROM integrations WHERE task_id = $1',
      [task.id]
    );
    const merges = recorded.filter((r) => r.outcome === 'merged' && r.merge_commit !== null);
    const byOnto = new Map<string, typeof merges>();
    for (const m of merges) byOnto.set(m.onto_commit, [...(byOnto.get(m.onto_commit) ?? []), m]);

    // Head → its place on the chain; package → where its merge landed.
    const at = new Map<string, number>([[task.base, 0]]);
    const mergedAt = new Map<string, number>();
    let tip = task.base;
    for (let step = 1; ; step += 1) {
      const next = byOnto.get(tip) ?? [];
      if (next.length > 1) fail(`${next.map((m) => m.package_key).join(' and ')} were each merged onto ${tip}`);
      const merge = next[0];
      if (!merge || at.has(merge.merge_commit!)) break;
      at.set(merge.merge_commit!, step);
      mergedAt.set(merge.package_key, step);
      tip = merge.merge_commit!;
    }
    // A merge off the chain whose head is on it is the other side of a fork, already named.
    for (const m of merges) {
      if (!at.has(m.merge_commit!) && !at.has(m.onto_commit)) {
        fail(`the merge of ${m.package_key} onto ${m.onto_commit} is not on the history from the base`);
      }
    }
    for (const r of recorded.filter((r) => r.merge_commit === null)) {
      if (!at.has(r.onto_commit)) fail(`${r.package_key} was recorded ${r.outcome} against ${r.onto_commit}, a head the integration branch never had`);
    }

    const merged = new Set(recorded.filter((r) => r.outcome === 'merged').map((r) => r.package_key));
    const packages = await rows<{ key: string; depends_on: string[]; start_commit: string | null; status: string }>(
      db,
      'SELECT key, depends_on, start_commit, status FROM work_packages WHERE task_id = $1',
      [task.id]
    );
    const skipped = new Set(packages.filter((p) => p.status === 'skipped').map((p) => p.key));
    for (const p of packages) {
      for (const dep of p.depends_on) {
        // A skipped dependency is never merged; its dependents went ahead without it.
        if (skipped.has(dep)) continue;
        const depAt = mergedAt.get(dep);
        if (depAt === undefined) {
          // Found already in without a merge of its own: nothing to order against.
          if (merged.has(dep)) continue;
          if (p.start_commit !== null) fail(`${p.key} started before ${dep}, which it depends on, was merged`);
          continue;
        }
        if (p.start_commit !== null) {
          const startAt = at.get(p.start_commit);
          if (startAt === undefined) fail(`${p.key} starts at ${p.start_commit}, not a head of the integration branch`);
          else if (startAt < depAt) fail(`${p.key} starts before the merge of ${dep}, which it depends on`);
        }
        const ownAt = mergedAt.get(p.key);
        if (ownAt !== undefined && ownAt <= depAt) fail(`${p.key} was merged before ${dep}, which it depends on`);
      }
    }

    const [worktree] = await rows<{ head_commit: string | null; in_flight: boolean }>(
      db,
      `SELECT w.head_commit,
         EXISTS (SELECT 1 FROM platform_ops o WHERE o.task_id = w.task_id AND o.kind = 'integrate' AND o.status IN ('wanted', 'running')) AS in_flight
       FROM workspaces w WHERE w.task_id = $1 AND w.kind = 'integration' AND w.status <> ALL($2)`,
      [task.id, LIVE_WORKSPACE_EXCLUDED]
    );
    if (worktree?.head_commit && !worktree.in_flight && worktree.head_commit !== tip) {
      fail(`the integration worktree is at ${worktree.head_commit}, but its recorded history ends at ${tip}`);
    }
  }
  return out;
};

/**
 * INV-13: what reaches the base branch is what was signed and approved. A
 * merged candidate has a person's approval pinned to it, a signature from
 * every member still taking part (a solo workshop has none), checks that
 * all passed unless a person chose to sign off with known issues, and a
 * recorded merge whose integration side is the candidate's own commit and
 * tree. A task merges at most one candidate.
 */
const deliveredCandidates: Check = async ({ db }) => {
  const out: Violation[] = [];
  const merged = await rows<{
    id: string;
    task_id: string;
    commit: string;
    tree_id: string;
    playbook: string;
    roster: string[] | null;
  }>(
    db,
    `SELECT c.id, c.task_id, c.commit, c.tree_id, t.playbook, ARRAY(SELECT jsonb_array_elements_text(t.snapshot->'roster')) AS roster
     FROM candidates c JOIN tasks t ON t.id = c.task_id WHERE c.status = 'merged'`
  );
  const perTask = new Map<string, number>();
  for (const c of merged) {
    const fail = (detail: string) => out.push({ invariant: 'INV-13', subject: c.task_id, detail });
    perTask.set(c.task_id, (perTask.get(c.task_id) ?? 0) + 1);
    const [approval] = await rows<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM approvals WHERE candidate_id = $1 AND decision = 'approved'`,
      [c.id]
    );
    if (!approval?.n) fail(`candidate ${c.id} was merged without an approval pinned to it`);
    if (c.playbook !== 'solo') {
      const missing = await rows<{ agent_id: string }>(
        db,
        `SELECT m.agent_id FROM task_members m
         WHERE m.task_id = $1 AND m.state = 'active' AND m.agent_id = ANY($2::uuid[])
           AND NOT EXISTS (SELECT 1 FROM signoffs s WHERE s.candidate_id = $3 AND s.agent_id = m.agent_id)`,
        [c.task_id, c.roster ?? [], c.id]
      );
      for (const m of missing) fail(`candidate ${c.id} was merged without the signature of ${m.agent_id}`);
    }
    const [checks] = await rows<{ failed: number; waived: boolean }>(
      db,
      `SELECT (SELECT count(*)::int FROM check_runs WHERE candidate_id = $1 AND status <> 'passed') AS failed,
              EXISTS (SELECT 1 FROM human_requests WHERE task_id = $2 AND kind = 'fix_limit' AND status = 'answered' AND answer->>'choice' = 'sign_off') AS waived`,
      [c.id, c.task_id]
    );
    if (checks && checks.failed > 0 && !checks.waived) fail(`candidate ${c.id} was merged with ${checks.failed} failed check(s)`);
    const [delivery] = await rows<{ merged_commit: string | null; merged_tree: string | null }>(
      db,
      `SELECT result->'delivery'->>'mergedCommit' AS merged_commit, result->'delivery'->>'mergedTree' AS merged_tree
       FROM platform_ops WHERE task_id = $1 AND kind = 'merge_candidate' AND status = 'done' AND args->>'candidateId' = $2::text
         AND result->'delivery'->>'result' = 'merged'`,
      [c.task_id, c.id]
    );
    if (!delivery) fail(`candidate ${c.id} is marked merged with no merge recorded`);
    else if (delivery.merged_commit !== c.commit || delivery.merged_tree !== c.tree_id) {
      fail(`the merge of candidate ${c.id} brought in ${delivery.merged_commit} (tree ${delivery.merged_tree}), not the candidate`);
    }
  }
  for (const [taskId, n] of perTask) if (n > 1) out.push({ invariant: 'INV-13', subject: taskId, detail: `${n} candidates were merged` });
  return out;
};

/**
 * INV-11: each phase was left only once its exit held. Build and Fix end in
 * Check only with every package of their cycle in or skipped; Check goes on
 * only with a candidate of its cycle whose checks all passed; Sign-off ends
 * in Approval only with every member taking part signed on one candidate;
 * Merge starts only with an approval pinned to a candidate; a workshop on a
 * repository is done only with a candidate merged. Exits are read from the
 * transition history, against rows that only grow.
 */
const phaseExits: Check = async ({ db }) => {
  const out: Violation[] = [];
  const moves = await rows<{ task_id: string; from_phase: string | null; to_phase: string; cycle: number; repo: boolean; playbook: string }>(
    db,
    `SELECT p.task_id, p.from_phase, p.to_phase, p.cycle, t.repository_id IS NOT NULL AS repo, t.playbook
     FROM phase_transitions p JOIN tasks t ON t.id = p.task_id WHERE t.playbook <> 'legacy'`
  );
  for (const m of moves) {
    const fail = (detail: string) => out.push({ invariant: 'INV-11', subject: m.task_id, detail });
    if (m.repo && m.to_phase === 'check' && (m.from_phase === 'build' || m.from_phase === 'fix')) {
      const [open] = await rows<{ n: number }>(
        db,
        `SELECT count(*)::int AS n FROM work_packages WHERE task_id = $1 AND cycle = $2 AND status NOT IN ('integrated', 'skipped')`,
        [m.task_id, m.from_phase === 'build' ? 0 : m.cycle]
      );
      if (open!.n > 0) fail(`${m.from_phase} ended in check with ${open!.n} package(s) of cycle ${m.cycle} neither in nor skipped`);
    }
    if (m.repo && m.from_phase === 'check' && (m.to_phase === 'verify' || m.to_phase === 'approval')) {
      const [passed] = await rows<{ n: number }>(
        db,
        `SELECT count(*)::int AS n FROM candidates c WHERE c.task_id = $1 AND c.cycle = $2
           AND NOT EXISTS (SELECT 1 FROM check_runs k WHERE k.candidate_id = c.id AND k.status <> 'passed')`,
        [m.task_id, m.cycle]
      );
      if (passed!.n === 0) fail(`check went on to ${m.to_phase} in cycle ${m.cycle} with no candidate whose checks all passed`);
    }
    if (m.from_phase === 'sign_off' && m.to_phase === 'approval') {
      const [signed] = await rows<{ n: number }>(
        db,
        `SELECT count(*)::int AS n FROM candidates c WHERE c.task_id = $1 AND NOT EXISTS (
           SELECT 1 FROM task_members tm WHERE tm.task_id = $1 AND tm.state = 'active'
             AND NOT EXISTS (SELECT 1 FROM signoffs s WHERE s.candidate_id = c.id AND s.agent_id = tm.agent_id))`,
        [m.task_id]
      );
      if (signed!.n === 0) fail('sign-off ended in approval without every member signing one candidate');
    }
    if (m.to_phase === 'merge') {
      const [approved] = await rows<{ n: number }>(
        db,
        `SELECT count(*)::int AS n FROM approvals a JOIN candidates c ON c.id = a.candidate_id WHERE c.task_id = $1 AND a.decision = 'approved'`,
        [m.task_id]
      );
      if (approved!.n === 0) fail('merge began without an approval pinned to a candidate');
    }
    if (m.repo && m.to_phase === 'done') {
      const [merged] = await rows<{ n: number }>(
        db,
        `SELECT count(*)::int AS n FROM candidates WHERE task_id = $1 AND status = 'merged'`,
        [m.task_id]
      );
      if (merged!.n === 0) fail('done without a merged candidate');
    }
  }
  return out;
};

/** INV-12: a dispatch counts as reported only with its report on record. */
const reportedDispatches: Check = async ({ db }) => {
  const missing = await rows<{ id: string; task_id: string }>(
    db,
    `SELECT d.id, d.task_id FROM dispatches d
     WHERE d.status = 'reported' AND NOT EXISTS (SELECT 1 FROM dispatch_reports r WHERE r.dispatch_id = d.id)`
  );
  return missing.map((d) => ({ invariant: 'INV-12' as const, subject: d.task_id, detail: `dispatch ${d.id} is reported with no report` }));
};

/**
 * INV-15: every workshop under way is moving or waiting on a person: it has
 * a dispatch or a platform operation unfinished, an open request, or an
 * advance pending. A workshop with none of these would wait forever.
 */
const workshopsMoving: Check = async ({ db }) => {
  const stuck = await rows<{ id: string; phase: string }>(
    db,
    `SELECT t.id, t.phase FROM tasks t
     WHERE t.playbook <> 'legacy' AND t.phase IS NOT NULL AND t.phase NOT IN ('done', 'stopped')
       AND NOT t.advance_pending
       AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.task_id = t.id AND d.status IN ('pending', 'running'))
       AND NOT EXISTS (SELECT 1 FROM platform_ops o WHERE o.task_id = t.id AND o.status IN ('wanted', 'running'))
       AND NOT EXISTS (SELECT 1 FROM human_requests h WHERE h.task_id = t.id AND h.status = 'open')`
  );
  return stuck.map((t) => ({
    invariant: 'INV-15' as const,
    subject: t.id,
    detail: `the workshop is in ${t.phase} with nothing running, nothing to advance and no one asked`,
  }));
};

/** Phases whose members work blind: none may see another's report before the phase ends. */
const BLIND_PHASES = ['explore', 'plan_review', 'verify', 'sign_off'];
/** How far an agent's clock and the database's may disagree (INV-14). */
const CLOCK_SLACK_MS = 1_000;
/** Shorter report strings (verdicts, decisions) are too common to tell whose report they came from. */
const TELLING_LENGTH = 12;

interface Sighting {
  run: string;
  t: number;
  text: string;
}

/** What each witnessed run was given: its prompt and every tool result, with when. */
export function readSightings(dir: string): Sighting[] {
  const out: Sighting[] = [];
  for (const file of fs.readdirSync(dir)) {
    for (const line of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const w = JSON.parse(line) as { run: string | null; t: number; mark: string; text?: string };
      if (w.mark === 'saw' && w.run && typeof w.text === 'string') out.push({ run: w.run, t: w.t, text: w.text });
    }
  }
  return out;
}

function tellingStrings(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    if (value.length >= TELLING_LENGTH) out.add(value);
  } else if (Array.isArray(value)) {
    for (const v of value) tellingStrings(v, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) tellingStrings(v, out);
  }
  return out;
}

/**
 * INV-14: members of a blind phase do not see each other's work before the
 * phase ends. Nothing a member's run was given while its phase was open, its
 * prompt or a tool result, holds a telling string from another member's
 * report of the same phase, cycle and round. Read from the fake agents'
 * witness logs; strings the member's own report shares are not telling.
 */
const blindPhases: Check = async ({ db, witnessDir }) => {
  if (!witnessDir || !fs.existsSync(witnessDir)) return [];
  const sightings = readSightings(witnessDir);
  if (sightings.length === 0) return [];
  const blind = await rows<{
    run_id: string;
    id: string;
    task_id: string;
    phase: string;
    cycle: number;
    round: number;
    agent_id: string;
    ended_ms: string | null;
  }>(
    db,
    `SELECT r.id AS run_id, d.id, d.task_id, d.phase, d.cycle, d.round, d.agent_id,
       (SELECT extract(epoch FROM min(p.created_at)) * 1000 FROM phase_transitions p
         WHERE p.task_id = d.task_id AND p.from_phase = d.phase AND p.created_at >= d.created_at) AS ended_ms
     FROM runs r JOIN dispatches d ON d.id = r.dispatch_id
     WHERE r.id = ANY($1::uuid[]) AND d.phase = ANY($2::text[])`,
    [[...new Set(sightings.map((s) => s.run))], BLIND_PHASES]
  );
  if (blind.length === 0) return [];
  const reports = await rows<{ id: string; task_id: string; phase: string; cycle: number; round: number; agent_id: string; report: unknown }>(
    db,
    `SELECT d.id, d.task_id, d.phase, d.cycle, d.round, d.agent_id, x.report
     FROM dispatches d JOIN dispatch_reports x ON x.dispatch_id = d.id
     WHERE d.task_id = ANY($1::uuid[]) AND d.phase = ANY($2::text[])`,
    [[...new Set(blind.map((d) => d.task_id))], BLIND_PHASES]
  );
  const byRun = new Map(blind.map((d) => [d.run_id, d]));
  const out: Violation[] = [];
  const named = new Set<string>();
  for (const s of sightings) {
    const d = byRun.get(s.run);
    if (!d) continue;
    if (d.ended_ms !== null && s.t >= Number(d.ended_ms) - CLOCK_SLACK_MS) continue;
    const own = tellingStrings(reports.find((r) => r.id === d.id)?.report);
    for (const r of reports) {
      if (r.task_id !== d.task_id || r.phase !== d.phase || r.cycle !== d.cycle || r.round !== d.round) continue;
      if (r.agent_id === d.agent_id || named.has(`${s.run}/${r.id}`)) continue;
      const leaked = [...tellingStrings(r.report)].some(
        (str) => !own.has(str) && (s.text.includes(str) || s.text.includes(JSON.stringify(str).slice(1, -1)))
      );
      if (!leaked) continue;
      named.add(`${s.run}/${r.id}`);
      out.push({
        invariant: 'INV-14',
        subject: d.task_id,
        detail: `run ${s.run} of agent ${d.agent_id} saw agent ${r.agent_id}'s ${d.phase} report before ${d.phase} ended`,
      });
    }
  }
  return out;
};

/**
 * INV-17: a platform operation lands one result. At most one of its runs
 * succeeded, and an operation is done only through that run.
 */
const singleResults: Check = async ({ db }) => {
  const ops = await rows<{ id: string; task_id: string; kind: string; status: string; attempts: number; succeeded: number[] | null }>(
    db,
    `SELECT o.id, o.task_id, o.kind, o.status, o.attempts,
       array_agg(r.attempt ORDER BY r.attempt) FILTER (WHERE r.status = 'succeeded') AS succeeded
     FROM platform_ops o LEFT JOIN runs r ON r.op_id = o.id
     GROUP BY o.id`
  );
  const out: Violation[] = [];
  for (const op of ops) {
    const succeeded = op.succeeded ?? [];
    const fail = (detail: string) => out.push({ invariant: 'INV-17', subject: op.task_id, detail: `${op.kind} operation ${op.id} ${detail}` });
    if (succeeded.length > 1) fail(`succeeded in ${succeeded.length} runs`);
    else if (op.status === 'done' && succeeded[0] !== op.attempts) fail(`is done, but no run of attempt ${op.attempts} succeeded`);
  }
  return out;
};

const CHECKS: [InvariantId, Check][] = [
  ['INV-1', expiredLeases],
  ['INV-2', doubleClaims],
  ['INV-3', staleWrites],
  ['INV-4', repeatedEffects],
  ['INV-5', unattendedInterruptions],
  ['INV-6', unsafeRetries],
  ['INV-7', stuckQueue],
  ['INV-8', unsettledWakes],
  ['INV-9', doubleExecutions],
  ['INV-10', lostHandoffs],
  ['INV-11', phaseExits],
  ['INV-12', reportedDispatches],
  ['INV-13', deliveredCandidates],
  ['INV-14', blindPhases],
  ['INV-15', workshopsMoving],
  ['INV-16', integrationHistory],
  ['INV-17', singleResults],
];

/** Runs every invariant not skipped; throws when the setup cannot support one. */
export async function checkInvariants(input: InvariantInput): Promise<Violation[]> {
  const out: Violation[] = [];
  for (const [id, check] of CHECKS) {
    if (input.skip?.includes(id)) continue;
    out.push(...(await check(input)));
  }
  return out;
}
