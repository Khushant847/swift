import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

test('Vercel Services + Daemons config matches independent HRMS container topology', () => {
  const cfg = JSON.parse(read('vercel.json'));
  assert.deepEqual(cfg.regions, ['bom1']);
  assert.equal(cfg.services.web.runtime, 'container');
  assert.equal(cfg.services.api.runtime, 'container');
  assert.equal(cfg.services.web.entrypoint, 'Dockerfile.web');
  assert.equal(cfg.services.api.entrypoint, 'Dockerfile.api');
  assert.equal(cfg.daemons.workers.entrypoint, 'Dockerfile.workers');
  assert.equal(cfg.daemons.workers.instances.bom1, 1);
  assert.equal(cfg.daemons.workers.resources.requests.memory, '2Gi');
  assert.deepEqual(
    cfg.rewrites.map((r: { destination: unknown }) =>
      typeof r.destination === 'object' ? (r.destination as { service: string }).service : '',
    ),
    ['api', 'api', 'web', 'web'],
  );
});

test('Docker entrypoints match compiled TypeScript output and standalone Next server', () => {
  const apiTs = JSON.parse(read('tsconfig.api.json'));
  const workersTs = JSON.parse(read('tsconfig.workers.json'));
  const apiEntry = join(apiTs.compilerOptions.outDir, 'src/api/server.js').replace(/\\/g, '/');
  const workersEntry = join(workersTs.compilerOptions.outDir, 'src/workers/index.js').replace(/\\/g, '/');
  assert.ok(read('Dockerfile.api').includes(apiEntry));
  assert.ok(read('Dockerfile.workers').includes(workersEntry));
  assert.ok(read('Dockerfile.web').includes('RUN mv web/server.js web/server.cjs'));
  assert.ok(read('Dockerfile.web').includes('CMD ["node", "web/server.cjs"]'));
});
