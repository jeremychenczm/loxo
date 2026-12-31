import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import type { InvitableRole } from '../../src/db/schema';
import { createApp } from '../../src/http/app';

/** Shared by the workspace suites: one app in workspace mode and helpers that go through its HTTP API. */
export const app = createApp('workspace');

export interface TestUser {
  id: string;
  username: string;
  token: string;
}

export interface TestProject {
  id: string;
  name: string;
  repository: string;
}

export function auth(user: { token: string }): Record<string, string> {
  return { Authorization: `Bearer ${user.token}` };
}

export function unique(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

export async function signUp(name: string): Promise<TestUser> {
  const username = unique(name);
  const res = await request(app)
    .post('/auth/register')
    .send({ email: `${username}@example.com`, username, password: 'a-strong-password' });
  expect(res.status).toBe(201);
  return { id: res.body.user.id, username, token: res.body.token };
}

export async function createProject(owner: TestUser, repository = `${unique('acme')}/orders`): Promise<TestProject> {
  const res = await request(app).post('/api/workspace/projects').set(auth(owner)).send({ repository });
  expect(res.status).toBe(201);
  return res.body.project;
}

/** Adds `user` with `role` through an invite link created by `inviter`. */
export async function addMember(project: TestProject, inviter: TestUser, user: TestUser, role: InvitableRole): Promise<void> {
  const invite = await request(app)
    .post(`/api/workspace/projects/${project.id}/invites`)
    .set(auth(inviter))
    .send({ role });
  expect(invite.status).toBe(201);
  const accepted = await request(app).post(`/api/workspace/invites/${invite.body.token}/accept`).set(auth(user));
  expect(accepted.status).toBe(200);
}

export async function setRole(project: TestProject, manager: TestUser, user: TestUser, role: InvitableRole): Promise<void> {
  const res = await request(app)
    .patch(`/api/workspace/projects/${project.id}/members/${user.id}`)
    .set(auth(manager))
    .send({ role });
  expect(res.status).toBe(200);
}

export async function connectCode(project: TestProject, member: TestUser): Promise<string> {
  const res = await request(app).post(`/api/workspace/projects/${project.id}/connect-codes`).set(auth(member));
  expect(res.status).toBe(201);
  return res.body.code;
}

export interface TestConnection {
  id: string;
  token: string;
}

/** Creates a code and redeems it, as `loxo connect` would. */
export async function connectAgent(project: TestProject, member: TestUser, name?: string): Promise<TestConnection> {
  const code = await connectCode(project, member);
  const res = await request(app).post('/api/workspace/connect').send({ code, client: 'claude-code', name });
  expect(res.status).toBe(201);
  return { id: res.body.connection.id, token: res.body.token };
}

export interface TestEvent {
  seq: number;
  type: string;
  at: string;
  actor: { userId: string; username: string } | null;
  connectionId: string | null;
  sessionId: string | null;
  data: Record<string, unknown>;
}

/** Every event of the project after `after`, following pages. */
export async function eventsOf(project: TestProject, viewer: TestUser, after = 0): Promise<TestEvent[]> {
  const all: TestEvent[] = [];
  let cursor = after;
  for (;;) {
    const res = await request(app)
      .get(`/api/workspace/projects/${project.id}/events`)
      .query({ after: cursor, limit: 500 })
      .set(auth(viewer));
    expect(res.status).toBe(200);
    all.push(...res.body.events);
    if (!res.body.hasMore) return all;
    cursor = res.body.events.at(-1).seq;
  }
}

const MCP_HEADERS = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };

/** One JSON-RPC request to the workspace MCP endpoint. */
export function mcp(token: string | null, method: string, params: Record<string, unknown> = {}) {
  const req = request(app).post('/api/workspace/mcp').set(MCP_HEADERS);
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req.send({ jsonrpc: '2.0', id: 1, method, params });
}

export const INITIALIZE_PARAMS = {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'workspace-tests', version: '1.0.0' },
};

export interface HookReply {
  context: string | null;
  through: number | null;
  given: number[];
  briefing: boolean;
  reminder: boolean;
  block: string | null;
}

export function hook(token: string | null, body: Record<string, unknown>) {
  const req = request(app).post('/api/workspace/hook');
  if (token) req.set('Authorization', `Bearer ${token}`);
  return req.send(body);
}

/** Plays the part of the `loxo hook` command: keeps the cursor and the decisions given in one session context. */
export class HookClient {
  cursor: number | null = null;
  given = new Set<number>();
  edited: string[] = [];

  constructor(
    readonly agent: TestConnection,
    readonly branch = 'main',
    readonly sessionId = unique('session'),
    readonly agentId: string | null = null
  ) {}

  async send(event: string, body: Record<string, unknown> = {}): Promise<HookReply> {
    const reply = await this.lose(event, body);
    if (reply.through !== null) this.cursor = reply.through;
    for (const number of reply.given) this.given.add(number);
    return reply;
  }

  /** Sends an event whose reply never reaches the agent, as when the hook times out. */
  async lose(event: string, body: Record<string, unknown> = {}): Promise<HookReply> {
    const res = await hook(this.agent.token, {
      event,
      session: { id: this.sessionId, agentId: this.agentId },
      branch: this.branch,
      cursor: this.cursor,
      given: [...this.given],
      ...body,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as HookReply;
  }

  read(...paths: string[]): Promise<HookReply> {
    return this.send('tool', { paths: paths.map((path) => ({ path, action: 'read' })) });
  }

  edit(...paths: string[]): Promise<HookReply> {
    this.edited.push(...paths);
    return this.send('tool', { paths: paths.map((path) => ({ path, action: 'edit' })) });
  }

  changes(): Promise<HookReply> {
    return this.send('tool', { wants: { changes: true } });
  }

  stop(body: Record<string, unknown> = {}): Promise<HookReply> {
    return this.send('stop', { edited: this.edited, ...body });
  }

  /** A new context, as after compaction or /clear. */
  forget(): void {
    this.given.clear();
    this.edited = [];
  }
}
