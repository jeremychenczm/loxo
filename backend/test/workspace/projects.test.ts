import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { addMember, app, auth, createProject, signUp, unique, type TestUser } from './support';

let owner: TestUser;
let outsider: TestUser;

beforeAll(async () => {
  owner = await signUp('owner');
  outsider = await signUp('outsider');
});

describe('creating a project', () => {
  it('needs no clone: the creator becomes owner and the name defaults to the repository name', async () => {
    const slug = `${unique('Acme')}/Orders`;
    const res = await request(app).post('/api/workspace/projects').set(auth(owner)).send({ repository: slug });
    expect(res.status).toBe(201);
    expect(res.body.project).toMatchObject({ name: 'Orders', repository: slug, role: 'owner' });
  });

  it('reads the usual ways of writing a GitHub repository', async () => {
    const owners = [unique('a'), unique('b'), unique('c'), unique('d')];
    const spellings = [
      `https://github.com/${owners[0]}/shop.git`,
      `git@github.com:${owners[1]}/shop.git`,
      `ssh://git@github.com/${owners[2]}/shop`,
      `github.com/${owners[3]}/shop/`,
    ];
    for (const [index, repository] of spellings.entries()) {
      const res = await request(app).post('/api/workspace/projects').set(auth(owner)).send({ repository, name: 'Shop' });
      expect({ repository, status: res.status }).toEqual({ repository, status: 201 });
      expect(res.body.project.repository).toBe(`${owners[index]}/shop`);
    }
  });

  it('refuses anything that is not a repository on github.com', async () => {
    for (const repository of ['https://gitlab.com/acme/orders', 'acme', 'acme/orders/extra', 'C:\\code\\orders', '', 42]) {
      const res = await request(app).post('/api/workspace/projects').set(auth(owner)).send({ repository });
      expect({ repository, status: res.status, code: res.body.code }).toEqual({
        repository,
        status: 400,
        code: 'invalid_repository',
      });
    }
  });

  it('keeps one project per repository, whatever the letter case', async () => {
    const repository = `${unique('acme')}/orders`;
    await createProject(owner, repository);
    const res = await request(app)
      .post('/api/workspace/projects')
      .set(auth(outsider))
      .send({ repository: repository.toUpperCase() });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('project_exists');
  });

  it('needs a signed-in person', async () => {
    const res = await request(app).post('/api/workspace/projects').send({ repository: 'acme/orders' });
    expect(res.status).toBe(401);
  });
});

describe('seeing projects', () => {
  it('lists only the projects a person belongs to, with their role', async () => {
    const mine = await createProject(owner);
    const shared = await createProject(outsider);
    await addMember(shared, outsider, owner, 'read');

    const res = await request(app).get('/api/workspace/projects').set(auth(owner));
    const byId = new Map(res.body.projects.map((p: { id: string; role: string }) => [p.id, p.role]));
    expect(byId.get(mine.id)).toBe('owner');
    expect(byId.get(shared.id)).toBe('read');

    const theirs = await request(app).get('/api/workspace/projects').set(auth(outsider));
    expect(theirs.body.projects.map((p: { id: string }) => p.id)).not.toContain(mine.id);
  });

  it('answers "not found" to people outside the project', async () => {
    const project = await createProject(owner);
    expect((await request(app).get(`/api/workspace/projects/${project.id}`).set(auth(owner))).status).toBe(200);
    const res = await request(app).get(`/api/workspace/projects/${project.id}`).set(auth(outsider));
    expect(res.status).toBe(404);
    expect((await request(app).get('/api/workspace/projects/not-a-uuid').set(auth(owner))).status).toBe(404);
  });
});

describe('deleting a project', () => {
  it('is for the owner alone', async () => {
    const project = await createProject(owner);
    const admin = await signUp('admin');
    await addMember(project, owner, admin, 'admin');

    expect((await request(app).delete(`/api/workspace/projects/${project.id}`).set(auth(admin))).status).toBe(403);
    expect((await request(app).delete(`/api/workspace/projects/${project.id}`).set(auth(owner))).status).toBe(204);
    expect((await request(app).get(`/api/workspace/projects/${project.id}`).set(auth(owner))).status).toBe(404);
  });
});
