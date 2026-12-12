/** 维护闸专项：恢复期间新 API 请求在解析 body 前被拒，健康检查仍可用，结束后自动放行。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-maintenance-'));
Object.assign(process.env, {
  NODE_ENV: 'local', DB_FILE: path.join(TMP, 'maintenance.db'),
  STORAGE_DRIVER: 'local', STORAGE_DIR: path.join(TMP, 'storage'), BACKUP_DIR: path.join(TMP, 'backups'),
  AUTH_SECRET: 'maintenance-test-secret', BACKUP_ENABLED: '0',
});
const { createApp } = await import('../server/app.mjs');
const { closeForSwap, migrate } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { runExclusive, maintenanceStatus } = await import('../server/lib/maintenance.mjs');
const config = (await import('../server/config.mjs')).default;
const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let release;
const held = new Promise(resolve => { release = resolve; });
let entered;
const started = new Promise(resolve => { entered = resolve; });
let exclusive;
try {
  exclusive = runExclusive('回归测试维护', async () => { entered(); await held; }, { timeoutMs: 5000 });
  await started;
  assert.equal(maintenanceStatus().active, true);
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 503);
  assert.equal((await health.json()).ready, false);
  const live = await fetch(`${base}/api/health/live`);
  assert.equal(live.status, 200);
  assert.equal((await live.json()).ok, true);
  const blocked = await fetch(`${base}/api/batches`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"不应写入"}' });
  assert.equal(blocked.status, 503);
  assert.equal((await blocked.json()).error, 'MAINTENANCE');
  release();
  await exclusive;
  assert.equal(maintenanceStatus().active, false);
  const after = await fetch(`${base}/api/health`);
  assert.equal(after.status, 200);
  assert.equal((await after.json()).maintenance.active, false);
  const lockFile = path.join(config.backup.dir, '.restore.lock');
  fs.writeFileSync(lockFile, '{}');
  const external = await fetch(`${base}/api/health`);
  assert.equal(external.status, 503);
  assert.equal((await external.json()).maintenance.external_lock, true);
  fs.rmSync(lockFile, { force: true });
  console.log('maintenance gate checks passed');
} finally {
  release?.();
  await exclusive?.catch(() => {});
  await new Promise(resolve => server.close(resolve));
  await closeForSwap().catch(() => {});
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
