import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config';
import { badRequest, conflict } from '../../http/errors';
import { accessOf, guard, type GuardedRequest } from '../../http/middleware/access';
import { requireAuth } from '../../http/middleware/auth';
import { requestWake } from '../runs/wake';
import {
  abandonTaskWorkspace,
  finalizeTaskWorkspace,
  getTaskChanges,
  getTaskWorkspace,
  prepareTaskWorkspace,
  reconcileTaskWorkspace,
  reconcileWorkspace,
} from '../code-workspaces/workspace.service';
import { listApprovals, recordApproval } from './approvals.service';
import {
  createTask,
  deleteTask,
  getBoard,
  isWorkshop,
  listTasks,
  MAX_TASK_MEMBERS,
  moveTask,
  toTaskView,
  toTaskViews,
  updateTask,
} from './tasks.service';
import { addHumanTurn, listTurns } from './turns.service';
import { startWorkshop, stopWorkshop } from '../workshop/workshop.service';
import { workshopDiff, workshopView } from '../workshop/view';

export const tasksRouter = Router();
tasksRouter.use(requireAuth);

// Code workspace state and evidence. Preparation normally happens at run
// admission; the manual endpoints exist for diagnosis and recovery.
tasksRouter.get('/:id/workspace', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ workspace: await getTaskWorkspace(accessOf(req).ownerId, String(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/workspace/prepare', guard, async (req: GuardedRequest, res, next) => {
  try {
    const { ownerId, task } = accessOf(req);
    res.json({ workspace: await prepareTaskWorkspace(ownerId, task!) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/workspace/reconcile', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ workspace: await reconcileTaskWorkspace(accessOf(req).ownerId, String(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/:id/changes', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json(await getTaskChanges(accessOf(req).ownerId, String(req.params.id)));
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/workspaces/:workspaceId/reconcile', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({
      workspace: await reconcileWorkspace(accessOf(req).ownerId, String(req.params.id), String(req.params.workspaceId)),
    });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/workspace/merge', guard, async (req: GuardedRequest, res, next) => {
  try {
    const { ownerId, task } = accessOf(req);
    refuseWorkshop(task!);
    res.json(
      await finalizeTaskWorkspace(ownerId, task!.id, {
        action: 'merge',
        confirmCheckpoint: req.body?.confirmCheckpoint === true,
      })
    );
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/workspace/keep-branch', guard, async (req: GuardedRequest, res, next) => {
  try {
    const { ownerId, task } = accessOf(req);
    refuseWorkshop(task!);
    res.json(
      await finalizeTaskWorkspace(ownerId, task!.id, {
        action: 'keep_branch',
        confirmCheckpoint: req.body?.confirmCheckpoint === true,
      })
    );
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/workspace/abandon', guard, async (req: GuardedRequest, res, next) => {
  try {
    const { ownerId, task } = accessOf(req);
    refuseWorkshop(task!);
    res.json(
      await abandonTaskWorkspace(ownerId, task!.id, {
        confirmDiscard: req.body?.confirmDiscard === true,
      })
    );
  } catch (error) {
    next(error);
  }
});

const taskStatus = z.enum([
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'blocked',
  'done',
  'cancelled',
]);

const memberIds = z.array(z.string().uuid()).max(MAX_TASK_MEMBERS);

tasksRouter.get('/', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({
      repositoryId: z.string().uuid().optional(),
      status: taskStatus.optional(),
      leadAgentId: z.string().uuid().optional(),
    });
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) throw badRequest('invalid_input', 'Invalid task filter');
    res.json({ tasks: await toTaskViews(await listTasks(accessOf(req).actorId, parsed.data)) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/board', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({ repositoryId: z.string().uuid().optional() });
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) throw badRequest('invalid_input', 'Invalid board filter');
    res.json({ board: await getBoard(accessOf(req).actorId, parsed.data.repositoryId) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({
      title: z.string().trim().min(1).max(300),
      brief: z.string().max(10000).optional(),
      repositoryId: z.string().uuid().optional(),
      crewId: z.string().uuid().optional(),
      leadAgentId: z.string().uuid().optional(),
      memberAgentIds: memberIds.optional(),
      playbook: z.enum(['legacy', 'build', 'solo']).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw badRequest('invalid_input', 'Task title is required');
    if (parsed.data.playbook === 'legacy' && !config.legacyTasks) {
      throw badRequest('legacy_tasks_off', 'Tasks outside a workshop are turned off; use the build or solo playbook');
    }
    const { ownerId, actorId } = accessOf(req);
    const task = await createTask(ownerId, parsed.data, actorId);
    res.status(201).json({ task: await toTaskView(task) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/:id', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ task: await toTaskView(accessOf(req).task!) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.patch('/:id', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({
      title: z.string().trim().min(1).max(300).optional(),
      brief: z.string().max(10000).optional(),
      leadAgentId: z.string().uuid().nullable().optional(),
      memberAgentIds: memberIds.optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw badRequest('invalid_input', 'Invalid task update');
    const task = await updateTask(accessOf(req).ownerId, String(req.params.id), parsed.data);
    res.json({ task: await toTaskView(task) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/move', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({
      status: taskStatus,
      boardOrder: z.number().finite().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw badRequest('invalid_input', 'Invalid move');
    const task = await moveTask(accessOf(req).ownerId, String(req.params.id), parsed.data);
    res.json({ task: await toTaskView(task) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/start', guard, async (req: GuardedRequest, res, next) => {
  try {
    const { ownerId, actorId } = accessOf(req);
    const task = await startWorkshop(ownerId, String(req.params.id), actorId);
    res.status(202).json({ task: await toTaskView(task) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/:id/workshop', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ workshop: await workshopView(accessOf(req).ownerId, String(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/:id/workshop/diff', guard, async (req: GuardedRequest, res, next) => {
  try {
    const packageKey = typeof req.query.package === 'string' && req.query.package ? req.query.package : undefined;
    res.json(await workshopDiff(accessOf(req).ownerId, String(req.params.id), packageKey));
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/stop', guard, async (req: GuardedRequest, res, next) => {
  try {
    const { ownerId, actorId } = accessOf(req);
    const task = await stopWorkshop(ownerId, String(req.params.id), actorId);
    res.json({ task: await toTaskView(task) });
  } catch (error) {
    next(error);
  }
});

/** A workshop delivers through its own approval request; the legacy merge and approval endpoints are not for it. */
function refuseWorkshop(task: { playbook: string }): void {
  if (task.playbook !== 'legacy') {
    throw conflict('workshop_task', 'A workshop is approved and merged through its approval request, or stopped');
  }
}

tasksRouter.post('/:id/wake', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({ reason: z.string().trim().max(2000).optional() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw badRequest('invalid_input', 'Invalid wake request');

    const { ownerId, task } = accessOf(req);
    if (isWorkshop(task!)) {
      throw conflict('workshop_task', 'The workshop engine starts runs on this task');
    }
    if (!task!.leadAgentId) {
      throw badRequest('no_lead', 'Choose a lead agent for this task first');
    }
    const decision = await requestWake(ownerId, {
      agentId: task!.leadAgentId,
      taskId: task!.id,
      trigger: 'manual',
      reason:
        parsed.data.reason ?? `Manual wake on task #${task!.number}: ${task!.title}`,
    });
    res.status(202).json({ run: decision.run, admitted: decision.admitted });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/:id/turns', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ turns: await listTurns(accessOf(req).ownerId, String(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

/** A person's interjection on the timeline; every member sees it on their next turn. */
tasksRouter.post('/:id/turns', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({ content: z.string().trim().min(1).max(20000) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) throw badRequest('invalid_input', 'Turn content is required');
    const { ownerId, actorId } = accessOf(req);
    res.status(201).json({
      turn: await addHumanTurn(ownerId, String(req.params.id), parsed.data.content, actorId),
    });
  } catch (error) {
    next(error);
  }
});

tasksRouter.get('/:id/approvals', guard, async (req: GuardedRequest, res, next) => {
  try {
    res.json({ approvals: await listApprovals(accessOf(req).ownerId, String(req.params.id)) });
  } catch (error) {
    next(error);
  }
});

tasksRouter.post('/:id/approvals', guard, async (req: GuardedRequest, res, next) => {
  try {
    const schema = z.object({
      decision: z.enum(['approved', 'changes_requested']),
      body: z.string().trim().min(1).max(20000),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      throw badRequest('invalid_input', 'An approval needs a decision and a comment');
    }
    const { ownerId, actorId, task } = accessOf(req);
    refuseWorkshop(task!);
    const approval = await recordApproval(ownerId, task!.id, parsed.data, actorId);
    res.status(201).json({ approval });
  } catch (error) {
    next(error);
  }
});

tasksRouter.delete('/:id', guard, async (req: GuardedRequest, res, next) => {
  try {
    await deleteTask(accessOf(req).ownerId, String(req.params.id));
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});
