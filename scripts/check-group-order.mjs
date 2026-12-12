/**
 * 组顺序（`review_group.ordinal`）专项回归（2026-11-25 新增功能）。
 *
 * 这一支只测"管理员在「建组并归组」里拖动调整各组先后"这件事本身：
 *   A. 建组顺序落库为 1..N、新组追加到组末；
 *   B. `PUT /api/groups/order` 的生效与六类边界（重复条目 / 子集 / 非本组 / 空 / 缺届次 / 届次不存在）；
 *   C. 删组后重新收口，不留空洞；
 *   D. 旧库形态（列不存在、或列全空）升级后能补齐，且**启动不被建索引掀掉**
 *      （schema 文件先执行、补列在 ensureColumns 里随后才跑，索引写进 schema 就会当场炸启动）；
 *   E. 专家端待评列表与工作台位置跟着组顺序走（需求方 2026-11-25 定的口径：不只管理端展示）；
 *   F. 留痕动作与中文标签在服务端词表与前端兜底两处一致，并带上"改的是哪一届"。
 *
 * E 段的派发刻意走 `POST /api/assign/one` 而不是手工 INSERT `assign_task`：
 *   派发通道在同一次事务里按本届**启用中**的评分表建出本人 `review_sheet`，而工作台与汇总表页
 *   都是 join 评分表读行的；手工插出来的"有任务没评分表"只会拿到 404 与空表，测不到顺序本身。
 *
 * 自带临时库与临时存储（与 check-group-withdraw 同一套安全闸）：不碰演示库、不占既有实例。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-gorder-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'gorder.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'gorder-test-secret';
process.env.ADMIN_INIT_PASSWORD = 'GOrder#2026';
process.env.PORT = String(19600 + (process.pid % 220));

const { createApp } = await import('../server/app.mjs');
const { db, migrate, closeForSwap } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { runDataMigrations } = await import('../server/db/migrations.mjs');
const { newId, nowStr } = await import('../server/lib/util.mjs');
const config = (await import('../server/config.mjs')).default;

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(config.db.file) || !inside(config.storage.dir)) {
  console.error(`\n✗ 安全闸：本测试的库或存储不在临时目录内，已中止（db=${config.db.file}）`);
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = 'http://127.0.0.1:' + process.env.PORT;

let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log('  \x1b[32m✔\x1b[0m ' + n + (x ? ' — ' + x : ''))) : (failed++, console.log('  \x1b[31m✗\x1b[0m ' + n + (x ? ' — ' + x : ''))); };
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const show = v => JSON.stringify(v ?? null).slice(0, 220);

function client() {
  let cookie = '';
  const call = async (method, p, body) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    const init = { method, headers };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, init);
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  return {
    get: (p, q) => call('GET', p + (q ? '?' + new URLSearchParams(q).toString() : '')),
    post: (p, b) => call('POST', p, b),
    put: (p, b) => call('PUT', p, b),
    del: p => call('DELETE', p),
    login: (u, pw) => call('POST', '/api/auth/login', { login_name: u, password: pw }),
  };
}
const admin = client();
await admin.login('admin', process.env.ADMIN_INIT_PASSWORD);

const pad2 = n => String(n).padStart(2, '0');
const today = d => { const x = new Date(); x.setDate(x.getDate() + d); return `${x.getFullYear()}-${pad2(x.getMonth() + 1)}-${pad2(x.getDate())}`; };
const TAG = String(Date.now()).slice(-6);
const ordinalsOf = rows => (rows || []).map(x => Number(x.ordinal));
const namesOf = rows => (rows || []).map(x => x.name).join(' | ');

/* ---------------- 造数据：一个届次 + 三个组 + 两项评审对象 ---------------- */
head('准备：届次、三个评审组、两项评审对象');
const b = await admin.post('/api/batches', {
  year: '2026', code: 'GO' + TAG, name: '2026年教学成果奖（组顺序）', level: '校级',
  review_start: today(-10) + ' 09:00', review_end: today(30) + ' 18:00',
});
const batchId = b.data?.id;
ok('新建届次', b.status === 200 && !!batchId, show(b.data?.message || b.status));
await admin.put(`/api/batches/${batchId}/params`, { params: { group_min_projects: 1, group_max_projects: 10 } });

const mk = async name => (await admin.post('/api/groups', { batch_id: batchId, name })).data?.id;
const gidA = await mk('甲组');
const gidB = await mk('乙组');
const gidC = await mk('丙组');

/* 评审对象直接落库（本支测的是顺序，不是导入通道）：状态 imported，交给分组接口去归组。
   两项评审对象刻意放在**甲组与丙组**（乙组留空）：E 段要验"一位专家同时在两个组里有任务"，
   而任务必须走产品自己的派发通道才连评分表一起建出来（见 E 段注释）。 */
const putProject = async (seq, title, group) => {
  const id = newId();
  await db.run(`INSERT INTO project (id, batch_id, recommend_seq, title, category_code, members_text,
      first_member_name, recommend_unit, member_units, practice_years, is_reform_outcome, status, source, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, batchId, seq, title, '01', '张三、李四', 'who' + seq, '某某大学', '某某大学', 2, 0, 'imported', 'import', nowStr(), nowStr()]);
  const r = await admin.post(`/api/groups/${group}/projects`, { project_ids: [id] });
  return { id, r };
};
const pA = await putProject(1, '组顺序甲项评审对象', gidA);
const pB = await putProject(2, '组顺序丙项评审对象', gidC);
ok('两项评审对象归组成功', pA.r.status === 200 && pB.r.status === 200, show({ a: pA.r.status, b: pB.r.status }));

/* 派发的先决条件：本届的评分表模板要处于"启用"状态（与界面「评分表设置」里点的那下同一个动作）。
   新建届次带的模板是草稿态，没启用就派发，服务端会按产品口径回"本届次尚未启用评分表模板"。 */
const tpls = await admin.get(`/api/batches/${batchId}/templates`);
const firstTpl = (tpls.data?.templates || [])[0];
const act = firstTpl ? await admin.post(`/api/batches/${batchId}/templates/${firstTpl.id}/activate`, {}) : { status: 0 };
ok('启用本届评分表模板（E 段派发的前提）', act.status === 200 && !!firstTpl,
  show({ status: act.status, 模板数: (tpls.data?.templates || []).length, why: act.data?.message }));

/* ---------------- A. 建组顺序 ---------------- */
head('A. 建组顺序落库为 1..N，新组追加到组末');
{
  const g = await admin.get('/api/groups', { batch_id: batchId });
  ok('建组即拿到 1..N 连续号', JSON.stringify(ordinalsOf(g.data.groups)) === '[1,2,3]', show(ordinalsOf(g.data.groups)));
  ok('默认顺序＝建组先后', namesOf(g.data.groups) === '甲组 | 乙组 | 丙组', namesOf(g.data.groups));
  const gidD = (await admin.post('/api/groups', { batch_id: batchId, name: '丁组' })).data?.id;
  const g2 = await admin.get('/api/groups', { batch_id: batchId });
  ok('新建的组追加到组末（不是插到最前）', namesOf(g2.data.groups).endsWith(' | 丁组')
    && ordinalsOf(g2.data.groups).join() === '1,2,3,4', namesOf(g2.data.groups) + ' / ' + show(ordinalsOf(g2.data.groups)));
  await admin.del('/api/groups/' + gidD);
}

/* ---------------- B. 拖动接口 ---------------- */
head('B. PUT /api/groups/order 生效与边界');
{
  const put = await admin.put('/api/groups/order', { batch_id: batchId, group_ids: [gidC, gidA, gidB] });
  ok('按新顺序整组提交返回 200', put.status === 200, show(put.data?.message || put.status));
  const g = await admin.get('/api/groups', { batch_id: batchId });
  ok('读到的顺序＝提交的顺序', namesOf(g.data.groups) === '丙组 | 甲组 | 乙组', namesOf(g.data.groups));
  ok('重排后仍是 1..N 连续无空洞', ordinalsOf(g.data.groups).join() === '1,2,3', show(ordinalsOf(g.data.groups)));
  const ov = await admin.get('/api/assign/groups-overview', { batch_id: batchId });
  ok('groups-overview（看板与分组页的另一处读点）同序', namesOf(ov.data.groups) === '丙组 | 甲组 | 乙组', namesOf(ov.data.groups));
  const dup = await admin.put('/api/groups/order', { batch_id: batchId, group_ids: [gidA, gidA, gidB] });
  ok('重复条目去重后数量不足被拒（不静默少排一组）', dup.status === 400 && /全部 3 个/.test(String(dup.data?.message)), show(dup.data?.message));
  const sub = await admin.put('/api/groups/order', { batch_id: batchId, group_ids: [gidA] });
  ok('只提交子集被拒并说明差几个', sub.status === 400 && /当前 1 个/.test(String(sub.data?.message)), show(sub.data?.message));
  const foreign = await admin.put('/api/groups/order', { batch_id: batchId, group_ids: [gidA, gidB, 'no-such-group'] });
  ok('含非本届次的组被拒', foreign.status === 400 && /不属于本届次/.test(String(foreign.data?.message)), show(foreign.data?.message));
  const empty = await admin.put('/api/groups/order', { batch_id: batchId, group_ids: [] });
  ok('空数组被拒', empty.status === 400, show(empty.data?.message));
  const noBatch = await admin.put('/api/groups/order', { group_ids: [gidA] });
  ok('缺 batch_id 被拒', noBatch.status === 400 && /请指定届次/.test(String(noBatch.data?.message)), show(noBatch.data?.message));
  const ghost = await admin.put('/api/groups/order', { batch_id: 'no-such-batch', group_ids: [gidA] });
  ok('届次不存在时直说"届次不存在"（不说"请提交本届次全部 0 个"）',
    ghost.status === 400 && /届次不存在/.test(String(ghost.data?.message)), show(ghost.data?.message));
  const anon = client();
  const denied = await anon.put('/api/groups/order', { batch_id: batchId, group_ids: [gidA, gidB, gidC] });
  ok('非管理员不能改组顺序', denied.status === 401 || denied.status === 403, String(denied.status));
  await admin.put('/api/groups/order', { batch_id: batchId, group_ids: [gidA, gidB, gidC] });
}

/* ---------------- C. 删组收口 ---------------- */
head('C. 删一组后重新收口，不留空洞');
{
  /* 有评审对象的组本来就不许删（下发闸门那条路另有专项锁），这里造两个空组来验证收口：
     删掉中间那个，剩下的必须是连续的 1..N，不能留下 1,3,4 这种空洞号 */
  const gidD = (await admin.post('/api/groups', { batch_id: batchId, name: '丁组' })).data?.id;
  const gidE = (await admin.post('/api/groups', { batch_id: batchId, name: '戊组' })).data?.id;
  await admin.del('/api/groups/' + gidD);
  const g = await admin.get('/api/groups', { batch_id: batchId });
  ok('删掉中间那组后仍是 1..N（不留 1,3,4）', ordinalsOf(g.data.groups).join() === '1,2,3,4',
    namesOf(g.data.groups) + ' / ' + show(ordinalsOf(g.data.groups)));
  ok('被删的那组确实没了', !(g.data.groups || []).some(x => x.id === gidD), '');
  await admin.del('/api/groups/' + gidE);
}

/* ---------------- D. 旧库升级与静态锁 ---------------- */
head('D. 旧库升级：列全空会被回填，索引不许写进 schema 文件');
{
  /* 列全空（升级后还没回填）→ 重跑该条迁移要按建组先后补齐 1..N */
  await db.run('UPDATE review_group SET ordinal = NULL');
  await db.run("DELETE FROM schema_migration WHERE id = '2026-11.group-order-backfill'");
  const r = await runDataMigrations({ log: false });
  ok('回填迁移被重新登记并跑过', r.applied.some(x => x.id === '2026-11.group-order-backfill'), show(r.applied.map(x => x.id)));
  const g = await admin.get('/api/groups', { batch_id: batchId });
  const n = (g.data.groups || []).length;
  ok('回填后顺序连续（1..N 无空洞）', ordinalsOf(g.data.groups).join() === Array.from({ length: n }, (_, i) => i + 1).join(),
    show(ordinalsOf(g.data.groups)));
  /* 已经排过序的组不许被回填覆盖：先排一次，再把"这条迁移已跑过"的账抹掉重跑 */
  await admin.put('/api/groups/order', { batch_id: batchId, group_ids: g.data.groups.map(x => x.id).reverse() });
  const before = namesOf((await admin.get('/api/groups', { batch_id: batchId })).data.groups);
  await db.run("DELETE FROM schema_migration WHERE id = '2026-11.group-order-backfill'");
  await runDataMigrations({ log: false });
  ok('回填只补空值，不动管理员排好的顺序', namesOf((await admin.get('/api/groups', { batch_id: batchId })).data.groups) === before, before);
  /* 静态锁（这一条治的是 2026-11-25 交叉检查报告 C-17：旧库启动被建索引掀掉）
     补列在 ensureColumns() 里、跑在 schema 文件之后，所以**引用后补列的索引绝不能写进 schema 文件**，
     只能登记在 NEW_INDEXES 里由 ensureIndexes() 在补列之后建。
     这里不真去 DROP 列模拟旧库：那枚索引正好会让 DROP COLUMN 失败，模拟反而失真；
     静态判据 + 回填行为两条一起，才既锁得住也解释得清。 */
  const read = p => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replace(/--.*$/gm, '');
  const sqlSchema = read('../db/schema.sqlite.sql');
  const badIdx = s => (s.match(/CREATE\s+(?:UNIQUE\s+)?INDEX[^;]*;/gi) || [])
    .filter(x => /(review_group|project_group_link)\s*\([^)]*ordinal/i.test(x));
  ok('建表脚本里没有"引用后补列 ordinal 的 CREATE INDEX"（只能登记在 NEW_INDEXES 里）',
    badIdx(sqlSchema).length === 0, show(badIdx(sqlSchema).map(x => x.trim().slice(0, 70))));
  ok('组内序号与组顺序两枚索引都登记在 NEW_INDEXES（补列之后才建）',
    /idx_link_group_ordinal/.test(read('../server/db/index.mjs')) && /idx_group_batch_ordinal/.test(read('../server/db/index.mjs')), '');
  const idxSrc = fs.readFileSync(new URL('../server/db/index.mjs', import.meta.url), 'utf8');
  ok('migrate() 里 ensureIndexes() 排在 ensureColumns() 之后（顺序错了旧库就起不来）',
    idxSrc.indexOf('await ensureColumns();') < idxSrc.indexOf('await ensureIndexes();'), '');
}

/* ---------------- E. 专家端与工作台跟着组顺序走 ---------------- */
head('E. 专家待评列表与工作台位置按组顺序排');
{
  /* 一位专家在两个组里都有任务（补派/替换评委后的常态），组顺序必须决定他看到的先后 */
  const e = await admin.post('/api/experts', { login_name: 'go' + TAG, name: '组顺序测试专家', org_name: '外校示范大学' });
  const expertId = e.data?.id, pwd = e.data?.initial_password;
  ok('建专家账号并拿到初始口令', e.status === 200 && !!expertId && !!pwd, show({ status: e.status, has: !!pwd }));
  /* 派发走产品自己的通道（POST /api/assign/one），不手工 INSERT assign_task：
     那条通道在插任务的同时按本届启用中的评分表建好本人 review_sheet，
     而工作台（/api/review/task/:id）与汇总表页（/api/review/grid）都是 join 评分表读行的——
     手工插出来的"有任务没评分表"半截数据，测到的只会是 404 与空表，测不到顺序。 */
  const a1 = await admin.post('/api/assign/one', { batch_id: batchId, project_id: pA.id, expert_id: expertId });
  const a2 = await admin.post('/api/assign/one', { batch_id: batchId, project_id: pB.id, expert_id: expertId });
  ok('两项评审对象派到这位专家名下（甲组一项 + 丙组一项）', a1.status === 200 && a2.status === 200,
    show({ a1: a1.status, a2: a2.status, why: a1.data?.message || a2.data?.message }));
  const exp = client();
  const lg = await exp.login('go' + TAG, pwd);
  ok('专家用初始口令登录', lg.status === 200, String(lg.status));
  /* D 段末尾为了验"回填不覆盖已排好的顺序"把顺序反转过一次，这里先把基线钉回甲、乙、丙：
     下面两条对比才各自只说一件事——一条钉"按组顺序排"，一条钉"改了顺序就真的跟着翻"。 */
  const base = await admin.put('/api/groups/order', { batch_id: batchId, group_ids: [gidA, gidB, gidC] });
  ok('先把组顺序钉回基线（甲、乙、丙）', base.status === 200, show({ status: base.status, why: base.data?.message }));
  const t1 = await exp.get('/api/review/tasks', { batch_id: batchId });
  const seq1 = (t1.data?.tasks || []).map(x => x.group_name).join(' | ');
  ok('待评列表按组顺序排（甲组在前）', seq1 === '甲组 | 丙组', seq1);
  /* 组顺序是"本届次全部组"整组提交的（接口这条边界见 B 段），这里此刻有甲/乙/丙三组 */
  const flip = await admin.put('/api/groups/order', { batch_id: batchId, group_ids: [gidC, gidB, gidA] });
  ok('把丙组排到最前（整组三组一起提交）', flip.status === 200, show({ status: flip.status, why: flip.data?.message }));
  const t2 = await exp.get('/api/review/tasks', { batch_id: batchId });
  const seq2 = (t2.data?.tasks || []).map(x => x.group_name).join(' | ');
  ok('拖动交换组顺序后，专家看到的分组先后随之翻转', seq2 === '丙组 | 甲组', seq2);
  const firstTask = (t2.data?.tasks || [])[0];
  const sheet = await exp.get(`/api/review/task/${firstTask?.task_id}`);
  ok('工作台"第 N / 共 M"与列表同一口径（位置=1）',
    sheet.status === 200 && Number(sheet.data?.position?.index) === 1, show(sheet.data?.position || sheet.data?.message || sheet.status));
  const grid = await exp.get('/api/review/grid', { batch_id: batchId });
  ok('汇总表页沿用服务端返回序（首行同组）', (grid.data?.rows || [])[0]?.group_name === '丙组',
    show((grid.data?.rows || []).map(r => r.group_name)));
  await admin.put('/api/groups/order', { batch_id: batchId, group_ids: [gidA, gidB, gidC] });
}

/* ---------------- F. 留痕与词表 ---------------- */
head('F. 留痕动作与中文标签两处一致');
{
  const row = await db.get("SELECT action, object_label FROM audit_log WHERE action = 'group.reorder_groups' ORDER BY created_at DESC LIMIT 1");
  ok('组顺序调整写入留痕（group.reorder_groups）', !!row, show(row));
  /* 留痕要能一眼看出"改的是哪一届"：object_label 落的是届次名，日志摘要那句才写成 届次「2026年…」 */
  const btName = (await db.get('SELECT name FROM batch WHERE id = ?', [batchId]))?.name;
  ok('留痕带上届次名（日志摘要不用点开详情才知道是哪届）', String(row?.object_label || '') === String(btName),
    show({ label: row?.object_label, name: btName }));
  const list = await admin.get('/api/audit', { batch_id: batchId, limit: 50 });
  const hit = (list.data?.rows || list.data?.items || list.data?.logs || []).find(x => x.action === 'group.reorder_groups');
  ok('日志接口把这条动作说成中文', !!hit && /调整组顺序/.test(JSON.stringify(hit)), show(hit));
  const domain = fs.readFileSync(new URL('../web/js/domain.js', import.meta.url), 'utf8');
  ok('前端兜底词表也有同一句（列表先出中文再等接口）', /'group\.reorder_groups': '调整组顺序'/.test(domain), '');
  const view = fs.readFileSync(new URL('../web/js/views/panel.js', import.meta.url), 'utf8');
  ok('界面用拖动提交整组顺序（draggable + PUT /api/groups/order + ↑↓ 兜底）',
    /draggable: 'true'/.test(view) && /api\.put\('\/api\/groups\/order'/.test(view) && /上移一组/.test(view), '');
  ok('卡片上直接显示"第 N 组"（顺序可见才知道有没有排对）', /`第 \$\{i \+ 1\} 组`/.test(view), '');
}

console.log(`\n组顺序专项回归：${passed} 通过 / ${failed} 失败`);
try {
  await closeForSwap();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await fs.promises.rm(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
} catch (error) {
  console.error(`[FAIL] 测试临时目录清理失败：${error.message}`);
  process.exitCode = 1;
}
process.exit(process.exitCode || (failed ? 1 : 0));
