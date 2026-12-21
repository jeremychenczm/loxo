import { Router } from 'express';
import { z } from 'zod';
import { badRequest } from '../../http/errors';
import { accessOf, guard, type GuardedRequest } from '../../http/middleware/access';
import { requireAuth } from '../../http/middleware/auth';
import { decideInterruptedRun } from '../ownership/recovery-decisions';
import { answerHumanRequest, listHumanRequests, ownedRequest } from './human-requests.service';

export const humanRequestsRouter = Router();
humanRequestsRouter.use(requireAuth);

humanRequestsRouter.get('/', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({
      status: z.enum(['open', 'answered', 'expired', 'cancelled']).optional(),
      taskId: z.string().uuid().optional(),
    });
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) throw badRequest('invalid_input', 'Invalid request filter');
    res.json({ requests: await listHumanRequests(accessOf(req).actorId, parsed.data) });
  } catch (error) {
    next(error);
  }
});

humanRequestsRouter.post('/:id/answer', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({
      choice: z.string().trim().min(1).max(4000),
      note: z.string().trim().max(2000).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw badRequest('invalid_input', 'An answer needs a choice');
    const { ownerId, actorId } = accessOf(req);
    const request = await ownedRequest(ownerId, String(req.params.id));
    res.json({
      request:
        request.kind === 'retry'
          ? await decideInterruptedRun(actorId, request, parsed.data)
          : await answerHumanRequest(ownerId, request.id, parsed.data, actorId),
    });
  } catch (error) {
    next(error);
  }
});
