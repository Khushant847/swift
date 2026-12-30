import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Server } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { authenticator } from '../src/shared/mfa.js';
import { createApp } from '../src/api/app.js';
import { env } from '../src/shared/config.js';
import { getPrisma } from '../src/shared/prisma.js';
import { getRedis } from '../src/shared/redis.js';
import { hashPassword, sha256Hex } from '../src/shared/crypto.js';
import { passwordPolicyError } from '../src/shared/passwordPolicy.js';
import { istDateAsUtcDate, istDateKey, istDateStartUtc } from '../src/shared/time.js';
import { scanAttendanceDeadlines } from '../src/shared/attendance/service.js';
import { getQueue } from '../src/shared/queues.js';
import {
  detectOverdueTasks, generateRecurringTasks, scheduleDueSoonReminders,
} from '../src/shared/tasks/service.js';
import { processPayrollRun } from '../src/shared/payroll/service.js';
import { assertPayrollPeriod, workingDaysInPeriod } from '../src/shared/payroll.js';
import { setReportStorageAdapter } from '../src/shared/reportStorage.js';
import { generateReportExport, REPORT_EXPORT_TTL_MS } from '../src/shared/reports.js';
import { deliverNotification, enqueueNotification } from '../src/shared/notifications.js';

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
  const createdShiftIds: string[] = [];
  const createdHolidayIds: string[] = [];
  const createdTemplateIds: string[] = [];
  const createdLeaveTypeIds: string[] = [];
  const createdRunIds: string[] = [];
  const createdRuleIds: string[] = [];
  let managerClient: Client | null = null;
  let empClient: Client | null = null;
  let outsideEmployeeId = '';
  let otherDeptId = '';

  try {
    // Test isolation: clear shared-IP auth limiter counters left by earlier runs.
    for (const prefix of ['login:*', 'mfa:*', 'bridge:*', 'reset:*', 'export:*']) {
      const keys = await redis.keys(prefix);
      if (keys.length) await redis.del(...keys);
    }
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
      // Clear the per-IP rate-limit counter so the request reaches the account lock check
      // (the DB lock must block the correct password independently of the IP limiter).
      const preLockKeys = await redis.keys('login:*');
      if (preLockKeys.length) await redis.del(...preLockKeys);
      const locked = await owner.request('POST', '/api/v1/auth/login', { email: ownerEmail, password: ownerPassword });
      assert.equal(locked.status, 429);
      assert.match(locked.json.error, /Try again in \d+ minute/);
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

      // Email can be corrected like other optional profile fields and is recorded in history.
      const updatedEmail = `emp-updated-${unique}@swift.test`;
      const emailPatch = await owner.request('PATCH', `/api/v1/employees/${employeeId}`, {
        email: updatedEmail.toUpperCase(),
      }, { 'Idempotency-Key': `email-patch-${unique}` });
      assert.equal(emailPatch.status, 200, JSON.stringify(emailPatch.json));
      assert.equal(emailPatch.json.data.email, updatedEmail);
      const emailHistory = await owner.request('GET', `/api/v1/employees/${employeeId}/history`);
      assert(emailHistory.json.data.some((h: any) => h.field === 'email'
        && h.oldValue === `emp-${unique}@swift.test` && h.newValue === updatedEmail));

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

    const dayKey = '2026-12-21'; // Monday IST (kept for Phase 6 task/leave fixtures)
    const attendanceToday = istDateKey(new Date());
    const attendanceMonth = attendanceToday.slice(0, 7);
    const expiredDate = (() => {
      const d = new Date(`${attendanceToday}T00:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() - 3);
      return d.toISOString().slice(0, 10);
    })();
    let attHrClient: Client | null = null;
    let attEmpAClient: Client | null = null;
    let attEmpBClient: Client | null = null;
    let attEmpCClient: Client | null = null;
    let attHrUserId = '';
    let attHrEmployeeId = '';
    let attEmpAUserId = '';
    let attEmpBUserId = '';
    let attEmpCUserId = '';
    let requestA1Id = '';
    let requestA2Id = '';
    let requestA3Id = '';
    let requestHrId = '';
    let requestB1Id = '';
    let requestB2Id = '';
    const notificationJob = (eventId: string) =>
      getQueue('notification-deliver').getJob(sha256Hex(`notification:${eventId}`));

    await t.test('Phase 13 setup: shift, holiday, staff accounts and removed biometric routes', async () => {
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

      // Biometric device and legacy correction APIs are completely removed.
      const removedDevice = await owner.request('POST', '/api/v1/attendance/devices', {
        name: `Removed-${unique}`, model: 'N-BM21',
      }, { 'Idempotency-Key': `removed-device-${unique}` });
      assert.equal(removedDevice.status, 404);
      const removedCorrection = await owner.request('POST', '/api/v1/attendance/corrections', {
        employeeId, dateKey: attendanceToday, reason: 'Removed endpoint check',
        proposed: { status: 'HALF_DAY', workedMinutes: 240, overtimeMinutes: 0 },
      }, { 'Idempotency-Key': `removed-correction-${unique}` });
      assert.equal(removedCorrection.status, 404);

      for (const prefix of ['login:*', 'mfa:*', 'attendance_submit:*', 'attendance_decision:*', 'attendance_upload:*']) {
        const keys = await redis.keys(prefix);
        if (keys.length) await redis.del(...keys);
      }

      // HR Admin with MFA, linked to its own employee profile (for self-approval denial).
      const hrEmail = `att-hr-${unique}@swift.test`;
      const hrPassword = `AttHr#${unique}#2026!Secure`;
      const hrUser = await prisma.user.create({
        data: {
          email: hrEmail, fullName: 'Attendance HR', passwordHash: await hashPassword(hrPassword),
          grants: { create: [{ role: 'HR_ADMIN', scopeDepartmentId: null, grantedBy: 'SYSTEM' }] },
        },
      });
      createdUserIds.push(hrUser.id);
      attHrUserId = hrUser.id;
      const hrEmployee = await owner.request('POST', '/api/v1/employees', {
        employeeCode: `SWHR-${unique}`, fullName: 'Attendance HR Employee',
        email: `atthr-emp-${unique}@swift.test`, departmentId: deptId, joiningDate: '2026-01-01',
      }, { 'Idempotency-Key': `att-hr-emp-${unique}` });
      assert.equal(hrEmployee.status, 201, JSON.stringify(hrEmployee.json));
      attHrEmployeeId = hrEmployee.json.data.id;
      createdEmployeeIds.push(attHrEmployeeId);
      await prisma.employee.update({ where: { id: attHrEmployeeId }, data: { userId: hrUser.id } });

      // Employee A is linked to the existing dept employee; Employee B is in the other department.
      const empAUser = await prisma.user.create({
        data: {
          email: `att-emp-a-${unique}@swift.test`, fullName: 'Attendance Employee A',
          passwordHash: await hashPassword(`AttEmpA#${unique}#2026!Secure`),
          grants: { create: [{ role: 'EMPLOYEE', grantedBy: 'SYSTEM' }] },
        },
      });
      createdUserIds.push(empAUser.id);
      attEmpAUserId = empAUser.id;
      await prisma.employee.update({ where: { id: employeeId }, data: { userId: empAUser.id } });

      const empBUser = await prisma.user.create({
        data: {
          email: `att-emp-b-${unique}@swift.test`, fullName: 'Attendance Employee B',
          passwordHash: await hashPassword(`AttEmpB#${unique}#2026!Secure`),
          grants: { create: [{ role: 'EMPLOYEE', grantedBy: 'SYSTEM' }] },
        },
      });
      createdUserIds.push(empBUser.id);
      attEmpBUserId = empBUser.id;
      await prisma.employee.update({ where: { id: outsideEmployeeId }, data: { userId: empBUser.id } });

      // Employee C has no linked employee profile -> must fail closed.
      const empCUser = await prisma.user.create({
        data: {
          email: `att-emp-c-${unique}@swift.test`, fullName: 'Attendance Unlinked',
          passwordHash: await hashPassword(`AttEmpC#${unique}#2026!Secure`),
          grants: { create: [{ role: 'EMPLOYEE', grantedBy: 'SYSTEM' }] },
        },
      });
      createdUserIds.push(empCUser.id);
      attEmpCUserId = empCUser.id;

      attHrClient = makeClient(base);
      assert.equal((await attHrClient.request('POST', '/api/v1/auth/login', {
        email: hrEmail, password: hrPassword,
      })).status, 200);
      const hrSetup = await attHrClient.request('POST', '/api/v1/auth/mfa/setup');
      assert.equal(hrSetup.status, 200);
      assert.equal((await attHrClient.request('POST', '/api/v1/auth/mfa/setup/confirm', {
        enable: true, code: authenticator.generate(hrSetup.json.data.secret as string),
      })).status, 200);

      attEmpAClient = makeClient(base);
      assert.equal((await attEmpAClient.request('POST', '/api/v1/auth/login', {
        email: `att-emp-a-${unique}@swift.test`, password: `AttEmpA#${unique}#2026!Secure`,
      })).status, 200);
      attEmpBClient = makeClient(base);
      assert.equal((await attEmpBClient.request('POST', '/api/v1/auth/login', {
        email: `att-emp-b-${unique}@swift.test`, password: `AttEmpB#${unique}#2026!Secure`,
      })).status, 200);
      attEmpCClient = makeClient(base);
      assert.equal((await attEmpCClient.request('POST', '/api/v1/auth/login', {
        email: `att-emp-c-${unique}@swift.test`, password: `AttEmpC#${unique}#2026!Secure`,
      })).status, 200);

      // Inactive account gets a clear reason only after the correct password is supplied.
      const preInactiveKeys = await redis.keys('login:*');
      if (preInactiveKeys.length) await redis.del(...preInactiveKeys);
      const inactiveEmail = `att-inactive-${unique}@swift.test`;
      const inactivePassword = `AttInactive#${unique}#2026!Secure`;
      const inactiveUser = await prisma.user.create({
        data: {
          email: inactiveEmail, fullName: 'Inactive Login Check',
          passwordHash: await hashPassword(inactivePassword), isActive: false,
        },
      });
      createdUserIds.push(inactiveUser.id);
      const inactiveLogin = await makeClient(base).request('POST', '/api/v1/auth/login', {
        email: inactiveEmail, password: inactivePassword,
      });
      assert.equal(inactiveLogin.status, 403);
      assert.equal(inactiveLogin.json.code, 'ACCOUNT_INACTIVE');
      assert.match(inactiveLogin.json.error, /inactive/i);
      const inactiveWrong = await makeClient(base).request('POST', '/api/v1/auth/login', {
        email: inactiveEmail, password: 'WrongPassword#123',
      });
      assert.equal(inactiveWrong.status, 401);
      assert.match(inactiveWrong.json.error, /Invalid email or password/);

      // Clear login counters so later phase logins do not trip the shared-IP limiter.
      const loginKeys = await redis.keys('login:*');
      if (loginKeys.length) await redis.del(...loginKeys);
    });

    await t.test('Owner-only employee login provisioning, password reset and audit safety', async () => {
      const loginEmail = `login-emp-${unique}@swift.test`;
      const createdEmp = await owner.request('POST', '/api/v1/employees', {
        employeeCode: `SWL-${unique}`, fullName: 'Login Provisioning Employee',
        email: loginEmail, departmentId: deptId, joiningDate: '2026-01-01',
      }, { 'Idempotency-Key': `login-emp-${unique}` });
      assert.equal(createdEmp.status, 201, JSON.stringify(createdEmp.json));
      const loginEmpId = createdEmp.json.data.id as string;
      createdEmployeeIds.push(loginEmpId);
      assert.equal(createdEmp.json.data.login, null);

      // Only Owner (roles:manage + MFA) can provision or reset logins.
      assert.equal((await attHrClient!.request('POST', `/api/v1/employees/${loginEmpId}/login`, {},
        { 'Idempotency-Key': `login-hr-denied-${unique}` })).status, 403);
      assert.equal((await managerClient!.request('POST', `/api/v1/employees/${loginEmpId}/login`, {},
        { 'Idempotency-Key': `login-mgr-denied-${unique}` })).status, 403);
      assert.equal((await attEmpAClient!.request('POST', `/api/v1/employees/${loginEmpId}/login`, {},
        { 'Idempotency-Key': `login-emp-denied-${unique}` })).status, 403);
      // Missing Idempotency-Key is rejected.
      assert.equal((await owner.request('POST', `/api/v1/employees/${loginEmpId}/login`, {})).status, 400);

      const createKey = `login-create-${unique}`;
      const createdLogin = await owner.request('POST', `/api/v1/employees/${loginEmpId}/login`, {},
        { 'Idempotency-Key': createKey });
      assert.equal(createdLogin.status, 201, JSON.stringify(createdLogin.json));
      const loginData = createdLogin.json.data;
      assert.equal(loginData.email, loginEmail);
      assert.equal(loginData.role, 'EMPLOYEE');
      assert.equal(loginData.loginPath, '/workforce/login');
      assert.equal(loginData.changePasswordPath, '/workforce/security/mfa');
      assert.equal(passwordPolicyError(loginData.temporaryPassword), null);
      const tempPassword = loginData.temporaryPassword as string;
      const loginUserId = loginData.userId as string;
      createdUserIds.push(loginUserId);

      const linked = await prisma.employee.findUniqueOrThrow({
        where: { id: loginEmpId },
        select: {
          userId: true,
          user: {
            select: {
              id: true, email: true, passwordHash: true, isActive: true, mfaEnabled: true,
              grants: true, passwordHistory: true,
            },
          },
        },
      });
      assert.equal(linked.userId, loginUserId);
      assert.equal(linked.user?.email, loginEmail);
      assert.equal(linked.user?.isActive, true);
      assert.equal(linked.user?.mfaEnabled, false);
      assert(linked.user?.passwordHash?.startsWith('$argon2id$'));
      assert.notEqual(linked.user?.passwordHash, tempPassword);
      assert.equal(linked.user?.grants.some((g) => g.role === 'EMPLOYEE' && !g.revokedAt && g.grantedBy === createdUserIds[0]), true);
      assert.equal(linked.user?.passwordHistory.length, 1);

      // Duplicate create and reused idempotency key are rejected.
      assert.equal((await owner.request('POST', `/api/v1/employees/${loginEmpId}/login`, {},
        { 'Idempotency-Key': `login-create-dup-${unique}` })).status, 409);
      assert.equal((await owner.request('POST', `/api/v1/employees/${loginEmpId}/login`, {},
        { 'Idempotency-Key': createKey })).status, 409);

      // Provisioned employee can sign in with the temporary password and is linked for self-service.
      for (const prefix of ['login:*', 'mfa:*']) {
        const keys = await redis.keys(prefix);
        if (keys.length) await redis.del(...keys);
      }
      const loginClient = makeClient(base);
      const firstLogin = await loginClient.request('POST', '/api/v1/auth/login', {
        email: loginEmail, password: tempPassword,
      });
      assert.equal(firstLogin.status, 200, JSON.stringify(firstLogin.json));
      const me = await loginClient.request('GET', '/api/v1/auth/me');
      assert.equal(me.status, 200);
      assert.equal(me.json.data.user.employee.id, loginEmpId);
      assert(me.json.data.grants.some((g: any) => g.role === 'EMPLOYEE'));
      // Employee cannot create logins for others.
      assert.equal((await loginClient.request('POST', `/api/v1/employees/${outsideEmployeeId}/login`, {},
        { 'Idempotency-Key': `login-by-emp-${unique}` })).status, 403);

      // Owner reset returns a new temporary password, revokes sessions and records audit without secrets.
      const reset = await owner.request('POST', `/api/v1/employees/${loginEmpId}/login/reset-password`, {},
        { 'Idempotency-Key': `login-reset-${unique}` });
      assert.equal(reset.status, 200, JSON.stringify(reset.json));
      const resetPassword = reset.json.data.temporaryPassword as string;
      assert.notEqual(resetPassword, tempPassword);
      assert.equal(passwordPolicyError(resetPassword), null);
      assert.equal((await loginClient.request('GET', '/api/v1/auth/me')).status, 401);

      const oldKeys = await redis.keys('login:*');
      if (oldKeys.length) await redis.del(...oldKeys);
      assert.equal((await makeClient(base).request('POST', '/api/v1/auth/login', {
        email: loginEmail, password: tempPassword,
      })).status, 401);

      // Editing employee email keeps the linked HRMS login email in sync and enforces uniqueness.
      const conflictEmailPatch = await owner.request('PATCH', `/api/v1/employees/${loginEmpId}`, { email: ownerEmail },
        { 'Idempotency-Key': `login-emp-email-conflict-${unique}` });
      assert.equal(conflictEmailPatch.status, 409, JSON.stringify(conflictEmailPatch.json));
      const updatedLoginEmail = `login-emp-updated-${unique}@swift.test`;
      const emailPatch = await owner.request('PATCH', `/api/v1/employees/${loginEmpId}`, { email: updatedLoginEmail },
        { 'Idempotency-Key': `login-emp-email-${unique}` });
      assert.equal(emailPatch.status, 200, JSON.stringify(emailPatch.json));
      assert.equal(emailPatch.json.data.email, updatedLoginEmail);
      assert.equal(emailPatch.json.data.login.email, updatedLoginEmail);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: loginUserId }, select: { email: true } })).email, updatedLoginEmail);
      assert.equal((await makeClient(base).request('POST', '/api/v1/auth/login', {
        email: loginEmail, password: resetPassword,
      })).status, 401);
      const resetClient = makeClient(base);
      assert.equal((await resetClient.request('POST', '/api/v1/auth/login', {
        email: updatedLoginEmail, password: resetPassword,
      })).status, 200);
      assert.equal((await prisma.passwordHistory.count({ where: { userId: loginUserId } })), 2);

      const createdAudit = await prisma.auditLog.findFirst({
        where: { action: 'employee_login_created', entityId: loginEmpId },
        orderBy: { id: 'desc' },
      });
      const resetAudit = await prisma.auditLog.findFirst({
        where: { action: 'employee_login_password_reset', entityId: loginEmpId },
        orderBy: { id: 'desc' },
      });
      assert(createdAudit && resetAudit);
      const auditText = (row: unknown) => JSON.stringify(row, (_key, value) => (
        typeof value === 'bigint' ? value.toString() : value
      ));
      const createdAuditText = auditText(createdAudit);
      const resetAuditText = auditText(resetAudit);
      assert.equal(createdAuditText.includes(tempPassword), false);
      assert.equal(resetAuditText.includes(resetPassword), false);
      assert.equal(createdAuditText.toLowerCase().includes('passwordhash'), false);
      assert.equal(resetAuditText.toLowerCase().includes('passwordhash'), false);

      // Profile exposes login link status without password material.
      const profile = await owner.request('GET', `/api/v1/employees/${loginEmpId}`);
      assert.equal(profile.status, 200);
      assert.equal(profile.json.data.login.userId, loginUserId);
      assert.equal(profile.json.data.login.email, updatedLoginEmail);
      assert.equal(profile.json.data.login.isActive, true);
      assert.equal(JSON.stringify(profile.json.data).includes('passwordHash'), false);

      // Offboarded employees are blocked from password resets and excluded from payroll tests.
      await prisma.employee.update({ where: { id: loginEmpId }, data: { status: 'OFFBOARDED' } });
      const blockedReset = await owner.request('POST', `/api/v1/employees/${loginEmpId}/login/reset-password`, {},
        { 'Idempotency-Key': `login-reset-offboarded-${unique}` });
      assert.equal(blockedReset.status, 409);
    });

    await t.test('Phase 13: employee self-service submission, strict 48h window, duplicate guard and notifications', async () => {
      assert(attEmpAClient && attEmpCClient);
      const dash = await attEmpAClient.request('GET', '/api/v1/attendance/me/dashboard');
      assert.equal(dash.status, 200, JSON.stringify(dash.json));
      const dashboard = dash.json.data;
      assert.equal(dashboard.todayKey, attendanceToday);
      assert.equal(dashboard.shiftConfigured, true);
      assert.equal(dashboard.todayShift?.startTime, '09:00');
      assert.equal(dashboard.todayShift?.endTime, '18:00');
      assert.equal(dashboard.todayShift?.graceMinutes, 15);
      assert.equal(dashboard.todayShift?.breakMinutes, 60);
      assert.deepEqual(dashboard.todayShift?.weeklyOffDays, [0]);
      assert(Array.isArray(dashboard.shiftRules));
      assert(dashboard.shiftRules.some((r: any) => r.startTime === '09:00' && r.endTime === '18:00' && r.name));
      assert.equal(dashboard.today, null);
      assert.deepEqual(dashboard.calendarDays, []);
      const expectedDeadline = new Date(
        istDateStartUtc(attendanceToday).getTime() + (9 * 60 + 48 * 60) * 60_000,
      ).toISOString();
      const todayWindow = dashboard.openWindows.find((w: any) => w.attendanceDate === attendanceToday);
      assert(todayWindow, JSON.stringify(dashboard.openWindows));
      assert.equal(todayWindow.deadlineUtc, expectedDeadline);
      assert.equal(todayWindow.remainingSeconds > 0, true);

      const submitA1 = await attEmpAClient.request('POST', '/api/v1/attendance/requests', {
        requestType: 'COMPLETE_ATTENDANCE', attendanceDate: attendanceToday,
        checkInTime: '09:00', checkOutTime: '18:00', reason: `Completed full shift ${unique}`,
      }, { 'Idempotency-Key': `att-a1-${unique}` });
      assert.equal(submitA1.status, 201, JSON.stringify(submitA1.json));
      const a1 = submitA1.json.data;
      requestA1Id = a1.id;
      assert.equal(a1.status, 'PENDING');
      assert.equal(a1.computedStatus, 'PRESENT');
      assert.equal(a1.computedWorkedMinutes, 480);
      assert.equal(a1.computedOvertimeMinutes, 0);
      assert.equal(a1.submittedBy, attEmpAUserId);
      assert.equal(a1.decidedBy, null);
      assert.equal(a1.requestedCheckInUtc, new Date(istDateStartUtc(attendanceToday).getTime() + 9 * 3600_000).toISOString());
      assert.equal(a1.requestedCheckOutUtc, new Date(istDateStartUtc(attendanceToday).getTime() + 18 * 3600_000).toISOString());
      assert.equal(a1.windowDeadlineUtc, expectedDeadline);

      // Submission never creates official attendance; only approval does.
      assert.equal(await prisma.attendanceDay.count({
        where: { employeeId, workDate: istDateAsUtcDate(attendanceToday) },
      }), 0);
      const daysBefore = await owner.request('GET',
        `/api/v1/attendance/days?from=${attendanceToday}&to=${attendanceToday}&employeeId=${employeeId}`);
      assert.equal(daysBefore.status, 200);
      assert.equal(daysBefore.json.data.length, 0);

      // Client-supplied timestamps / device clock / identity fields are rejected strictly.
      for (const extra of [
        { submittedAt: '2026-12-01T00:00:00.000Z' },
        { deviceClock: '2026-12-01T00:00:00.000Z' },
        { deviceUserId: 'ZK-ATT-1' },
        { employeeId },
      ]) {
        const bypass = await attEmpAClient.request('POST', '/api/v1/attendance/requests', {
          requestType: 'COMPLETE_ATTENDANCE', attendanceDate: attendanceToday,
          checkInTime: '09:00', checkOutTime: '18:00', reason: `Clock bypass ${unique}`, ...extra,
        }, { 'Idempotency-Key': `att-bypass-${unique}-${Object.keys(extra)[0]}` });
        assert.equal(bypass.status, 400, JSON.stringify(bypass.json));
        assert.equal(bypass.json.code, 'VALIDATION_ERROR');
      }

      // Outside the strict 48-hour server-time window: blocked even with valid times.
      const expired = await attEmpAClient.request('POST', '/api/v1/attendance/requests', {
        requestType: 'MISSED_CHECK_IN', attendanceDate: expiredDate,
        checkInTime: '09:00', checkOutTime: '18:00', reason: `Late expired submission ${unique}`,
      }, { 'Idempotency-Key': `att-expired-${unique}` });
      assert.equal(expired.status, 422, JSON.stringify(expired.json));
      assert.equal(expired.json.code, 'SUBMISSION_WINDOW_EXPIRED');
      assert(await prisma.auditLog.findFirst({
        where: { action: 'attendance_submission_window_expired', entityType: 'attendance_request' },
      }));

      // Duplicate pending request for the same employee/date is prevented.
      const duplicate = await attEmpAClient.request('POST', '/api/v1/attendance/requests', {
        requestType: 'MISSED_CHECK_OUT', attendanceDate: attendanceToday,
        checkInTime: '09:10', checkOutTime: '18:00', reason: `Duplicate attempt ${unique}`,
      }, { 'Idempotency-Key': `att-a1-dup-${unique}` });
      assert.equal(duplicate.status, 409, JSON.stringify(duplicate.json));

      // Notifications: submit success + one pending review job per active admin, no duplicates.
      assert(await notificationJob(`attendance-submitted:${requestA1Id}`));
      assert(await notificationJob(`attendance-pending:${requestA1Id}:${createdUserIds[0]}`));
      assert(await notificationJob(`attendance-pending:${requestA1Id}:${attHrUserId}`));
      const queued = await getQueue('notification-deliver').getJobs(['waiting', 'delayed']);
      const pendingEvents = queued
        .map((j) => (j.data as any)?.payload?.eventId ?? (j.data as any)?.eventId)
        .filter((e): e is string => typeof e === 'string' && e.startsWith(`attendance-pending:${requestA1Id}:`));
      assert(pendingEvents.includes(`attendance-pending:${requestA1Id}:${createdUserIds[0]}`));
      assert(pendingEvents.includes(`attendance-pending:${requestA1Id}:${attHrUserId}`));
      assert.equal(new Set(pendingEvents).size, pendingEvents.length, 'admin notifications must not duplicate');

      // Unlinked employee profile fails closed on self-service.
      const noLinkDash = await attEmpCClient.request('GET', '/api/v1/attendance/me/dashboard');
      assert.equal(noLinkDash.status, 403);
      assert.equal(noLinkDash.json.code, 'EMPLOYEE_LINK_REQUIRED');
      const noLinkSubmit = await attEmpCClient.request('POST', '/api/v1/attendance/requests', {
        requestType: 'COMPLETE_ATTENDANCE', attendanceDate: attendanceToday,
        checkInTime: '09:00', checkOutTime: '18:00', reason: `No employee link ${unique}`,
      }, { 'Idempotency-Key': `att-nolink-${unique}` });
      assert.equal(noLinkSubmit.status, 403);
      assert.equal(noLinkSubmit.json.code, 'EMPLOYEE_LINK_REQUIRED');
    });

    await t.test('Phase 13: HR independent approval, first-decision-wins, audit immutability and self-approval block', async () => {
      assert(attHrClient && attEmpAClient && attEmpBClient);
      // HR submits its own request; self-approval is forbidden.
      const submitHr = await attHrClient.request('POST', '/api/v1/attendance/requests', {
        requestType: 'MISSED_CHECK_IN', attendanceDate: attendanceToday,
        checkInTime: '09:00', checkOutTime: '18:00', reason: `HR self attendance ${unique}`,
      }, { 'Idempotency-Key': `att-hr-${unique}` });
      assert.equal(submitHr.status, 201, JSON.stringify(submitHr.json));
      requestHrId = submitHr.json.data.id;
      const selfDecision = await attHrClient.request('POST',
        `/api/v1/attendance/requests/${requestHrId}/decision`, { decision: 'APPROVED' },
        { 'Idempotency-Key': `att-hr-self-${unique}` });
      assert.equal(selfDecision.status, 403, JSON.stringify(selfDecision.json));
      assert.match(selfDecision.json.error, /cannot decide your own/i);

      // HR independently approves Employee A's request (no Owner chain required).
      const approveA1 = await attHrClient.request('POST',
        `/api/v1/attendance/requests/${requestA1Id}/decision`, { decision: 'APPROVED' },
        { 'Idempotency-Key': `att-a1-hr-${unique}` });
      assert.equal(approveA1.status, 200, JSON.stringify(approveA1.json));
      assert.equal(approveA1.json.data.request.status, 'APPROVED');
      assert.equal(approveA1.json.data.request.decidedBy, attHrUserId);
      assert.equal(approveA1.json.data.request.decidedByRole, 'HR_ADMIN');
      assert.equal(approveA1.json.data.attendanceDay.status, 'PRESENT');
      assert.equal(approveA1.json.data.attendanceDay.workedMinutes, 480);
      assert.equal(approveA1.json.data.attendanceDay.source, 'attendance_request');

      const officialDay = await prisma.attendanceDay.findUniqueOrThrow({
        where: { employeeId_workDate: { employeeId, workDate: istDateAsUtcDate(attendanceToday) } },
      });
      assert.equal(officialDay.status, 'PRESENT');
      assert.equal(officialDay.overtimeMinutes, 0);
      assert.equal(officialDay.finalizedAt?.toISOString(), approveA1.json.data.request.decidedAt);

      // Owner cannot approve an already decided request; the decision is immutable.
      const ownerSecond = await owner.request('POST',
        `/api/v1/attendance/requests/${requestA1Id}/decision`, { decision: 'APPROVED' },
        { 'Idempotency-Key': `att-a1-owner-${unique}` });
      assert.equal(ownerSecond.status, 409, JSON.stringify(ownerSecond.json));
      const hrSecond = await attHrClient.request('POST',
        `/api/v1/attendance/requests/${requestA1Id}/decision`, { decision: 'REJECTED', reason: 'Changed mind' },
        { 'Idempotency-Key': `att-a1-hr2-${unique}` });
      assert.equal(hrSecond.status, 409, JSON.stringify(hrSecond.json));

      // Immutable attendance audit trail captures submitter, requester times, approver and updated values.
      const auditRows = await prisma.attendanceAuditLog.findMany({
        where: { requestId: requestA1Id }, orderBy: { id: 'asc' },
      });
      assert.equal(auditRows.length, 2);
      const [submittedRow, approvedRow] = auditRows;
      assert.equal(submittedRow!.action, 'SUBMITTED');
      assert.equal(submittedRow!.submittedBy, attEmpAUserId);
      assert.equal(submittedRow!.actorUserId, attEmpAUserId);
      assert.equal(submittedRow!.actorRole, 'EMPLOYEE');
      assert.equal(submittedRow!.reason, `Completed full shift ${unique}`);
      assert.equal((submittedRow!.requestedTimesJson as any).checkInUtc,
        new Date(istDateStartUtc(attendanceToday).getTime() + 9 * 3600_000).toISOString());
      assert.equal((submittedRow!.requestedTimesJson as any).checkOutUtc,
        new Date(istDateStartUtc(attendanceToday).getTime() + 18 * 3600_000).toISOString());
      assert.equal(submittedRow!.originalValuesJson, null);
      assert.equal(approvedRow!.action, 'APPROVED');
      assert.equal(approvedRow!.approverUserId, attHrUserId);
      assert.equal(approvedRow!.approverRole, 'HR_ADMIN');
      assert(approvedRow!.decisionAt);
      assert.equal(approvedRow!.rejectionReason, null);
      assert.equal((approvedRow!.updatedValuesJson as any).status, 'PRESENT');
      assert.equal((approvedRow!.updatedValuesJson as any).workedMinutes, 480);

      // Database triggers enforce append-only audit and immutable decided requests.
      await assert.rejects(
        () => prisma.$executeRawUnsafe(`UPDATE "AttendanceAuditLog" SET "reason" = 'tampered' WHERE "requestId" = $1`, requestA1Id),
        /append-only/,
      );
      await assert.rejects(
        () => prisma.$executeRawUnsafe(`DELETE FROM "AttendanceAuditLog" WHERE "requestId" = $1`, requestA1Id),
        /append-only/,
      );
      await assert.rejects(
        () => prisma.$executeRawUnsafe(`UPDATE "AttendanceRequest" SET "status" = 'PENDING' WHERE "id" = $1`, requestA1Id),
        /immutable after a decision/,
      );

      const auditView = await owner.request('GET', `/api/v1/attendance/requests/${requestA1Id}/audit-logs`);
      assert.equal(auditView.status, 200, JSON.stringify(auditView.json));
      assert.equal(auditView.json.data.length, 2);
      assert.equal(auditView.json.data[0].action, 'SUBMITTED');
      assert.equal(auditView.json.data[1].action, 'APPROVED');
      assert(await notificationJob(`attendance-decision:${requestA1Id}`));

      // Employee dashboard reflects the approved official day and monthly calendar.
      const empDash = await attEmpAClient.request('GET', '/api/v1/attendance/me/dashboard');
      assert.equal(empDash.status, 200, JSON.stringify(empDash.json));
      const ed = empDash.json.data;
      assert.equal(ed.today?.status, 'PRESENT');
      assert.equal(ed.summary.presentDays, 1);
      assert(ed.calendarDays.some((c: any) => c.attendanceDate === attendanceToday && c.status === 'PRESENT'));
      assert.equal(ed.requestCounts.APPROVED, 1);
      assert(ed.recentRequests.some((r: any) => r.id === requestA1Id && r.status === 'APPROVED'));
      assert(!ed.openWindows.some((w: any) => w.attendanceDate === attendanceToday));

      // Employee cannot access another employee's request (IDOR defense).
      const crossDetail = await attEmpBClient.request('GET', `/api/v1/attendance/requests/${requestA1Id}`);
      assert.equal(crossDetail.status, 404);
      const crossList = await attEmpBClient.request('GET', '/api/v1/attendance/requests?limit=100');
      assert.equal(crossList.status, 200);
      assert(!crossList.json.data.items.some((r: any) => r.id === requestA1Id));
      assert.equal((await attEmpAClient.request('GET', `/api/v1/attendance/requests/${requestA1Id}/audit-logs`)).status, 403);
    });

    await t.test('Phase 13: Owner independent approval, rejection creates no attendance and concurrent approvals are safe', async () => {
      assert(attHrClient && attEmpBClient);
      // Owner independently approves HR's own request (independent of HR decision authority).
      const approveHr = await owner.request('POST',
        `/api/v1/attendance/requests/${requestHrId}/decision`, { decision: 'APPROVED' },
        { 'Idempotency-Key': `att-hr-owner-${unique}` });
      assert.equal(approveHr.status, 200, JSON.stringify(approveHr.json));
      assert.equal(approveHr.json.data.request.decidedBy, createdUserIds[0]);
      assert.equal(approveHr.json.data.request.decidedByRole, 'SUPER_ADMIN');
      assert.equal(approveHr.json.data.attendanceDay.status, 'PRESENT');

      // Employee B submits with an attendance evidence attachment.
      const evidenceKey = `employees/${outsideEmployeeId}/${randomUUID()}.pdf`;
      const evidence = await prisma.document.create({
        data: {
          employeeId: outsideEmployeeId, kind: 'ATTENDANCE_EVIDENCE', s3Key: evidenceKey,
          storageProvider: 's3', originalName: 'gate-register.pdf', mimeType: 'application/pdf',
          sizeBytes: 1024, uploadedBy: attEmpBUserId,
        },
      });
      const submitB1 = await attEmpBClient.request('POST', '/api/v1/attendance/requests', {
        requestType: 'MISSED_CHECK_IN', attendanceDate: attendanceToday,
        checkInTime: '09:15', checkOutTime: '18:00', reason: `Gate register missed entry ${unique}`,
        attachmentDocumentId: evidence.id,
      }, { 'Idempotency-Key': `att-b1-${unique}` });
      assert.equal(submitB1.status, 201, JSON.stringify(submitB1.json));
      requestB1Id = submitB1.json.data.id;
      assert.equal(submitB1.json.data.computedStatus, 'PRESENT');
      assert.equal(submitB1.json.data.computedWorkedMinutes, 465);

      // Rejection requires a reason; rejected requests never create official attendance.
      const noReason = await attHrClient.request('POST',
        `/api/v1/attendance/requests/${requestB1Id}/decision`, { decision: 'REJECTED' },
        { 'Idempotency-Key': `att-b1-noreason-${unique}` });
      assert.equal(noReason.status, 400, JSON.stringify(noReason.json));
      assert.equal(noReason.json.code, 'VALIDATION_ERROR');
      const rejectReason = 'Gate register proof does not match requested time';
      const rejectB1 = await attHrClient.request('POST',
        `/api/v1/attendance/requests/${requestB1Id}/decision`, { decision: 'REJECTED', reason: rejectReason },
        { 'Idempotency-Key': `att-b1-rej-${unique}` });
      assert.equal(rejectB1.status, 200, JSON.stringify(rejectB1.json));
      assert.equal(rejectB1.json.data.request.status, 'REJECTED');
      assert.equal(rejectB1.json.data.request.decisionReason, rejectReason);
      assert.equal(rejectB1.json.data.attendanceDay, null);
      assert.equal(await prisma.attendanceDay.count({
        where: { employeeId: outsideEmployeeId, workDate: istDateAsUtcDate(attendanceToday) },
      }), 0);
      const b1Audit = await prisma.attendanceAuditLog.findMany({
        where: { requestId: requestB1Id }, orderBy: { id: 'asc' },
      });
      assert.deepEqual(b1Audit.map((a) => a.action), ['SUBMITTED', 'REJECTED']);
      assert.equal(b1Audit[1]!.rejectionReason, rejectReason);
      assert.equal(b1Audit[1]!.approverRole, 'HR_ADMIN');
      assert.equal(b1Audit[1]!.updatedValuesJson, null);
      const bDash = await attEmpBClient.request('GET', '/api/v1/attendance/me/dashboard');
      assert.equal(bDash.status, 200);
      assert(bDash.json.data.recentRequests.some((r: any) =>
        r.id === requestB1Id && r.status === 'REJECTED' && r.decisionReason === rejectReason));
      assert.equal(bDash.json.data.today, null);

      // Employee B can re-submit after rejection (only pending rows are unique).
      const submitB2 = await attEmpBClient.request('POST', '/api/v1/attendance/requests', {
        requestType: 'MISSED_CHECK_OUT', attendanceDate: attendanceToday,
        checkInTime: '09:00', checkOutTime: '13:00', reason: `Left early for appointment ${unique}`,
      }, { 'Idempotency-Key': `att-b2-${unique}` });
      assert.equal(submitB2.status, 201, JSON.stringify(submitB2.json));
      requestB2Id = submitB2.json.data.id;
      assert.equal(submitB2.json.data.computedStatus, 'HALF_DAY');
      assert.equal(submitB2.json.data.computedWorkedMinutes, 180);

      // Submitted core fields are frozen even while PENDING.
      await assert.rejects(
        () => prisma.$executeRawUnsafe(`UPDATE "AttendanceRequest" SET "reason" = 'tampered' WHERE "id" = $1`, requestB2Id),
        /submitted fields are immutable/,
      );

      // Concurrent Owner + HR approvals: exactly one wins atomically, the other gets 409.
      const [r1, r2] = await Promise.all([
        owner.request('POST', `/api/v1/attendance/requests/${requestB2Id}/decision`, { decision: 'APPROVED' },
          { 'Idempotency-Key': `att-b2-owner-${unique}` }),
        attHrClient.request('POST', `/api/v1/attendance/requests/${requestB2Id}/decision`, { decision: 'APPROVED' },
          { 'Idempotency-Key': `att-b2-hr-${unique}` }),
      ]);
      assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 409],
        JSON.stringify([r1.json, r2.json]));
      const decidedB2 = await prisma.attendanceRequest.findUniqueOrThrow({ where: { id: requestB2Id } });
      assert.equal(decidedB2.status, 'APPROVED');
      assert.equal(decidedB2.decidedBy, r1.status === 200 ? createdUserIds[0] : attHrUserId);
      const b2Audit = await prisma.attendanceAuditLog.findMany({ where: { requestId: requestB2Id } });
      assert.equal(b2Audit.filter((a) => a.action === 'SUBMITTED').length, 1);
      assert.equal(b2Audit.filter((a) => a.action === 'APPROVED').length, 1);
      assert.equal(await prisma.attendanceDay.count({
        where: { employeeId: outsideEmployeeId, workDate: istDateAsUtcDate(attendanceToday) },
      }), 1);
    });

    await t.test('Phase 13: attendance evidence upload auth, private signed download and audit', async () => {
      assert(attEmpAClient && attEmpBClient && attEmpCClient && attHrClient);
      const original = {
        bucket: env.S3_BUCKET, endpoint: env.S3_ENDPOINT, access: env.S3_ACCESS_KEY_ID,
        secret: env.S3_SECRET_ACCESS_KEY, provider: env.DOCUMENT_STORAGE_PROVIDER,
      };
      env.S3_BUCKET = 'test-private-attendance';
      env.S3_ENDPOINT = 'https://s3.test.local';
      env.S3_ACCESS_KEY_ID = 'test-key';
      env.S3_SECRET_ACCESS_KEY = 'test-secret';
      env.DOCUMENT_STORAGE_PROVIDER = 's3';
      try {
        const presign = await attEmpAClient.request('POST', '/api/v1/attendance/attachments/presign', {
          mimeType: 'application/pdf', sizeBytes: 1024,
        });
        assert.equal(presign.status, 200, JSON.stringify(presign.json));
        assert.equal(presign.json.data.provider, 's3');
        assert(presign.json.data.storageKey.startsWith(`employees/${employeeId}/`));
        assert.match(presign.json.data.uploadUrl, /X-Amz-Expires=120/);

        const badMime = await attEmpAClient.request('POST', '/api/v1/attendance/attachments/presign', {
          mimeType: 'application/x-msdownload', sizeBytes: 1024,
        });
        assert.equal(badMime.status, 400);

        const noLinkPresign = await attEmpCClient.request('POST', '/api/v1/attendance/attachments/presign', {
          mimeType: 'application/pdf', sizeBytes: 1024,
        });
        assert.equal(noLinkPresign.status, 403);
        assert.equal(noLinkPresign.json.code, 'EMPLOYEE_LINK_REQUIRED');

        // Another employee cannot confirm an upload key bound to Employee A's prefix.
        const wrongOwnerConfirm = await attEmpBClient.request('POST', '/api/v1/attendance/attachments/confirm', {
          provider: 's3', storageKey: presign.json.data.storageKey,
          mimeType: 'application/pdf', sizeBytes: 1024,
        }, { 'Idempotency-Key': `att-confirm-wrong-${unique}` });
        assert.equal(wrongOwnerConfirm.status, 400, JSON.stringify(wrongOwnerConfirm.json));

        // Private evidence download: owner/HR+audit, own employee allowed, other employee 404.
        const ownerDownload = await owner.request('GET', `/api/v1/attendance/requests/${requestB1Id}/attachment`);
        assert.equal(ownerDownload.status, 200, JSON.stringify(ownerDownload.json));
        assert.equal(ownerDownload.json.data.expiresInSeconds, 180);
        assert.match(ownerDownload.json.data.downloadUrl, /^https:\/\/s3\.test\.local\//);
        assert.equal(ownerDownload.json.data.originalName, 'gate-register.pdf');
        assert(await prisma.auditLog.findFirst({
          where: { action: 'attendance_attachment_viewed', entityId: requestB1Id },
        }));
        assert.equal((await attEmpAClient.request('GET',
          `/api/v1/attendance/requests/${requestB1Id}/attachment`)).status, 404);
        const ownDownload = await attEmpBClient.request('GET',
          `/api/v1/attendance/requests/${requestB1Id}/attachment`);
        assert.equal(ownDownload.status, 200, JSON.stringify(ownDownload.json));

        // HR without MFA is blocked from attendance evidence.
        await prisma.user.update({ where: { id: attHrUserId }, data: { mfaEnabled: false } });
        try {
          const hrNoMfa = await attHrClient.request('GET',
            `/api/v1/attendance/requests/${requestB1Id}/attachment`);
          assert.equal(hrNoMfa.status, 403);
          assert.equal(hrNoMfa.json.code, 'MFA_SETUP_REQUIRED');
        } finally {
          await prisma.user.update({ where: { id: attHrUserId }, data: { mfaEnabled: true } });
        }
      } finally {
        env.S3_BUCKET = original.bucket;
        env.S3_ENDPOINT = original.endpoint;
        env.S3_ACCESS_KEY_ID = original.access;
        env.S3_SECRET_ACCESS_KEY = original.secret;
        env.DOCUMENT_STORAGE_PROVIDER = original.provider;
      }
    });

    await t.test('Phase 13: finalized payroll requires Owner override and is never silently recalculated', async () => {
      assert(attEmpAClient && attHrClient);
      const createRun = await owner.request('POST', '/api/v1/payroll/runs', {
        periodMonth: attendanceMonth,
      }, { 'Idempotency-Key': `att-payroll-run-${unique}` });
      assert.equal(createRun.status, 202, JSON.stringify(createRun.json));
      const protectedRunId = createRun.json.data.id as string;
      createdRunIds.push(protectedRunId);
      await prisma.payrollRun.update({
        where: { id: protectedRunId },
        data: { status: 'HR_VERIFIED', verifiedBy: attHrUserId },
      });

      const submitA2 = await attEmpAClient.request('POST', '/api/v1/attendance/requests', {
        requestType: 'ATTENDANCE_CORRECTION', attendanceDate: attendanceToday,
        checkInTime: '09:30', checkOutTime: '17:00', reason: `Correction after gate outage ${unique}`,
      }, { 'Idempotency-Key': `att-a2-${unique}` });
      assert.equal(submitA2.status, 201, JSON.stringify(submitA2.json));
      requestA2Id = submitA2.json.data.id;
      assert.equal(submitA2.json.data.computedStatus, 'LATE');

      // HR cannot modify attendance touching a non-DRAFT payroll period.
      const hrProtected = await attHrClient.request('POST',
        `/api/v1/attendance/requests/${requestA2Id}/decision`, { decision: 'APPROVED' },
        { 'Idempotency-Key': `att-a2-hr-${unique}` });
      assert.equal(hrProtected.status, 403, JSON.stringify(hrProtected.json));

      // Owner must provide an explicit override flag AND a reason (min 10 chars).
      const noOverride = await owner.request('POST',
        `/api/v1/attendance/requests/${requestA2Id}/decision`, { decision: 'APPROVED' },
        { 'Idempotency-Key': `att-a2-nooverride-${unique}` });
      assert.equal(noOverride.status, 409, JSON.stringify(noOverride.json));
      assert.equal(noOverride.json.code, 'PAYROLL_PROTECTED');

      const shortReason = await owner.request('POST',
        `/api/v1/attendance/requests/${requestA2Id}/decision`,
        { decision: 'APPROVED', payrollOverride: true, payrollOverrideReason: 'short' },
        { 'Idempotency-Key': `att-a2-short-${unique}` });
      assert.equal(shortReason.status, 400, JSON.stringify(shortReason.json));
      assert.equal(shortReason.json.code, 'VALIDATION_ERROR');

      const overrideReason = `Owner approved post-payroll correction ${unique}`;
      const override = await owner.request('POST',
        `/api/v1/attendance/requests/${requestA2Id}/decision`,
        { decision: 'APPROVED', payrollOverride: true, payrollOverrideReason: overrideReason },
        { 'Idempotency-Key': `att-a2-owner-${unique}` });
      assert.equal(override.status, 200, JSON.stringify(override.json));
      assert.equal(override.json.data.request.status, 'APPROVED');
      assert.equal(override.json.data.request.payrollOverride, true);
      assert.equal(override.json.data.request.payrollOverrideReason, overrideReason);
      assert.equal(override.json.data.request.decidedByRole, 'SUPER_ADMIN');
      assert.equal(override.json.data.attendanceDay.status, 'LATE');
      assert.equal(override.json.data.attendanceDay.isCorrected, true);

      // Finalized payroll run remains untouched (no items, status unchanged, processing is a no-op).
      const runAfter = await prisma.payrollRun.findUniqueOrThrow({ where: { id: protectedRunId } });
      assert.equal(runAfter.status, 'HR_VERIFIED');
      assert.equal(runAfter.totalAmount.toString(), '0');
      assert.equal(await prisma.payrollItem.count({ where: { payrollRunId: protectedRunId } }), 0);
      assert.equal(await processPayrollRun(protectedRunId), 0);

      const a2Audit = await prisma.attendanceAuditLog.findMany({
        where: { requestId: requestA2Id }, orderBy: { id: 'asc' },
      });
      assert.deepEqual(a2Audit.map((a) => a.action), ['SUBMITTED', 'APPROVED_PAYROLL_OVERRIDE']);
      assert.equal((a2Audit[0]!.originalValuesJson as any).status, 'PRESENT');
      assert.equal((a2Audit[1]!.updatedValuesJson as any).status, 'LATE');
      assert.equal(a2Audit[1]!.approverUserId, createdUserIds[0]);
      assert(await prisma.auditLog.findFirst({
        where: { action: 'attendance_request_approved', entityId: requestA2Id },
      }));

      const daysAfter = await owner.request('GET',
        `/api/v1/attendance/days?from=${attendanceToday}&to=${attendanceToday}&employeeId=${employeeId}`);
      assert.equal(daysAfter.status, 200);
      const dayRow = daysAfter.json.data.find((d: any) => d.employeeId === employeeId);
      assert.equal(dayRow.status, 'LATE');
      assert.equal(dayRow.isCorrected, true);

      // Remove the temporary run so Phase 7 can create the period's run cleanly.
      await prisma.payrollRun.delete({ where: { id: protectedRunId } });
    });

    await t.test('Phase 13: deadline scanner queues approaching/expired notifications idempotently', async () => {
      const approaching = await scanAttendanceDeadlines(new Date('2026-12-22T16:00:00.000Z'));
      assert(approaching.approachingQueued >= 1, JSON.stringify(approaching));
      assert(await notificationJob(`attendance-approaching:${employeeId}:2026-12-21`));
      await scanAttendanceDeadlines(new Date('2026-12-22T16:00:00.000Z'));
      const queued = await getQueue('notification-deliver').getJobs(['waiting', 'delayed']);
      const approachingEvents = queued
        .map((j) => (j.data as any)?.payload?.eventId ?? (j.data as any)?.eventId)
        .filter((e): e is string => typeof e === 'string' && e.startsWith('attendance-approaching:'));
      assert.equal(new Set(approachingEvents).size, approachingEvents.length,
        'deadline scan notifications must be idempotent');

      const expired = await scanAttendanceDeadlines(new Date('2026-12-21T16:00:00.000Z'));
      assert(expired.expiredQueued >= 1, JSON.stringify(expired));
      assert(await notificationJob(`attendance-window-expired:${employeeId}:2026-12-19`));

      // Keep Phase 7 payroll scoped to the two employees that have salary structures.
      await prisma.employee.update({ where: { id: attHrEmployeeId }, data: { status: 'OFFBOARDED' } });
    });

    await t.test('Phase 13: HR dashboard filters, pagination, MFA gate and RBAC boundaries', async () => {
      assert(attHrClient && attEmpAClient && managerClient);
      const submitA3 = await attEmpAClient.request('POST', '/api/v1/attendance/requests', {
        requestType: 'MISSED_CHECK_OUT', attendanceDate: attendanceToday,
        checkInTime: '09:00', checkOutTime: '17:00', reason: `Missed check-out pending review ${unique}`,
      }, { 'Idempotency-Key': `att-a3-${unique}` });
      assert.equal(submitA3.status, 201, JSON.stringify(submitA3.json));
      requestA3Id = submitA3.json.data.id;

      // Unauthenticated and non-privileged access is blocked server-side.
      const anon = await fetch(`${base}/api/v1/attendance/requests`);
      assert.equal(anon.status, 401);
      const empHrDash = await attEmpAClient.request('GET', '/api/v1/attendance/dashboard');
      assert.equal(empHrDash.status, 403);
      const empDecide = await attEmpAClient.request('POST',
        `/api/v1/attendance/requests/${requestA3Id}/decision`, { decision: 'APPROVED' },
        { 'Idempotency-Key': `att-a3-empdec-${unique}` });
      assert.equal(empDecide.status, 403);
      const empShift = await attEmpAClient.request('POST', '/api/v1/attendance/shifts', {
        name: `Forbidden-${unique}`, startTime: '09:00', endTime: '18:00',
        graceMinutes: 15, breakMinutes: 60, weeklyOffDays: [0], effectiveFrom: '2026-01-01',
      }, { 'Idempotency-Key': `att-emp-shift-${unique}` });
      assert.equal(empShift.status, 403);
      assert.equal((await managerClient.request('GET',
        `/api/v1/attendance/requests/${requestA3Id}`)).status, 404);

      // HR without MFA cannot use review/dashboard/decision endpoints.
      await prisma.user.update({ where: { id: attHrUserId }, data: { mfaEnabled: false } });
      try {
        const noMfaDash = await attHrClient.request('GET', '/api/v1/attendance/dashboard');
        assert.equal(noMfaDash.status, 403);
        assert.equal(noMfaDash.json.code, 'MFA_SETUP_REQUIRED');
        const noMfaDecision = await attHrClient.request('POST',
          `/api/v1/attendance/requests/${requestA3Id}/decision`, { decision: 'APPROVED' },
          { 'Idempotency-Key': `att-a3-nomfa-${unique}` });
        assert.equal(noMfaDecision.status, 403);
        assert.equal(noMfaDecision.json.code, 'MFA_SETUP_REQUIRED');
      } finally {
        await prisma.user.update({ where: { id: attHrUserId }, data: { mfaEnabled: true } });
      }

      const hrDash = await attHrClient.request('GET', '/api/v1/attendance/dashboard');
      assert.equal(hrDash.status, 200, JSON.stringify(hrDash.json));
      const counts = hrDash.json.data.counts;
      assert(counts.pending >= 1, JSON.stringify(counts));
      assert(counts.submittedToday >= 6, JSON.stringify(counts));
      assert(counts.approved >= 4, JSON.stringify(counts));
      assert(counts.rejected >= 1, JSON.stringify(counts));
      assert(counts.todayApproved >= 4, JSON.stringify(counts));
      assert(counts.todayRejected >= 1, JSON.stringify(counts));
      assert(counts.expiredWindows >= 1, JSON.stringify(counts));

      const ownerList = await owner.request('GET', '/api/v1/attendance/requests?limit=100');
      assert.equal(ownerList.status, 200);
      assert(ownerList.json.data.items.length >= 6);

      const byEmployee = await owner.request('GET',
        `/api/v1/attendance/requests?status=APPROVED&employee=${encodeURIComponent(`SW-${unique}`)}&limit=100`);
      assert.equal(byEmployee.status, 200, JSON.stringify(byEmployee.json));
      assert.equal(byEmployee.json.data.total, 2);
      assert(byEmployee.json.data.items.every((i: any) => i.employeeId === employeeId));

      const byDept = await owner.request('GET',
        `/api/v1/attendance/requests?departmentId=${otherDeptId}&status=APPROVED&limit=100`);
      assert.equal(byDept.status, 200);
      assert(byDept.json.data.total >= 1);
      assert(byDept.json.data.items.every((i: any) => i.employee.departmentId === otherDeptId));

      const byDateType = await owner.request('GET',
        `/api/v1/attendance/requests?date=${attendanceToday}&type=ATTENDANCE_CORRECTION&status=APPROVED&limit=100`);
      assert.equal(byDateType.status, 200);
      assert(byDateType.json.data.items.some((i: any) => i.id === requestA2Id));

      const byApprover = await owner.request('GET',
        `/api/v1/attendance/requests?status=APPROVED&approver=${encodeURIComponent('Test Owner')}&limit=100`);
      assert.equal(byApprover.status, 200);
      assert(byApprover.json.data.total >= 2);
      assert(byApprover.json.data.items.every((i: any) => i.approver?.fullName === 'Test Owner'));

      const rejectedRange = await owner.request('GET',
        `/api/v1/attendance/requests?status=REJECTED&from=${attendanceToday}&to=${attendanceToday}&limit=100`);
      assert.equal(rejectedRange.status, 200);
      assert(rejectedRange.json.data.items.some((i: any) => i.id === requestB1Id));

      const page1 = await owner.request('GET', '/api/v1/attendance/requests?status=APPROVED&limit=1&page=1');
      const page2 = await owner.request('GET', '/api/v1/attendance/requests?status=APPROVED&limit=1&page=2');
      assert.equal(page1.status, 200);
      assert.equal(page1.json.data.items.length, 1);
      assert(page1.json.data.total >= 4);
      assert.equal(page1.json.data.totalPages, page1.json.data.total);
      assert.equal(page2.json.data.items.length, 1);
      assert.notEqual(page1.json.data.items[0].id, page2.json.data.items[0].id);

      const badRange = await owner.request('GET',
        `/api/v1/attendance/requests?from=${attendanceToday}&to=${expiredDate}`);
      assert.equal(badRange.status, 400);

      // Employee list is strictly self-scoped.
      const empAList = await attEmpAClient.request('GET', '/api/v1/attendance/requests?limit=100');
      assert.equal(empAList.status, 200);
      assert(empAList.json.data.items.length >= 3);
      assert(empAList.json.data.items.every((r: any) => r.employeeId === employeeId));
      assert(empAList.json.data.items.some((r: any) => r.id === requestA3Id && r.status === 'PENDING'));
    });

    await t.test('Phase 14: HR partial approval adjusts official times while preserving the original request', async () => {
      assert(attEmpAClient && attHrClient);
      const requestPartialId = requestA3Id;
      const pendingDetail = await attHrClient.request('GET', `/api/v1/attendance/requests/${requestPartialId}`);
      assert.equal(pendingDetail.status, 200, JSON.stringify(pendingDetail.json));
      assert.equal(pendingDetail.json.data.status, 'PENDING');
      assert.equal(pendingDetail.json.data.requestType, 'MISSED_CHECK_OUT');
      assert.equal(pendingDetail.json.data.computedStatus, 'EARLY_DEPARTURE');
      assert.equal(pendingDetail.json.data.computedWorkedMinutes, 420);
      assert.equal(pendingDetail.json.data.isPartiallyApproved, false);
      assert.equal(pendingDetail.json.data.approvedCheckInUtc, null);

      // Approved timings are valid only for approvals and must differ.
      const rejectedWithTimes = await attHrClient.request('POST',
        `/api/v1/attendance/requests/${requestPartialId}/decision`,
        { decision: 'REJECTED', reason: 'Times mismatch', approvedCheckOutTime: '15:00' },
        { 'Idempotency-Key': `att-partial-rej-times-${unique}` });
      assert.equal(rejectedWithTimes.status, 400, JSON.stringify(rejectedWithTimes.json));
      const equalTimes = await attHrClient.request('POST',
        `/api/v1/attendance/requests/${requestPartialId}/decision`,
        { decision: 'APPROVED', approvedCheckInTime: '15:00', approvedCheckOutTime: '15:00' },
        { 'Idempotency-Key': `att-partial-equal-${unique}` });
      assert.equal(equalTimes.status, 400, JSON.stringify(equalTimes.json));

      // HR reviews evidence/register and approves only up to 15:00 instead of requested 17:00.
      const partial = await attHrClient.request('POST',
        `/api/v1/attendance/requests/${requestPartialId}/decision`,
        {
          decision: 'APPROVED', reason: 'Verified from gate register: left at 15:00',
          approvedCheckInTime: '09:00', approvedCheckOutTime: '15:00',
        },
        { 'Idempotency-Key': `att-partial-approve-${unique}` });
      assert.equal(partial.status, 200, JSON.stringify(partial.json));
      const decided = partial.json.data.request;
      const dayStartMs = istDateStartUtc(attendanceToday).getTime();
      assert.equal(decided.status, 'APPROVED');
      assert.equal(decided.isPartiallyApproved, true);
      assert.equal(decided.requestedCheckInUtc, new Date(dayStartMs + 9 * 3600_000).toISOString());
      assert.equal(decided.requestedCheckOutUtc, new Date(dayStartMs + 17 * 3600_000).toISOString());
      assert.equal(decided.approvedCheckInUtc, new Date(dayStartMs + 9 * 3600_000).toISOString());
      assert.equal(decided.approvedCheckOutUtc, new Date(dayStartMs + 15 * 3600_000).toISOString());
      assert.equal(decided.approvedStatus, 'EARLY_DEPARTURE');
      assert.equal(decided.approvedWorkedMinutes, 300);
      assert.equal(decided.approvedOvertimeMinutes, 0);
      assert.equal(decided.decisionReason, 'Verified from gate register: left at 15:00');

      // Official AttendanceDay uses approved timings only; requested row stays immutable.
      assert.equal(partial.json.data.attendanceDay.status, 'EARLY_DEPARTURE');
      assert.equal(partial.json.data.attendanceDay.workedMinutes, 300);
      assert.equal(partial.json.data.attendanceDay.firstInUtc, new Date(dayStartMs + 9 * 3600_000).toISOString());
      assert.equal(partial.json.data.attendanceDay.lastOutUtc, new Date(dayStartMs + 15 * 3600_000).toISOString());
      const dayRow = await prisma.attendanceDay.findUniqueOrThrow({
        where: { employeeId_workDate: { employeeId, workDate: istDateAsUtcDate(attendanceToday) } },
      });
      assert.equal(dayRow.status, 'EARLY_DEPARTURE');
      assert.equal(dayRow.workedMinutes, 300);
      assert.equal(dayRow.lastOutUtc?.toISOString(), new Date(dayStartMs + 15 * 3600_000).toISOString());
      const storedRequest = await prisma.attendanceRequest.findUniqueOrThrow({ where: { id: requestPartialId } });
      assert.equal(storedRequest.requestedCheckOutUtc.toISOString(), new Date(dayStartMs + 17 * 3600_000).toISOString());
      assert.equal(storedRequest.isPartiallyApproved, true);

      // Append-only audit captures both the original request and the adjusted approval.
      const auditRows = await prisma.attendanceAuditLog.findMany({
        where: { requestId: requestPartialId }, orderBy: { id: 'asc' },
      });
      assert.deepEqual(auditRows.map((row) => row.action), ['SUBMITTED', 'APPROVED_PARTIAL']);
      assert.equal((auditRows[0]!.requestedTimesJson as any).checkOutUtc,
        new Date(dayStartMs + 17 * 3600_000).toISOString());
      assert.equal((auditRows[1]!.requestedTimesJson as any).checkOutUtc,
        new Date(dayStartMs + 17 * 3600_000).toISOString());
      assert.equal((auditRows[1]!.updatedValuesJson as any).status, 'EARLY_DEPARTURE');
      assert.equal((auditRows[1]!.updatedValuesJson as any).workedMinutes, 300);
      assert.equal((auditRows[1]!.updatedValuesJson as any).lastOutUtc,
        new Date(dayStartMs + 15 * 3600_000).toISOString());
      const auditLogRow = await prisma.auditLog.findFirst({
        where: { action: 'attendance_request_approved', entityId: requestPartialId },
        orderBy: { id: 'desc' },
      });
      assert(auditLogRow);
      assert.equal((auditLogRow!.afterJson as any).isPartiallyApproved, true);
      assert.equal((auditLogRow!.afterJson as any).approvedStatus, 'EARLY_DEPARTURE');
      assert(await notificationJob(`attendance-decision:${requestPartialId}`));

      // Employee sees both requested and approved timings; official today card reflects approved time.
      const dash = await attEmpAClient.request('GET', '/api/v1/attendance/me/dashboard');
      assert.equal(dash.status, 200, JSON.stringify(dash.json));
      const recent = dash.json.data.recentRequests.find((r: any) => r.id === requestPartialId);
      assert(recent);
      assert.equal(recent.isPartiallyApproved, true);
      assert.equal(recent.requestedCheckOutUtc, new Date(dayStartMs + 17 * 3600_000).toISOString());
      assert.equal(recent.approvedCheckOutUtc, new Date(dayStartMs + 15 * 3600_000).toISOString());
      assert.equal(dash.json.data.today?.status, 'EARLY_DEPARTURE');
      assert.equal(dash.json.data.today?.lastOutUtc, new Date(dayStartMs + 15 * 3600_000).toISOString());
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
      empClient = makeClient(base);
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

    let phase7RunId = '';
    let employeePayslipId = '';
    let outsidePayslipId = '';

    await t.test('Phase 7: fail-closed statutory config, versioned rules, Decimal payroll and advance recovery', async () => {
      assert(managerClient && empClient);
      const periodMonth = '2026-12';
      const period = assertPayrollPeriod(periodMonth);
      const start = istDateAsUtcDate(period.startKey);
      const end = istDateAsUtcDate(period.endKey);
      const workingDays = workingDaysInPeriod({
        startKey: period.startKey, endKey: period.endKey,
        weeklyOffDays: [0], holidayKeys: ['2026-12-25'],
      });
      assert.equal(workingDays.length, 26);

      // HR prepares run; queue-only trigger, no computation inside HTTP request.
      const run = await owner.request('POST', '/api/v1/payroll/runs',
        { periodMonth }, { 'Idempotency-Key': `payroll-run-${unique}` });
      assert.equal(run.status, 202, JSON.stringify(run.json));
      assert.equal(run.json.data.queued, true);
      phase7RunId = run.json.data.id;
      createdRunIds.push(phase7RunId);

      // Fail closed: no approved statutory rules → processing blocked.
      await assert.rejects(() => processPayrollRun(phase7RunId), /No approved statutory rules/);

      // Owner creates versioned statutory rules (test-only explicit config; no hardcoded rates).
      const pf = await owner.request('POST', '/api/v1/statutory-rules', {
        code: 'TEST_PF', effectiveFrom: '2026-01-01',
        configJson: { mode: 'RATE', base: 'BASIC', ratePercent: 12, wageCeiling: 15000, employeeSharePercent: 100 },
      }, { 'Idempotency-Key': `rule-pf-${unique}` });
      assert.equal(pf.status, 201, JSON.stringify(pf.json));
      assert.equal(pf.json.data.version, 1);
      createdRuleIds.push(pf.json.data.id);

      const pt = await owner.request('POST', '/api/v1/statutory-rules', {
        code: 'TEST_PT', effectiveFrom: '2026-01-01',
        configJson: {
          mode: 'SLAB', base: 'GROSS',
          slabs: [{ upTo: 10000, ratePercent: 0 }, { upTo: null, ratePercent: 1 }],
          flatAmount: 50,
        },
      }, { 'Idempotency-Key': `rule-pt-${unique}` });
      assert.equal(pt.status, 201, JSON.stringify(pt.json));
      createdRuleIds.push(pt.json.data.id);

      // Overlapping version for same code is rejected; HR cannot create rules.
      const overlap = await owner.request('POST', '/api/v1/statutory-rules', {
        code: 'TEST_PF', effectiveFrom: '2026-06-01',
        configJson: { mode: 'RATE', base: 'BASIC', ratePercent: 10 },
      }, { 'Idempotency-Key': `rule-overlap-${unique}` });
      assert.equal(overlap.status, 409);
      const hrRule = await managerClient.request('GET', '/api/v1/statutory-rules');
      assert.equal(hrRule.status, 403);

      // Fail closed: statutory rules exist but salary structures missing.
      await assert.rejects(() => processPayrollRun(phase7RunId), /Salary structure missing/);

      const structureBody = {
        effectiveFrom: '2026-01-01', basic: 30000, hra: 6000, allowances: 4000,
        incentiveRateJson: { perCompletedTask: 250, overtimeMultiplier: 1.5 },
      };
      for (const empId of [employeeId, outsideEmployeeId]) {
        const s = await owner.request('POST', '/api/v1/salary-structures',
          { ...structureBody, employeeId: empId }, { 'Idempotency-Key': `struct-${empId}-${unique}` });
        assert.equal(s.status, 201, JSON.stringify(s.json));
      }
      const overlapStructure = await owner.request('POST', '/api/v1/salary-structures',
        { ...structureBody, employeeId }, { 'Idempotency-Key': `struct-overlap-${unique}` });
      assert.equal(overlapStructure.status, 409);

      // Unapproved attendance placeholders block payroll (approved-only policy).
      const placeholder = await prisma.attendanceDay.create({
        data: {
          employeeId, workDate: istDateAsUtcDate(expiredDate), status: 'PENDING_CORRECTION',
          workedMinutes: 0, overtimeMinutes: 0, source: 'manual',
        },
      });
      try {
        await assert.rejects(() => processPayrollRun(phase7RunId), /pending corrections/);
      } finally {
        await prisma.attendanceDay.delete({ where: { id: placeholder.id } });
      }

      // Fail closed: attendance must be finalized for every working day.
      await assert.rejects(() => processPayrollRun(phase7RunId), /Attendance not finalized/);

      // Reset any earlier-phase attendance rows in this period to deterministic payroll inputs.
      await prisma.attendanceDay.deleteMany({
        where: { employeeId: { in: createdEmployeeIds }, workDate: { gte: start, lte: end } },
      });
      const attendanceRows = [employeeId, outsideEmployeeId].flatMap((empId) =>
        workingDays.map((dayKey, idx) => ({
          employeeId: empId,
          workDate: istDateAsUtcDate(dayKey),
          status: empId === employeeId && idx === 0 ? 'ABSENT'
            : empId === employeeId && idx === 1 ? 'HALF_DAY' : 'PRESENT',
          workedMinutes: empId === employeeId && idx === 0 ? 0
            : empId === employeeId && idx === 1 ? 240 : 480,
          overtimeMinutes: empId === employeeId && idx === 1 ? 60 : 0,
          source: 'manual',
          finalizedAt: new Date(),
        })),
      );
      await prisma.attendanceDay.createMany({ data: attendanceRows as never });

      // One completed task in period → incentive; one unrecovered advance.
      await prisma.task.create({
        data: {
          title: `Payroll incentive task-${unique}`,
          status: 'COMPLETED', assignedToEmployeeId: employeeId,
          createdBy: createdUserIds[0]!, completedAt: new Date('2026-12-10T12:00:00.000Z'),
        },
      });
      const advance = await owner.request('POST', '/api/v1/salary-advances', {
        employeeId, amount: 500, reason: `Salary advance ${unique}`,
      }, { 'Idempotency-Key': `advance-${unique}` });
      assert.equal(advance.status, 201, JSON.stringify(advance.json));

      const processed = await processPayrollRun(phase7RunId);
      assert.equal(processed, 2);
      const items = await prisma.payrollItem.findMany({ where: { payrollRunId: phase7RunId } });
      assert.equal(items.length, 2);
      const ownItem = items.find((i) => i.employeeId === employeeId)!;
      employeePayslipId = ownItem.id;
      outsidePayslipId = items.find((i) => i.employeeId === outsideEmployeeId)!.id;

      // Decimal-exact calculation: fixed 40000, 24.5 paid of 26, 60 OT min, 1 task, 500 advance,
      // PF 1800 (ceiling 15000 @12%), PT 355.38 (slab+flat).
      assert.equal(ownItem.unpaidLeave.toString(), '2307.69');
      assert.equal(ownItem.overtime.toString(), '288.47');
      assert.equal(ownItem.incentives.toString(), '250');
      assert.equal(ownItem.statutory.toString(), '2155.38');
      assert.equal(ownItem.deductions.toString(), '4963.07');
      assert.equal(ownItem.netPay.toFixed(2), '35575.40');
      assert.equal((ownItem.breakdownJson as any).statutoryBreakdown.length, 2);

      // Idempotent reprocess: no duplicate items, no double advance deduction.
      assert.equal(await processPayrollRun(phase7RunId), 2);
      assert.equal(await prisma.payrollItem.count({ where: { payrollRunId: phase7RunId } }), 2);
      const recovered = await prisma.salaryAdvance.findUniqueOrThrow({ where: { id: advance.json.data.id } });
      assert.equal(recovered.recoveredInRunId, phase7RunId);
      assert.equal(await prisma.salaryAdvance.count({ where: { employeeId, recoveredInRunId: phase7RunId } }), 1);

      const audit = await owner.request('GET', '/api/v1/admin/audit-logs?limit=100');
      assert(audit.json.data.some((a: any) => a.action === 'payroll_processed'));
      assert(!JSON.stringify(audit.json.data).includes('35575.4'));
    });

    await t.test('Phase 7: Owner-only approvals, lock, audited reversal and payslip authorization', async () => {
      assert(managerClient && empClient && phase7RunId);
      const basePath = `/api/v1/payroll/runs/${phase7RunId}`;

      // Provision a real HR_ADMIN with MFA for the payroll-preparer role boundary.
      const hrEmail = `payroll-hr-${unique}@swift.test`;
      const hrPassword = `PayrollHr#${unique}#2026!Secure`;
      const hrUser = await prisma.user.create({
        data: {
          email: hrEmail, fullName: 'Payroll HR', passwordHash: await hashPassword(hrPassword),
          grants: { create: [{ role: 'HR_ADMIN', scopeDepartmentId: null, grantedBy: 'SYSTEM' }] },
        },
      });
      createdUserIds.push(hrUser.id);
      for (const prefix of ['login:*', 'mfa:*']) {
        const keys = await redis.keys(prefix);
        if (keys.length) await redis.del(...keys);
      }
      const hrClient = makeClient(base);
      assert.equal((await hrClient.request('POST', '/api/v1/auth/login', { email: hrEmail, password: hrPassword })).status, 200);
      const hrSetup = await hrClient.request('POST', '/api/v1/auth/mfa/setup');
      assert.equal(hrSetup.status, 200);
      assert.equal((await hrClient.request('POST', '/api/v1/auth/mfa/setup/confirm', {
        enable: true, code: authenticator.generate(hrSetup.json.data.secret as string),
      })).status, 200);

      // Manager and Employee are denied all payroll run data; Employee sees only own payslip.
      assert.equal((await managerClient.request('GET', '/api/v1/payroll/runs')).status, 403);
      assert.equal((await managerClient.request('GET', '/api/v1/payslips')).status, 403);
      assert(employeePayslipId && await prisma.payrollItem.findUnique({ where: { id: employeePayslipId } }));
      const mgrPayslip = await managerClient.request('GET', `/api/v1/payslips/${employeePayslipId}`);
      assert.equal(mgrPayslip.status, 403, JSON.stringify(mgrPayslip.json));
      assert.equal((await managerClient.request('POST', `${basePath}/verify`, {},
        { 'Idempotency-Key': `mgr-verify-${unique}` })).status, 403);
      assert.equal((await empClient.request('GET', '/api/v1/payroll/runs')).status, 403);
      assert.equal((await empClient.request('GET', `/api/v1/payslips/${outsidePayslipId}`)).status, 404);
      const ownPayslip = await empClient.request('GET', `/api/v1/payslips/${employeePayslipId}`);
      assert.equal(ownPayslip.status, 200, JSON.stringify(ownPayslip.json));
      assert.equal(ownPayslip.json.data.netPay, '35575.4');

      // HR prepares/verifies but cannot create statutory rules, owner-approve, lock or reverse.
      assert.equal((await hrClient.request('GET', '/api/v1/payroll/runs')).status, 200);
      assert.equal((await hrClient.request('POST', '/api/v1/statutory-rules', {
        code: 'BAD_RULE', effectiveFrom: '2026-01-01',
        configJson: { mode: 'RATE', base: 'BASIC', ratePercent: 1 },
      }, { 'Idempotency-Key': `bad-rule-${unique}` })).status, 403);
      assert.equal((await hrClient.request('POST', `${basePath}/owner-approve`, {},
        { 'Idempotency-Key': `hr-owner-${unique}` })).status, 403);
      assert.equal((await hrClient.request('POST', `${basePath}/verify`, {},
        { 'Idempotency-Key': `verify-${unique}` })).status, 200);
      assert.equal((await hrClient.request('POST', `${basePath}/hr-approve`, {},
        { 'Idempotency-Key': `hr-app-${unique}` })).status, 200);
      assert.equal((await hrClient.request('POST', `${basePath}/lock`, {},
        { 'Idempotency-Key': `hr-lock-${unique}` })).status, 403);

      // Owner-only final approval and lock; locked run is immutable.
      assert.equal((await owner.request('POST', `${basePath}/owner-approve`, {},
        { 'Idempotency-Key': `owner-app-${unique}` })).status, 200);
      assert.equal((await owner.request('POST', `${basePath}/lock`, {},
        { 'Idempotency-Key': `owner-lock-${unique}` })).status, 200);
      assert.equal((await owner.request('POST', `${basePath}/verify`, {},
        { 'Idempotency-Key': `locked-verify-${unique}` })).status, 409);
      assert.equal((await owner.request('POST', `${basePath}/reverse`, { reason: 'short' },
        { 'Idempotency-Key': `short-rev-${unique}` })).status, 400);
      const reversed = await owner.request('POST', `${basePath}/reverse`,
        { reason: `Audited correction required for ${unique}` },
        { 'Idempotency-Key': `owner-rev-${unique}` });
      assert.equal(reversed.status, 200, JSON.stringify(reversed.json));
      assert.equal(reversed.json.data.status, 'REVERSED');

      const audit = await owner.request('GET', '/api/v1/admin/audit-logs?limit=100');
      for (const action of ['payroll_verify', 'payroll_hr_approve', 'payroll_owner_approve', 'payroll_lock', 'payroll_reverse', 'payslip_viewed']) {
        assert(audit.json.data.some((a: any) => a.action === action), `missing audit action ${action}`);
      }
    });

    // Phase 8: private storage stub (production always uses private S3; adapter override is non-prod only).
    const reportFiles = new Map<string, Buffer>();
    setReportStorageAdapter({
      isConfigured: () => true,
      putReport: async (key, content) => {
        reportFiles.set(key, content);
        return { bytes: content.length };
      },
      presignDownload: async (key, expiresInSeconds = 300) => {
        const ttl = Math.min(Math.max(1, expiresInSeconds), 300);
        return {
          downloadUrl: `https://private-reports.test/${key}?X-Amz-Expires=${ttl}&sig=stub`,
          expiresInSeconds: ttl,
        };
      },
      getReport: async (key) => reportFiles.get(key) ?? null,
    });

    await t.test('Phase 8: role-scoped exports in all formats, preview, worker generation, own-only expiring download and audit', async () => {
      assert(managerClient && empClient && phase7RunId && employeeId && outsideEmployeeId);
      const ownCode = `SW-${unique}`;
      const outsideCode = `SWO-${unique}`;

      const ownerKinds = await owner.request('GET', '/api/v1/reports/kinds');
      const mgrKinds = await managerClient.request('GET', '/api/v1/reports/kinds');
      const empKinds = await empClient.request('GET', '/api/v1/reports/kinds');
      assert.equal(ownerKinds.status, 200);
      assert(ownerKinds.json.data.includes('payroll'));
      assert.equal(mgrKinds.json.data.includes('payroll'), false);
      assert(mgrKinds.json.data.includes('team-attendance'));
      assert.equal(empKinds.json.data.includes('team-attendance'), false);
      assert(empKinds.json.data.includes('own-attendance'));

      // Employee and Manager cannot request payroll exports.
      const denied = await empClient.request('POST', '/api/v1/reports/exports',
        { kind: 'payroll', format: 'CSV' }, { 'Idempotency-Key': `emp-payroll-${unique}` });
      assert.equal(denied.status, 403);
      const badFormat = await owner.request('POST', '/api/v1/reports/exports',
        { kind: 'attendance', format: 'XML' }, { 'Idempotency-Key': `bad-format-${unique}` });
      assert.equal(badFormat.status, 400);

      // Live preview is role-scoped and audit logged (no report content in audit).
      assert.equal((await empClient.request('GET', '/api/v1/reports/preview/payroll')).status, 403);
      assert.equal((await managerClient.request('GET', '/api/v1/reports/preview/payroll')).status, 403);
      assert.equal((await owner.request('GET', '/api/v1/reports/preview/not-a-report')).status, 404);
      const ownerPreview = await owner.request('GET', '/api/v1/reports/preview/payroll');
      assert.equal(ownerPreview.status, 200, JSON.stringify(ownerPreview.json));
      assert.equal(ownerPreview.json.data.label, 'Payroll');
      assert(ownerPreview.json.data.columns.includes('Net Pay'));
      assert(ownerPreview.json.data.rows.some((r: any[]) => r.includes(ownCode)));
      assert(ownerPreview.json.data.rows.some((r: any[]) => r.includes(outsideCode)));
      assert(ownerPreview.json.data.rows.some((r: any[]) => typeof r[ownerPreview.json.data.columns.indexOf('Net Pay')] === 'string'));
      const mgrPreview = await managerClient.request('GET', '/api/v1/reports/preview/team-attendance');
      assert.equal(mgrPreview.status, 200);
      const mgrPreviewText = JSON.stringify(mgrPreview.json.data.rows);
      assert(mgrPreviewText.includes(ownCode));
      assert(!mgrPreviewText.includes(outsideCode));
      assert.equal(mgrPreviewText.includes('Net Pay'), false);
      const empPreview = await empClient.request('GET', '/api/v1/reports/preview/own-attendance');
      assert.equal(empPreview.status, 200);
      assert(JSON.stringify(empPreview.json.data.rows).includes(ownCode));
      assert(!JSON.stringify(empPreview.json.data.rows).includes(outsideCode));

      async function requestAndGenerate(client: Client, kind: string, key: string, format = 'CSV'): Promise<string> {
        const res = await client.request('POST', '/api/v1/reports/exports',
          { kind, format }, { 'Idempotency-Key': key });
        assert.equal(res.status, 202, JSON.stringify(res.json));
        const id = res.json.data.id as string;
        assert.equal((await generateReportExport(id)).status, 'READY');
        // Idempotent replay does not regenerate or duplicate the file.
        assert.equal((await generateReportExport(id)).status, 'READY');
        const status = await client.request('GET', `/api/v1/reports/exports/${id}`);
        assert.equal(status.json.data.status, 'READY');
        assert.equal(status.json.data.format, format);
        assert(status.json.data.fileBytes > 0);
        return id;
      }

      const mgrId = await requestAndGenerate(managerClient, 'team-attendance', `mgr-export-${unique}`);
      const mgrCsv = (await getPrisma().reportExport.findUniqueOrThrow({ where: { id: mgrId } })).s3Key!;
      const mgrContent = reportFiles.get(mgrCsv)!.toString('utf8');
      assert(mgrContent.includes(ownCode), 'manager sees own-department employee');
      assert(!mgrContent.includes(outsideCode), 'manager must not see outside-department employee');
      assert(!mgrContent.includes('Net Pay'), 'manager export must not contain salary');

      const empId = await requestAndGenerate(empClient, 'own-attendance', `emp-export-${unique}`);
      const empKey = (await getPrisma().reportExport.findUniqueOrThrow({ where: { id: empId } })).s3Key!;
      const empContent = reportFiles.get(empKey)!.toString('utf8');
      assert(empContent.includes(ownCode));
      assert(!empContent.includes(outsideCode));

      const ownerId = await requestAndGenerate(owner, 'payroll', `owner-export-${unique}`);
      const ownerKey = (await getPrisma().reportExport.findUniqueOrThrow({ where: { id: ownerId } })).s3Key!;
      const payrollCsv = reportFiles.get(ownerKey)!.toString('utf8');
      assert(payrollCsv.includes('Net Pay'));
      assert(payrollCsv.includes(ownCode) && payrollCsv.includes(outsideCode));

      // Every supported format is generated from the same role-scoped data with correct file type.
      const formatChecks: Array<{ format: string; ext: string; check: (buf: Buffer) => void }> = [
        {
          format: 'XLSX', ext: 'xlsx',
          check: (buf) => {
            assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK');
            const text = buf.toString('latin1');
            assert(text.includes('xl/worksheets/sheet1.xml'));
            assert(text.includes(ownCode));
          },
        },
        {
          format: 'PDF', ext: 'pdf',
          check: (buf) => {
            const text = buf.toString('latin1');
            assert(text.startsWith('%PDF-1.4'));
            assert(text.trimEnd().endsWith('%%EOF'));
            assert(text.includes('Helvetica'));
          },
        },
        {
          format: 'JSON', ext: 'json',
          check: (buf) => {
            const parsed = JSON.parse(buf.toString('utf8'));
            assert.equal(parsed.report, 'attendance');
            assert(Array.isArray(parsed.columns));
            assert(Array.isArray(parsed.rows));
            assert.equal(typeof parsed.rows[0], 'object');
          },
        },
        {
          format: 'HTML', ext: 'html',
          check: (buf) => {
            const text = buf.toString('utf8');
            assert(text.startsWith('<!doctype html>'));
            assert(text.includes('<table>'));
            assert(text.includes('Worked Minutes'));
          },
        },
      ];
      for (const item of formatChecks) {
        const exportId = await requestAndGenerate(owner, 'attendance', `owner-${item.format}-${unique}`, item.format);
        const stored = await getPrisma().reportExport.findUniqueOrThrow({ where: { id: exportId } });
        assert(stored.s3Key && stored.s3Key.endsWith(`.${item.ext}`), `wrong key for ${item.format}: ${stored.s3Key}`);
        item.check(reportFiles.get(stored.s3Key)!);
      }

      // Own-only download with ≤300s signed URL and expiry enforcement.
      assert.equal((await managerClient.request('GET', `/api/v1/reports/exports/${empId}/download`)).status, 404);
      assert.equal((await empClient.request('GET', `/api/v1/reports/exports/${mgrId}`)).status, 404);
      const download = await empClient.request('GET', `/api/v1/reports/exports/${empId}/download`);
      assert.equal(download.status, 200, JSON.stringify(download.json));
      assert.equal(download.json.data.expiresInSeconds, 300);
      assert.match(download.json.data.downloadUrl, /X-Amz-Expires=300/);

      await getPrisma().reportExport.update({
        where: { id: empId },
        data: { expiresAt: new Date(Date.now() - REPORT_EXPORT_TTL_MS) },
      });
      const expired = await empClient.request('GET', `/api/v1/reports/exports/${empId}/download`);
      assert.equal(expired.status, 410);

      const audit = await owner.request('GET', '/api/v1/admin/audit-logs?limit=100');
      for (const action of ['report_previewed', 'report_export_requested', 'report_export_generated', 'report_downloaded']) {
        assert(audit.json.data.some((a: any) => a.action === action), `missing audit action ${action}`);
      }
      assert(!JSON.stringify(audit.json.data).includes('35575.4'), 'audit must not leak salary amounts');
    });

    await t.test('Phase 8: export rate limit is 10/hour per user', async () => {
      assert(empClient);
      const keys = await redis.keys('export:*');
      if (keys.length) await redis.del(...keys);
      try {
        for (let i = 0; i < 10; i++) {
          const res = await empClient.request('POST', '/api/v1/reports/exports',
            { kind: 'own-leave', format: 'CSV' }, { 'Idempotency-Key': `rl-${unique}-${i}` });
          assert.equal(res.status, 202, `request ${i + 1}: ${JSON.stringify(res.json)}`);
        }
        const limited = await empClient.request('POST', '/api/v1/reports/exports',
          { kind: 'own-leave', format: 'CSV' }, { 'Idempotency-Key': `rl-${unique}-11` });
        assert.equal(limited.status, 429);
      } finally {
        const keys = await redis.keys('export:*');
        if (keys.length) await redis.del(...keys);
      }
    });

    await t.test('Phase 8: idempotent notification delivery, preferences and email-down degradation', async () => {
      assert(empClient);
      const ownerUser = await prisma.user.findUniqueOrThrow({ where: { email: ownerEmail } });
      const eventId = `notice-${unique}-001`;
      const event = {
        eventId, userId: ownerUser.id, title: 'Export notice',
        body: 'Your CSV export is ready.', kind: 'REPORT_READY' as const,
      };
      await enqueueNotification(event);
      await enqueueNotification(event); // duplicate enqueue is idempotent
      const first = await deliverNotification(eventId, event);
      const second = await deliverNotification(eventId, event);
      assert.equal(first.inApp, 'DELIVERED');
      assert.equal(first.email, 'UNAVAILABLE'); // SMTP unconfigured → in-app still succeeds
      assert.equal(second.inApp, 'ALREADY_DELIVERED');
      assert.equal(second.email, 'ALREADY_ATTEMPTED');
      assert.equal(await prisma.notification.count({ where: { eventId } }), 1);
      assert.equal(await prisma.deliveryLog.count({ where: { eventId, channel: 'in_app' } }), 1);
      assert.equal(await prisma.deliveryLog.count({ where: { eventId, channel: 'email' } }), 1);

      const inbox = await owner.request('GET', '/api/v1/notifications');
      assert.equal(inbox.status, 200);
      const note = inbox.json.data.items.find((n: any) => n.title === 'Export notice');
      assert(note && !note.readAt);
      assert.equal((await empClient.request('POST', `/api/v1/notifications/${note.id}/read`)).status, 404);
      const read = await owner.request('POST', `/api/v1/notifications/${note.id}/read`);
      assert.equal(read.status, 200);
      assert(read.json.data.readAt);

      // Preferences honored: no in-app row and no email attempt when both disabled.
      const prefs = await owner.request('PUT', '/api/v1/notifications/preferences',
        { emailEnabled: false, inAppEnabled: false });
      assert.equal(prefs.status, 200);
      const offEventId = `notice-${unique}-002`;
      const offEvent = { ...event, eventId: offEventId, title: 'Preferences off test' };
      await deliverNotification(offEventId, offEvent);
      assert.equal(await prisma.notification.count({ where: { eventId: offEventId } }), 0);
      assert.equal((await prisma.deliveryLog.findUniqueOrThrow({ where: { eventId_channel: { eventId: offEventId, channel: 'in_app' } } })).status, 'SKIPPED');
      assert.equal((await prisma.deliveryLog.findUniqueOrThrow({ where: { eventId_channel: { eventId: offEventId, channel: 'email' } } })).status, 'SKIPPED');

      // Salary/PII is blocked from notification previews.
      await assert.rejects(() => enqueueNotification({
        ...event, eventId: `notice-${unique}-003`, title: 'Net pay ₹50000',
      }), /salary or personal financial data/);

      const audit = await owner.request('GET', '/api/v1/admin/audit-logs?limit=100');
      assert(audit.json.data.some((a: any) => a.action === 'notification_preferences_updated'));
    });
  } finally {
    setReportStorageAdapter(null);
    const exportKeys = await redis.keys('export:*');
    if (exportKeys.length) await redis.del(...exportKeys);
    // Remove only rows created by this test; attendance audit logs remain append-only.
    await prisma.attendanceRequest.deleteMany({ where: { employeeId: { in: createdEmployeeIds } } });
    await prisma.attendanceDay.deleteMany({ where: { employeeId: { in: createdEmployeeIds } } });
    await prisma.shift.deleteMany({ where: { id: { in: createdShiftIds } } });
    await prisma.holiday.deleteMany({ where: { id: { in: createdHolidayIds } } });
    await prisma.leaveRequest.deleteMany({ where: { employeeId: { in: createdEmployeeIds } } });
    await prisma.leaveBalance.deleteMany({ where: { employeeId: { in: createdEmployeeIds } } });
    await prisma.leaveType.deleteMany({ where: { id: { in: createdLeaveTypeIds } } });
    await prisma.task.deleteMany({ where: { OR: [{ createdBy: { in: createdUserIds } }, { templateId: { in: createdTemplateIds } }] } });
    await prisma.taskTemplate.deleteMany({ where: { id: { in: createdTemplateIds } } });
    await prisma.payrollRun.deleteMany({ where: { id: { in: createdRunIds } } }); // cascades PayrollItem, SetNull on advances
    await prisma.salaryAdvance.deleteMany({ where: { employeeId: { in: createdEmployeeIds } } });
    await prisma.salaryStructure.deleteMany({ where: { employeeId: { in: createdEmployeeIds } } });
    await prisma.statutoryRule.deleteMany({ where: { id: { in: createdRuleIds } } });
    await prisma.deliveryLog.deleteMany({ where: { eventId: { contains: unique } } });
    await prisma.notification.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.notificationPreference.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.reportExport.deleteMany({ where: { requestedBy: { in: createdUserIds } } });
    await prisma.employee.updateMany({
      where: { id: { in: createdEmployeeIds }, userId: { not: null } },
      data: { userId: null },
    });
    await prisma.employee.deleteMany({ where: { id: { in: createdEmployeeIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await prisma.designation.deleteMany({ where: { id: { in: createdDesignationIds } } });
    await prisma.department.deleteMany({ where: { id: { in: createdDeptIds } } });
    for (const prefix of ['login:*', 'mfa:*', 'bridge:*', 'reset:*', 'export:*']) {
      const keys = await redis.keys(prefix);
      if (keys.length) await redis.del(...keys);
    }
    await redis.quit();
    await prisma.$disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
