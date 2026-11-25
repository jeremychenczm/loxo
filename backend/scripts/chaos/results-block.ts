import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The crash-recovery results that README.md and docs/durable-runs.md carry,
 * rendered from one summary.json under results/chaos/ so every number in the
 * prose can be traced to a recorded run.
 *
 *   npm run chaos:results -w backend -- --write results/chaos/2026-11-20
 *   npm run chaos:results -w backend -- --check
 *
 * --check re-renders each block from the summary its begin marker names and
 * fails when the text differs; it needs no database, so CI runs it.
 */

const WORKSHOP_KIND = 'workshop';
const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DOCUMENTS = ['README.md', path.join('docs', 'durable-runs.md')];
const BLOCK = /<!-- chaos-results:begin source=(\S+) -->\r?\n([\s\S]*?)<!-- chaos-results:end -->/;

interface Spread {
  samples: number;
  p50: number | null;
  p99: number | null;
  max: number | null;
}

interface TwoInstanceGroup {
  runs: number;
  violations: number;
  errors: number;
  wokenRuns: number;
  takeovers: number;
  fenceRejections: number;
  peakRunning: number | null;
}

interface GracefulSummary {
  /** Absent from summaries recorded before workshops had graceful cells. */
  kinds?: string[];
  totals: { trials: number; violations: number; errors: number; unreached: number };
  cleanTrials: number;
  sentToPerson: number;
  timingsMs: { shutdown: Spread; handoff: Spread };
}

interface Summary {
  commits: string[];
  dirty: boolean;
  finishedAt: string;
  host: { platform: string; node: string };
  settings: { leaseTtlMs: number };
  trialsPerCell: number;
  crashPoints: number;
  runKinds: number;
  totals: { trials: number; passed: number; violations: number; errors: number; unreached: number };
  timingsMs: { recovered: Spread; afterlife: Spread };
  controls: { trials: number; trialsWithViolations: number; afterlifeMs: Spread };
  /** Absent from summaries recorded before graceful shutdown existed. */
  graceful?: GracefulSummary | null;
  /** The workshop's crash cells; absent from summaries recorded before they were reported apart. */
  workshop?: {
    trialsPerCell: number;
    crashPoints: number;
    totals: { trials: number; violations: number; errors: number; unreached: number };
    timingsMs: { recovered: Spread };
    cells: unknown[];
  } | null;
  twoInstances: TwoInstanceGroups;
  twoInstanceWorkshops?: TwoInstanceGroups;
}

type TwoInstanceGroups = { kill: TwoInstanceGroup; stall: TwoInstanceGroup; restart?: TwoInstanceGroup };

const seconds = (ms: number | null) => (ms === null ? 'n/a' : `${(ms / 1000).toFixed(1)} s`);
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** One instance of two killed, frozen or restarted mid-run: the races' totals, worded by `what` each race starts. */
function racesRow(title: string, groups: TwoInstanceGroups, what: (perRace: number) => string): string | null {
  const { kill, stall, restart } = groups;
  const races = restart && restart.runs > 0 ? [kill, stall, restart] : [kill, stall];
  const faults = races.length === 3 ? 'killed, frozen past its lease, or shut down gracefully' : 'killed or frozen past its lease';
  const sum = (pick: (g: TwoInstanceGroup) => number) => races.reduce((n, g) => n + pick(g), 0);
  const raceCount = sum((g) => g.runs);
  if (raceCount === 0) return null;
  const perRace = Math.round(sum((g) => g.wokenRuns) / raceCount);
  return `| **${title}** | ${raceCount} races of ${what(perRace)}, one instance ${faults} mid-run: **${sum((g) => g.violations)} invariant violations** (no run executed twice), ${count(sum((g) => g.takeovers), 'takeover', 'takeovers')}, ${count(sum((g) => g.fenceRejections), 'stale write', 'stale writes')} refused by the fence, up to ${Math.max(...races.map((g) => g.peakRunning ?? 0))} runs at once |`;
}

export function renderBlock(summary: Summary): string {
  const t = summary.totals;
  const platform = summary.host.platform.startsWith('win32') ? 'Windows' : summary.host.platform.split(' ')[0];
  const rows = [
    '| | Result |',
    '|---|---|',
    `| **Crash matrix** | ${t.trials} trials: ${summary.crashPoints} crash points across ${summary.runKinds} run kinds, ${summary.trialsPerCell} per cell, the backend process killed outright each time. **${t.violations} invariant violations**, ${t.errors} errors, ${t.unreached} unreached |`,
    `| **Recovery** | From the crash until every run the dead instance owned was resolved: p50 **${seconds(summary.timingsMs.recovered.p50)}**, p99 **${seconds(summary.timingsMs.recovered.p99)}** (${seconds(summary.settings.leaseTtlMs)} lease) |`,
    `| **Orphaned agents** | Longest an agent kept working after its backend died: **${summary.timingsMs.afterlife.max === null ? 'n/a' : `${summary.timingsMs.afterlife.max} ms`}** with the launcher; up to **${seconds(summary.controls.afterlifeMs.max)}** without it, caught in ${summary.controls.trialsWithViolations} of ${summary.controls.trials} control trials |`,
    racesRow('Two instances, one database', summary.twoInstances, (n) => `${n} concurrent wakes`),
  ];
  const w = summary.workshop;
  if (w && w.totals.trials > 0) {
    rows.splice(
      4,
      0,
      `| **Workshop** | ${w.totals.trials} trials of a two-member workshop that explores, plans, builds two packages at once that conflict, resolves the conflict, runs the repository's checks, and verifies and signs the candidate, in some cells on through a person's approval to the merge: ${w.cells.length} cells over ${w.crashPoints} crash points and random kills, ${w.trialsPerCell} per cell. **${w.totals.violations} invariant violations**, ${w.totals.errors} errors, ${w.totals.unreached} unreached; recovered p50 **${seconds(w.timingsMs.recovered.p50)}**, p99 **${seconds(w.timingsMs.recovered.p99)}** |`
    );
  }
  const workshopRaces = summary.twoInstanceWorkshops && racesRow('Two instances, workshops', summary.twoInstanceWorkshops, (n) => `${n} two-member workshops started at once on one repository`);
  if (workshopRaces) rows.push(workshopRaces);
  const g = summary.graceful;
  if (g && g.totals.trials > 0) {
    const kinds = g.kinds?.includes(WORKSHOP_KIND)
      ? `${g.kinds.length - 1} run kinds and the workshop`
      : `${g.kinds?.length ?? summary.runKinds} run kinds`;
    rows.splice(
      4,
      0,
      `| **Graceful shutdown** | ${g.totals.trials} trials across ${kinds}: the backend asked to stop mid-run, as a deploy does (${g.cleanTrials}), or crashing partway through handing its runs off (${g.totals.trials - g.cleanTrials}). **${g.totals.violations} invariant violations**, ${g.totals.errors} errors, ${g.totals.unreached} unreached; after a clean shutdown ${count(g.sentToPerson, 'run', 'runs')} waited on a person. The instance exits in p50 **${seconds(g.timingsMs.shutdown.p50)}**, and the work resumes on the next instance p50 **${seconds(g.timingsMs.handoff.p50)}**, p99 **${seconds(g.timingsMs.handoff.p99)}** after the request |`
    );
  }
  const commits = summary.commits.map((c) => `\`${c.slice(0, 7)}\``).join(' and ');
  const source = `${summary.commits.length > 1 ? 'Commits' : 'Commit'} ${commits}${summary.dirty ? ' with uncommitted changes' : ''}, ${platform}, Node ${summary.host.node}, ${summary.finishedAt.slice(0, 10)}.`;
  return `${rows.filter((row) => row !== null).join('\n')}\n\n${source}\n`;
}

function readSummary(source: string): Summary {
  return JSON.parse(fs.readFileSync(path.join(REPO_DIR, source), 'utf8')) as Summary;
}

function write(resultsDir: string): void {
  // Relative paths are from the repository root, where results/ lives.
  const source = path.posix.join(path.relative(REPO_DIR, path.resolve(REPO_DIR, resultsDir)).split(path.sep).join('/'), 'summary.json');
  const block = renderBlock(readSummary(source));
  for (const document of DOCUMENTS) {
    const file = path.join(REPO_DIR, document);
    const text = fs.readFileSync(file, 'utf8');
    if (!BLOCK.test(text)) throw new Error(`${document} has no chaos-results block`);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const replaced = text.replace(
      BLOCK,
      `<!-- chaos-results:begin source=${source} -->${eol}${block.replace(/\n/g, eol)}<!-- chaos-results:end -->`
    );
    fs.writeFileSync(file, replaced);
    console.log(`${document}: block written from ${source}`);
  }
}

function check(): boolean {
  let ok = true;
  for (const document of DOCUMENTS) {
    const match = BLOCK.exec(fs.readFileSync(path.join(REPO_DIR, document), 'utf8'));
    if (!match) {
      console.error(`${document}: no chaos-results block`);
      ok = false;
      continue;
    }
    const expected = renderBlock(readSummary(match[1]!));
    if (match[2]!.replace(/\r\n/g, '\n') !== expected) {
      console.error(`${document}: the block does not match ${match[1]}; run npm run chaos:results -w backend -- --write <dir>`);
      ok = false;
    } else {
      console.log(`${document}: matches ${match[1]}`);
    }
  }
  return ok;
}

const [mode, dir] = process.argv.slice(2);
if (mode === '--write' && dir) {
  write(dir);
} else if (mode === '--check') {
  process.exitCode = check() ? 0 : 1;
} else {
  console.error('Usage: results-block.ts --write <results/chaos/DATE> | --check');
  process.exitCode = 2;
}
