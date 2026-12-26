import { Router } from 'express';
import { z } from 'zod';
import { getPrisma } from '../../shared/prisma.js';
import { AppError, asyncHandler } from '../../shared/errors.js';
import { highestRole } from '../../shared/rbac.js';
import { validateBody, validateQuery } from '../middleware/validate.js';
import { requireAuth, requireMfaForPrivileged, requirePermission } from '../middleware/auth.js';
import { requireIdempotency, checkIdempotency, recordIdempotency } from '../middleware/idempotency.js';
import {
  addTaskComment, assertTaskAccess, createTask, createTaskTemplate,
  createTemplateSchema, createTaskSchema, taskScopeWhere, transitionTask,
} from '../../shared/tasks/service.js';

export const tasksRouter = Router();
tasksRouter.use(requireAuth);

const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) }).strict();

tasksRouter.get('/tasks', validateQuery(listQuery), asyncHandler(async (req, res) => {
  const { limit } = (req as typeof req & { validatedQuery: z.infer<typeof listQuery> }).validatedQuery!;
  const rows = await getPrisma().task.findMany({
    where: taskScopeWhere(req.actor!),
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    take: limit,
    select: {
      id: true, title: true, description: true, priority: true, status: true,
      dueAt: true, createdBy: true, assignedToEmployeeId: true,
      assignedToDepartmentId: true, submittedAt: true, completedAt: true,
      templateId: true, scheduledDate: true,
    },
  });
  return res.json({ success: true, data: rows });
}));

tasksRouter.get('/tasks/:id', asyncHandler(async (req, res) => {
  const taskId = req.params.id;
  if (!taskId) throw AppError.notFound();
  await assertTaskAccess(req.actor!, taskId);
  const row = await getPrisma().task.findUnique({
    where: { id: taskId },
    include: { comments: { orderBy: { createdAt: 'asc' }, take: 100 }, reviews: { orderBy: { decidedAt: 'desc' }, take: 50 } },
  });
  return res.json({ success: true, data: row });
}));

const meta = (req: import('express').Request) => ({
  actorUserId: req.actor!.userId,
  actorRole: highestRole(req.actor!) ?? 'EMPLOYEE',
  ipAddress: req.ip,
  requestId: req.id,
});

tasksRouter.post(
  '/tasks',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(createTaskSchema),
  asyncHandler(async (req, res) => {
    const row = await createTask({ ...(req.body as z.infer<typeof createTaskSchema>), ...meta(req) });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

for (const action of ['start', 'submit'] as const) {
  tasksRouter.post(
    `/tasks/:id/${action}`,
    requireIdempotency,
    checkIdempotency,
    asyncHandler(async (req, res) => {
      const taskId = req.params.id;
      if (!taskId) throw AppError.notFound();
      const row = await transitionTask(taskId, action, undefined, undefined, req.actor!, meta(req));
      recordIdempotency(row, req.path, req.header('idempotency-key')!);
      return res.status(200).json({ success: true, data: row });
    }),
  );
}

const reviewSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().trim().max(500).optional(),
}).strict();

tasksRouter.post(
  '/tasks/:id/review',
  requireIdempotency,
  checkIdempotency,
  validateBody(reviewSchema),
  asyncHandler(async (req, res) => {
    const taskId = req.params.id;
    if (!taskId) throw AppError.notFound();
    const body = req.body as z.infer<typeof reviewSchema>;
    const row = await transitionTask(taskId, 'review', body.decision, body.note, req.actor!, meta(req));
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(200).json({ success: true, data: row });
  }),
);

const commentSchema = z.object({ body: z.string().trim().min(1).max(2000) }).strict();

tasksRouter.post(
  '/tasks/:id/comments',
  requireIdempotency,
  checkIdempotency,
  validateBody(commentSchema),
  asyncHandler(async (req, res) => {
    const taskId = req.params.id;
    if (!taskId) throw AppError.notFound();
    const row = await addTaskComment(taskId, (req.body as z.infer<typeof commentSchema>).body, req.actor!, meta(req));
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);

tasksRouter.get('/task-templates', asyncHandler(async (_req, res) => {
  const rows = await getPrisma().taskTemplate.findMany({
    where: { isActive: true }, orderBy: { id: 'desc' }, take: 100,
  });
  return res.json({ success: true, data: rows });
}));

tasksRouter.post(
  '/task-templates',
  requireMfaForPrivileged,
  requirePermission('employee:write'),
  requireIdempotency,
  checkIdempotency,
  validateBody(createTemplateSchema),
  asyncHandler(async (req, res) => {
    const row = await createTaskTemplate({ ...(req.body as z.infer<typeof createTemplateSchema>), ...meta(req) });
    recordIdempotency(row, req.path, req.header('idempotency-key')!);
    return res.status(201).json({ success: true, data: row });
  }),
);
