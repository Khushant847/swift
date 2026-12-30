import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n');

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === '.next' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsxFiles(full));
    else if (entry.endsWith('.tsx')) out.push(full);
  }
  return out;
}

test('PasswordInput provides accessible show/hide eye toggle and is used by every password field', () => {
  const component = read('web/components/PasswordInput.tsx');
  assert.match(component, /from 'lucide-react'/);
  assert.match(component, /Eye, EyeOff/);
  assert.match(component, /aria-label=\{visible \? 'Hide password' : 'Show password'\}/);
  assert.match(component, /aria-pressed=\{visible\}/);
  assert.match(component, /type=\{visible \? 'text' : 'password'\}/);

  const login = read('web/app/login/page.tsx');
  assert.match(login, /import \{ PasswordInput \} from '@\/components\/PasswordInput'/);
  assert.match(login, /<PasswordInput[\s\S]*?id="password"[\s\S]*?autoComplete="current-password"/);
  assert.equal(login.includes('type="password"'), false);

  const security = read('web/app/security/mfa/page.tsx');
  assert.match(security, /import \{ PasswordInput \} from '@\/components\/PasswordInput'/);
  assert.equal((security.match(/<PasswordInput/g) ?? []).length, 2);
  assert.equal(security.includes('type="password"'), false);
  assert.match(security, /At least 12 characters/);
  assert.match(security, /eye button/i);

  // No raw password input remains anywhere in the web app (PasswordInput owns the only type="password").
  for (const file of tsxFiles(join(root, 'web'))) {
    if (file.endsWith('PasswordInput.tsx')) continue;
    const src = readFileSync(file, 'utf8');
    assert.equal(src.includes('type="password"'), false, `raw password input found in ${file}`);
  }
});

test('Login and reset pages explain failure reasons, lockout, MFA and email-delivery limitation', () => {
  const login = read('web/app/login/page.tsx');
  assert.ok(login.includes('Why sign-in can fail and how to fix it'));
  assert.match(login, /Account temporarily locked/i);
  assert.match(login, /Account inactive/i);
  assert.match(login, /MFA required/i);
  assert.match(login, /Employee login not created/i);
  assert.match(login, /eye button/i);

  const forgot = read('web/app/forgot-password/page.tsx');
  assert.match(forgot, /If you do not receive the email/);
  assert.match(forgot, /SMTP/);
  assert.match(forgot, /Reset login password/);

  const auth = read('src/api/routes/auth.routes.ts');
  assert.match(auth, /minutesLeft/);
  assert.match(auth, /ACCOUNT_INACTIVE/);
  assert.match(auth, /eye button to verify your password/);
  assert.match(auth, /latest 6-digit code/);
  assert.match(auth, /email delivery is configured/);
});

test('Reports UI shows live preview, all formats, expected columns, helpful statuses and polls queued exports', () => {
  const reports = read('web/app/reports/page.tsx');
  assert.ok(reports.includes('REPORT_META'));
  assert.ok(reports.includes("label: 'My attendance'"));
  assert.ok(reports.includes("label: 'Payroll'"));
  assert.ok(reports.includes('Columns included (in order)'));
  assert.ok(reports.includes('How reports work'));
  assert.ok(reports.includes('2. Live preview'));
  assert.ok(reports.includes('function PreviewTable'));
  assert.ok(reports.includes('PreviewTable preview={preview}'));
  assert.ok(reports.includes('/reports/preview/'));
  assert.ok(reports.includes('Generate all 5 formats'));
  for (const format of ['XLSX', 'PDF', 'CSV', 'HTML', 'JSON']) {
    assert.ok(reports.includes(`id: '${format}'`), `missing format option ${format}`);
  }
  assert.ok(reports.includes('Download {formatLabel(row.format)}'));
  assert.match(reports, /row\.status === 'QUEUED' \|\| row\.status === 'PROCESSING'/);
  assert.match(reports, /setInterval\([\s\S]*?void load\(true\)/);
  assert.match(reports, /Generated files expire automatically 24 hours/);

  const route = read('src/api/routes/reports.routes.ts');
  assert.ok(route.includes("'/preview/:kind'"));
  assert.ok(route.includes('previewReport'));
  const service = read('src/shared/reports.ts');
  assert.ok(service.includes('export async function buildReportData'));
  assert.ok(service.includes('serializeReport(format, table'));
  assert.ok(service.includes('action: \'report_previewed\''));
});

test('Attendance dashboard exposes shift timings and UI auto-fills date/time with IST defaults', () => {
  const service = read('src/shared/attendance/service.ts');
  assert.match(service, /todayShift/);
  assert.match(service, /shiftRules/);
  assert.match(service, /serializeShiftRule/);
  assert.match(service, /effectiveFrom: shift\.effectiveFrom\.toISOString\(\)/);

  const page = read('web/app/attendance/page.tsx');
  assert.ok(page.includes('todayShift: ShiftRule | null'));
  assert.ok(page.includes('shiftRules: ShiftRule[]'));
  assert.ok(page.includes('function pickShiftRule'));
  assert.ok(page.includes('function istTodayKey'));
  assert.ok(page.includes('function selectAttendanceDate'));
  assert.ok(page.includes('setTimesEdited(true)'));
  assert.match(page, /setInterval\([\s\S]*?30000/);
  assert.match(page, /visibilitychange/);
  assert.ok(page.includes('Date and times are auto-filled'));
  assert.ok(page.includes('Current date and time (IST)'));
  assert.ok(page.includes('Use shift times'));
  assert.equal(page.includes("new Date().toISOString().slice(0, 7)"), false);
  assert.equal(page.includes("attendanceDate: w.attendanceDate"), false);
});
