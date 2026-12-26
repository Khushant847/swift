import { AppError } from './errors.js';

export type HrmsRole = 'SUPER_ADMIN' | 'HR_ADMIN' | 'MANAGER' | 'EMPLOYEE';

export interface ActiveGrant {
  role: HrmsRole;
  scopeDepartmentId: string | null;
}

export interface Actor {
  userId: string;
  email: string;
  fullName: string;
  employeeId: string | null;
  mfaEnabled: boolean;
  grants: ActiveGrant[];
}

export const ROLE_LEVEL: Record<HrmsRole, number> = {
  EMPLOYEE: 1,
  MANAGER: 2,
  HR_ADMIN: 3,
  SUPER_ADMIN: 4,
};

export function hasRole(actor: { grants: ActiveGrant[] }, roles: HrmsRole[]): boolean {
  return actor.grants.some((g) => roles.includes(g.role));
}

export function highestRole(actor: Actor): HrmsRole | null {
  return actor.grants
    .map((g) => g.role)
    .sort((a, b) => ROLE_LEVEL[b] - ROLE_LEVEL[a])[0] ?? null;
}

export function requireRole(actor: Actor, roles: HrmsRole[]): void {
  if (!hasRole(actor, roles)) throw AppError.forbidden('Insufficient permissions');
}

/** Scope check for employee-owned resources (IDOR defense). */
export function canAccessEmployee(
  actor: Actor,
  target: { id: string; departmentId?: string | null },
): boolean {
  if (hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN'])) return true;
  const managerGrant = actor.grants.find((g) => g.role === 'MANAGER');
  if (managerGrant) {
    return (
      (managerGrant.scopeDepartmentId !== null &&
        target.departmentId != null &&
        managerGrant.scopeDepartmentId === target.departmentId) ||
      (actor.employeeId !== null && target.id === actor.employeeId)
    );
  }
  return actor.employeeId !== null && target.id === actor.employeeId;
}

export function assertEmployeeAccess(
  actor: Actor,
  target: { id: string; departmentId?: string | null },
): void {
  // 404 instead of 403 avoids confirming whether another employee exists.
  if (!canAccessEmployee(actor, target)) throw AppError.notFound();
}

/** Build a Prisma where-clause scoping employee rows to the actor's permissions. */
export function employeeScopeWhere(actor: Actor): Record<string, unknown> {
  if (hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN'])) return {};
  const managerGrant = actor.grants.find((g) => g.role === 'MANAGER');
  if (managerGrant?.scopeDepartmentId) {
    return {
      OR: [
        { id: actor.employeeId ?? '__none__' },
        { departmentId: managerGrant.scopeDepartmentId },
      ],
    };
  }
  return { id: actor.employeeId ?? '__none__' };
}

export type PayrollStatus =
  | 'DRAFT'
  | 'HR_VERIFIED'
  | 'HR_APPROVED'
  | 'OWNER_APPROVED'
  | 'LOCKED'
  | 'REVERSED';

export const PAYROLL_TRANSITIONS: Record<PayrollStatus, { to: PayrollStatus; roles: HrmsRole[] }[]> = {
  DRAFT: [{ to: 'HR_VERIFIED', roles: ['HR_ADMIN', 'SUPER_ADMIN'] }],
  HR_VERIFIED: [{ to: 'HR_APPROVED', roles: ['HR_ADMIN', 'SUPER_ADMIN'] }],
  HR_APPROVED: [{ to: 'OWNER_APPROVED', roles: ['SUPER_ADMIN'] }], // Owner only
  OWNER_APPROVED: [{ to: 'LOCKED', roles: ['SUPER_ADMIN'] }], // Owner only
  LOCKED: [{ to: 'REVERSED', roles: ['SUPER_ADMIN'] }], // controlled, audited
  REVERSED: [],
};

export function assertPayrollTransition(current: PayrollStatus, next: PayrollStatus, actor: Actor): void {
  const allowed = PAYROLL_TRANSITIONS[current]?.find((t) => t.to === next);
  if (!allowed) throw AppError.conflict(`Invalid payroll state transition ${current} -> ${next}`);
  if (!hasRole(actor, allowed.roles)) {
    throw AppError.forbidden('Not authorized for this payroll approval stage');
  }
}

export type Permission =
  | 'employee:read:all'
  | 'employee:write'
  | 'payroll:prepare'
  | 'payroll:owner_approve'
  | 'audit:read'
  | 'roles:manage'
  | 'settings:manage';

export function can(actor: Actor, permission: Permission): boolean {
  switch (permission) {
    case 'employee:read:all':
    case 'employee:write':
    case 'payroll:prepare':
    case 'audit:read':
      return hasRole(actor, ['SUPER_ADMIN', 'HR_ADMIN']);
    case 'payroll:owner_approve':
    case 'roles:manage':
    case 'settings:manage':
      return hasRole(actor, ['SUPER_ADMIN']);
  }
}

export function assertPermission(actor: Actor, permission: Permission): void {
  if (!can(actor, permission)) throw AppError.forbidden('Insufficient permissions');
}
