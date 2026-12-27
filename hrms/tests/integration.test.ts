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
  const createdDeviceIds: string[] = [];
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

      // Fail closed: attendance must be finalized for every working day.
      await assert.rejects(() => processPayrollRun(phase7RunId), /Attendance not finalized/);

      // Reset any earlier-phase attendance rows in this period to deterministic payroll inputs.
      await prisma.attendanceCorrection.deleteMany({
        where: { attendanceDay: { employeeId: { in: createdEmployeeIds }, workDate: { gte: start, lte: end } } },
      });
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

    await t.test('Phase 8: role-scoped CSV exports, worker generation, own-only expiring download and audit', async () => {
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

      async function requestAndGenerate(client: Client, kind: string, key: string): Promise<string> {
        const res = await client.request('POST', '/api/v1/reports/exports',
          { kind, format: 'CSV' }, { 'Idempotency-Key': key });
        assert.equal(res.status, 202, JSON.stringify(res.json));
        const id = res.json.data.id as string;
        assert.equal((await generateReportExport(id)).status, 'READY');
        // Idempotent replay does not regenerate or duplicate the file.
        assert.equal((await generateReportExport(id)).status, 'READY');
        const status = await client.request('GET', `/api/v1/reports/exports/${id}`);
        assert.equal(status.json.data.status, 'READY');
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
      for (const action of ['report_export_requested', 'report_export_generated', 'report_downloaded']) {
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
