/** 2026-11-30 架构与代码交叉审查报告的定向回归：只使用临时库与临时存储。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-review-1130-'));
Object.assign(process.env, {
  NODE_ENV: 'local', DB_FILE: path.join(TMP, 'review.db'),
  STORAGE_DRIVER: 'local', STORAGE_DIR: path.join(TMP, 'storage'), BACKUP_DIR: path.join(TMP, 'backups'),
  AUTH_SECRET: 'review-1130-test-secret', ADMIN_INIT_PASSWORD: 'Review#2026', BACKUP_ENABLED: '0', PDF_LINEARIZE: '0',
});
const { createApp } = await import('../server/app.mjs');
const { db, migrate, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { seed } = await import('../server/db/seed.mjs');
const { seedGenericFixtures } = await import('../server/db/generic-fixtures.mjs');
const { createDepartmentAdmin } = await import('../server/services/admin-account.mjs');
const { assertMaterialRequirement } = await import('../server/services/material-requirement.mjs');
const { setSession, clearSession } = await import('../server/lib/auth.mjs');
const metrics = await import('../server/lib/metrics.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const config = (await import('../server/config.mjs')).default;

await createApp();
await migrate();
await bootstrap();
await seed({ force: true, adminPwd: 'Review#2026' });
const generic = await seedGenericFixtures({ force: false });
const app = await createApp();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const BASE = `http://127.0.0.1:${server.address().port}`;
let passed = 0, failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ✔ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}: ${e.stack || e}`); }
};
async function call(method, url, body, cookie = '', form = false) {
  const headers = cookie ? { Cookie: cookie } : {};
  const init = { method, headers };
  if (form) init.body = body;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(BASE + url, init);
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, data: ct.includes('json') ? await res.json().catch(() => null) : null,
    cookie: cookies.map(x => x.split(';')[0]).join('; ') || cookie };
}
async function login(name, password) {
  const r = await call('POST', '/api/auth/login', { login_name: name, password });
  assert.equal(r.status, 200, `登录失败 ${name}`);
  return r.cookie;
}
const adminCookie = await login('admin', 'Review#2026');

try {
  await check('M-01 部门管理员缺少届次参数时 fail-closed', async () => {
    const dept = await createDepartmentAdmin({ login_name: 'scope_dept', name: '范围管理员', department_name: '测试部门' });
    const cookie = await login('scope_dept', dept.initial_password);
    const r = await call('GET', '/api/summary/live', undefined, cookie);
    assert.equal(r.status, 403);
  });

  await check('M-03 材料空槽位计入最大份数且上传入口复检', async () => {
    const batchId = generic.batches.teaching_reform.batch_id;
    const created = await call('POST', '/api/projects', { batch_id: batchId, title: '材料配额验收项目', category: 'teaching_reform', owner: '甲', cycle: '2026' }, adminCookie);
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const projectId = created.data.id;
    const first = await call('POST', '/api/materials', { project_id: projectId, requirement_code: 'application', name: '空槽一' }, adminCookie);
    const second = await call('POST', '/api/materials', { project_id: projectId, requirement_code: 'application', name: '空槽二' }, adminCookie);
    assert.equal(first.status, 200);
    assert.equal(second.status, 400);
    assert.match(second.data.message, /最多允许 1 份/);
    const fd = new FormData();
    fd.append('file', new Blob([simplePdf({ title: '配额材料' })], { type: 'application/pdf' }), '材料.pdf');
    fd.append('change_type', 'initial');
    const uploaded = await call('POST', `/api/materials/${first.data.material.id}/versions`, fd, adminCookie, true);
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.data));
    const stillBlocked = await call('POST', '/api/materials', { project_id: projectId, requirement_code: 'application', name: '空槽三' }, adminCookie);
    assert.equal(stillBlocked.status, 400);
    const matId = `overflow-${Date.now()}`;
    await db.run("INSERT INTO material (id,project_id,kind,requirement_code,name,status,sort,created_at) VALUES (?,?,?,?,?, 'active',9,?)",
      [matId, projectId, 'application', 'application', '越权空槽', new Date().toISOString()]);
    const fd2 = new FormData();
    fd2.append('file', new Blob([simplePdf({ title: '越权材料' })], { type: 'application/pdf' }), '越权.pdf');
    fd2.append('change_type', 'initial');
    const uploadBlocked = await call('POST', `/api/materials/${matId}/versions`, fd2, adminCookie, true);
    assert.equal(uploadBlocked.status, 400);
    assert.match(uploadBlocked.data.message, /最多允许 1 份/);
  });

  await check('L-02 扩展名缺失与不支持格式给出明确原因', async () => {
    const batchId = generic.batches.teaching_reform.batch_id;
    const missing = await assertMaterialRequirement(batchId, 'application', '').catch(e => e);
    assert.equal(missing.status, 400);
    assert.match(missing.message, /缺少文件扩展名/);
    const wrong = await assertMaterialRequirement(batchId, 'application', 'exe').catch(e => e);
    assert.equal(wrong.status, 400);
    assert.match(wrong.message, /不支持 \.exe/);
  });

  await check('L-03 并发创建同名部门管理员返回 409 而非 500', async () => {
    const input = { login_name: 'race_admin', name: '并发管理员', department_name: '测试部门' };
    const results = await Promise.allSettled([createDepartmentAdmin(input), createDepartmentAdmin(input)]);
    const rejected = results.find(x => x.status === 'rejected');
    assert.ok(rejected);
    assert.equal(rejected.reason.status, 409);
    assert.match(rejected.reason.message, /已存在/);
  });

  await check('M-04/L-05 部门管理员不能删除届次，管辖列表不暴露登录账号', async () => {
    const creator = await createDepartmentAdmin({ login_name: 'creator_dept', name: '创建人', department_name: '测试部门' });
    const other = await createDepartmentAdmin({ login_name: 'other_dept', name: '其他管理员', department_name: '测试部门' });
    const creatorCookie = await login('creator_dept', creator.initial_password);
    const batch = await call('POST', '/api/batches', { year: 2037, code: 'SCOPE-1130', name: '权限验收届次', level: '校级' }, creatorCookie);
    assert.equal(batch.status, 200, JSON.stringify(batch.data));
    const assigned = await call('PUT', `/api/batches/${batch.data.id}/managers`, { account_ids: [other.id] }, adminCookie);
    assert.equal(assigned.status, 200);
    const managers = await call('GET', `/api/batches/${batch.data.id}/managers`, undefined, creatorCookie);
    assert.equal(managers.status, 200);
    assert.ok(managers.data.managers.length >= 1);
    assert.ok(managers.data.managers.every(x => !Object.hasOwn(x, 'login_name')));
    assert.ok(!managers.data.managers.some(x => x.id === other.id));
    const full = await call('GET', `/api/batches/${batch.data.id}/managers`, undefined, adminCookie);
    assert.ok(full.data.managers.some(x => x.id === other.id && x.login_name === 'other_dept'));
    const denied = await call('DELETE', `/api/batches/${batch.data.id}`, { ack: true, confirm_code: 'SCOPE-1130' }, creatorCookie);
    assert.equal(denied.status, 403);
    const removed = await call('DELETE', `/api/batches/${batch.data.id}`, { ack: true, confirm_code: 'SCOPE-1130' }, adminCookie);
    assert.equal(removed.status, 200, JSON.stringify(removed.data));
  });

  await check('L-07 会话签发与清除 Cookie 属性一致', async () => {
    const captured = [];
    const res = { setHeader: (k, v) => captured.push(v) };
    const oldEnv = config.env, oldHttps = config.publicUrlIsHttps;
    try {
      config.env = 'production'; config.publicUrlIsHttps = true;
      setSession(res, { id: 'cookie-user', role: 'expert', pwd_updated_at: '2026-01-01 00:00:00' });
      clearSession(res);
    } finally { config.env = oldEnv; config.publicUrlIsHttps = oldHttps; }
    assert.equal(captured.length, 2);
    for (const value of captured) {
      assert.match(value, /HttpOnly/); assert.match(value, /SameSite=Lax/); assert.match(value, /Secure/);
    }
    assert.match(captured[1], /Max-Age=0/);
  });

  await check('L-06 生产公开健康面不包含驱动、源码指纹与管理员计数', async () => {
    const oldEnv = config.env;
    try {
      config.env = 'production';
      const r = await fetch(BASE + '/api/health');
      const body = await r.json();
      for (const key of ['db', 'storage', 'server_src', 'admin_readiness', 'identity']) assert.equal(Object.hasOwn(body, key), false, key);
      assert.equal(typeof body.ready, 'boolean');
    } finally { config.env = oldEnv; }
  });

  await check('公开健康面隐藏后台异常原文并提供副本身份指纹', async () => {
    metrics.noteUnhandled('audit-probe', new Error('secret-path C:/private/review.db'));
    const body = await (await fetch(BASE + '/api/health')).json();
    assert.equal(Object.hasOwn(body.runtime, 'last_unhandled'), false);
    assert.equal(JSON.stringify(body).includes('secret-path'), false);
    assert.ok(body.identity?.instance_id);
    assert.match(body.identity?.db_fingerprint || '', /^[a-f0-9]{16}$/);
    assert.match(body.identity?.storage_fingerprint || '', /^[a-f0-9]{16}$/);
    assert.notEqual(body.identity.db_fingerprint, body.identity.storage_fingerprint, '库与存储路径不同，身份指纹不得退化成同一个空值哈希');
    const detail = await call('GET', '/api/health/detail', undefined, adminCookie);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.identity?.db_fingerprint, body.identity.db_fingerprint);
    assert.equal(detail.data.identity?.storage_fingerprint, body.identity.storage_fingerprint);
    assert.ok('last_unhandled' in (detail.data.runtime || {}));
  });

  await check('磁盘路径不可读时健康检查显式报告 unknown', async () => {
    const oldDir = config.backup.dir;
    try {
      config.backup.dir = path.join(TMP, 'missing-backup-dir');
      const body = await (await fetch(BASE + '/api/health')).json();
      assert.ok(body.disk?.unknown_count >= 1);
      assert.match(body.disk?.warning || '', /无法读取/);
    } finally { config.backup.dir = oldDir; }
  });

  await check('错误日志写入失败可观测且可排空', async () => {
    const oldFile = config.errorLog.file;
    const blocker = path.join(TMP, 'not-a-directory');
    fs.writeFileSync(blocker, 'x');
    try {
      config.errorLog.file = path.join(blocker, 'errors.log');
      const before = metrics.runtimeStats().error_log_dropped;
      metrics.recordError({ trace: 'logfail', method: 'GET', path: '/api/probe', status: 500, message: 'injected' });
      await metrics.flushErrorLog();
      assert.ok(metrics.runtimeStats().error_log_dropped > before);
    } finally { config.errorLog.file = oldFile; }
  });

  await check('L-04 工作流复数别名仅兼容并标记弃用', async () => {
    const res = await fetch(BASE + '/api/workflows/batches/missing/stages');
    assert.equal(res.headers.get('deprecation'), 'true');
    const webFiles = [];
    const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.js')) webFiles.push(p); } };
    walk(path.resolve(import.meta.dirname, '../web/js'));
    assert.ok(webFiles.every(f => !fs.readFileSync(f, 'utf8').includes('/api/workflows')));
  });

  await check('回归链拒绝库/存储身份不匹配的实例', async () => {
    const fake = path.join(TMP, 'wrong-fixture');
    fs.mkdirSync(fake, { recursive: true });
    fs.writeFileSync(path.join(fake, 'baseline.json'), JSON.stringify({ tables: [], counts: {} }));
    fs.writeFileSync(path.join(fake, 'instance.json'), JSON.stringify({
      pid: process.pid, port: server.address().port, node: process.execPath,
      db: config.db.file, storage: config.storage.dir, backup: config.backup.dir, logs: path.dirname(config.errorLog.file),
      identity: { instance_id: 'wrong-instance', db_fingerprint: '0000000000000000', storage_fingerprint: '0000000000000000' },
    }));
    /* 不能用 spawnSync：它会阻塞本进程事件循环，让同一进程里的 HTTP 夹具无法应答子进程。 */
    const child = spawn(process.execPath, ['scripts/run-suite.mjs', 'lint'], {
      cwd: path.resolve(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TAAR_FIXTURE_DIR: fake, PORT: String(server.address().port), ADMIN_PW: 'Review#2026' },
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const status = await new Promise(resolve => {
      const timer = setTimeout(() => child.kill(), 15000);
      child.once('close', code => { clearTimeout(timer); resolve(code); });
    });
    assert.notEqual(status, 0);
    assert.match(output, /身份不匹配/, `status=${status} output=${output}`);
  });

  await check('配置加载失败也写入 startup.log', async () => {
    const log = path.join(TMP, 'startup-errors.log');
    const r = spawnSync(process.execPath, ['server/start.mjs'], {
      cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 10000,
      env: { ...process.env, NODE_ENV: 'local', ALLOW_UNSAFE_NODE: '1', PORT: 'not-a-port', ERROR_LOG_FILE: log },
    });
    assert.notEqual(r.status, 0);
    assert.match(fs.readFileSync(path.join(path.dirname(log), 'startup.log'), 'utf8'), /PORT/);
  });

  await check('L-01 配置导入只在事务入口检查一次冻结', async () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, '../server/services/generic-import.mjs'), 'utf8');
    assert.equal((src.match(/isBatchFrozen\(/g) || []).length, 2);
    assert.ok(src.indexOf('await db.tx') < src.indexOf('if (await isBatchFrozen(batchId, { runner: tx }))'));
    const loopSrc = src.slice(src.indexOf('const runRows'), src.indexOf('if (dryRun)'));
    assert.ok(!/isBatchFrozen/.test(loopSrc));
  });
} finally {
  await new Promise(resolve => server.close(resolve));
  await drainDb().catch(() => {});
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows 偶发占用，留给系统回收 */ }
}
console.log(`2026-11-30 交叉审查定向回归：${passed} 通过 / ${failed} 失败`);
process.exitCode = failed ? 1 : 0;
