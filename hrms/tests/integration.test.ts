import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { authenticator } from '../src/shared/mfa.js';
import { createApp } from '../src/api/app.js';
import { env } from '../src/shared/config.js';
import { getPrisma } from '../src/shared/prisma.js';
import { getRedis } from '../src/shared/redis.js';
import { hashPassword } from '../src/shared/crypto.js';
import { registerBiometricAdapter } from '../src/shared/biometric/adapter.js';
import { finalizeAttendanceDay, syncDevicePunches } from '../src/shared/biometric/service.js';
import { istDateAsUtcDate, istDateStartUtc, parseHm } from '../src/shared/time.js';
import {
  detectOverdueTasks, generateRecurringTasks, scheduleDueSoonReminders,
} from '../src/shared/tasks/service.js';

const execFileAsync = promisify(execFile);
const RUN = process.env.RUN_INTEGRATION === '1';
const hrmsRoot = path.resolve(import.meta.dirname, '..');
const unique = randomBytes(5).toString('hex');

interface Client {
  cookies: Map<string, string>;
  request: (method: string, url: string, body?: unknown, extra?: Record<string, string>) => Promise<{ status: number; json: any; setCookies: string[] }>;
}

function makeClient(base: string): Client {
  const cookies = new Map<string, string>();
  return {
    cookies,
    async request(method, url, body, extra = {}) {
      const headers: Record<string, string> = { ...extra };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (cookies.size) headers['Cookie'] = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      const csrf = cookies.get('swift_hrms_csrf');
      if (csrf && extra['x-csrf-token'] !== '' && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        headers['x-csrf-token'] = csrf;
      }
      const res = await fetch(`${base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const setCookies = res.headers.getSetCookie();
      for (const raw of setCookies) {
        const [pair] = raw.split(';');
        const idx = pair?.indexOf('=') ?? -1;
        if (idx > 0) {
          const name = pair!.slice(0, idx).trim();
          const value = pair!.slice(idx + 1).trim();
          if (value === '') cookies.delete(name);
          else cookies.set(name, value);
        }
      }
      return { status: res.status, json: await res.json().catch(() => null), setCookies };
    },
  };
}

test('Phase 4 integration against real Postgres + Redis', { skip: !RUN }, async (t) => {
  const server: Server = await new Promise((resolve) => {
    const s = createApp().listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  const base = `http://127.0.0.1:${addr.port}`;
  const prisma = getPrisma();
  const redis = getRedis();
  const createdUserIds: string[] = [];
  const createdEmployeeIds: string[] = [];
  const createdDeptIds: string[] = [];
  const createdDesignationIds: string[] = [];
  const createdDeviceIds: string[] = [];
  const createdShiftIds: string[] = [];
  const createdHolidayIds: string[] = [];
  const createdTemplateIds: string[] = [];
  const createdLeaveTypeIds: string[] = [];
  let managerClient: Client | null = null;
  let outsideEmployeeId = '';
  let otherDeptId = '';

  try {
    await t.test('health/live and health/ready verify DB and Redis', async () => {
      const live = await fetch(`${base}/health/live`);
      assert.equal(live.status, 200);
      const ready = await fetch(`${base}/health/ready`);
      assert.equal(ready.status, 200);
      assert.deepEqual(await ready.json(), { status: 'ok', db: 'up', redis: 'up' });
    });

    const ownerEmail = `owner-${unique}@swift.test`;
    const ownerPassword = `Owner#${unique}#2026!Secure`;

    await t.test('owner:bootstrap CLI provisions SUPER_ADMIN from env only', async () => {
      const { stdout } = await execFileAsync(
        process.execPath,
        [path.join(hrmsRoot, 'node_modules/tsx/dist/cli.mjs'), 'src/api/scripts/bootstrap-owner.ts'],
        {
          cwd: hrmsRoot,
          env: {
            ...process.env,
            HRMS_BOOTSTRAP_EMAIL: ownerEmail,
            HRMS_BOOTSTRAP_PASSWORD: ownerPassword,
            HRMS_BOOTSTRAP_NAME: 'Test Owner',
          },
        },
      );
      assert.match(stdout, /Owner provisioned/);
      const owner = await prisma.user.findUniqueOrThrow({ where: { email: ownerEmail }, include: { grants: true } });
      createdUserIds.push(owner.id);
      assert.equal(owner.grants.some((g) => g.role === 'SUPER_ADMIN' && !g.revokedAt), true);
      assert.notEqual(owner.passwordHash, ownerPassword);
    });

    const owner = makeClient(base);

    await t.test('failed-login lockout (5 failures → 15 min) blocks even the correct password', async () => {
      const keys = await redis.keys('login:*');
      if (keys.length) await redis.del(...keys);
      for (let i = 0; i < 5; i++) {
        const r = await owner.request('POST', '/api/v1/auth/login', { email: ownerEmail, password: 'WrongPassword#123' });
        assert.equal(r.status, 401, `attempt ${i + 1}`);
      }
      const locked = await owner.request('POST', '/api/v1/auth/login', { email: ownerEmail, password: ownerPassword });
      assert.equal(locked.status, 429);
      const row = await prisma.user.findUniqueOrThrow({ where: { email: ownerEmail } });
      assert(row.lockedUntil && row.lockedUntil > new Date());
      await prisma.user.update({ where: { id: row.id }, data: { lockedUntil: null, failedLogins: 0 } });
      // Test isolation: clear this run's IP/account login rate-limit counters.
      const limitKeys = await redis.keys('login:*');
      if (limitKeys.length) await redis.del(...limitKeys);
    });

    await t.test('login sets Path=/workforce HttpOnly cookies and MFA gate blocks privileged writes', async () => {
      const login = await owner.request('POST', '/api/v1/auth/login', { email: ownerEmail, password: ownerPassword });
      assert.equal(login.status, 200);
      assert.equal(login.json.data.user.email, ownerEmail);
      const sessionCookie = login.setCookies.find((c) => c.startsWith(`${env.SESSION_COOKIE_NAME}=`));
      assert(sessionCookie && /HttpOnly/i.test(sessionCookie) && /Path=\/workforce/i.test(sessionCookie) && /SameSite=Lax/i.test(sessionCookie));

      const noCsrf = await owner.request('POST', '/api/v1/departments', { name: `Dept-${unique}` }, { 'Idempotency-Key': `csrf-${unique}`, 'x-csrf-token': '' });
      assert.equal(noCsrf.status, 403);
      assert.equal(noCsrf.json.code, 'FORBIDDEN');

      const blocked = await owner.request('POST', '/api/v1/departments', { name: `Dept-${unique}` }, { 'Idempotency-Key': `mfa-${unique}` });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.json.code, 'MFA_SETUP_REQUIRED');

      const setup = await owner.request('POST', '/api/v1/auth/mfa/setup');
      assert.equal(setup.status, 200);
      const secret = setup.json.data.secret as string;
      assert(secret.length >= 16);
      const code = authenticator.generate(secret);
      const confirmed = await owner.request('POST', '/api/v1/auth/mfa/setup/confirm', { enable: true, code });
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.json.data.mfaEnabled, true);

      const department = await owner.request('POST', '/api/v1/departments', { name: `Dept-${unique}` }, { 'Idempotency-Key': `dept-${unique}` });
      assert.equal(department.status, 201);
      createdDeptIds.push(department.json.data.id);

      // Replaying the same Idempotency-Key must be rejected.
      const replay = await owner.request('POST', '/api/v1/departments', { name: `Dept-${unique}` }, { 'Idempotency-Key': `dept-${unique}` });
      assert.equal(replay.status, 409);
    });

    const deptId = createdDeptIds[0]!;
    let employeeId = '';

    await t.test('organization, employee CRUD, history and append-only audit redaction', async () => {
      const designation = await owner.request('POST', '/api/v1/designations', { title: `Title-${unique}`, departmentId: deptId }, { 'Idempotency-Key': `desig-${unique}` });
      assert.equal(designation.status, 201);
      createdDesignationIds.push(designation.json.data.id);

      const created = await owner.request('POST', '/api/v1/employees', {
        employeeCode: `SW-${unique}`,
        fullName: 'Test Employee',
        email: `emp-${unique}@swift.test`,
        departmentId: deptId,
        joiningDate: '2026-01-01',
      }, { 'Idempotency-Key': `emp-${unique}` });
      assert.equal(created.status, 201);
      employeeId = created.json.data.id;
      createdEmployeeIds.push(employeeId);

      const patch = await owner.request('PATCH', `/api/v1/employees/${employeeId}`, {
        fullName: 'Test Employee Updated',
        emergencyContact: 'Secret Contact 9876543210',
      }, { 'Idempotency-Key': `patch-${unique}` });
      assert.equal(patch.status, 200);
      assert.equal(patch.json.data.fullName, 'Test Employee Updated');

      const history = await owner.request('GET', `/api/v1/employees/${employeeId}/history`);
      assert.equal(history.status, 200);
      assert(history.json.data.some((h: any) => h.field === 'fullName' && h.newValue === 'Test Employee Updated'));
      assert(!JSON.stringify(history.json.data).includes('Secret Contact'));

      const stored = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });
      assert(stored.emergencyContactEnc && !stored.emergencyContactEnc.includes('Secret Contact'));

      const audit = await owner.request('GET', '/api/v1/admin/audit-logs?limit=100');
      assert.equal(audit.status, 200);
      const logged = audit.json.data.filter((a: any) => a.requestId);
      assert(logged.length > 0);
      assert(!JSON.stringify(audit.json.data).includes(ownerPassword));
      assert(!JSON.stringify(audit.json.data).includes('Secret Contact'));
    });

    await t.test('manager scope prevents cross-department IDOR', async () => {
      const otherDept = await owner.request('POST', '/api/v1/departments', { name: `Other-${unique}` }, { 'Idempotency-Key': `other-dept-${unique}` });
      assert.equal(otherDept.status, 201);
      otherDeptId = otherDept.json.data.id;
      createdDeptIds.push(otherDeptId);

      const mgrEmail = `mgr-${unique}@swift.test`;
      const mgrHash = await hashPassword(`Mgr#${unique}#2026!Secure`);
      const mgr = await prisma.user.create({
        data: {
          email: mgrEmail, fullName: 'Scoped Manager', passwordHash: mgrHash,
          grants: { create: [{ role: 'MANAGER', scopeDepartmentId: deptId, grantedBy: 'SYSTEM' }] },
        },
      });
      createdUserIds.push(mgr.id);

      const client = makeClient(base);
      managerClient = client;
      const login = await client.request('POST', '/api/v1/auth/login', { email: mgrEmail, password: `Mgr#${unique}#2026!Secure` });
      assert.equal(login.status, 200);

      const list = await client.request('GET', '/api/v1/employees?limit=100');
      assert.equal(list.status, 200);
      assert(list.json.data.every((e: any) => e.departmentId === deptId));

      // employeeId belongs to deptId (manager's dept), so create a second employee in otherDept.
      const outside = await owner.request('POST', '/api/v1/employees', {
        employeeCode: `SWO-${unique}`, fullName: 'Outside Employee', email: `out-${unique}@swift.test`,
        departmentId: otherDept.json.data.id, joiningDate: '2026-01-01',
      }, { 'Idempotency-Key': `outside-${unique}` });
      assert.equal(outside.status, 201);
      const outsideId = outside.json.data.id;
      outsideEmployeeId = outsideId;
      createdEmployeeIds.push(outsideId);

      const history = await client.request('GET', `/api/v1/employees/${outsideId}/history`);
      assert.equal(history.status, 404);
      const patch = await client.request('PATCH', `/api/v1/employees/${outsideId}`, { fullName: 'Tampered' }, { 'Idempotency-Key': `tamper-${unique}` });
      assert.equal(patch.status, 403);
      const grants = await client.request('GET', '/api/v1/admin/grants');
      assert.equal(grants.status, 403);
    });

    await t.test('asymmetric SSO bridge: path lock, MFA requirement and single-use replay guard', async () => {
      const { privateKey, publicKey } = await generateKeyPair('RS256');
      const publicPem = await exportSPKI(publicKey);
      const origPublic = env.BRIDGE_PUBLIC_KEY_PEM;
      const origAllowed = env.BRIDGE_ALLOWED_ORIGINS;
      const origPrefix = env.BRIDGE_REQUIRED_PATH_PREFIX;
      env.BRIDGE_PUBLIC_KEY_PEM = publicPem;
      env.BRIDGE_ALLOWED_ORIGINS = 'https://swiftinstruments.co.in';
      env.BRIDGE_REQUIRED_PATH_PREFIX = '/workforce/';
      try {
        const hrEmail = `hr-${unique}@swift.test`;
        const hr = await prisma.user.create({ data: { email: hrEmail, fullName: 'SSO HR', isActive: true } });
        createdUserIds.push(hr.id);
        await prisma.roleGrant.create({ data: { userId: hr.id, role: 'HR_ADMIN', grantedBy: 'SYSTEM' } });
        const cmsAdminId = `cms-admin-${unique}`;
        await prisma.ssoLink.create({ data: { userId: hr.id, cmsAdminId } });

        const bridgeKeys = await redis.keys('bridge:*');
        if (bridgeKeys.length) await redis.del(...bridgeKeys);
        const makeCode = async (redirect_uri: string) =>
          new SignJWT({
            sub: cmsAdminId, purpose: 'sso-bridge', nonce: `state-${unique}-0123456789`,
            jti: `jti-${unique}-${randomBytes(8).toString('hex')}`, redirect_uri,
          })
            .setProtectedHeader({ alg: 'RS256' })
            .setIssuer(env.BRIDGE_ISSUER)
            .setAudience(env.BRIDGE_AUDIENCE)
            .setIssuedAt()
            .setExpirationTime('40s')
            .sign(privateKey);

        const state = `state-${unique}-0123456789`;
        const badPath = await makeCode('https://swiftinstruments.co.in/admin/bridge');
        const rejected = await fetch(`${base}/api/v1/auth/bridge/exchange`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: badPath, state }),
        });
        const rejectedBody = await rejected.json();
        assert.equal(rejected.status, 403, JSON.stringify(rejectedBody));

        const good = await makeCode('https://swiftinstruments.co.in/workforce/dashboard');
        const noMfa = await fetch(`${base}/api/v1/auth/bridge/exchange`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: good, state }),
        });
        assert.equal(noMfa.status, 403);
        assert.match((await noMfa.json()).error, /MFA must be enabled/);

        await prisma.user.update({ where: { id: hr.id }, data: { mfaEnabled: true } });
        // A fresh single-use token is required because the previous one was consumed.
        const exchangeToken = await makeCode('https://swiftinstruments.co.in/workforce/dashboard');
        const first = await fetch(`${base}/api/v1/auth/bridge/exchange`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: exchangeToken, state }),
        });
        const firstBody = await first.json();
        assert.equal(first.status, 200, JSON.stringify(firstBody));
        const cookies = first.headers.getSetCookie();
        assert(cookies.some((c) => c.startsWith(`${env.SESSION_COOKIE_NAME}=`) && /Path=\/workforce/i.test(c)));

        const replay = await fetch(`${base}/api/v1/auth/bridge/exchange`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: exchangeToken, state }),
        });
        assert.equal(replay.status, 401);
        assert.match((await replay.json()).error, /already used/);
      } finally {
        env.BRIDGE_PUBLIC_KEY_PEM = origPublic;
        env.BRIDGE_ALLOWED_ORIGINS = origAllowed;
        env.BRIDGE_REQUIRED_PATH_PREFIX = origPrefix;
      }
    });

    const dayKey = '2026-12-21'; // Monday IST
    const deviceUserId = `ZK-${unique}`;
    let deviceId = '';

    await t.test('Phase 5: shifts, holidays, devices and queue-only sync trigger', async () => {
      const shift = await owner.request('POST', '/api/v1/attendance/shifts', {
        name: `General-${unique}`, startTime: '09:00', endTime: '18:00',
        graceMinutes: 15, breakMinutes: 60, weeklyOffDays: [0], effectiveFrom: '2026-01-01',
      }, { 'Idempotency-Key': `shift-${unique}` });
      assert.equal(shift.status, 201, JSON.stringify(shift.json));
      createdShiftIds.push(shift.json.data.id);

      const holiday = await owner.request('POST', '/api/v1/attendance/holidays', {
        name: `Holiday-${unique}`, date: '2026-12-25', isPaid: true,
      }, { 'Idempotency-Key': `holiday-${unique}` });
      assert.equal(holiday.status, 201, JSON.stringify(holiday.json));
      createdHolidayIds.push(holiday.json.data.id);

      const device = await owner.request('POST', '/api/v1/attendance/devices', {
        name: `Device-${unique}`, model: 'synthetic-test', firmware: '1.0',
      }, { 'Idempotency-Key': `device-${unique}` });
      assert.equal(device.status, 201, JSON.stringify(device.json));
      deviceId = device.json.data.id;
      createdDeviceIds.push(deviceId);

      const sync = await owner.request('POST', `/api/v1/attendance/devices/${deviceId}/sync`, {}, { 'Idempotency-Key': `sync-${unique}` });
      assert.equal(sync.status, 202, JSON.stringify(sync.json));
      assert.equal(sync.json.data.queued, true);

      await prisma.employee.update({ where: { id: employeeId }, data: { deviceUserId } });
    });

    await t.test('Phase 5: synthetic adapter raw punch dedupe, day finalization and correction protection', async () => {
      const nine = new Date(istDateStartUtc(dayKey).getTime() + parseHm('09:00') * 60_000);
      const six = new Date(istDateStartUtc(dayKey).getTime() + parseHm('18:00') * 60_000);
      const origAdapter = env.HRMS_BIOMETRIC_ADAPTER;
      env.HRMS_BIOMETRIC_ADAPTER = 'synthetic-test';
      registerBiometricAdapter('synthetic-test', () => ({
        model: 'synthetic-test',
        fetchPunches: async () => [
          { deviceUserId, punchTsUtc: nine, punchType: 'IN', rawHash: 'ignored' },
          { deviceUserId, punchTsUtc: six, punchType: 'OUT', rawHash: 'ignored' },
        ],
        close: async () => {},
      }));
      try {
        const first = await syncDevicePunches(deviceId);
        assert.equal(first.received, 2);
        assert.equal(first.inserted, 2);
        const second = await syncDevicePunches(deviceId);
        assert.equal(second.inserted, 0, 'duplicate raw punches must be ignored');
      } finally {
        env.HRMS_BIOMETRIC_ADAPTER = origAdapter;
      }

      const finalized = await finalizeAttendanceDay(employeeId, dayKey);
      assert(finalized);
      assert.equal(finalized.status, 'PRESENT');
      assert.equal(finalized.workedMinutes, 480);
      assert.equal(finalized.source, 'biometric');

      const days = await owner.request('GET', `/api/v1/attendance/days?from=${dayKey}&to=${dayKey}&employeeId=${employeeId}`);
      assert.equal(days.status, 200);
      assert(days.json.data.some((d: any) => d.status === 'PRESENT' && d.workedMinutes === 480));

      // Manager cannot read outside-department attendance.
      assert(managerClient);
      const idor = await managerClient.request('GET', `/api/v1/attendance/days?employeeId=${outsideEmployeeId}`);
      assert.equal(idor.status, 404);
      const scoped = await managerClient.request('GET', '/api/v1/attendance/days');
      assert.equal(scoped.status, 200);
      assert(!scoped.json.data.some((d: any) => d.employeeId === outsideEmployeeId));

      const requested = await managerClient.request('POST', '/api/v1/attendance/corrections', {
        employeeId, dateKey: dayKey, reason: `Device missed check-out ${unique}`,
        proposed: { status: 'HALF_DAY', workedMinutes: 240, overtimeMinutes: 0 },
      }, { 'Idempotency-Key': `corr-req-${unique}` });
      assert.equal(requested.status, 201, JSON.stringify(requested.json));
      assert.equal(requested.json.data.status, 'PENDING');

      const decided = await owner.request('POST', `/api/v1/attendance/corrections/${requested.json.data.id}/decision`,
        { decision: 'APPROVED' }, { 'Idempotency-Key': `corr-dec-${unique}` });
      assert.equal(decided.status, 200, JSON.stringify(decided.json));

      const corrected = await prisma.attendanceDay.findUniqueOrThrow({
        where: { employeeId_workDate: { employeeId, workDate: istDateAsUtcDate(dayKey) } },
      });
      assert.equal(corrected.status, 'HALF_DAY');
      assert.equal(corrected.isCorrected, true);

      // Later raw device re-finalization must not overwrite an HR-approved correction.
      const afterRawSync = await finalizeAttendanceDay(employeeId, dayKey);
      assert.equal(afterRawSync?.status, 'HALF_DAY');
      assert.equal(afterRawSync?.isCorrected, true);

      const audit = await owner.request('GET', '/api/v1/admin/audit-logs?limit=100');
      assert.equal(audit.status, 200);
      assert(audit.json.data.some((a: any) => a.action === 'attendance_correction_approved'));
      assert(audit.json.data.some((a: any) => a.action === 'attendance_finalized'));
    });

    let leaveTypeId = '';

    await t.test('Phase 6: task lifecycle, recurring dedupe, reminders and manager scope', async () => {
      assert(managerClient);
      const template = await owner.request('POST', '/api/v1/task-templates', {
        title: `Daily check-${unique}`, recurrence: 'DAILY', priority: 'MEDIUM',
        assignedToDepartmentId: deptId,
      }, { 'Idempotency-Key': `tpl-${unique}` });
      assert.equal(template.status, 201, JSON.stringify(template.json));
      createdTemplateIds.push(template.json.data.id);

      assert.equal(await generateRecurringTasks(dayKey), 1);
      assert.equal(await generateRecurringTasks(dayKey), 0, 'same (templateId, scheduledDate) must not duplicate');

      const list = await owner.request('GET', '/api/v1/tasks?limit=100');
      assert.equal(list.status, 200);
      const generated = list.json.data.find((t: any) => t.templateId === template.json.data.id);
      assert(generated);
      const taskId = generated.id as string;

      // Manager can read department tasks but cannot start tasks assigned to no employee.
      const forbiddenStart = await managerClient.request('POST', `/api/v1/tasks/${taskId}/start`, {}, { 'Idempotency-Key': `mgr-start-${unique}` });
      assert.equal(forbiddenStart.status, 403);

      assert.equal((await owner.request('POST', `/api/v1/tasks/${taskId}/start`, {}, { 'Idempotency-Key': `start-${unique}` })).status, 200);
      assert.equal((await owner.request('POST', `/api/v1/tasks/${taskId}/submit`, {}, { 'Idempotency-Key': `submit-${unique}` })).status, 200);
      assert.equal((await managerClient.request('POST', `/api/v1/tasks/${taskId}/comments`, { body: `Checked ${unique}` }, { 'Idempotency-Key': `cmt-${unique}` })).status, 201);
      assert.equal((await managerClient.request('POST', `/api/v1/tasks/${taskId}/review`, { decision: 'APPROVED' }, { 'Idempotency-Key': `rev-${unique}` })).status, 200);
      assert.equal((await managerClient.request('POST', `/api/v1/tasks/${taskId}/review`, { decision: 'APPROVED' }, { 'Idempotency-Key': `rev2-${unique}` })).status, 409);

      // Outside-department task is invisible to manager (IDOR defense).
      const outsideTask = await owner.request('POST', '/api/v1/tasks', {
        title: `Outside task-${unique}`, assignedToDepartmentId: otherDeptId,
      }, { 'Idempotency-Key': `out-task-${unique}` });
      assert.equal(outsideTask.status, 201);
      assert.equal((await managerClient.request('GET', `/api/v1/tasks/${outsideTask.json.data.id}`)).status, 404);

      const overdueTask = await owner.request('POST', '/api/v1/tasks', {
        title: `Overdue task-${unique}`, assignedToDepartmentId: deptId,
        dueAt: '2020-01-01T00:00:00.000Z',
      }, { 'Idempotency-Key': `overdue-${unique}` });
      assert.equal(overdueTask.status, 201);
      assert.equal(await scheduleDueSoonReminders(dayKey), 0);
      assert((await detectOverdueTasks(dayKey)) >= 1);
      assert.equal(await detectOverdueTasks(dayKey), 0, 'overdue reminders must be idempotent');

      const audit = await owner.request('GET', '/api/v1/admin/audit-logs?limit=100');
      assert(audit.json.data.some((a: any) => a.action === 'task_review'));
    });

    await t.test('Phase 6: leave two-stage approval, balance decrement, attendance sync and cancel refund', async () => {
      assert(managerClient);
      const leaveType = await owner.request('POST', '/api/v1/leave-types', {
        name: `CL-${unique}`, isPaid: true, annualQuota: 12,
      }, { 'Idempotency-Key': `lt-${unique}` });
      assert.equal(leaveType.status, 201, JSON.stringify(leaveType.json));
      leaveTypeId = leaveType.json.data.id;
      createdLeaveTypeIds.push(leaveTypeId);

      const balance = await owner.request('POST', '/api/v1/leave/balances', {
        employeeId, leaveTypeId, year: 2026, opening: 10,
      }, { 'Idempotency-Key': `bal-${unique}` });
      assert.equal(balance.status, 201, JSON.stringify(balance.json));

      // Link an EMPLOYEE user to the test employee so the employee applies for their own leave.
      const empEmail = `empuser-${unique}@swift.test`;
      const empUser = await prisma.user.create({
        data: {
          email: empEmail, fullName: 'Leave Applicant',
          passwordHash: await hashPassword(`Emp#${unique}#2026!Secure`),
          grants: { create: [{ role: 'EMPLOYEE', grantedBy: 'SYSTEM' }] },
        },
      });
      createdUserIds.push(empUser.id);
      await prisma.employee.update({ where: { id: employeeId }, data: { userId: empUser.id } });
      const empClient = makeClient(base);
      assert.equal((await empClient.request('POST', '/api/v1/auth/login', {
        email: empEmail, password: `Emp#${unique}#2026!Secure`,
      })).status, 200);

      // Manager cannot file leave on behalf of an employee.
      const managerApply = await managerClient.request('POST', '/api/v1/leave/requests', {
        employeeId, leaveTypeId, fromDate: '2026-12-21', toDate: '2026-12-22',
        reason: `Unauthorized proxy ${unique}`,
      }, { 'Idempotency-Key': `mgr-apply-${unique}` });
      assert.equal(managerApply.status, 403);

      const applied = await empClient.request('POST', '/api/v1/leave/requests', {
        employeeId, leaveTypeId, fromDate: '2026-12-21', toDate: '2026-12-22',
        reason: `Family leave ${unique}`,
      }, { 'Idempotency-Key': `apply-${unique}` });
      assert.equal(applied.status, 201, JSON.stringify(applied.json));
      assert.equal(applied.json.data.status, 'PENDING');
      assert.equal(Number(applied.json.data.days), 2);
      const requestId = applied.json.data.id as string;

      assert.equal((await managerClient.request('POST', `/api/v1/leave/requests/${requestId}/manager-decision`,
        { decision: 'APPROVED' }, { 'Idempotency-Key': `mgr-dec-${unique}` })).status, 200);
      assert.equal((await managerClient.request('POST', `/api/v1/leave/requests/${requestId}/hr-decision`,
        { decision: 'APPROVED' }, { 'Idempotency-Key': `mgr-hr-${unique}` })).status, 403);
      assert.equal((await owner.request('POST', `/api/v1/leave/requests/${requestId}/hr-decision`,
        { decision: 'APPROVED' }, { 'Idempotency-Key': `hr-dec-${unique}` })).status, 200);

      const afterBalance = await prisma.leaveBalance.findUniqueOrThrow({
        where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId, year: 2026 } },
      });
      assert.equal(afterBalance.used, 2);
      const leaveDays = await prisma.attendanceDay.findMany({
        where: { employeeId, workDate: { in: [istDateAsUtcDate('2026-12-21'), istDateAsUtcDate('2026-12-22')] } },
      });
      assert.equal(leaveDays.length, 2);
      assert(leaveDays.every((d) => d.status === 'LEAVE' && d.source === 'leave'));

      assert.equal((await empClient.request('POST', `/api/v1/leave/requests/${requestId}/cancel`, {},
        { 'Idempotency-Key': `cancel-${unique}` })).status, 200);
      const refunded = await prisma.leaveBalance.findUniqueOrThrow({
        where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId, year: 2026 } },
      });
      assert.equal(refunded.used, 0);
      assert.equal(await prisma.attendanceDay.count({ where: { employeeId, source: 'leave' } }), 0);

      const audit = await owner.request('GET', '/api/v1/admin/audit-logs?limit=100');
      assert(audit.json.data.some((a: any) => a.action === 'leave_hr_decision'));
      assert(audit.json.data.some((a: any) => a.action === 'leave_cancelled'));
    });
  } finally {
    // Remove only rows created by this test; audit logs remain append-only.
    const daysToDelete = await prisma.attendanceDay.findMany({
      where: { employeeId: { in: createdEmployeeIds } }, select: { id: true },
    });
    await prisma.attendanceCorrection.deleteMany({ where: { attendanceDayId: { in: daysToDelete.map((d) => d.id) } } });
    await prisma.attendanceDay.deleteMany({ where: { employeeId: { in: createdEmployeeIds } } });
    await prisma.biometricRawEvent.deleteMany({ where: { deviceId: { in: createdDeviceIds } } });
    await prisma.deviceSyncRun.deleteMany({ where: { deviceId: { in: createdDeviceIds } } });
    await prisma.device.deleteMany({ where: { id: { in: createdDeviceIds } } });
    await prisma.shift.deleteMany({ where: { id: { in: createdShiftIds } } });
    await prisma.holiday.deleteMany({ where: { id: { in: createdHolidayIds } } });
    await prisma.leaveRequest.deleteMany({ where: { employeeId: { in: createdEmployeeIds } } });
    await prisma.leaveBalance.deleteMany({ where: { employeeId: { in: createdEmployeeIds } } });
    await prisma.leaveType.deleteMany({ where: { id: { in: createdLeaveTypeIds } } });
    await prisma.task.deleteMany({ where: { OR: [{ createdBy: { in: createdUserIds } }, { templateId: { in: createdTemplateIds } }] } });
    await prisma.taskTemplate.deleteMany({ where: { id: { in: createdTemplateIds } } });
    await prisma.employee.updateMany({
      where: { id: { in: createdEmployeeIds }, userId: { not: null } },
      data: { userId: null },
    });
    await prisma.employee.deleteMany({ where: { id: { in: createdEmployeeIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await prisma.designation.deleteMany({ where: { id: { in: createdDesignationIds } } });
    await prisma.department.deleteMany({ where: { id: { in: createdDeptIds } } });
    await redis.quit();
    await prisma.$disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
