import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config, type AppMode } from '../config';
import { agentsRouter } from '../modules/agents/agents.routes';
import { authRouter } from '../modules/auth/auth.routes';
import { crewsRouter } from '../modules/crews/crews.routes';
import { humanRequestsRouter } from '../modules/human-requests/human-requests.routes';
import { tasksRouter } from '../modules/tasks/tasks.routes';
import { repositoriesRouter } from '../modules/repositories/repositories.routes';
import { membershipRouter } from '../modules/repositories/membership.routes';
import { inviteLinksRouter } from '../modules/repositories/invites.routes';
import { runsRouter } from '../modules/runs/runs.routes';
import { handleMcpRequest } from '../modules/control-plane/mcp-server';
import { providersRouter } from '../modules/providers/providers.routes';
import { workspaceRouter } from '../modules/workspace/workspace.routes';
import { serveCli } from './cli-download';
import { HttpError } from './errors';

/** Routers by mount path; the access policy has a rule for every route they serve. */
export const API_MOUNTS: ReadonlyArray<readonly [string, express.Router]> = [
  ['/auth', authRouter],
  ['/api/providers', providersRouter],
  ['/api/agents', agentsRouter],
  ['/api/crews', crewsRouter],
  ['/api/repositories', repositoriesRouter],
  ['/api/repositories', membershipRouter],
  ['/api/invites', inviteLinksRouter],
  ['/api/tasks', tasksRouter],
  ['/api/runs', runsRouter],
  ['/api/human-requests', humanRequestsRouter],
];

/** Routers served in workspace mode; the access policy covers them the same way. */
export const WORKSPACE_API_MOUNTS: ReadonlyArray<readonly [string, express.Router]> = [
  ['/auth', authRouter],
  ['/api/workspace', workspaceRouter],
];

export function createApp(mode: AppMode = config.mode()): express.Express {
  const app = express();
  app.locals.mode = mode;

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || config.corsOrigins.includes(origin) || config.corsOrigins.includes('*')) {
          callback(null, true);
          return;
        }
        callback(new HttpError(403, 'cors_rejected', `Origin not allowed: ${origin}`));
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  });

  for (const [path, router] of mode === 'workspace' ? WORKSPACE_API_MOUNTS : API_MOUNTS) app.use(path, router);
  if (mode === 'workspace') serveCli(app);

  if (mode === 'engine') {
    // Agent control plane; authenticated by per-run tokens, not user JWTs.
    app
      .route('/mcp')
      .post((req, res, next) => {
        handleMcpRequest(req, res).catch(next);
      })
      .all((_req, res) => {
        res.status(405).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed' },
          id: null,
        });
      });
  }

  app.use((_req, res) => {
    res.status(404).json({ code: 'not_found', message: 'Route not found' });
  });

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ code: err.code, message: err.message });
      return;
    }
    console.error('Unhandled error:', err);
    res.status(500).json({ code: 'internal_error', message: 'Internal server error' });
  });

  return app;
}
