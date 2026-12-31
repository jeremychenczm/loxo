import { Router } from 'express';
import { z } from 'zod';
import { badRequest, notFound } from '../../http/errors';
import { accessOf, workspaceGuard, type WorkspaceRequest } from '../workspace/guard';
import { authenticateUser, getUserById, registerUser } from './auth.service';
import { config } from '../../config';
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

authRouter.post('/register', workspaceGuard, async (req, res, next) => {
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

authRouter.post('/login', workspaceGuard, async (req, res, next) => {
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
authRouter.post('/setup', workspaceGuard, async (req, res, next) => {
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

/** Server settings the sign-up and setup pages adapt to. */
authRouter.get('/server', workspaceGuard, async (_req, res, next) => {
  try {
    res.json({ signup: config.signup(), operatorExists: await operatorExists() });
  } catch (error) {
    next(error);
  }
});

authRouter.get('/me', workspaceGuard, async (req: WorkspaceRequest, res, next) => {
  try {
    const user = await getUserById(accessOf(req).actorId!);
    if (!user) throw notFound('User not found');
    res.json({ user });
  } catch (error) {
    next(error);
  }
});
