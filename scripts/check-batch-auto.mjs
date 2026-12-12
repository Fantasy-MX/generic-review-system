/**
 * 届次自动推进专项回归。
 *
 * 只验证“阶段判定 + 人工暂停 + 截止汇总 + 待办”，不重复已有流程测试。
 * 自带临时库与临时存储，不碰演示库。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-batchauto-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'auto.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'batch-auto-test-secret';
process.env.ADMIN_INIT_PASSWORD = 'BatchAuto#2026';

const { createApp } = await import('../server/app.mjs');
const { db, migrate } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { seed } = await import('../server/db/seed.mjs');
const { autoAdvanceBatch, adminMaintenance } = await import('../server/services/batch-auto.mjs');
const { nowStr } = await import('../server/lib/util.mjs');
const config = (await import('../server/config.mjs')).default;

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(config.db.file) || !inside(config.storage.dir)) {
  console.error(`\n✗ 安全闸：库或存储不在临时目录内，已中止（db=${config.db.file}）`);
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
await seed({ force: true, adminPwd: 'BatchAuto#2026' });
/* M30：端口交给系统分配（0），只绑回环；不再用 19800+pid%180 猜号——
   猜出来的号可能被占用，或被别的进程占着时断言打在错误的进程上。 */
const server = app.listen(0, '127.0.0.1');
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = 'http://127.0.0.1:' + server.address().port;

let passed = 0, failed = 0;
const ok = (n, c, x = '') => {
  c ? (passed++, console.log('  \x1b[32m✔\x1b[0m ' + n + (x ? ' — ' + x : '')))
    : (failed++, console.log('  \x1b[31m✗\x1b[0m ' + n + (x ? ' — ' + x : '')));
};
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const show = v => JSON.stringify(v ?? null).slice(0, 220);
const setBatch = (id, sql, args) => db.run(`UPDATE batch SET ${sql} WHERE id = ?`, [...args, id]);

let cookie = '';
async function call(method, p, body) {
  const headers = cookie ? { Cookie: cookie } : {};
  const init = { method, headers };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(BASE + p, init);
  for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
  return { status: res.status, data: await res.json().catch(() => null) };
}
try {
const login = await call('POST', '/api/auth/login', { login_name: 'admin', password: 'BatchAuto#2026' });
ok('管理员登录', login.status === 200, `status=${login.status}`);
const batch = await db.get('SELECT * FROM batch ORDER BY created_at LIMIT 1');

head('1. 自动推进与人工暂停');
await setBatch(batch.id, "status='draft', auto_hold=0, review_start='2026-01-01 00:00', review_end='2099-12-31 18:00'", []);
let r = await autoAdvanceBatch(batch.id);
let b = await db.get('SELECT status, auto_hold FROM batch WHERE id = ?', [batch.id]);
ok('草稿有评审对象 → 条件齐备一路推进到评审中', b.status === 'reviewing' && r.transitions.length >= 1, show(r.transitions));
ok('自动推进写审计', !!(await db.get("SELECT id FROM audit_log WHERE action='batch.auto_status' AND batch_id=? LIMIT 1", [batch.id])));

await setBatch(batch.id, "status='importing', auto_hold=0", []);
let res = await call('POST', `/api/batches/${batch.id}/status`, { to: 'draft' });
b = await db.get('SELECT status, auto_hold FROM batch WHERE id = ?', [batch.id]);
ok('仍有生效任务时禁止裸状态接口回退到草稿', res.status === 409 && b.status === 'importing', `status=${b.status} http=${res.status}`);

const pauseBatch = await call('POST', '/api/batches', { year: 2099, code: 'AUTO-PAUSE', name: '人工暂停验收届', level: '校级', review_start: '2020-01-01 09:00', review_end: '2099-12-31 18:00' });
await setBatch(pauseBatch.data.id, "status='importing', auto_hold=0", []);
res = await call('POST', `/api/batches/${pauseBatch.data.id}/status`, { to: 'draft' });
b = await db.get('SELECT status, auto_hold FROM batch WHERE id = ?', [pauseBatch.data.id]);
ok('无生效任务时可人工回退到草稿并置暂停标记', res.status === 200 && b.status === 'draft' && Number(b.auto_hold) === 1, `status=${b.status} hold=${b.auto_hold}`);
r = await autoAdvanceBatch(pauseBatch.data.id);
b = await db.get('SELECT status FROM batch WHERE id = ?', [pauseBatch.data.id]);
ok('暂停后读取不会把草稿推回', r.changed === false && b.status === 'draft');

head('2. 截止时间驱动已汇总');
await setBatch(batch.id, "status='reviewing', auto_hold=0, review_end='2026-01-01 18:00'", []);
r = await autoAdvanceBatch(batch.id);
b = await db.get('SELECT status FROM batch WHERE id = ?', [batch.id]);
ok('评审截止已过但未锁定快照 → 保持评审中', b.status === 'reviewing' && !r.transitions.some(x => x.to === 'summarized'), show(r.transitions));
const tasks = await adminMaintenance();
ok('未锁定快照时提示生成快照', tasks.some(x => x.batch_id === batch.id && x.code === 'need_snapshot'), tasks.map(x => x.code).join(','));

head('3. 评审中禁止清空截止');
await setBatch(batch.id, "status='reviewing', auto_hold=0", []);
res = await call('PATCH', `/api/batches/${batch.id}`, { review_end: null });
ok('清空截止返回 409', res.status === 409, `status=${res.status} ${res.data?.message || ''}`);

head('4. 登录接口下发待办字段');
const me = await call('GET', '/api/auth/me');
ok('/me 返回 admin_tasks 与 auto_advanced', Array.isArray(me.data?.admin_tasks) && Array.isArray(me.data?.auto_advanced));

console.log(`\n届次自动推进专项：${passed} 通过 / ${failed} 失败`);
} finally {
  /* M30：关服与临时目录清理放进 finally——监听失败或断言抛错时也能收尾，
     不再把临时库/存储留在系统临时目录里。 */
  server.close();
  await new Promise(r => setTimeout(r, 150));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 文件锁留给系统回收 */ }
}
process.exit(failed ? 1 : 0);
