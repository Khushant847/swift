import { z } from 'zod';
import { getPrisma } from '../prisma.js';
import { AppError } from '../errors.js';
import { recordAudit } from '../audit.js';
import { canViewTask, assertTaskTransition, type TaskActorKind } from '../tasks.js';
import { hasRole, type Actor } from '../rbac.js';
import { istDateAsUtcDate, istWeekday } from '../time.js';

export interface AuditMeta {
  actorUserId: string;
  actorRole: string;
  ipAddress?: string | null;
  requestId?: string | null;
}

export const createTaskSchema = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().trim().max(2000).optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH']).default('MEDIUM'),
  assignedToEmployeeId: z.string().min(1).optional(),
  assignedToDepartmentId: z.string().min(1).optional(),
  dueAt: z.string().datetime().optional(),
}).strict().refine((v) => Boolean(v.assignedToEmployeeId || v.assignedToDepartmentId), {
  message: 'Assign to an employee or a department',
});

export const createTemplateSchema = z.object({
  title: z.string().trim().min(2).max(200),
  description: z.string().trim().max(2000).optional(),
  recurrence: z.enum(['NONE', 'DAILY', 'WEEKLY', 'MONTHLY']).default('NONE'),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH']).default('MEDIUM'),
  assignedToDepartmentId: z.string().min(1).optional(),
}).strict();

export function taskScopeWhere(actor: Actor): Record<string, unknown> {
  if (hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN'])) return {};
  const mgr = actor.grants.find((g) => g.role === 'MANAGER');
  if (mgr) {
    return {
      OR: [
        { assignedToDepartmentId: mgr.scopeDepartmentId ?? '__none__' },
        { assignedToEmployeeId: actor.employeeId ?? '__none__' },
      ],
    };
  }
  return {
    OR: [
      { assignedToEmployeeId: actor.employeeId ?? '__none__' },
      { createdBy: actor.userId },
    ],
  };
}

export async function createTask(input: z.infer<typeof createTaskSchema> & AuditMeta) {
  const prisma = getPrisma();
  let assignedToDepartmentId = input.assignedToDepartmentId ?? null;
  if (input.assignedToEmployeeId) {
    const emp = await prisma.employee.findFirst({
      where: { id: input.assignedToEmployeeId, deletedAt: null },
      select: { id: true, departmentId: true },
    });
    if (!emp) throw AppError.badRequest('Assigned employee not found');
    assignedToDepartmentId = emp.departmentId;
  } else if (assignedToDepartmentId) {
    const dept = await prisma.department.findUnique({ where: { id: assignedToDepartmentId }, select: { id: true } });
    if (!dept) throw AppError.badRequest('Assigned department not found');
  }
  const row = await prisma.task.create({
    data: {
      title: input.title,
      description: input.description ?? null,
      priority: input.priority,
      assignedToEmployeeId: input.assignedToEmployeeId ?? null,
      assignedToDepartmentId,
      dueAt: input.dueAt ? new Date(input.dueAt) : null,
      createdBy: input.actorUserId,
    },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'task_created', entityType: 'task', entityId: row.id,
    after: { title: row.title, assignedToEmployeeId: row.assignedToEmployeeId, assignedToDepartmentId: row.assignedToDepartmentId },
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return row;
}

export async function assertTaskAccess(actor: Actor, taskId: string) {
  const task = await getPrisma().task.findUnique({ where: { id: taskId } });
  if (!task || !canViewTask(actor, task)) throw AppError.notFound('Task not found');
  return task;
}

export async function transitionTask(
  taskId: string,
  action: 'start' | 'submit' | 'review',
  decision: 'APPROVED' | 'REJECTED' | undefined,
  note: string | undefined,
  actor: Actor,
  meta: AuditMeta,
) {
  const prisma = getPrisma();
  const isHr = hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']);
  const mgr = actor.grants.find((g) => g.role === 'MANAGER');
  const task = await assertTaskAccess(actor, taskId);

  let actorKind: TaskActorKind;
  if (action === 'review') {
    if (isHr) actorKind = 'HR';
    else if (mgr && mgr.scopeDepartmentId && task.assignedToDepartmentId === mgr.scopeDepartmentId) actorKind = 'MANAGER';
    else throw AppError.forbidden('Not authorized to review this task');
  } else {
    if (task.assignedToEmployeeId && actor.employeeId === task.assignedToEmployeeId) actorKind = 'ASSIGNEE';
    else if (isHr) actorKind = 'HR';
    else throw AppError.forbidden('Not authorized to update this task');
  }

  const current = task.status;
  const next = action === 'start' ? 'IN_PROGRESS'
    : action === 'submit' ? 'SUBMITTED_FOR_REVIEW'
    : decision === 'APPROVED' ? 'COMPLETED' : 'REJECTED';
  // Enum narrowing to Prisma TaskStatus is safe because these literals are members of TaskStatus.
  assertTaskTransition(current, next as typeof current, actorKind);

  const result = await prisma.$transaction(async (tx) => {
    const updated = await tx.task.updateMany({
      where: { id: taskId, status: current },
      data: {
        status: next as typeof current,
        ...(action === 'submit' ? { submittedAt: new Date() } : {}),
        ...(next === 'COMPLETED' ? { completedAt: new Date() } : {}),
      },
    });
    if (updated.count !== 1) throw AppError.conflict('Task status changed concurrently');
    if (action === 'review') {
      await tx.taskReview.create({
        data: { taskId, reviewerId: meta.actorUserId, decision: decision!, note: note ?? null },
      });
    }
    return tx.task.findUniqueOrThrow({ where: { id: taskId } });
  });

  await recordAudit(prisma, {
    actorUserId: meta.actorUserId, actorRole: meta.actorRole,
    action: `task_${action}`, entityType: 'task', entityId: taskId,
    before: { status: current }, after: { status: next, decision: decision ?? null },
    ipAddress: meta.ipAddress, requestId: meta.requestId,
  });
  return result;
}

export async function addTaskComment(
  taskId: string,
  body: string,
  actor: Actor,
  meta: AuditMeta,
) {
  const prisma = getPrisma();
  await assertTaskAccess(actor, taskId);
  const row = await prisma.taskComment.create({
    data: { taskId, authorId: meta.actorUserId, body },
  });
  await recordAudit(prisma, {
    actorUserId: meta.actorUserId, actorRole: meta.actorRole,
    action: 'task_comment_added', entityType: 'task', entityId: taskId,
    after: { commentId: row.id },
    ipAddress: meta.ipAddress, requestId: meta.requestId,
  });
  return row;
}

export async function createTaskTemplate(input: z.infer<typeof createTemplateSchema> & AuditMeta) {
  const prisma = getPrisma();
  if (input.assignedToDepartmentId) {
    const dept = await prisma.department.findUnique({ where: { id: input.assignedToDepartmentId }, select: { id: true } });
    if (!dept) throw AppError.badRequest('Department not found');
  }
  const row = await prisma.taskTemplate.create({
    data: {
      title: input.title,
      description: input.description ?? null,
      recurrence: input.recurrence,
      priority: input.priority,
      assignedToDepartmentId: input.assignedToDepartmentId ?? null,
      createdBy: input.actorUserId,
    },
  });
  await recordAudit(prisma, {
    actorUserId: input.actorUserId, actorRole: input.actorRole,
    action: 'task_template_created', entityType: 'task_template', entityId: row.id,
    after: { title: row.title, recurrence: row.recurrence },
    ipAddress: input.ipAddress, requestId: input.requestId,
  });
  return row;
}

export async function generateRecurringTasks(dateKey: string) {
  const prisma = getPrisma();
  const workDate = istDateAsUtcDate(dateKey);
  const [templates, holiday] = await Promise.all([
    prisma.taskTemplate.findMany({ where: { isActive: true, recurrence: { not: 'NONE' } } }),
    prisma.holiday.findUnique({ where: { date: workDate }, select: { id: true } }),
  ]);
  const shift = await prisma.shift.findFirst({
    where: { isActive: true, effectiveFrom: { lte: workDate } },
    orderBy: { effectiveFrom: 'desc' },
    select: { weeklyOffDays: true },
  });
  const weeklyOffDays = shift?.weeklyOffDays ?? [0];
  if (holiday || weeklyOffDays.includes(istWeekday(dateKey))) return 0;

  const rows = templates.flatMap((t) => {
    const dayOfMonth = Number(dateKey.slice(8, 10));
    const dayOfWeek = istWeekday(dateKey);
    if (t.recurrence === 'WEEKLY' && dayOfWeek !== 1) return []; // Monday weekly cadence
    if (t.recurrence === 'MONTHLY' && dayOfMonth !== 1) return []; // 1st of month
    return [{
      templateId: t.id,
      scheduledDate: workDate,
      title: t.title,
      description: t.description,
      priority: t.priority,
      assignedToDepartmentId: t.assignedToDepartmentId,
      createdBy: t.createdBy,
      status: 'TODO' as const,
    }];
  });
  if (!rows.length) return 0;
  const created = await prisma.task.createMany({ data: rows, skipDuplicates: true });
  return created.count;
}

/** Idempotent due-soon reminder rows; deduped by (taskId, reminderType, date). */
export async function scheduleDueSoonReminders(dateKey: string): Promise<number> {
  const prisma = getPrisma();
  const now = new Date();
  const soon = new Date(now.getTime() + 24 * 3600_000);
  const tasks = await prisma.task.findMany({
    where: {
      status: { in: ['TODO', 'IN_PROGRESS', 'SUBMITTED_FOR_REVIEW'] },
      dueAt: { gte: now, lte: soon },
    },
    select: { id: true },
    take: 500,
  });
  if (!tasks.length) return 0;
  const created = await prisma.taskReminder.createMany({
    data: tasks.map((t) => ({ taskId: t.id, reminderType: 'DUE_SOON', date: istDateAsUtcDate(dateKey) })),
    skipDuplicates: true,
  });
  return created.count;
}

/** Idempotent overdue marker rows + summary audit (no PII). */
export async function detectOverdueTasks(dateKey: string): Promise<number> {
  const prisma = getPrisma();
  const tasks = await prisma.task.findMany({
    where: {
      status: { in: ['TODO', 'IN_PROGRESS', 'SUBMITTED_FOR_REVIEW'] },
      dueAt: { lt: new Date() },
    },
    select: { id: true },
    take: 500,
  });
  const created = tasks.length
    ? await prisma.taskReminder.createMany({
        data: tasks.map((t) => ({ taskId: t.id, reminderType: 'OVERDUE', date: istDateAsUtcDate(dateKey) })),
        skipDuplicates: true,
      })
    : { count: 0 };
  await recordAudit(prisma, {
    actorRole: 'WORKER',
    action: 'overdue_detected',
    entityType: 'task',
    after: { dateKey, count: tasks.length, created: created.count },
  });
  return created.count;
}
