import path from 'node:path';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';
import { humanRequests, repositoryMembers, tasks } from '../src/db/schema';
import { createApp } from '../src/http/app';
import { initFixtureRepo, makeSandbox, removeSandbox } from './fixtures/git-repo';

const app = createApp();
const T = 30_000;
let token = '';
let userId = '';
let sandbox = '';

const auth = () => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  await pool.query('TRUNCATE TABLE users CASCADE');
  const reg = await request(app)
    .post('/auth/register')
    .send({ email: 'members@example.com', username: 'membersuser', password: 'a-strong-password' });
  token = reg.body.token;
  userId = reg.body.user.id;
  sandbox = makeSandbox('repository-members');
});

afterAll(() => removeSandbox(sandbox));

describe('repository ownership records', () => {
  it('makes whoever registers a repository its owner member', { timeout: T }, async () => {
    const dir = await initFixtureRepo(path.join(sandbox, 'owned'));
    const res = await request(app).post('/api/repositories').set(auth()).send({ rootPath: dir });
    expect(res.status).toBe(201);
    expect(res.body.repository.mergeMinRole).toBe('maintain');

    const members = await db.select().from(repositoryMembers).where(eq(repositoryMembers.repositoryId, res.body.repository.id));
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ userId, role: 'owner', addedBy: userId });

    expect((await request(app).delete(`/api/repositories/${res.body.repository.id}`).set(auth())).status).toBe(200);
    expect(await db.select().from(repositoryMembers).where(eq(repositoryMembers.repositoryId, res.body.repository.id))).toEqual(
      []
    );
  });

  it('records who created a task and who answered its request', { timeout: T }, async () => {
    const created = await request(app).post('/api/tasks').set(auth()).send({ title: 'Credit the creator' });
    expect(created.status).toBe(201);
    const taskId = created.body.task.id as string;
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    expect(task).toMatchObject({ userId, createdBy: userId });

    const [open] = await db.insert(humanRequests).values({ taskId, kind: 'input' }).returning();
    expect(open!.answeredBy).toBeNull();
    const res = await request(app).post(`/api/human-requests/${open!.id}/answer`).set(auth()).send({ choice: 'go ahead' });
    expect(res.status).toBe(200);
    const [answered] = await db.select().from(humanRequests).where(eq(humanRequests.id, open!.id));
    expect(answered).toMatchObject({ status: 'answered', answeredBy: userId });
  });
});
