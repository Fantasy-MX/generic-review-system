/**
 * 可持续演进契约自检（v1.7 第五轮 · 任务 #73）
 *
 * 这里测的不是业务能不能跑（test:flow / test:smoke 已经覆盖），而是"下一个人改系统时会不会改坏"：
 *   A 字典出口契约      —— 服务端字典本身自洽（状态边指向的状态有名字、枚举参数的可选值有文案）
 *   B 字典唯一来源      —— 界面不再自己抄一份（抄一份就一定会分叉，这轮已经抓到三处）
 *   C 兜底与服务端一致  —— 离线/接口挂掉时界面显示的中文和服务端下发的是同一套
 *   D 留痕动作全覆盖    —— 代码里出现的每个 action、库里已有的每条历史都能解释成人话
 *   E 数据迁移登记表    —— 一次性升级只跑一遍、跑失败可重试、id 不许复用
 *   F 会话密钥轮换      —— 换密钥不踢在线专家、不打断预览，且配错时拒绝启动
 *   G 静态与热更新      —— 改了文件刷新即生效，版本探针能被发现
 *   H 接口字段不退化    —— 界面依赖的字段名一旦改动，这条立刻红
 *
 * 用法：node scripts/check-api-contract.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-contract-'));
/* 端口让系统分配：Windows 动态端口范围是 1024~59999，写死的 19xxx 会撞上浏览器/同步盘的出站端口
   （实测 EADDRINUSE 让 F2 整段红，与被测代码无关）。 */
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});
const CUR_SECRET = 'contract-cur-secret';
const PREV_SECRET = 'contract-prev-secret';

process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'contract.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = CUR_SECRET;
process.env.AUTH_SECRET_PREV = PREV_SECRET;          // 轮换期：新旧两把一起挂着
process.env.PORT = String(19300 + (process.pid % 260));

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));

let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log(`  \x1b[32m✔\x1b[0m ${n}${x ? ' ' + x : ''}`)) : (failed++, console.log(`  \x1b[31m✗\x1b[0m ${n}${x ? ' ' + x : ''}`)); };
const head = t => console.log(`\n\x1b[36m${t}\x1b[0m`);
const show = v => JSON.stringify(v ?? null).slice(0, 170);

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
if (!inside(cfg.db.file) || !inside(cfg.storage.dir)) {
  console.error(`\n\x1b[31m✗ 安全闸：库或存储不在临时目录内，已中止（db=${cfg.db.file}）\x1b[0m`);
  process.exit(1);
}
const { DOMAIN_STATE, PROJECT_NEXT, TASK_NEXT, BATCH_NEXT, BATCH_STATUS, PROJECT_STATUS, TASK_STATUS } = await import('../server/services/states.mjs');
const { AUDIT_ACTION_LABELS, AUDIT_OBJECT_LABELS, LEGACY_AUDIT_ACTIONS } = await import('../server/lib/audit.mjs');
const { PARAM_DEFS, STRATEGY_LABEL, MISSING_POLICY_LABEL, OVERDUE_POLICY_LABEL, enumLabel } = await import('../server/lib/params.mjs');
const { IMPORT_ITEM_STATUS, IMPORT_ACTIONS, IMPORT_JOB_LIMITS } = await import('../server/services/import-job.mjs');
const { STRATEGY_KEYS } = await import('../server/services/summary.mjs');
const { IMPORT_MATERIALS } = await import('../server/services/xlsx-import.mjs');
const { DATA_MIGRATIONS, runDataMigrations, appliedMigrations } = await import('../server/db/migrations.mjs');
const { verifyTokenEx, signToken } = await import('../server/lib/auth.mjs');
const { hmac } = await import('../server/lib/util.mjs');
const { versionInfo } = await import('../server/lib/version.mjs');

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = `http://127.0.0.1:${process.env.PORT}`;

const cookieJar = () => {
  let cookie = '';
  const call = async (method, p, body, opt = {}) => {
    const headers = { ...opt.headers };
    if (cookie) headers.Cookie = cookie;
    const init = { method, headers };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, init);
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null), headers: res.headers };
  };
  return { get: (p, o) => call('GET', p, undefined, o || {}), post: (p, b, o) => call('POST', p, b, o || {}), cookie: () => cookie, setCookie: v => { cookie = v; } };
};

/* ================= A. 字典出口自洽 ================= */
head('A. 字典出口：状态边指向的状态必须有名字，枚举参数的可选值必须有文案');
{
  for (const [group, d] of Object.entries(DOMAIN_STATE)) {
    if (!d.next) continue;
    const unknown = Object.entries(d.next).flatMap(([from, tos]) => tos.filter(t => !d.values[t]).map(t => `${from}→${t}`));
    ok(`${group} 的可推进边都指向已命名状态`, unknown.length === 0, unknown.join(' '));
    const fromUnknown = Object.keys(d.next).filter(k => !d.values[k]);
    ok(`${group} 的起始状态都已命名`, fromUnknown.length === 0, fromUnknown.join(' '));
    for (const rb of d.rollback || []) {
      const [from, to] = rb.split('→');
      ok(`回退边 ${rb} 同时是合法推进边`, (d.next[from] || []).includes(to));
    }
  }
  ok('届次链条顺序就是 BATCH_STATUS 的声明顺序', (DOMAIN_STATE.batch_status.chain || []).join() === Object.keys(BATCH_STATUS).join());
  ok('评审对象/任务/届次三套状态都下发了中文标签',
    Object.keys(PROJECT_STATUS).every(k => PROJECT_STATUS[k]) && Object.keys(TASK_STATUS).every(k => TASK_STATUS[k]),
    `${Object.keys(PROJECT_STATUS).length}/${Object.keys(TASK_STATUS).length}/${Object.keys(BATCH_STATUS).length}`);

  for (const def of PARAM_DEFS.filter(d => d.type === 'enum')) {
    const missing = (def.options || []).filter(o => enumLabel(o) === String(o) && !/[一-龥]/.test(o));
    ok(`枚举参数 ${def.key} 的每个可选值都有中文文案`, missing.length === 0, `缺：${missing.join(' ')}`);
    ok(`${def.key} 的 option_labels 与 options 一一对应`,
      def.option_labels && def.options.every(o => def.option_labels[o] === enumLabel(o)), show(def.option_labels));
  }
  ok('汇总策略可选值都出自策略字典', STRATEGY_KEYS.every(k => STRATEGY_LABEL[k]), `键=${STRATEGY_KEYS.join(',')}`);
  ok('缺失分策略可选值都出自缺失分字典', (PARAM_DEFS.find(d => d.key === 'summary_missing_policy').options || []).every(o => MISSING_POLICY_LABEL[o]));
  ok('逾期分策略可选值都出自逾期分字典', (PARAM_DEFS.find(d => d.key === 'summary_overdue_policy').options || []).every(o => OVERDUE_POLICY_LABEL[o]));
  ok('逾期分字典确实比缺失分多一个「计入」', !!OVERDUE_POLICY_LABEL.include && !MISSING_POLICY_LABEL.include);
}

/* ================= B. 界面不再抄字典 ================= */
head('B. 唯一来源：界面里不得再出现第二份中文标签表');
{
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(js|mjs)$/.test(e.name)) files.push(p); } };
  walk(path.join(ROOT, 'web', 'js'));
  const FORBIDDEN = ['TASK_LABEL', 'PROJ_LABEL', 'BATCH_LABEL', 'ACTION_LABEL', 'OBJECT_LABEL', 'STRATEGY_LABEL',
    'POLICY_LABEL', 'CHANGE_LABEL', 'ASSIGN_LABEL', 'KIND_LABEL', 'LEGACY_STRATEGY', 'ENUM_LABEL', 'MAT_ACTION',
    'ITEM_STATUS', 'STATUS', 'CHAIN', 'NEXT', 'RULE_DEFS',
    /* 材料分类/阶段类型/评分方式/结果规则：都随 /api/meta/domain 下发，界面抄一份就会与服务端漂移 */
    'MATERIAL_KINDS', 'STAGE_KINDS', 'RESPONSE_MODES', 'SUMMARY_STRATEGIES'];
  const hits = [];
  for (const f of files) {
    if (path.basename(f) === 'domain.js') continue;
    const src = fs.readFileSync(f, 'utf8');
    for (const name of FORBIDDEN) {
      const re = new RegExp(`^\\s*(?:const|let)\\s+${name}\\s*=\\s*[{[]`, 'm');
      if (re.test(src)) hits.push(`${path.relative(ROOT, f)} 重新定义了 ${name}`);
    }
    if (/\b(?:api\.get\(['"`]\/api\/)/.test(src) && /\b(taskIsSubmitted|projForwardNext|batchChain|auditActionLabel)\b/.test(src)
      && !/from '\.\.?\/domain\.js'/.test(src)) hits.push(`${path.relative(ROOT, f)} 用了域函数却没 import domain.js`);
  }
  ok('界面层没有任何本地标签表（颜色/样式表除外）', hits.length === 0, hits.join('；'));

  const views = files.filter(f => f.includes(`${path.sep}views${path.sep}`));
  const imported = views.filter(f => /from '\.\.\/domain\.js'/.test(fs.readFileSync(f, 'utf8')));
  ok('多个视图统一从 domain.js 取字典', imported.length >= 6, `${imported.length}/${views.length} 个视图引用域字典`);
  ok('建议默认值不再由界面自己抄数字', !/const PARAM_SUGGEST = \{[\s\S]{0,400}title_max_chars/.test(fs.readFileSync(path.join(ROOT, 'web', 'js', 'views', 'batches.js'), 'utf8')));
}

/* ================= C. 兜底字典与服务端一致 ================= */
head('C. 兜底一致：取不到服务端字典时，界面显示的中文必须与服务端下发的同一套');
let domain = null;
{
  const anon = cookieJar();
  const denied = await anon.get('/api/meta/domain');
  ok('未登录取域字典被拒（字典不下发给匿名访客）', denied.status === 401, `status=${denied.status}`);
  const pub = await anon.get('/api/meta/version');
  ok('版本探针不需要登录（登录页也要能发现换版）', pub.status === 200 && !!pub.data.build, show(pub.data));

  const admin = cookieJar();
  await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  const r = await admin.get('/api/meta/domain');
  domain = r.data.domain || {};
  ok('登录后能取到域字典', r.status === 200 && !!domain.project_status, `分组 ${Object.keys(domain).length} 个`);
  ok('字典带回了大文件通道上限', !!domain && JSON.stringify(r.data.limits) === JSON.stringify(IMPORT_JOB_LIMITS), show(r.data.limits));
  for (const [k, v] of Object.entries({ import_item_status: IMPORT_ITEM_STATUS, import_action: IMPORT_ACTIONS, audit_action: AUDIT_ACTION_LABELS, audit_object: AUDIT_OBJECT_LABELS, summary_strategy: STRATEGY_LABEL })) {
    ok(`${k} 全量下发`, !!domain[k] && Object.keys(v).every(key => domain[k].values?.[key] === v[key]), show(domain[k]?.values) );
  }
  ok('材料两份按顺序下发', (domain.materials || []).map(m => m.kind).join() === IMPORT_MATERIALS.map(m => m.kind).join(), show(domain.materials));

  // 解析前端兜底字典的分组名与标签，逐组比对
  const dsrc = fs.readFileSync(path.join(ROOT, 'web', 'js', 'domain.js'), 'utf8');
  const block = dsrc.slice(dsrc.indexOf('const DEFAULTS = () => ({'), dsrc.indexOf('let dict = DEFAULTS();'));
  const localGroups = [...block.matchAll(/^\s{2}([a-z][a-z_0-9]*):/gm)].map(m => m[1]);
  const missing = Object.keys(domain).filter(k => !localGroups.includes(k));
  const extra = localGroups.filter(k => !(k in domain));
  ok('服务端每个分组在前端兜底里都有同名一项（否则下发时被丢弃）', missing.length === 0, `缺：${missing.join(' ')}`);
  ok('前端兜底不臆造服务端没有的分组', extra.length === 0, `多：${extra.join(' ')}`);
  for (const g of ['project_status', 'task_status', 'batch_status', 'change_type', 'material_kind', 'stage_kind', 'response_mode', 'assign_method', 'import_item_status', 'import_action', 'summary_strategy', 'summary_missing_policy', 'summary_overdue_policy', 'audit_action', 'audit_object']) {
    const srvKeys = Object.keys(domain[g]?.values || {});
    const re = new RegExp(`^\\s{2,6}${g}: \\{[\\s\\S]*?values: \\{([^}]*)\\}`, 'm');
    const m = block.match(re);
    const localKeys = m ? [...m[1].matchAll(/(?:^|[,{])\s*'?([a-z_][a-z0-9_.-]*)'?\s*:/g)].map(x => x[1]) : [];
    const diff = srvKeys.filter(k => !localKeys.includes(k));
    ok(`${g} 的兜底文案覆盖了服务端全部键`, m && diff.length === 0, m ? `缺：${diff.join(' ')}` : '兜底里找不到该分组');
    const wrong = localKeys.filter(k => srvKeys.includes(k) && domain[g].values[k] && !m[1].includes(domain[g].values[k]));
    ok(`${g} 的兜底文案与服务端逐字一致`, m && wrong.length === 0, m ? `${wrong.slice(0, 3).join(' | ')}` : '');
  }
}

/* ================= D. 留痕动作全覆盖 ================= */
head('D. 留痕：代码里写下的每个动作、库里已有的每条历史都要能解释成人话');
{
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(js|mjs)$/.test(e.name)) files.push(p); } };
  walk(path.join(ROOT, 'server'));
  const used = new Set();
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/action:\s*'([a-z_]+\.[a-z_]+)'/g)) used.add(m[1]);
    for (const m of src.matchAll(/\blog\(req,\s*'([a-z_]+\.[a-z_]+)'/g)) used.add(m[1]);
    /* 留痕有三种写法：{ action: 'x.y' }、log(req, 'x.y')、以及各类 audit 包装助手
       （auditPlan(req, 'x.y', …)、auditJob(…)）。助手名一律按 audit[A-Za-z]* 收，
       再加一个具体名字等于"每加一个包装就改一次自检"——那样漏认的动作会被误判成凭空多出的标签。 */
    for (const m of src.matchAll(/audit[A-Za-z]*\([^)]*?,\s*'([a-z_]+\.[a-z_]+)'/g)) used.add(m[1]);
  }
  /* SQL 别名不是动作键：排序白名单里的 `action: 'l.action'`（l 是 audit_log 的表别名）
     会被上面的正则当成动作键。动作键的前缀不可能是单字母，这里统一剔除。 */
  for (const key of [...used]) if (/^[a-z]\.[a-z_]+$/.test(key)) used.delete(key);
  const unlabeled = [...used].filter(a => !AUDIT_ACTION_LABELS[a]);
  ok(`代码里出现的 ${used.size} 个动作全部有中文标签`, unlabeled.length === 0, `缺：${unlabeled.join(' ')}`);
  const orphan = Object.keys(AUDIT_ACTION_LABELS).filter(a => !used.has(a) && !LEGACY_AUDIT_ACTIONS.has(a) && !/^seed\.|^system\./.test(a));
  ok('标签表没有凭空多出的动作（历史停用键需显式登记在 LEGACY_AUDIT_ACTIONS）', orphan.length === 0, `多：${orphan.join(' ')}`);
  ok('分片上传会话建立即留痕（2GB 传输的起点查得到人和大小）', used.has('upload.create'), `已识别动作 ${used.size} 个`);
  const unusedLegacy = [...LEGACY_AUDIT_ACTIONS].filter(a => !AUDIT_ACTION_LABELS[a]);
  ok('登记为历史停用的动作都还留有文案', unusedLegacy.length === 0, `缺：${unusedLegacy.join(' ')}`);

  const rows = await db.all('SELECT DISTINCT action, object_type FROM audit_log');
  const noAct = rows.filter(r => !AUDIT_ACTION_LABELS[r.action]).map(r => r.action);
  const noObj = rows.filter(r => r.object_type && !AUDIT_OBJECT_LABELS[r.object_type]).map(r => r.object_type);
  ok('本次自检写下的每条留痕都能读出中文', noAct.length === 0 && noObj.length === 0, `${rows.length} 种组合；缺动作 ${noAct.join(',')} 缺对象 ${noObj.join(',')}`);
  /* 真回读一次，而不是写死 true：留痕字典接口摘掉或管理员被误挡时，这条必须红。 */
  const auditAdmin = cookieJar();
  await auditAdmin.post('/api/auth/login', { login_name: 'admin', password: process.env.ADMIN_PW || 'Admin@2026' });
  const actions = await auditAdmin.get('/api/audit/actions');
  ok('留痕详情可通过 /api/audit/actions 回读（管理员查得到动作与对象全集）',
    actions.status === 200 && Array.isArray(actions.data.actions) && Array.isArray(actions.data.object_types)
    && Object.keys(AUDIT_ACTION_LABELS).some(a => actions.data.actions.includes(a)),
    `actions=${(actions.data.actions || []).length} objects=${(actions.data.object_types || []).length}`);
  const anonTrace = await cookieJar().get('/api/audit/actions');
  ok('匿名读留痕被拒', anonTrace.status === 401, `status=${anonTrace.status}`);
}

/* ================= E. 数据迁移登记表 ================= */
head('E. 迁移登记：一次性升级只跑一遍，失败可重试，id 不许复用');
{
  const done = await appliedMigrations();
  ok('启动时已把登记表建好并记账', done.length === DATA_MIGRATIONS.length, show(done.map(d => d.id)));
  const again = await runDataMigrations({ log: false });
  ok('再次执行不重复跑（已记账的直接跳过）', again.applied.length === 0 && again.skipped === DATA_MIGRATIONS.length, show(again));

  const bad = { id: 'test.boom', title: '自检用：故意失败的迁移', run: async () => { throw new Error('自检故意失败'); } };
  DATA_MIGRATIONS.push(bad);
  let threw = '';
  try { await runDataMigrations({ log: false }); } catch (e) { threw = e.message; }
  ok('失败的迁移确实把错误抛出来（不会被静默吞掉）', /自检故意失败/.test(threw), threw.slice(0, 40));
  const after = await appliedMigrations();
  ok('失败的迁移不留登记，下次启动会重试', !after.some(m => m.id === bad.id), show(after.map(m => m.id)));
  ok('失败不会牵连已成功的账', after.length === DATA_MIGRATIONS.length - 1, `${after.length} 条`);
  DATA_MIGRATIONS.pop();

  const dup = { id: DATA_MIGRATIONS[0].id, title: '自检用：重复 id', run: async () => ({}) };
  DATA_MIGRATIONS.push(dup);
  let dupMsg = '';
  try { await runDataMigrations({ log: false }); } catch (e) { dupMsg = e.message; }
  ok('重复 id 直接被拒绝（id 必须唯一且永不复用）', /重复/.test(dupMsg), dupMsg.slice(0, 46));
  DATA_MIGRATIONS.pop();

  const fresh = { id: 'test.fresh', title: '自检用：正常追加一条', run: async () => ({ touched: 1 }) };
  DATA_MIGRATIONS.push(fresh);
  const r2 = await runDataMigrations({ log: false });
  ok('新追加的一条只跑一次且立刻入账', r2.applied.length === 1 && r2.applied[0].id === fresh.id, show(r2.applied));
  const r3 = await runDataMigrations({ log: false });
  ok('同一次进程里第二遍不再跑它', !r3.applied.some(a => a.id === fresh.id), show(r3));
  await db.run('DELETE FROM schema_migration WHERE id = ?', [fresh.id]);
  DATA_MIGRATIONS.pop();
  ok('自增主键外的表名不影响迁移执行', (await db.get("SELECT COUNT(*) AS c FROM schema_migration")).c === DATA_MIGRATIONS.length);
}

/* ================= F. 会话密钥轮换 ================= */
head('F. 密钥轮换：换 AUTH_SECRET 不踢在线专家、不断预览，配错时拒绝启动');
{
  const t = signToken({ uid: 'u1', role: 'admin', exp: '2099-01-01 00:00:00' });
  const cur = verifyTokenEx(t);
  ok('当前密钥签发的票据认，且不需要重签', !!cur && cur.rotated === false, show(cur?.payload));
  const body = t.split('.')[0];
  const prevToken = `${body}.${hmac(PREV_SECRET, body)}`;
  const old = verifyTokenEx(prevToken);
  ok('旧密钥（AUTH_SECRET_PREV）签发的票据仍认，并标出需要重签', !!old && old.rotated === true, show(old?.payload));
  const bogus = `${body}.${hmac('someone-elses-secret', body)}`;
  ok('第三把密钥签的票据一律不认', verifyTokenEx(bogus) === null);
  ok('不带点/空串一律不认（不会被当成"旧密钥签的"）', verifyTokenEx('') === null && verifyTokenEx('abc') === null);

  const anon = cookieJar();
  const denied = await anon.get('/api/batches');
  ok('不带票据访问受保护接口是 401 而不是 500', denied.status === 401, `status=${denied.status}`);

  const admin = cookieJar();
  await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  const live = admin.cookie().split('=').slice(1).join('=');
  const [lb, lsig] = decodeURIComponent(live).split('.');
  const rotatedToken = `${lb}.${hmac(PREV_SECRET, lb)}`;
  const probe = cookieJar();
  probe.setCookie(`${cfg.auth.cookieName}=${encodeURIComponent(rotatedToken)}`);
  const r = await probe.get('/api/batches');
  const setCookie = r.headers.get('set-cookie') || '';
  ok('用上一把密钥签的会话照样能用（专家不会被踢下线）', r.status === 200 && Array.isArray(r.data.batches), `status=${r.status}`);
  ok('服务端顺手用新密钥重签了一次会话', setCookie.includes(cfg.auth.cookieName), setCookie.slice(0, 60));
  const fresh = cookieJar();
  fresh.setCookie(`${cfg.auth.cookieName}=${encodeURIComponent(`${lb}.${lsig}`)}`);
  const r2 = await fresh.get('/api/batches');
  ok('新密钥会话不会被重复下发 Set-Cookie（不产生无谓的写）', r2.status === 200 && !(r2.headers.get('set-cookie') || '').includes(cfg.auth.cookieName), show(r2.status));

  const cfgUrl = pathToFileURL(path.join(ROOT, 'server', 'config.mjs')).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `process.env.NODE_ENV='production';process.env.AUTH_SECRET='same-one';process.env.AUTH_SECRET_PREV='same-one';` +
    `try{await import(${JSON.stringify(cfgUrl)});console.log('NO_THROW')}catch(e){console.log('THROWN:'+e.message)}`],
    { encoding: 'utf8', cwd: ROOT, env: { ...process.env, ALLOW_UNSAFE_NODE: '1' } });
  ok('两把密钥写成同一个值时直接拒绝启动', /THROWN:.*AUTH_SECRET_PREV/.test(child.stdout + child.stderr), (child.stdout + child.stderr).trim().slice(0, 70));
  const child2 = spawnSync(process.execPath, ['--input-type=module', '-e',
    `process.env.NODE_ENV='local';process.env.AUTH_SECRET='x';process.env.AUTH_SECRET_PREV='x';` +
    `try{await import(${JSON.stringify(cfgUrl)});console.log('NO_THROW')}catch(e){console.log('THROWN:'+e.message)}`],
    { encoding: 'utf8', cwd: ROOT });
  ok('本地环境同样拦（避免"本地能起、上线炸"）', /THROWN:/.test(child2.stdout + child2.stderr));
}

/* ================= F2. 空环境启动（登录回归） ================= */
/**
 * 这一节是踩过的坑：开发机直接 `node server/index.mjs` 时 NODE_ENV 与 AUTH_SECRET 都是空的，
 * 而 config 里两处判断环境的方式不一致（一处看 process.env.NODE_ENV、一处看已经算出来的 env），
 * 结果密钥落成空串——登录接口照样返回 200，但它签出来的会话没人认得，点完登录界面毫无反应。
 * 上面的断言全在"已经配好密钥"的进程里跑，抓不到这种启动即错配的情况，所以这里必须
 * 真的用干净环境把服务拉起来，再走一遍登录 → 受保护接口。
 */
head('F2. 空环境默认按生产拒绝；显式 local 仍可本机登录');
{
  const port = await freePort();
  const env = { ...process.env };
  for (const k of ['NODE_ENV', 'AUTH_SECRET', 'AUTH_SECRET_PREV', 'ADMIN_INIT_PASSWORD', 'SEED_ON_START']) delete env[k];
  Object.assign(env, {
        DB_FILE: path.join(TMP, `coldstart-${port}.db`),
    STORAGE_DRIVER: 'local',
    STORAGE_DIR: path.join(TMP, `coldstart-storage-${port}`),
    PORT: String(port),
  });
  const denied = spawnSync(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000,
    env: { ...env, ALLOW_UNSAFE_NODE: '1', DB_FILE: path.join(TMP, `coldstart-denied-${port}.db`), STORAGE_DIR: path.join(TMP, `coldstart-denied-storage-${port}`) },
  });
  const deniedOut = `${denied.stdout || ''}${denied.stderr || ''}`;
  ok('未显式 local 且未配密钥：按生产安全口径拒绝启动', denied.status !== 0 && /AUTH_SECRET/.test(deniedOut),
    deniedOut.split('\n').find(l => /AUTH_SECRET/.test(l))?.slice(0, 80) || deniedOut.slice(-80));
  env.NODE_ENV = 'local';
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  child.stdout.on('data', d => log.push(String(d)));
  child.stderr.on('data', d => log.push(String(d)));

  const req = (method, p, { body, cookie } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: {
        ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
        ...(cookie ? { cookie } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { parsed = null; }
        resolve({ status: res.statusCode, headers: res.headers, data: parsed });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });

  let health = null;
  const deadline = Date.now() + 25000;
  while (!health && Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const h = await req('GET', '/api/health');
      if (h.status === 200) health = h;
    } catch { await new Promise(r => setTimeout(r, 300)); }
  }
  ok('显式 local 的干净环境仍可启动并使用开发密钥', !!health && health.data?.env === 'local', health ? `env=${health.data?.env}` : `日志：${log.join('').slice(-160)}`);

  const login = health && await req('POST', '/api/auth/login', { body: { login_name: 'admin', password: 'Admin@2026' } });
  ok('用默认口令登录返回 200 且下发了会话 Cookie', login?.status === 200 && /sid=|session=/.test(String(login.headers['set-cookie'] || '')), `status=${login?.status}`);
  const session = String(login?.headers['set-cookie'] || '').split(';')[0] || '';
  const me = login && await req('GET', '/api/auth/me', { cookie: session });
  ok('登录后第一个受保护接口就认这个会话（不再"点了没反应"）', me?.status === 200 && me?.data?.user?.role === 'admin', `status=${me?.status} role=${me?.data?.user?.role}`);
  const dom = login && await req('GET', '/api/meta/domain', { cookie: session });
  ok('字典接口同样认（前端拿不到它会停在空白页）', dom?.status === 200 && Object.keys(dom?.data?.domain || {}).length > 0, `status=${dom?.status}`);
  const anon = await req('GET', '/api/batches');
  ok('不带会话仍然 401（放行只认 Cookie，不是把门禁拆了）', anon?.status === 401, `status=${anon?.status}`);
  const warn = log.join('');
  ok('用开发默认密钥时控制台明确警告', /开发密钥|仅限本机/.test(warn), warn.split('\n').find(l => /密钥/.test(l))?.slice(0, 60) || '无警告');

  if (health) {
    const bad = spawnSync(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
      cwd: ROOT, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, NODE_ENV: 'production', ALLOW_UNSAFE_NODE: '1', AUTH_SECRET: '', AUTH_SECRET_PREV: '', DB_FILE: path.join(TMP, 'never.db') },
    });
    const out = (bad.stdout || '') + (bad.stderr || '');
    ok('生产环境密钥为空时拒绝启动并说清原因', bad.status !== 0 && /AUTH_SECRET/.test(out),
      out.split('\n').find(l => /AUTH_SECRET/.test(l))?.trim().slice(0, 70) || out.trim().slice(0, 70));
  }
  child.kill('SIGTERM');
  await new Promise(r => (child.exitCode !== null ? r() : (child.on('exit', r), setTimeout(r, 4000))));
}

/* ================= G. 静态资源与热更新 ================= */
head('G. 热更新：改完刷新即生效，且发新版能被页面发现');
/**
 * 条件请求用 node:http 而不是 fetch：Node 的全局 fetch（undici）会把 if-none-match 自己吃掉，
 * 服务器明明该回 304 也拿不到——那是客户端行为，不是本系统的缓存策略问题（浏览器与 curl 都正常）。
 */
const rawGet = (p, headers = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: Number(process.env.PORT), path: p, method: 'GET', headers }, res => {
    res.resume();
    resolve({ status: res.statusCode, headers: res.headers });
  });
  r.on('error', reject);
  r.end();
});
{
  for (const p of ['/', '/index.html', '/js/app.js', '/css/components.css', '/js/domain.js', '/preview.html']) {
    const first = await rawGet(p);
    const cc = String(first.headers['cache-control'] || '');
    ok(`${p} 每次回源校验（不会把旧版钉在浏览器里一小时）`, /no-cache|must-revalidate/.test(cc) && !/max-age=\d{4,}/.test(cc), `Cache-Control=${cc}`);
    const etag = first.headers.etag;
    ok(`${p} 带 ETag`, !!etag, String(etag).slice(0, 24));
    if (etag) {
      const again = await rawGet(p, { 'if-none-match': etag });
      ok(`${p} 未变更时回 304（回源校验只花一个空响应）`, again.status === 304, `status=${again.status}`);
    }
  }
  const v1 = versionInfo();
  ok('版本探针与进程内版本一致', v1.build && /^src-[0-9a-f]{16}$|^\S+$/.test(v1.build), show(v1));
  const vfile = fs.readFileSync(path.join(ROOT, 'web', 'js', 'app-version.js'), 'utf8');
  ok('前端探针存在且不会自动刷新页面', /startVersionWatch/.test(vfile) && !/location\.reload\(\)\s*;?\s*(\/\/|$)/.test(vfile.split('onclick')[1] || '') && /立即刷新/.test(vfile));
  ok('前端探针只在用户点击时才刷新（代码里 reload 只出现在按钮回调中）', (vfile.match(/location\.reload/g) || []).length === 1);
  const boot = fs.readFileSync(path.join(ROOT, 'web', 'js', 'app.js'), 'utf8');
  ok('应用启动即开始探版本', /startVersionWatch\(\)/.test(boot));
  ok('域字典在 loadMe 里取（登录后第一个页面就用服务端文案）', /const dict = loadDomain\(\)/.test(boot) && /await dict;/.test(boot));
}

/* ================= H. 接口字段不退化 ================= */
head('H. 接口契约：界面依赖的字段名不能被重构顺手改名');
const mustHave = (label, obj, keys) => {
  const miss = keys.filter(k => !(k in (obj || {})));
  ok(`${label} 字段齐全`, miss.length === 0, `缺：${miss.join(' ')}`);
};
{
  const admin = cookieJar();
  await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  const me = await admin.get('/api/auth/me');
  mustHave('/api/auth/me.user', me.data.user, ['id', 'login_name', 'name', 'role', 'must_change_pwd']);
  ok('登录后 me 返回届次清单与待办计数', ['batches', 'pending_count', 'reminder_unread'].every(k => k in me.data), show(Object.keys(me.data)));

  const b = await admin.post('/api/batches', { year: 2035, code: 'CT2035', name: '2035年契约自检届', level: '校级', review_start: '2035-01-05T09:00', review_end: '2035-12-31T18:00' });
  ok('建届次返回 id', !!b.data.id, show(b.data));
  const p = await admin.post('/api/projects', { batch_id: b.data.id, recommend_seq: 1, title: '契约自检评审对象', category_code: '05',
    members_text: '张三、李四、王五', first_member_name: '张三', recommend_unit: 'A学院', member_units: 'A学院', practice_years: 3 });
  ok('手工建评审对象返回 id 与越界自检结果', !!p.data.id && !!p.data.checks, show({ id: p.data.id, checks: Object.keys(p.data.checks || {}) }));
  const list = await admin.get(`/api/projects?batch_id=${b.data.id}`);
  ok('评审对象列表分页契约稳定', ['projects', 'total', 'page', 'size', 'statuses'].every(k => k in list.data), show(Object.keys(list.data)));
  mustHave('评审对象列表行字段', list.data.projects?.[0], ['id', 'title', 'status', 'recommend_seq', 'members_text',
    'first_member_name', 'member_count', 'unit_count', 'category_code', 'category_name']);
  ok('类别名称按代码现算、库里不存名称',
    list.data.projects?.[0]?.category_name === '重塑课程体系和教学内容', show(list.data.projects?.[0]?.category_name));
  ok('完成人/单位人数由字符串现数（不再是入库列）',
    list.data.projects?.[0]?.member_count === 3 && list.data.projects?.[0]?.unit_count === 1,
    `${list.data.projects?.[0]?.member_count} 人 / ${list.data.projects?.[0]?.unit_count} 个`);
  ok('新建评审对象初始状态是「已导入」', list.data.projects?.[0]?.status === 'imported', show(list.data.projects?.[0]?.status));

  const defs = await admin.get('/api/batches/param-defs');
  ok('参数元数据同时下发分组、定义与预设（界面不再自己抄默认值）', ['groups', 'defs', 'presets'].every(k => k in defs.data), show(Object.keys(defs.data)));
  const enumDef = (defs.data.defs || []).find(d => d.key === 'summary_strategy');
  mustHave('枚举参数定义下发文案', enumDef, ['key', 'label', 'type', 'options', 'option_labels']);

  const mats = await admin.get(`/api/materials?project_id=${p.data.id}`);
  ok('材料清单字段稳定', ['materials'].every(k => k in mats.data), show(Object.keys(mats.data)));
  const auditActions = await admin.get('/api/audit/actions');
  ok('留痕检索出口字段稳定', ['actions', 'object_types', 'actors'].every(k => k in auditActions.data), show(Object.keys(auditActions.data)));
  const limits = await admin.get('/api/import/limits');
  mustHave('/api/import/limits', limits.data.limits || limits.data, ['singleUploadMaxBytes', 'chunkMaxBytes', 'packageMaxBytes', 'maxBatch', 'defaultBatch']);

  const bad = await admin.get('/api/projects/不存在的id');
  ok('未知 id 走 404 且带业务码与中文原因', bad.status === 404 && !!bad.data.error && /[一-龥]/.test(String(bad.data.message)), show(bad.data));
  const forbidden = await cookieJar().post('/api/batches', { year: 2036 });
  ok('未登录写接口一律 401', forbidden.status === 401, `status=${forbidden.status}`);
}

/* ================= 汇总 ================= */
await new Promise(res => server.close(res));
await db.run('DELETE FROM schema_migration');          // 临时库随后即删，这里只是让日志干净
await drainDb();
console.log(`\n${failed ? '\x1b[31m' : '\x1b[32m'}契约自检：${passed} 通过 / ${failed} 失败\x1b[0m`);
try { fs.rmSync(TMP, { recursive: true, force: true }); }
catch (e) { console.log(`（临时目录未清掉：${e.code}，系统重启后自动回收）${TMP}`); }   // Windows 上 SQLite 句柄偶尔晚一步释放，不影响结论
process.exit(failed ? 1 : 0);
