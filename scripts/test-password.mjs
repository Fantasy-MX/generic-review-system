/** 口令链路验证：建号生成复杂度口令 → 管理员可反复查看 → 重置 → 专家自助改密后不可查看 */

import { ADMIN_PW } from './acceptance-cred.mjs';
import { fileURLToPath } from 'node:url';

/* 夹具库：默认是开发实例那份；想完全不动演示数据，就设 FIXTURE_DB=<VACUUM INTO 出的副本> 并配同名实例的 PORT。
   为什么必须支持副本：这一支建一个真账号、改它的口令、最后**直接开库连接删掉它**
   （专家账号是全局资产、不随届次级联删除）。默认那份就是本机演示库，
   于是"验证口令链路"这件事每次都要往演示库里写一行账号、改两次口令散列、再删一次；
   演示库里的专家名单是拿来演示的，被 pw_xxxxx 这种一次性账号污染过一次就说不清哪几个是真的了。
   副本 = `VACUUM INTO` 一份库 + 拷一份 storage/，实例进程导 DB_FILE、脚本进程导 FIXTURE_DB，两边同一个 PORT。 */
const DB_FILE = process.env.FIXTURE_DB || fileURLToPath(new URL('../data/review.db', import.meta.url));
/* 收尾删测试账号走的就是上面这一份；材料落哪、备份落哪由实例进程的 STORAGE_DIR / BACKUP_DIR 决定。 */
if (!process.env.FIXTURE_DB) {
  console.warn('⚠ 未设 FIXTURE_DB，本脚本正在写真实演示库 data/review.db（影子副本跑法见 docs/05-开发与质量.md）');
  console.warn('  建议先 `node scripts/preflight.mjs --provision` 建副本并起独立端口实例，再按它给的 FIXTURE_DB / PORT / ADMIN_PW 跑本脚本。');
}
const B = `http://127.0.0.1:${process.env.PORT || 8788}`;   /* 与其它打外部实例的验收脚本同口径，默认为开发实例 */
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? (pass++, console.log('  ✔ ' + n + (x ? ' ' + x : ''))) : (fail++, console.log('  ✗ ' + n + ' ' + x)); };

const cli = () => {
  let ck = '';
  const call = async (m, p, b) => {
    const r = await fetch(B + p, { method: m, headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) });
    const sc = r.headers.getSetCookie?.() ?? [];
    if (sc.length) ck = sc[0].split(';')[0];
    return { s: r.status, d: await r.json().catch(() => null) };
  };
  return { get: p => call('GET', p), post: (p, b) => call('POST', p, b) };
};

const admin = cli();
await admin.post('/api/auth/login', { login_name: 'admin', password: ADMIN_PW });
const stamp = Date.now().toString().slice(-6);
const login = `pw_${stamp}`;

const created = await admin.post('/api/experts', { login_name: login, name: '口令测试专家', org_name: '测试大学' });
ok('建号成功', created.s === 200, `HTTP ${created.s}`);
const pwd = created.d?.initial_password;
ok('返回初始口令', !!pwd, pwd || '');
ok('初始口令满足复杂度（≥10 且含大小写数字）', pwd && pwd.length >= 10 && /[a-z]/.test(pwd) && /[A-Z]/.test(pwd) && /\d/.test(pwd));
ok('建号即标记可查看', created.d?.viewable === true);

const id = created.d.id;
const c1 = await admin.get(`/api/experts/${id}/credential`);
ok('管理员可反复查看口令', c1.d?.credential?.password === pwd, c1.d?.credential?.password || 'null');

const c2 = await admin.get(`/api/experts/${id}/credential`);
ok('第二次查看仍一致（非一次性）', c2.d?.credential?.password === pwd);

/* 建号不接受手工指定初始口令：否则无法保证"每个账号随机且互不相同" */
const manual = await admin.post('/api/experts', { login_name: `${login}_m`, name: '手工口令专家', password: 'Manual#2026x' });
ok('建号传 password 被拒（初始口令只由系统随机生成）',
  manual.s === 400 && /随机生成/.test(String(manual.d?.message || '')), `${manual.s} ${manual.d?.message || ''}`);

/* 批量建号：每人的初始口令都不同，且都能在「查看密码」里取回 */
const batch = await admin.post('/api/experts/batch', { experts: [
  { login_name: `${login}b1`, name: '批量口令甲' }, { login_name: `${login}b2`, name: '批量口令乙' }] });
const batchCreated = batch.d?.created || [];
ok('批量建号返回每人的初始口令',
  batch.s === 200 && batchCreated.length === 2 && batchCreated.every(x => !!x.initial_password),
  batchCreated.map(x => `${x.login_name}:${x.initial_password ? '有' : '空'}`).join(' '));
ok('批量建号的口令互不相同',
  batchCreated.length === 2 && new Set(batchCreated.map(x => x.initial_password)).size === batchCreated.length);
const batchCred = await admin.get(`/api/experts/${batchCreated[0]?.id}/credential`);
ok('批量建号的口令可在凭据接口反复取回',
  !!batchCreated[0] && batchCred.d?.credential?.password === batchCreated[0].initial_password);

/* 跨账号唯一性：集合必须真的在读库（改成空集合时这一条会红），且允许"重置成自己那份" */
const dupReset = await admin.post(`/api/experts/${batchCreated[1]?.id}/reset-password`, { password: pwd });
ok('手工重置使用其他专家仍在用的初始口令被拒',
  dupReset.s === 400 && /已被其他专家使用/.test(String(dupReset.d?.message || '')),
  `${dupReset.s} ${dupReset.d?.message || ''}`);
const selfReset = await admin.post(`/api/experts/${batchCreated[0]?.id}/reset-password`, { password: batchCreated[0]?.initial_password });
ok('重置成自己当前那份口令允许（判据排除了本账号）', selfReset.s === 200, `${selfReset.s} ${selfReset.d?.message || ''}`);
const selfRow = (await admin.get(`/api/experts?kw=${encodeURIComponent(batchCreated[0]?.login_name || '')}`)).d?.experts?.[0];
ok('手工指定口令重置后名单仍标「未换初始口令」（仍可回看=从未自改）',
  selfRow?.pwd_state === 'never_changed', String(selfRow?.pwd_state || ''));

/* 批量条目里带 password 与单条通道同一句拒绝语，不能静默换成随机口令 */
const badBatch = await admin.post('/api/experts/batch', { experts: [
  { login_name: `${login}b3`, name: '批量手工口令', password: 'Batch#2026x' }] });
ok('批量建号条目带 password 被拒并说明原因',
  badBatch.s === 200 && (badBatch.d?.created || []).length === 0
  && /随机生成/.test(String(badBatch.d?.failed?.[0]?.error || '')), JSON.stringify(badBatch.d).slice(0, 200));

const weak = await admin.post(`/api/experts/${id}/reset-password`, { password: 'abc' });
ok('指定弱口令被拒', weak.s === 400, weak.d?.message?.slice(0, 40));

const reset = await admin.post(`/api/experts/${id}/reset-password`, {});
ok('重置生成新口令并回传', reset.s === 200 && reset.d?.initial_password && reset.d.initial_password !== pwd, reset.d?.initial_password || '');

const expert = cli();
const login2 = await expert.post('/api/auth/login', { login_name: login, password: reset.d.initial_password });
ok('可用重置后的口令登录', login2.s === 200, login2.d?.message || '');

const badOld = await expert.post('/api/auth/password', { old_password: 'wrong', new_password: 'NewPass#2026x' });
ok('原密码错误被拒', badOld.s === 400, badOld.d?.message || `HTTP ${badOld.s}`);

const weakNew = await expert.post('/api/auth/password', { old_password: reset.d.initial_password, new_password: 'onlylowercase1' });
ok('自助改密弱口令被拒', weakNew.s === 400, weakNew.d?.message?.slice(0, 46));

const same = await expert.post('/api/auth/password', { old_password: reset.d.initial_password, new_password: reset.d.initial_password });
ok('新旧相同被拒', same.s === 400, same.d?.message || '');

const changed = await expert.post('/api/auth/password', { old_password: reset.d.initial_password, new_password: 'Zz#2026kp9Q' });
ok('自助改密成功', changed.s === 200, changed.d?.message || '');

const c3 = await admin.get(`/api/experts/${id}/credential`);
ok('专家改密后管理员不可再查看', !c3.d?.credential?.password && c3.d?.credential?.password_visible === false,
  c3.d?.credential?.note?.slice(0, 30));

const reLogin = await cli().post('/api/auth/login', { login_name: login, password: 'Zz#2026kp9Q' });
ok('新口令可正常登录', reLogin.s === 200);

const audit = await admin.get(`/api/audit?action=expert.view_credential&size=5`);
ok('查看口令已留痕', (audit.d?.logs || []).length >= 2, `${audit.d?.logs?.length ?? 0} 条`);

await admin.post(`/api/experts/${id}/status`, { status: 'disabled', force: true });

/* 收尾必须把测试账号删掉：系统里专家账号是全局资产、不随届次清理，
   只停用不删除会让「专家」页每跑一次就多留几个 pw_xxxxx。 */
const cleanupIds = [id, ...batchCreated.map(x => x.id)].filter(Boolean);
let cleaned = 0;
try {
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(DB_FILE);
  raw.exec('PRAGMA foreign_keys = ON');
  for (const cid of cleanupIds) {
    for (const t of ['expert_profile', 'avoid_check_log', 'reminder']) {
      raw.prepare(`DELETE FROM ${t} WHERE ${t === 'expert_profile' ? 'account_id' : 'expert_id'} = ?`).run(cid);
    }
    const busy = raw.prepare('SELECT (SELECT COUNT(*) FROM assign_task WHERE expert_id = ?) + (SELECT COUNT(*) FROM review_submission WHERE expert_id = ?) AS c').get(cid, cid).c;
    if (!busy) { raw.prepare('DELETE FROM account WHERE id = ?').run(cid); cleaned += 1; }
  }
  raw.close();
} catch { /* 清理失败不影响断言结果 */ }

console.log(`\n通过 ${pass} / 失败 ${fail}（测试账号 ${cleanupIds.length} 个，已删除 ${cleaned} 个）`);
process.exitCode = fail ? 1 : 0;
