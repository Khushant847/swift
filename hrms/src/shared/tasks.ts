import type { TaskStatus } from '@prisma/client';
import { AppError } from './errors.js';

export type TaskActorKind = 'ASSIGNEE' | 'MANAGER' | 'HR';

export const TASK_TRANSITIONS: Record<TaskStatus, { to: TaskStatus; actors: TaskActorKind[] }[]> = {
  TODO: [{ to: 'IN_PROGRESS', actors: ['ASSIGNEE', 'HR'] }],
  IN_PROGRESS: [{ to: 'SUBMITTED_FOR_REVIEW', actors: ['ASSIGNEE', 'HR'] }],
  SUBMITTED_FOR_REVIEW: [
    { to: 'COMPLETED', actors: ['MANAGER', 'HR'] },
    { to: 'REJECTED', actors: ['MANAGER', 'HR'] },
  ],
  REJECTED: [{ to: 'IN_PROGRESS', actors: ['ASSIGNEE', 'HR'] }],
  COMPLETED: [],
};

export function assertTaskTransition(
  current: TaskStatus,
  next: TaskStatus,
  actorKind: TaskActorKind,
): void {
  const rule = TASK_TRANSITIONS[current]?.find((t) => t.to === next);
  if (!rule) throw AppError.conflict(`Invalid task transition ${current} -> ${next}`);
  if (!rule.actors.includes(actorKind)) throw AppError.forbidden('Not authorized for this task transition');
}

/** Scope check for task reads: Owner/HR all, Manager team/department, Employee own. */
export function canViewTask(
  actor: { userId: string; employeeId: string | null; grants: { role: string; scopeDepartmentId: string | null }[] },
  task: { assignedToEmployeeId: string | null; assignedToDepartmentId: string | null; createdBy: string },
): boolean {
  if (actor.grants.some((g) => g.role === 'SUPER_ADMIN' || g.role === 'HR_ADMIN')) return true;
  const mgr = actor.grants.find((g) => g.role === 'MANAGER');
  if (mgr) {
    if (actor.employeeId && task.assignedToEmployeeId === actor.employeeId) return true;
    return Boolean(mgr.scopeDepartmentId && task.assignedToDepartmentId === mgr.scopeDepartmentId);
  }
  return Boolean(
    actor.employeeId &&
    (task.assignedToEmployeeId === actor.employeeId || task.createdBy === actor.userId),
  );
}
