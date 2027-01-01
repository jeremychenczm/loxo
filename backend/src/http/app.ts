import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config } from '../config';
import { authRouter } from '../modules/auth/auth.routes';
import { workspaceRouter } from '../modules/workspace/workspace.routes';
import { serveCli } from './cli-download';
import { HttpError } from './errors';

/** Routers by mount path; the access policy has a rule for every route they serve. */
export const API_MOUNTS: ReadonlyArray<readonly [string, express.Router]> = [
  ['/auth', authRouter],
  ['/api/workspace', workspaceRouter],
];

export function createApp(): express.Express {
  const app = express();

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

  for (const [path, router] of API_MOUNTS) app.use(path, router);
  serveCli(app);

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
