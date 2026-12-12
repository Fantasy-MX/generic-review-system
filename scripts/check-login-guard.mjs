/** 登录入口资源保护专项：独立请求体上限、字段长度、可信 IP＋账号限速。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-login-guard-'));
Object.assign(process.env, {
  NODE_ENV: 'local', DB_FILE: path.join(TMP, 'guard.db'),
  STORAGE_DRIVER: 'local', STORAGE_DIR: path.join(TMP, 'storage'), BACKUP_DIR: path.join(TMP, 'backups'),
  AUTH_SECRET: 'login-guard-test-secret', BACKUP_ENABLED: '0', LOGIN_CAPTCHA: 'off',
});
const { createApp } = await import('../server/app.mjs');
const { closeForSwap, migrate } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const config = (await import('../server/config.mjs')).default;
const app = await createApp();
await migrate();
await bootstrap();
config.auth.loginRateLimit.enabled = true;
config.auth.loginRateLimit.maxAttempts = 2;
config.auth.loginRateLimit.maxConcurrent = 3;
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const url = `http://127.0.0.1:${server.address().port}/api/auth/login`;
const post = body => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
try {
  const longPassword = await post({ login_name: 'admin', password: 'x'.repeat(129) });
  assert.equal(longPassword.status, 400);
  const largeBody = await post(JSON.stringify({ login_name: 'admin', password: 'x'.repeat(20000) }));
  assert.equal(largeBody.status, 413);
  assert.equal((await post({ login_name: 'admin', password: 'wrong-one' })).status, 401);
  assert.equal((await post({ login_name: 'admin', password: 'wrong-two' })).status, 401);
  const limited = await post({ login_name: 'admin', password: 'wrong-three' });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error, 'LOGIN_RATE_LIMITED');
  assert.equal(limited.headers.get('retry-after') !== null, true);
  console.log('login guard checks passed');
} finally {
  await new Promise(resolve => server.close(resolve));
  await closeForSwap().catch(() => {});
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
