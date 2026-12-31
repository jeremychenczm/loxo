import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/http/app';

const ENGINE_ROUTES = [
  '/api/agents',
  '/api/crews',
  '/api/human-requests',
  '/api/providers',
  '/api/repositories',
  '/api/runs',
  '/api/tasks',
];

describe('workspace mode', () => {
  it('serves health and sign-in', async () => {
    const app = createApp('workspace');
    expect((await request(app).get('/health')).status).toBe(200);
    expect((await request(app).get('/auth/server')).status).toBe(200);
  });

  it('serves none of the engine routes and no agent control plane', async () => {
    const app = createApp('workspace');
    for (const route of ENGINE_ROUTES) {
      expect({ route, status: (await request(app).get(route)).status }).toEqual({ route, status: 404 });
    }
    expect((await request(app).post('/mcp').send({})).status).toBe(404);
  });
});

describe('engine mode', () => {
  it('keeps serving the engine routes and the agent control plane', async () => {
    const app = createApp('engine');
    for (const route of ENGINE_ROUTES) {
      expect({ route, status: (await request(app).get(route)).status }).toEqual({ route, status: 401 });
    }
    expect((await request(app).post('/mcp').send({})).status).not.toBe(404);
  });
});
