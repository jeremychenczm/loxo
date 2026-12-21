import { Router } from 'express';
import { accessOf, guard, type GuardedRequest } from '../../http/middleware/access';
import { requireAuth } from '../../http/middleware/auth';
import { acceptInvite, previewInvite } from './invites.service';

/** The invite link itself: a public preview, and joining once signed in. */
export const inviteLinksRouter = Router();

inviteLinksRouter.get('/:token', guard, async (req, res, next) => {
  try {
    res.json(await previewInvite(String(req.params.token ?? '')));
  } catch (error) {
    next(error);
  }
});

inviteLinksRouter.post('/:token/accept', requireAuth, guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json(await acceptInvite(String(req.params.token ?? ''), accessOf(req).actorId));
  } catch (error) {
    next(error);
  }
});
