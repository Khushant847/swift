import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const layout = readFileSync(fileURLToPath(new URL('../src/components/Layout.tsx', import.meta.url)), 'utf8');

test('admin sidebar has exactly one lightweight Swift Workforce menu item, gated server-side', () => {
  assert.equal((layout.match(/label:\s*'Swift Workforce'/g) || []).length, 1);
  assert.equal((layout.match(/bridge:\s*true/g) || []).length, 1);
  assert.match(layout, /admin\?\.role === 'super_admin' && bridgeStatus\?\.enabled === true/);
  assert.match(layout, /\/admin\/workforce\/bridge\/status/);
  assert.match(layout, /api\.post<\{ redirectUrl: string \}>\('\/admin\/workforce\/bridge', \{\}\)/);
  // No token handling or localStorage in the SPA — HRMS owns the session.
  assert.doesNotMatch(layout, /localStorage/);
});
