import { Router } from 'express';
import { accessOf, guard, isUuid, type GuardedRequest } from '../../http/middleware/access';
import { requireAuth } from '../../http/middleware/auth';
import { createInvite, inviteNotFound, listInvites, parseInviteLifetime, revokeInvite } from './invites.service';
import {
  changeMemberRole,
  leaveRepository,
  listMembers,
  memberNotFound,
  parseGrantableRole,
  removeMember,
} from './members.service';

/** Members and invite links of one repository, mounted beside the repositories router. */
export const membershipRouter = Router();

function bodyOf(req: GuardedRequest): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

function memberParam(req: GuardedRequest): string {
  const userId = String(req.params.userId ?? '');
  if (!isUuid(userId)) throw memberNotFound();
  return userId;
}

membershipRouter.get('/:id/members', requireAuth, guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ members: await listMembers(accessOf(req).repository!.id) });
  } catch (error) {
    next(error);
  }
});

membershipRouter.patch('/:id/members/:userId', requireAuth, guard, async (req: GuardedRequest, res, next) => {
  try {
    const { actorId, repository } = accessOf(req);
    const role = parseGrantableRole(bodyOf(req).role);
    res.json({ member: await changeMemberRole(repository!.id, actorId, memberParam(req), role) });
  } catch (error) {
    next(error);
  }
});

membershipRouter.delete('/:id/members/:userId', requireAuth, guard, async (req: GuardedRequest, res, next) => {
  try {
    const { actorId, repository } = accessOf(req);
    await removeMember(repository!.id, actorId, memberParam(req));
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

membershipRouter.post('/:id/leave', requireAuth, guard, async (req: GuardedRequest, res, next) => {
  try {
    const { actorId, repository } = accessOf(req);
    await leaveRepository(repository!.id, actorId);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

membershipRouter.get('/:id/invites', requireAuth, guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ invites: await listInvites(accessOf(req).repository!.id) });
  } catch (error) {
    next(error);
  }
});

membershipRouter.post('/:id/invites', requireAuth, guard, async (req: GuardedRequest, res, next) => {
  try {
    const { actorId, repository } = accessOf(req);
    const body = bodyOf(req);
    const role = parseGrantableRole(body.role);
    const lifetimeDays = parseInviteLifetime(body.expiresInDays);
    res.status(201).json(await createInvite(repository!.id, actorId, role, lifetimeDays));
  } catch (error) {
    next(error);
  }
});

membershipRouter.delete('/:id/invites/:inviteId', requireAuth, guard, async (req: GuardedRequest, res, next) => {
  try {
    const inviteId = String(req.params.inviteId ?? '');
    if (!isUuid(inviteId)) throw inviteNotFound();
    await revokeInvite(accessOf(req).repository!.id, inviteId);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});
