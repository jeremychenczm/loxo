import { Router } from 'express';
import { z } from 'zod';
import { badRequest } from '../../http/errors';
import { accessOf, guard, type GuardedRequest } from '../../http/middleware/access';
import { requireAuth } from '../../http/middleware/auth';
import { listRunEvents } from './run-events.service';
import { getRun, listRuns } from './runs.service';

export const runsRouter = Router();
runsRouter.use(requireAuth);

runsRouter.get('/', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({
      taskId: z.string().uuid().optional(),
      agentId: z.string().uuid().optional(),
      status: z.enum(['queued', 'running', 'interrupted', 'succeeded', 'failed', 'cancelled']).optional(),
    });
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) throw badRequest('invalid_input', 'Invalid run filter');
    res.json({ runs: await listRuns(accessOf(req).actorId, parsed.data) });
  } catch (error) {
    next(error);
  }
});

runsRouter.get('/:id', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ run: await getRun(accessOf(req).ownerId, String(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

/** Event history after `after` (exclusive), for replay and for backfilling a live view. */
runsRouter.get('/:id/events', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({ after: z.coerce.number().int().nonnegative().optional() });
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) throw badRequest('invalid_input', 'after must be a non-negative integer');
    res.json({
      events: await listRunEvents(accessOf(req).ownerId, String(req.params.id), parsed.data.after ?? 0),
    });
  } catch (error) {
    next(error);
  }
});
