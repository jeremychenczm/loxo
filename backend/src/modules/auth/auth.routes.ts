import { Router } from 'express';
import { z } from 'zod';
import { guard } from '../../http/middleware/access';
import { requireAuth, type AuthedRequest } from '../../http/middleware/auth';
import { badRequest, notFound } from '../../http/errors';
import { authenticateUser, getUserById, registerUser } from './auth.service';
import { config, type AppMode, type RepositorySource } from '../../config';
import { completeOperatorSetup, operatorExists } from './operator.service';
import { issueToken } from './tokens';

const registerSchema = z.object({
  email: z.string().email(),
  username: z.string().min(3).max(32),
  password: z.string().min(8).max(128),
  inviteToken: z.string().max(200).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const setupSchema = z.object({
  token: z.string().trim().min(1).max(200),
  email: z.string().email(),
  password: z.string().min(8).max(128),
  username: z.string().min(3).max(32).optional(),
});

export const authRouter = Router();

const SOURCE_ORDER: readonly RepositorySource[] = ['github', 'directory'];

authRouter.post('/register', guard, async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      throw badRequest('invalid_input', parsed.error.issues[0]?.message ?? 'Invalid input');
    }
    const user = await registerUser(parsed.data);
    res.status(201).json({ user, token: issueToken({ sub: user.id, email: user.email }) });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/login', guard, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      throw badRequest('invalid_input', 'Email and password are required');
    }
    const user = await authenticateUser(parsed.data);
    res.json({ user, token: issueToken({ sub: user.id, email: user.email }) });
  } catch (error) {
    next(error);
  }
});

/** Creates the server operator with a setup token from the server log. */
authRouter.post('/setup', guard, async (req, res, next) => {
  try {
    const parsed = setupSchema.safeParse(req.body);
    if (!parsed.success) {
      throw badRequest('invalid_input', parsed.error.issues[0]?.message ?? 'Invalid input');
    }
    const { user, created } = await completeOperatorSetup(parsed.data);
    res.status(created ? 201 : 200).json({ user, token: issueToken({ sub: user.id, email: user.email }) });
  } catch (error) {
    next(error);
  }
});

/** Server settings the sign-up, setup and repository pages adapt to. */
authRouter.get('/server', guard, async (req, res, next) => {
  try {
    const sources = config.repositorySources();
    res.json({
      // The mode this app serves; createApp may be given one other than LOXO_MODE.
      mode: (req.app.locals.mode as AppMode | undefined) ?? config.mode(),
      signup: config.signup(),
      operatorExists: await operatorExists(),
      repositorySources: SOURCE_ORDER.filter((source) => sources.has(source)),
      repositoryCreators: config.repositoryCreators(),
    });
  } catch (error) {
    next(error);
  }
});

authRouter.get('/me', requireAuth, guard, async (req: AuthedRequest, res, next) => {
  try {
    const user = await getUserById(req.auth!.userId);
    if (!user) throw notFound('User not found');
    res.json({ user });
  } catch (error) {
    next(error);
  }
});
