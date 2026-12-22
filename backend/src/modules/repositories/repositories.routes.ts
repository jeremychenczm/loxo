import { Router } from 'express';
import { z } from 'zod';
import { badRequest } from '../../http/errors';
import { accessOf, guard, type GuardedRequest } from '../../http/middleware/access';
import { requireAuth } from '../../http/middleware/auth';
import {
  createRepository,
  deleteRepository,
  inspectRepository,
  listRepositories,
  toRepositoryView,
  updateRepository,
  type CreateRepositoryInput,
} from './repositories.service';

export const repositoriesRouter = Router();
repositoriesRouter.use(requireAuth);

const checkSchema = z.object({
  name: z.string().trim().min(1).max(64),
  command: z.string().trim().min(1).max(2000),
  timeoutSeconds: z.number().int().min(1).max(3600).default(600),
});

const settingsSchema = z.object({
  name: z.string().max(120).optional(),
  defaultBranch: z.string().trim().min(1).max(200).optional(),
  setupCommand: z.string().max(2000).nullable().optional(),
  checks: z.array(checkSchema).max(20).optional(),
});

const directorySchema = settingsSchema.extend({
  source: z.literal('directory').optional(),
  rootPath: z.string().trim().min(1).max(1024),
});

const githubSchema = z.object({
  source: z.literal('github'),
  url: z.string().trim().min(1).max(500),
  token: z
    .string()
    .trim()
    .max(1000)
    .regex(/^[\x21-\x7e]*$/, 'The access token may contain only visible ASCII characters')
    .optional(),
  name: z.string().max(120).optional(),
  defaultBranch: z.string().trim().min(1).max(200).optional(),
  ownerEmail: z.string().trim().email().max(320).optional(),
});

function parseOr400<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw badRequest('invalid_input', parsed.error.issues[0]?.message ?? 'Invalid input');
  }
  return parsed.data;
}

/** The body's `source` picks the shape; without one it is a directory registration. */
function parseCreate(body: unknown): CreateRepositoryInput {
  const source = body && typeof body === 'object' ? (body as { source?: unknown }).source : undefined;
  return source === 'github' ? parseOr400(githubSchema, body) : parseOr400(directorySchema, body);
}

repositoriesRouter.get('/', guard, async (req: GuardedRequest, res, next) => {
  try {
    const rows = await listRepositories(accessOf(req).actorId);
    res.json({ repositories: rows.map(({ repository, role }) => toRepositoryView(repository, role)) });
  } catch (error) {
    next(error);
  }
});

repositoriesRouter.post('/', guard, async (req: GuardedRequest, res, next) => {
  try {
    const { actorId } = accessOf(req);
    const created = await createRepository(actorId, parseCreate(req.body));
    res.status(201).json({ repository: toRepositoryView(created, created.userId === actorId ? 'owner' : null) });
  } catch (error) {
    next(error);
  }
});

repositoriesRouter.get('/:id', guard, async (req: GuardedRequest, res, next) => {
  try {
    const { repository, role } = accessOf(req);
    res.json({ repository: toRepositoryView(repository!, role) });
  } catch (error) {
    next(error);
  }
});

repositoriesRouter.patch('/:id', guard, async (req: GuardedRequest, res, next) => {
  try {
    const access = accessOf(req);
    const input = parseOr400(settingsSchema, req.body);
    const updated = await updateRepository(access.ownerId, String(req.params.id), input);
    res.json({ repository: toRepositoryView(updated, access.role) });
  } catch (error) {
    next(error);
  }
});

repositoriesRouter.post('/:id/inspect', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ inspection: await inspectRepository(accessOf(req).ownerId, String(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

repositoriesRouter.delete('/:id', guard, async (req: GuardedRequest, res, next) => {
  try {
    await deleteRepository(accessOf(req).ownerId, String(req.params.id));
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});
