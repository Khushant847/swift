import test from 'node:test';
import assert from 'node:assert/strict';
import { assertTaskTransition, canViewTask } from '../src/shared/tasks.js';

test('task state machine enforces TODO → IN_PROGRESS → SUBMITTED_FOR_REVIEW → COMPLETED/REJECTED', () => {
  assert.doesNotThrow(() => assertTaskTransition('TODO', 'IN_PROGRESS', 'ASSIGNEE'));
  assert.doesNotThrow(() => assertTaskTransition('IN_PROGRESS', 'SUBMITTED_FOR_REVIEW', 'ASSIGNEE'));
  assert.doesNotThrow(() => assertTaskTransition('SUBMITTED_FOR_REVIEW', 'COMPLETED', 'MANAGER'));
  assert.doesNotThrow(() => assertTaskTransition('SUBMITTED_FOR_REVIEW', 'REJECTED', 'HR'));
  assert.doesNotThrow(() => assertTaskTransition('REJECTED', 'IN_PROGRESS', 'ASSIGNEE'));

  assert.throws(() => assertTaskTransition('TODO', 'COMPLETED', 'HR'), /Invalid task transition/);
  assert.throws(() => assertTaskTransition('COMPLETED', 'IN_PROGRESS', 'HR'), /Invalid task transition/);
  assert.throws(() => assertTaskTransition('SUBMITTED_FOR_REVIEW', 'COMPLETED', 'ASSIGNEE'), /Not authorized/);
  assert.throws(() => assertTaskTransition('TODO', 'IN_PROGRESS', 'MANAGER'), /Not authorized/);
});

test('task visibility respects Owner/HR, Manager scope and Employee ownership', () => {
  const task = { assignedToEmployeeId: 'emp-1', assignedToDepartmentId: 'dept-1', createdBy: 'user-hr' };
  const hr = { userId: 'u-hr', employeeId: null, grants: [{ role: 'HR_ADMIN', scopeDepartmentId: null }] };
  const mgrIn = { userId: 'u-mgr', employeeId: 'emp-mgr', grants: [{ role: 'MANAGER', scopeDepartmentId: 'dept-1' }] };
  const mgrOut = { userId: 'u-mgr2', employeeId: 'emp-mgr2', grants: [{ role: 'MANAGER', scopeDepartmentId: 'dept-2' }] };
  const assignee = { userId: 'u-emp', employeeId: 'emp-1', grants: [{ role: 'EMPLOYEE', scopeDepartmentId: null }] };
  const outsider = { userId: 'u-other', employeeId: 'emp-2', grants: [{ role: 'EMPLOYEE', scopeDepartmentId: null }] };

  assert.equal(canViewTask(hr, task), true);
  assert.equal(canViewTask(mgrIn, task), true);
  assert.equal(canViewTask(mgrOut, task), false);
  assert.equal(canViewTask(assignee, task), true);
  assert.equal(canViewTask(outsider, task), false);
});
