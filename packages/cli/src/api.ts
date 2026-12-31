import { exec } from 'node:child_process';
import { CliError } from './context';

const REQUEST_TIMEOUT_MS = 15_000;
const MCP_PROTOCOL_VERSION = '2025-06-18';

/** A refusal from the Loxo server, with its error code. */
export class ServerError extends CliError {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Other fields of the refusal, such as the current version of a conflict. */
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

/** Accepts `host:port` or a full URL; drops a trailing slash. */
export function normalizeServer(input: string): string {
  const raw = input.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new CliError(`Not a server address: ${input}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new CliError(`Use an http or https server address, not ${input}`);
  if (url.username || url.password || url.search || url.hash) throw new CliError(`Give the server address without credentials or query: ${input}`);
  return url.toString().replace(/\/+$/, '');
}

async function send(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    const cause = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error);
    throw new CliError(`Cannot reach the Loxo server at ${new URL(url).origin}: ${cause}`);
  }
}

/** Calls the workspace API; a non-2xx answer becomes a ServerError with the server's message. */
export async function api<T>(
  server: string,
  method: 'GET' | 'POST',
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await send(`${server}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    // Reported below with the status.
  }
  if (!res.ok) {
    const { code, message, ...details } = (payload ?? {}) as { code?: string; message?: string } & Record<string, unknown>;
    throw new ServerError(res.status, code ?? `http_${res.status}`, message ?? `The server answered ${res.status}`, details);
  }
  return payload as T;
}

/** Runs a client's header helper command the way the client would, and returns the headers it prints. */
export function runHeaderHelper(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    exec(command, { cwd, env, timeout: REQUEST_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        reject(new CliError(`The token helper failed: ${String(stderr).trim() || error.message}`));
        return;
      }
      try {
        const headers = JSON.parse(String(stdout)) as unknown;
        if (!headers || typeof headers !== 'object' || Object.values(headers).some((v) => typeof v !== 'string')) {
          throw new Error('not an object of strings');
        }
        resolve(headers as Record<string, string>);
      } catch {
        reject(new CliError('The token helper did not print a JSON object of headers'));
      }
    });
  });
}

interface JsonRpcResponse {
  result?: Record<string, unknown>;
  error?: { message?: string; data?: { code?: string } };
}

async function rpc(url: string, headers: Record<string, string>, body: Record<string, unknown>): Promise<JsonRpcResponse | null> {
  const res = await send(url, {
    method: 'POST',
    headers: { ...headers, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  });
  const text = await res.text();
  const payload = text ? (JSON.parse(text) as JsonRpcResponse) : null;
  if (!res.ok || payload?.error) {
    const message = payload?.error?.message ?? `The MCP endpoint answered ${res.status}`;
    throw new ServerError(res.status, payload?.error?.data?.code ?? `http_${res.status}`, message);
  }
  return payload;
}

export interface WhoAmI {
  agent: { connectionId: string; client: string; name: string | null; status: string };
  owner: { username: string; role: string };
  project: { id: string; name: string; repository: string };
}

/** Talks to the MCP endpoint the way an agent's client does and calls loxo_whoami. */
export async function callWhoami(mcpUrl: string, headers: Record<string, string>): Promise<WhoAmI> {
  const init = await rpc(mcpUrl, headers, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'loxo-cli', version: '0.1.0' } },
  });
  const version = String(init?.result?.protocolVersion ?? MCP_PROTOCOL_VERSION);
  const session = { ...headers, 'mcp-protocol-version': version };
  await rpc(mcpUrl, session, { method: 'notifications/initialized' });
  const call = await rpc(mcpUrl, session, { id: 2, method: 'tools/call', params: { name: 'loxo_whoami', arguments: {} } });
  const result = call?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
  const text = result?.content?.[0]?.text ?? '';
  if (result?.isError) throw new CliError(`loxo_whoami was refused: ${text}`);
  return JSON.parse(text) as WhoAmI;
}
