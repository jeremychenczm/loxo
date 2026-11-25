import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Writable } from 'node:stream';
import {
  agent,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable';
import { parseScenario, type Scenario, type Step, type TurnScript } from './scenario';

/**
 * Scripted ACP agent over stdio for tests and demos. Usage:
 *   node --import tsx agent.ts --scenario <file.json>
 * or pass the scenario inline through LOXO_FAKE_AGENT_SCENARIO.
 *
 * With LOXO_FAKE_AGENT_WITNESS_DIR set, every prompt is witnessed in
 * <dir>/<pid>.jsonl: a start line, a heartbeat every 50 ms, and an end line
 * unless the process dies first. Each line names the run and owner epoch
 * read from the control-plane token, and the host:port of the control plane
 * that issued it, so a checker outside the database can tell whether two
 * executions overlapped or one outlived the backend it worked for. A "saw"
 * line records what the agent was given: the prompt text and each MCP tool
 * result, so a checker can tell what an agent could have known and when.
 */

class TurnCancelled extends Error {}

interface HttpMcpServer {
  url: string;
  headers: Record<string, string>;
}

interface SessionState {
  cwd: string;
  mcp: HttpMcpServer[];
  /** Aborted by `session/cancel` for the turn in flight. */
  turn: AbortController | null;
  /** Permission mode; in `auto` permission steps approve themselves. */
  mode: string;
  /** Records what the turn in flight was given, when witnessing. */
  saw: (text: string) => void;
}

function fail(err: unknown): never {
  process.stderr.write(`fake agent failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

function loadScenario(): Scenario {
  try {
    const flag = process.argv.indexOf('--scenario');
    const raw =
      flag !== -1 && process.argv[flag + 1]
        ? fs.readFileSync(process.argv[flag + 1]!, 'utf8')
        : process.env.LOXO_FAKE_AGENT_SCENARIO;
    if (!raw) throw new Error('No scenario: pass --scenario <file> or LOXO_FAKE_AGENT_SCENARIO');
    return parseScenario(JSON.parse(raw));
  } catch (err) {
    fail(err);
  }
}

function sleep(ms: number, signal: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new TurnCancelled());
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new TurnCancelled());
      },
      { once: true }
    );
  });
}

function insideCwd(cwd: string, rel: string): string {
  const target = path.resolve(cwd, rel);
  const root = path.resolve(cwd);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Refusing to write outside the session cwd: ${rel}`);
  }
  return target;
}

function httpServers(servers: unknown): HttpMcpServer[] {
  if (!Array.isArray(servers)) return [];
  return servers.flatMap((server) =>
    server && typeof server === 'object' && server.type === 'http' && typeof server.url === 'string'
      ? [
          {
            url: server.url as string,
            headers: Object.fromEntries(
              ((server.headers ?? []) as { name: string; value: string }[]).map((h) => [h.name, h.value])
            ),
          },
        ]
      : []
  );
}

const MCP_CALL_TIMEOUT_MS = 30_000;

/** Fills {{cwdName}} in a scripted string, or in every string of a scripted value. */
function fillIn<T>(value: T, cwd: string): T {
  const name = path.basename(path.resolve(cwd));
  const fill = (v: unknown): unknown =>
    typeof v === 'string'
      ? v.split('{{cwdName}}').join(name)
      : Array.isArray(v)
        ? v.map(fill)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]))
          : v;
  return fill(value) as T;
}

type McpReply = { ok: true; result: Record<string, unknown> } | { ok: false; text: string };

async function mcpRequest(state: SessionState, method: string, params: Record<string, unknown>): Promise<McpReply> {
  const server = state.mcp[0];
  if (!server) return { ok: false, text: 'No HTTP MCP server in this session' };
  try {
    const res = await fetch(server.url, {
      method: 'POST',
      headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(MCP_CALL_TIMEOUT_MS),
    });
    const body = await res.text();
    if (!res.ok) return { ok: false, text: `HTTP ${res.status}: ${body}` };
    const reply = JSON.parse(body) as { result?: Record<string, unknown>; error?: { message: string } };
    if (reply.error) return { ok: false, text: reply.error.message };
    return { ok: true, result: reply.result ?? {} };
  } catch (err) {
    return { ok: false, text: err instanceof Error ? err.message : String(err) };
  }
}

async function callTool(state: SessionState, tool: string, args: Record<string, unknown>) {
  const reply = await mcpRequest(state, 'tools/call', { name: tool, arguments: args });
  if (!reply.ok) return reply;
  const result = reply.result as { isError?: boolean; content?: { type: string; text?: string }[] };
  const text = (result.content ?? []).map((c) => c.text ?? '').join('');
  return { ok: result.isError !== true, text };
}

async function offersTool(state: SessionState, tool: string): Promise<boolean> {
  const reply = await mcpRequest(state, 'tools/list', {});
  if (!reply.ok) return false;
  const tools = (reply.result as { tools?: { name: string }[] }).tools ?? [];
  return tools.some((t) => t.name === tool);
}

const RUN_TOKEN = /^Bearer srt_([0-9a-f-]{36})_(\d+)_/;
const WITNESS_BEAT_MS = 50;

/** Starts witnessing a prompt and points `state.saw` at it; the returned function writes the end line. */
function witness(state: SessionState, prompt: string): () => void {
  const dir = process.env.LOXO_FAKE_AGENT_WITNESS_DIR;
  if (!dir) return () => {};
  const server = state.mcp[0];
  const claims = RUN_TOKEN.exec(server?.headers.Authorization ?? '');
  const base = {
    run: claims?.[1] ?? null,
    epoch: claims ? Number(claims[2]) : null,
    via: server ? new URL(server.url).host : null,
    pid: process.pid,
  };
  const file = path.join(dir, `${process.pid}.jsonl`);
  const write = (mark: 'start' | 'beat' | 'end' | 'saw', text?: string) =>
    fs.appendFileSync(file, `${JSON.stringify({ ...base, t: Date.now(), mark, ...(text === undefined ? {} : { text }) })}\n`);
  write('start');
  write('saw', prompt);
  state.saw = (text) => write('saw', text);
  const beat = setInterval(() => write('beat'), WITNESS_BEAT_MS);
  return () => {
    clearInterval(beat);
    state.saw = () => {};
    write('end');
  };
}

const scenario = loadScenario();
const sessions = new Map<string, SessionState>();
let turnIndex = 0;
let sessionSeq = 0;
let mcpSeq = 0;

function nextTurn(): TurnScript {
  const turn = scenario.turns[Math.min(turnIndex, scenario.turns.length - 1)]!;
  turnIndex += 1;
  return turn;
}

async function play(
  steps: Step[],
  sessionId: string,
  state: SessionState,
  client: AgentContext,
  signal: AbortSignal
): Promise<void> {
  // A client that has gone away does not stop the turn (see main).
  const update = (u: SessionUpdate) =>
    client.notify(methods.client.session.update, { sessionId, update: u }).catch(() => {});

  for (const step of steps) {
    if (signal.aborted) throw new TurnCancelled();
    if ('say' in step) {
      await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step.say } });
    } else if ('think' in step) {
      await update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: step.think } });
    } else if ('tool' in step) {
      await update({
        sessionUpdate: 'tool_call',
        toolCallId: step.tool.id,
        title: step.tool.title,
        kind: step.tool.kind ?? 'other',
        status: step.tool.status ?? 'in_progress',
        locations: (step.tool.paths ?? []).map((p) => ({ path: path.resolve(state.cwd, p) })),
        rawInput: step.tool.input,
      });
    } else if ('toolDone' in step) {
      await update({
        sessionUpdate: 'tool_call_update',
        toolCallId: step.toolDone.id,
        status: step.toolDone.status ?? 'completed',
        content: step.toolDone.output
          ? [{ type: 'content', content: { type: 'text', text: step.toolDone.output } }]
          : undefined,
      });
    } else if ('permission' in step) {
      const ask = step.permission;
      if (state.mode === 'auto') {
        if (ask.onAllow) await play(ask.onAllow, sessionId, state, client, signal);
        continue;
      }
      const answer = await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: { toolCallId: ask.toolCallId, title: ask.title, kind: ask.kind ?? 'other' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const outcome = answer.outcome;
      const branch =
        outcome.outcome === 'cancelled'
          ? ask.onCancel
          : outcome.optionId === 'allow'
            ? ask.onAllow
            : ask.onReject;
      if (branch) await play(branch, sessionId, state, client, signal);
    } else if ('mode' in step) {
      state.mode = step.mode;
      await update({ sessionUpdate: 'current_mode_update', currentModeId: step.mode });
    } else if ('contextUsage' in step) {
      const { used, size, costUsd } = step.contextUsage;
      await update({
        sessionUpdate: 'usage_update',
        used,
        size,
        ...(costUsd !== undefined ? { cost: { amount: costUsd, currency: 'USD' } } : {}),
      });
    } else if ('sleep' in step) {
      await sleep(step.sleep, signal);
    } else if ('hang' in step) {
      await new Promise<void>((_, reject) => {
        if (!step.hang.ignoreCancel) {
          signal.addEventListener('abort', () => reject(new TurnCancelled()), { once: true });
        }
      });
    } else if ('crash' in step) {
      process.exit(step.crash);
    } else if ('garbage' in step) {
      process.stdout.write(`${step.garbage}\n`);
    } else if ('stderr' in step) {
      process.stderr.write(`${step.stderr}\n`);
    } else if ('writeFile' in step) {
      const target = insideCwd(state.cwd, step.writeFile.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, fillIn(step.writeFile.content, state.cwd));
    } else if ('background' in step) {
      const pidFile = insideCwd(state.cwd, step.background.pidFile);
      const script = fileURLToPath(new URL('./idle-descendant.mjs', import.meta.url));
      const shell =
        process.platform === 'win32'
          ? spawn('cmd.exe', ['/d', '/s', '/c', `start "" /b "${process.execPath}" "${script}" "${pidFile}"`], {
              stdio: 'ignore',
              windowsVerbatimArguments: true,
            })
          : spawn('/bin/sh', ['-c', `"${process.execPath}" "${script}" "${pidFile}" &`], { stdio: 'ignore' });
      shell.unref();
    } else if ('mcp' in step) {
      mcpSeq += 1;
      const toolCallId = `mcp-${mcpSeq}`;
      await update({
        sessionUpdate: 'tool_call',
        toolCallId,
        title: step.mcp.tool,
        kind: 'other',
        status: 'in_progress',
        rawInput: step.mcp.args,
      });
      const result = await callTool(state, step.mcp.tool, fillIn(step.mcp.args ?? {}, state.cwd));
      state.saw(result.text);
      await update({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: result.ok ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: result.text } }],
      });
    } else if ('whenOffered' in step) {
      if (await offersTool(state, step.whenOffered.tool)) {
        await play(step.whenOffered.steps, sessionId, state, client, signal);
      }
    } else if ('repeat' in step) {
      for (let i = 0; i < step.repeat.times; i += 1) {
        await play(step.repeat.steps, sessionId, state, client, signal);
      }
    }
  }
}

function requireSession(sessionId: string): SessionState {
  const state = sessions.get(sessionId);
  if (!state) throw new Error(`Unknown session ${sessionId}`);
  return state;
}

async function main(): Promise<void> {
  // Like an agent deep in a tool call, the turn in flight plays to its end even
  // after the client is gone; only killing the process stops it. Orphan checks
  // depend on this: an agent that died at its next write would look harmless.
  process.stdout.on('error', () => {});
  if (scenario.startup === 'crash') process.exit(3);
  if (scenario.startup === 'garbage') process.stdout.write('this is not json-rpc\n');

  const initialMode = scenario.modes?.initial ?? 'default';
  const modeState = (mode: string) => ({
    currentModeId: mode,
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'auto', name: 'Auto' },
    ],
  });

  const app = agent({ name: 'loxo-fake-agent' })
    .onRequest(methods.agent.initialize, async () => {
      if (scenario.startup === 'hang') await new Promise<never>(() => {});
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: scenario.loadSession === true,
          mcpCapabilities: { http: true, sse: false },
          ...(scenario.resumeSession ? { sessionCapabilities: { resume: {} } } : {}),
        },
        agentInfo: { name: 'loxo-fake-agent', version: '0.1.0' },
      };
    })
    .onRequest(methods.agent.session.new, async ({ params }) => {
      sessionSeq += 1;
      const sessionId = `fake-${process.pid}-${sessionSeq}`;
      sessions.set(sessionId, { cwd: params.cwd, mcp: httpServers(params.mcpServers), turn: null, mode: initialMode, saw: () => {} });
      return { sessionId, modes: modeState(initialMode) };
    })
    .onRequest(methods.agent.session.load, async ({ params }) => {
      if (!scenario.loadSession) throw new Error('session/load is not supported');
      if (scenario.forgetSessions) throw new Error(`Unknown session ${params.sessionId}`);
      sessions.set(params.sessionId, { cwd: params.cwd, mcp: httpServers(params.mcpServers), turn: null, mode: initialMode, saw: () => {} });
      return { modes: modeState(initialMode) };
    })
    .onRequest(methods.agent.session.resume, async ({ params }) => {
      if (!scenario.resumeSession) throw new Error('session/resume is not supported');
      if (scenario.resumeSession === 'hang') await new Promise<never>(() => {});
      if (scenario.resumeSession === 'fail') throw new Error(`Unknown session ${params.sessionId}`);
      sessions.set(params.sessionId, { cwd: params.cwd, mcp: httpServers(params.mcpServers), turn: null, mode: initialMode, saw: () => {} });
      return { modes: modeState(initialMode) };
    })
    .onRequest(methods.agent.session.setMode, async ({ params }) => {
      if (scenario.modes?.refuseSwitch) throw new Error(`Mode ${params.modeId} is not allowed here`);
      requireSession(params.sessionId).mode = params.modeId;
      return {};
    })
    .onNotification(methods.agent.session.cancel, async ({ params }) => {
      sessions.get(params.sessionId)?.turn?.abort();
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const state = requireSession(params.sessionId);
      const turn = nextTurn();
      const controller = new AbortController();
      state.turn = controller;
      const prompt = (params.prompt as { type: string; text?: string }[])
        .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
        .join('\n');
      const endWitness = witness(state, prompt);
      try {
        await play(turn.steps, params.sessionId, state, client, controller.signal);
      } catch (err) {
        if (err instanceof TurnCancelled) return { stopReason: 'cancelled' as const };
        throw err;
      } finally {
        endWitness();
        state.turn = null;
      }
      return {
        stopReason: turn.stopReason ?? 'end_turn',
        ...(turn.usage
          ? {
              usage: {
                inputTokens: turn.usage.inputTokens,
                outputTokens: turn.usage.outputTokens,
                totalTokens: turn.usage.inputTokens + turn.usage.outputTokens,
              },
            }
          : {}),
      };
    });

  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
  );
  const connection = app.connect(stream);
  await connection.closed;
}

main().catch(fail);
