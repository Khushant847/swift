import test from 'node:test';
import assert from 'node:assert/strict';
import {
  can, canAccessEmployee, assertEmployeeAccess, employeeScopeWhere,
  assertPayrollTransition, highestRole, type Actor,
} from '../src/shared/rbac.js';

const owner: Actor = { userId: 'u1', email: 'o@x.com', fullName: 'Owner', employeeId: null, mfaEnabled: true, grants: [{ role: 'SUPER_ADMIN', scopeDepartmentId: null }] };
const hr: Actor = { userId: 'u2', email: 'h@x.com', fullName: 'HR', employeeId: 'e0', mfaEnabled: true, grants: [{ role: 'HR_ADMIN', scopeDepartmentId: null }] };
const manager: Actor = { userId: 'u3', email: 'm@x.com', fullName: 'Mgr', employeeId: 'e1', mfaEnabled: false, grants: [{ role: 'MANAGER', scopeDepartmentId: 'dept-a' }] };
const employee: Actor = { userId: 'u4', email: 'e@x.com', fullName: 'Emp', employeeId: 'e2', mfaEnabled: false, grants: [{ role: 'EMPLOYEE', scopeDepartmentId: null }] };

test('highestRole and permission matrix', () => {
  assert.equal(highestRole(owner), 'SUPER_ADMIN');
  assert.equal(can(hr, 'payroll:prepare'), true);
  assert.equal(can(hr, 'payroll:owner_approve'), false);
  assert.equal(can(manager, 'employee:read:all'), false);
  assert.equal(can(employee, 'audit:read'), false);
  assert.equal(can(owner, 'roles:manage'), true);
});

test('resource-level employee scope prevents IDOR', () => {
  assert.equal(canAccessEmployee(employee, { id: 'e2', departmentId: 'dept-a' }), true);
  assert.equal(canAccessEmployee(employee, { id: 'e3', departmentId: 'dept-a' }), false);
  assert.equal(canAccessEmployee(manager, { id: 'e3', departmentId: 'dept-a' }), true);
  assert.equal(canAccessEmployee(manager, { id: 'e3', departmentId: 'dept-b' }), false);
  assert.equal(canAccessEmployee(hr, { id: 'e9', departmentId: 'dept-b' }), true);
  assert.throws(() => assertEmployeeAccess(employee, { id: 'e3' }), /not found/i);
  assert.deepEqual(employeeScopeWhere(owner), {});
  assert.deepEqual(employeeScopeWhere(employee), { id: 'e2' });
  assert.deepEqual(employeeScopeWhere(manager), { OR: [{ id: 'e1' }, { departmentId: 'dept-a' }] });
});

test('payroll state machine enforces Owner-only final approval', () => {
  assert.doesNotThrow(() => assertPayrollTransition('DRAFT', 'HR_VERIFIED', hr));
  assert.doesNotThrow(() => assertPayrollTransition('HR_VERIFIED', 'HR_APPROVED', hr));
  assert.throws(() => assertPayrollTransition('HR_APPROVED', 'OWNER_APPROVED', hr), /Not authorized/);
  assert.doesNotThrow(() => assertPayrollTransition('HR_APPROVED', 'OWNER_APPROVED', owner));
  assert.doesNotThrow(() => assertPayrollTransition('OWNER_APPROVED', 'LOCKED', owner));
  assert.throws(() => assertPayrollTransition('LOCKED', 'DRAFT', owner), /Invalid payroll/);
});
