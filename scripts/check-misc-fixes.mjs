/**
 * 第 16 / 12 / 17 三项小修的定点回归（任务 #149 的一部分）。
 *
 * 验什么：
 *   A 第 16 项：管理端要分得清「未换初始口令」与「口令已过期」——判据只在服务端一处
 *     （`server/modules/expert.routes.mjs` 的 `pwdStateOf()`），界面只读 `pwd_state` 字段；
 *     两种状态各有一个**真跑出来**的用例（到期那一条是真的走登录时的有效期判定，不是手搓的标记）。
 *   B 第 12 项：`node server/db/cli.mjs admin-password <登录名> [新口令] [--generate|--stdin]`
 *     ——新口令能登录、旧口令失效、`must_change_pwd=1` 生效、失败计数与锁定清零、鉴权缓存按 TTL 内可见、
 *     留痕落库且不写明文口令；生产环境不给显式来源就拒绝；密钥轮换后 `unsealPassword` 返回 null 不抛错。
 *   C 第 17 项：一键导出（`/api/export/final`）的「评分明细与意见」新增「总体意见」列，
 *     内容与副本库里那份 current 提交逐字一致（含换行的那条也一致），不计入（已移出名单）的行
 *     照样带意见但「是否计入」仍写明不计入，且既有列位（「是否计入」在第 7 列）没有被挪走。
 *
 * 怎么验：**一律打影子副本**。`VACUUM INTO` 出一份库 + 拷一份 `storage/` 到 `.fixture/misc/`，
 * 由本脚本自己起一台实例（端口只在 **8831–8840** 里挑、只绑 127.0.0.1），
 * 实例进程拿 `DB_FILE`/`STORAGE_DIR`/`BACKUP_DIR`/`PORT`，脚本进程拿
 * `PORT`/`FIXTURE_DB`/`STORAGE_DIR`/`BACKUP_DIR`/`ADMIN_PW`——
 * **脚本进程不导 `DB_FILE`**（见 scripts/common.mjs 那条口径：核对读哪份库与实例写哪份库
 * 是两个变量名各管一头，混用会出现"脚本对着副本核对、实例还在写演示库"的最坏情况）。
 * 演示库 `data/review.db` 与 8788 那台开发实例全程不碰：开头只以**只读**方式 VACUUM 一次，
 * 结尾再核对六项业务行数与库文件的改动时间没有变过。跑完删掉整个副本目录。
 *
 * 为什么要自起实例：到期这条状态只有 `PASSWORD_MAX_AGE_DAYS>0` 时才出得来（本机默认 0），
 * 而"仍可继续评审"这句话只有 `ENFORCE_PWD_CHANGE=off`（默认）时才成立，
 * 两个开关都得本脚本说了算，不能指望别人起的那台恰好是这组配置。
 *
 * 用法：
 *   ADMIN_PW='现用管理员口令' node scripts/check-misc-fixes.mjs
 *   ADMIN_PW='…' FIXTURE_DB=.fixture/review.db PORT=8833 node scripts/check-misc-fixes.mjs
 *   （`PORT` 只是提示：给了且在 8831–8840 内且空着，就用它起实例）
 * 口令只从环境变量进来，绝不写进本仓库任何文件；副本目录里那份 `admin.pw` 之类一个都不建。
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as XLSX from 'xlsx';
import { ROOT, DEMO_DB, FIXTURE_DIR, resolveFixtureDb, isDemoDb } from './common.mjs';

const ADMIN_PW = String(process.env.ADMIN_PW || '');
/** 影子副本的来源：外部给了副本就用副本当源，否则只读地 VACUUM 演示库 */
const SOURCE_DB = resolveFixtureDb();
/** 本脚本自己的副本目录（挂在 `.fixture/` 下，`preflight --down` 一并收走） */
const FIX = path.join(FIXTURE_DIR, 'misc');
const FIX_DB = path.join(FIX, 'review.db');
const FIX_STORAGE = path.join(FIX, 'storage');
const FIX_BACKUP = path.join(FIX, 'backups');
const FIX_LOGS = path.join(FIX, 'logs');
/** 实例与脚本共用的会话/密封密钥：固定值便于断言"换密钥"这件事 */
const SECRET_A = 'misc-fixes-secret-A';
const SECRET_B = 'misc-fixes-secret-B';

let passed = 0, failed = 0, skipped = 0;
const ok = (name, cond, info = '') => {
  if (cond) { passed++; console.log(`  \x1b[32m✔\x1b[0m ${name}${info ? ` — ${info}` : ''}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${info ? ` — ${info}` : ''}`); }
  return !!cond;
};
const skip = (name, why) => { skipped++; console.log(`  \x1b[33m▲\x1b[0m ${name} — 跳过：${why}`); };
const head = t => console.log(`\n\x1b[36m${t}\x1b[0m`);
const show = v => JSON.stringify(v ?? null).slice(0, 200);

/* =====================================================================
 * 0. 影子副本 + 实例
 * =================================================================== */
/** 演示库的"没被动过"凭据：改动时间与字节数，跑完逐字比回来 */
const demoStat = (() => { try { const s = fs.statSync(DEMO_DB); return { mtime: s.mtimeMs, size: s.size }; } catch { return null; } })();

/**
 * 演示库六项业务行数——**跑前采一次、跑后比一次**。
 *
 * 早先这里写死了一组数字（评审对象 9 / 生效任务 27 / 提交 31 / 材料 18 / 版本 21 / 评分表 40），
 * 那是某一台机器上那份种子演示库的快照。演示库一旦换成别的批次（2026-11-25 就把线上数据
 * 同步回来做真实测试），这条断言立刻变红，而它红的原因与"本脚本有没有写演示库"毫无关系——
 * 断言的是"这台机器上恰好是那份种子数据"，不是它想守的那件事。
 * 现在守的是真正的不变量：**本脚本跑前跑后，演示库这六项一个数都没动**。
 */
const demoCounts = () => {
  try {
    const d = new DatabaseSync(DEMO_DB, { readOnly: true });
    try {
      const g = s => Number(d.prepare(s).get().c);
      return {
        project: g('SELECT COUNT(*) c FROM project'),
        active_task: g('SELECT COUNT(*) c FROM assign_task WHERE active_key IS NOT NULL'),
        submission: g('SELECT COUNT(*) c FROM review_submission'),
        material: g('SELECT COUNT(*) c FROM material'),
        version: g('SELECT COUNT(*) c FROM material_version'),
        sheet: g('SELECT COUNT(*) c FROM review_sheet'),
      };
    } finally { d.close(); }
  } catch (e) { return { error: e.message }; }
};
const DEMO_BEFORE = demoCounts();

function vacuumInto(src, dest) {
  fs.rmSync(dest, { force: true });
  const raw = new DatabaseSync(src, { readOnly: true });
  try { raw.prepare('VACUUM INTO ?').run(dest); } finally { raw.close(); }
}

/* 同步盘（BaiduSyncdisk 等）上的占位文件会让 fs.cpSync 原生崩溃（Node 22.22.2：退出码 0xC0000409、
   无异常、零文件）。逐文件 copyFileSync 在同一目录上稳定通过，语义与 cpSync({recursive:true}) 一致。 */
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, e.name), dp = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(sp, dp);
    else fs.copyFileSync(sp, dp);
  }
}

console.log('影子副本准备中…');
fs.mkdirSync(FIX, { recursive: true });
if (!fs.existsSync(SOURCE_DB)) { console.error(`副本来源库不存在：${SOURCE_DB}`); process.exit(1); }
vacuumInto(SOURCE_DB, FIX_DB);
console.log(`  · 库副本：${path.relative(ROOT, SOURCE_DB)} → ${path.relative(ROOT, FIX_DB)}（VACUUM INTO，源库只读）`);
fs.rmSync(FIX_STORAGE, { recursive: true, force: true });
copyDir(path.join(ROOT, 'storage'), FIX_STORAGE);
fs.mkdirSync(FIX_BACKUP, { recursive: true });
fs.mkdirSync(FIX_LOGS, { recursive: true });
console.log(`  · 材料副本：storage/ → ${path.relative(ROOT, FIX_STORAGE)}；备份仓/日志目录另建`);

/* 脚本进程绝不打开演示库：本脚本只把 server 侧当**纯函数**用（pwdStateOf / sealPassword / unsealPassword），
   一次 initDb() 都不调，但万一 `DB_FILE` 没导，config 的默认值正是演示库——所以把它显式指到
   副本目录里一个永远不会被打开的空文件，作为"谁哪天误调 initDb 也碰不到演示库"的保险。
   （这条不违反"脚本进程不导 DB_FILE"：那句管的是别把副本当成核对库来读，核对一律走 FIXTURE_DB。） */
if (!process.env.DB_FILE) process.env.DB_FILE = path.join(FIX, 'scratch-never-opened.db');
process.env.NODE_ENV = 'local';
process.env.STORAGE_DRIVER = 'local';
process.env.AUTH_SECRET = SECRET_A;
process.env.STORAGE_DIR = FIX_STORAGE;
process.env.BACKUP_DIR = FIX_BACKUP;

const cfg = (await import('../server/config.mjs')).default;
if (isDemoDb(cfg.db.file)) { console.error(`安全闸：脚本进程的库路径竟是演示库（${cfg.db.file}），已中止`); process.exit(1); }
console.log(`  · 脚本进程库路径（不会被打开）：${path.relative(ROOT, cfg.db.file)}；核对与写入一律走 FIXTURE_DB=${path.relative(ROOT, FIX_DB)}`);

/**
 * 副本库的句柄：读用只读，只有"模拟时间流逝/预置状态"这类必要的造数才用可写。
 * `fixRun` 把改动行数回出来，并在**一条都没改到**时直接炸：占位符个数与参数个数不一致时
 * node:sqlite 会把没给的参数按 NULL 绑上去，`WHERE 列 = NULL` 一条都不匹配——
 * 写进去的"预置状态"其实没写，后面的断言就会指着一句没发生的事找原因（本脚本第一版就这么骗过自己一次）。
 */
const fixOpen = (readOnly = true) => new DatabaseSync(FIX_DB, readOnly ? { readOnly: true } : {});
const fixGet = sql => { const d = fixOpen(); try { return d.prepare(sql).get(); } finally { d.close(); } };
const fixAll = sql => { const d = fixOpen(); try { return d.prepare(sql).all(); } finally { d.close(); } };
const fixRun = (sql, args = [], allowZero = false) => {
  const d = fixOpen(false);
  let r;
  try { r = d.prepare(sql).run(...args); } finally { d.close(); }
  const changes = Number(r?.changes ?? 0);
  if (!allowZero && changes === 0) throw new Error(`造数语句一条都没改到（占位符与参数对不上？WHERE 不匹配？）：${sql}`);
  return changes;
};

/**
 * 本脚本要验证真实提交与换人，不能继承演示数据里某个已经过去的截止日期。
 * 只在当前影子副本内延长届次/组/阶段窗口；生产与演示库的时间闸不受影响。
 * 取 2099 与 check-crossfix 的日期处理一致，避免每过一个学期就出现一串连锁假红。
 */
const extendFixtureReviewWindow = batchId => {
  if (!batchId) return;
  const end = '2099-12-31 23:59';
  fixRun('UPDATE batch SET review_end = ? WHERE id = ?', [end, batchId]);
  fixRun('UPDATE review_group SET review_end = ? WHERE batch_id = ?', [end, batchId], true);
  fixRun('UPDATE batch_stage SET review_end = ? WHERE batch_id = ?', [end, batchId], true);
};

async function portFree(p) {
  return await new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port: p });
    s.setTimeout(500);
    s.once('connect', () => { s.destroy(); resolve(false); });           // 连上了=有人在使用
    s.once('timeout', () => { s.destroy(); resolve(true); });
    s.once('error', () => { s.destroy(); resolve(true); });
  });
}
const PORT_RANGE = [8831, 8832, 8833, 8834, 8835, 8836, 8837, 8838, 8839, 8840];
const hinted = Number(process.env.PORT || 0);
const candidates = (hinted >= 8831 && hinted <= 8840 ? [hinted] : []).concat(PORT_RANGE);
let PORT = 0;
for (const p of candidates) { if (await portFree(p)) { PORT = p; break; } }
if (!PORT) { console.error('8831–8840 全被占用，拒绝在别的端口上悄悄起实例（那正是本任务禁止的事）'); process.exit(1); }

const instanceLog = path.join(FIX_LOGS, 'instance.log');
let child = null;
/**
 * 收台：中途任何一处抛错（断言写成 TypeError、实例起不来、CLI 卡住）都必须把副本实例停掉、
 * 把副本目录删干净——留一台占着 8831–8840 的孤儿实例和一地 `.fixture/misc`，
 * 下一次跑回归的人只会看见"端口被占"和"数据对不上"，查半天才知道是上次的残骸。
 */
const teardown = () => {
  try { if (child) child.kill(); } catch { /* 已经不在了 */ }
  try { fs.rmSync(FIX, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
};
process.on('exit', teardown);
process.on('uncaughtException', e => { console.error(`\n脚本异常终止：${e?.stack || e}`); teardown(); process.exit(1); });
const envFor = extra => ({
  ...process.env,
  PORT: String(PORT), BIND_HOST: '127.0.0.1', NODE_ENV: 'local',
  DB_FILE: FIX_DB, STORAGE_DIR: FIX_STORAGE, BACKUP_DIR: FIX_BACKUP, AUTH_SECRET: SECRET_A,
  /* 这一组配置是断言对象本身，不能靠默认值：
       PASSWORD_MAX_AGE_DAYS=90 —— 到期这条状态只有设了有效期才出得来（本机默认 0）
       ENFORCE_PWD_CHANGE=off   —— "仍可继续评审"这句话只在默认口径下成立
       LOGIN_CAPTCHA=off        —— 回归里每次登录不该被图形验证码挡住
       BACKUP_ENABLED=off + SEED_ON_START=false —— 副本不许被补数据，也不许多一个定时器 */
  PASSWORD_MAX_AGE_DAYS: '90', ENFORCE_PWD_CHANGE: 'off', LOGIN_CAPTCHA: 'off',
  BACKUP_ENABLED: 'off', SEED_ON_START: 'false',
  ERROR_LOG_FILE: path.join(FIX_LOGS, 'errors.log'),
  AUDIT_FALLBACK_FILE: path.join(FIX_LOGS, 'audit-fallback.jsonl'),
  ...extra,
});

child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')], {
  cwd: ROOT, env: envFor({}), detached: false,
  stdio: ['ignore', fs.openSync(instanceLog, 'w'), fs.openSync(instanceLog, 'w')],
});
const BASE = `http://127.0.0.1:${PORT}`;
let up = false;
for (let i = 0; i < 80 && !up; i++) {
  await new Promise(r => setTimeout(r, 250));
  try { const res = await fetch(`${BASE}/api/health`); up = res.status === 200 && (await res.json())?.ok === true; }
  catch { /* 还没起来 */ }
}
if (!up) {
  console.error(`副本实例 20 秒内没就绪（pid ${child.pid}，端口 ${PORT}）。实例日志：\n${fs.readFileSync(instanceLog, 'utf8').slice(-1500)}`);
  try { child.kill(); } catch { /* 已经不在了 */ }
  fs.rmSync(FIX, { recursive: true, force: true });
  process.exit(1);
}
console.log(`  · 实例：pid ${child.pid} 监听 127.0.0.1:${PORT}，DB_FILE/STORAGE_DIR/BACKUP_DIR 全部指副本`);

function client() {
  const jar = new Map();
  const send = async (p, opt = {}) => {
    const headers = { ...(opt.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + p, { ...opt, headers, body: opt.body !== undefined ? JSON.stringify(opt.body) : undefined });
    for (const s of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const kv = s.split(';')[0]; const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  /* 每个响应都带一份原文：出问题时"为什么不是我以为的那个错"要看原文，
     只把 JSON 解出来的 data 交给断言，红了也只知道 data 是 null。 */
  const json = async (r) => { const text = await r.text().catch(() => ''); let data = null; try { data = JSON.parse(text); } catch { /* 非 JSON 就按原文看 */ } return { status: r.status, data, text }; };
  return {
    get: async p => json(await send(p)),
    post: async (p, body) => json(await send(p, { method: 'POST', body })),
    put: async (p, body) => json(await send(p, { method: 'PUT', body })),
    del: async (p, body) => json(await send(p, { method: 'DELETE', body })),
    xlsx: async p => {
      const r = await send(p);
      if (r.status !== 200) return { status: r.status, names: null, sheets: null, text: await r.text().catch(() => '') };
      const buf = Buffer.from(await r.arrayBuffer());
      const wb = XLSX.read(buf, { type: 'buffer' });
      const sheets = {};
      for (const n of wb.SheetNames) sheets[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '' });
      return { status: 200, names: wb.SheetNames, sheets, bytes: buf.length };
    },
  };
}

/** 跑一次 CLI（子进程），返回退出码与合起来的输出 */
function runCli(args, opt = {}) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'server', 'db', 'cli.mjs'), ...args], {
    cwd: ROOT, encoding: 'utf8', input: opt.input,
    env: envFor({ ...(opt.env || {}) }),
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}
const cli = (args, opt) => runCli(['admin-password', ...args], opt);

/* =====================================================================
 * A. 第 16 项：两种口令状态分得开
 * =================================================================== */
head('A. 第 16 项：管理端分得清「未换初始口令」与「口令已过期」');
/* 凭据的两条来路，都保证"真实口令不进任何文件"：
     · 演示/夹具专家的口令按人随机，先经管理员「查看密码」接口取本人那份；
     · 取不到（本人已自改）就用产品自己的「重置专家口令」接口把**副本**里的口令重设一个随机值，
       只在内存里留着。管理员口令没给或对不上散列时，用本任务新加的 CLI 在副本上重设。
   演示库全程只读，因此这几种跑法都不会改动真实数据。 */
let ADMIN_CURRENT = ADMIN_PW;
let adminFromCli = false;
const A = client();
let adminLogin = await A.post('/api/auth/login', { login_name: 'admin', password: ADMIN_CURRENT });
if (adminLogin.status !== 200) {
  const gen = cli(['admin', '--generate']);
  const p = (gen.out.match(/只打印这一次[^\n]*\n\s{4}(\S+)/) || [])[1] || '';
  adminFromCli = gen.code === 0 && !!p;
  if (adminFromCli) {
    ADMIN_CURRENT = p;
    /* 必须用 A 自己重新登录：A 那份 cookie 是后面所有管理员请求（建号、列表、凭据、导出）的凭据，
       另起一个客户去登录，A 就还是个没身份的客户，后面的管理员接口一律 401。 */
    adminLogin = await A.post('/api/auth/login', { login_name: 'admin', password: ADMIN_CURRENT });
    console.log(`  · 管理员凭据改由本任务新加的 CLI 在副本上重设（未提供可用的 ADMIN_PW；演示库不受影响）`);
  }
}
ok('管理员登录副本实例成功（ADMIN_PW 给了就用给的，没给就用 CLI 在副本上重设）',
  adminLogin.status === 200 && adminLogin.data?.user?.role === 'admin',
  `${adminLogin.status}${adminFromCli ? '（口令来自 admin-password --generate）' : ''}`);
if (adminLogin.status !== 200) {
  console.error('\n管理员登录不成功（CLI 也没能在副本上把口令改出来），后面的断言全部没有意义。');
  try { child.kill(); } catch { /* 已经不在了 */ }
  fs.rmSync(FIX, { recursive: true, force: true });
  process.exit(1);
}

/** 专家侧登录：先经管理员「查看密码」取本人那份；取不到再按产品自己的「重置密码」在副本上换一个 */
const expertPwOf = new Map();          // login_name -> 当前可用口令
async function expertClient(expert) {
  const c = client();
  const tryPw = async p => (await c.post('/api/auth/login', { login_name: expert.login_name, password: p })).status === 200;
  const cred = await A.get(`/api/experts/${expert.id}/credential`);
  const known = cred.data?.credential?.password || '';
  if (known && await tryPw(known)) return c;
  const fresh = (expertPwOf.get(expert.login_name) || '') ;
  if (fresh && await tryPw(fresh)) return c;
  const rs = await A.post(`/api/experts/${expert.id}/reset-password`, {});
  const p = rs.data?.initial_password || '';
  if (!p) return null;
  expertPwOf.set(expert.login_name, p);
  return (await tryPw(p)) ? c : null;
}

/* A-1 判据本身：一个函数、七种行，逐条钉住 */
const { pwdStateOf, PWD_STATE } = await import('../server/modules/expert.routes.mjs');
const judgeCases = [
  ['仍留有可回看副本（哪怕标记为假，如手工指定口令重置）→ 未换初始口令', { must_change_pwd: 0, created_at: '2026-01-01 09:00:00', pwd_updated_at: '2026-01-01 09:00:00', pwd_sealed: 1 }, 'never_changed'],
  ['标记为假且没有副本（管理员账号）→ 不提示', { must_change_pwd: 0, created_at: '2026-01-01 09:00:00', pwd_updated_at: '2026-01-01 09:00:00', pwd_sealed: 0 }, 'ok'],
  ['标记真 + 建号同秒 + 留有可回看口令 → 未换初始口令', { must_change_pwd: 1, created_at: '2026-01-01 09:00:00', pwd_updated_at: '2026-01-01 09:00:00', pwd_sealed: 1 }, 'never_changed'],
  ['标记真 + pwd_updated_at 为空 → 未换初始口令', { must_change_pwd: 1, created_at: '2026-01-01 09:00:00', pwd_updated_at: null, pwd_sealed: 0 }, 'never_changed'],
  ['标记真 + 管理员刚重置（口令时间新、系统仍留有初始口令）→ 未换初始口令', { must_change_pwd: 1, created_at: '2026-01-01 09:00:00', pwd_updated_at: '2026-10-01 09:00:00', pwd_sealed: 1 }, 'never_changed'],
  ['标记真 + 本人换过（初始口令副本已清）且口令时间老 → 口令已过期', { must_change_pwd: 1, created_at: '2026-01-01 09:00:00', pwd_updated_at: '2026-06-01 09:00:00', pwd_sealed: 0 }, 'expired'],
  ['T 形态的时间串与空格形态等价（库里两种都躺着）', { must_change_pwd: 1, created_at: '2026-01-01T09:00:00', pwd_updated_at: '2026-01-01 09:00:00', pwd_sealed: 0 }, 'never_changed'],
  ['空行不炸（缺字段也该回 ok）', null, 'ok'],
];
for (const [n, row, want] of judgeCases) ok(`判据：${n}`, pwdStateOf(row) === want, `实得 ${pwdStateOf(row)}，期望 ${want}`);
ok('判据常量三份状态齐备', JSON.stringify(PWD_STATE) === JSON.stringify({ ok: 'ok', neverChanged: 'never_changed', expired: 'expired' }), show(PWD_STATE));

/* A-2 建号后从未换过：列表字段 = never_changed */
const stamp = `${Date.now()}`.slice(-6);
const mk1 = await A.post('/api/experts', { login_name: `m16never${stamp}`, name: '第16项甲', org_name: '影子副本测试单位一', discipline: '新工科' });
ok('建号（系统生成初始口令）成功', mk1.status === 200 && !!mk1.data?.id, `${mk1.status} ${show(mk1.data?.message || mk1.data?.error)}`);
const id1 = mk1.data?.id;
const listState = async login => {
  const d = await A.get(`/api/experts?kw=${encodeURIComponent(login)}&size=50`);
  const row = (d.data?.experts || []).find(x => x.login_name === login) || null;
  return { row, payload: d.data };
};
const s1 = await listState(`m16never${stamp}`);
ok('从未换过的账号 → pwd_state=never_changed', s1.row?.pwd_state === PWD_STATE.neverChanged, show({ state: s1.row?.pwd_state, must: s1.row?.must_change_pwd }));
ok('建号时 pwd_updated_at 等于 created_at（判据的第二条确实成立）',
  !!s1.row && String(s1.row.pwd_updated_at) === String(s1.row.created_at), show(s1.row?.pwd_updated_at));

/* A-3 建号不接受手工指定口令（初始口令必须由系统随机生成且互不相同） */
const pwdTry = `Misc16#${crypto.randomBytes(6).toString('hex')}`;
const mkManual = await A.post('/api/experts', { login_name: `m16manual${stamp}`, name: '第16项手工口令', org_name: '影子副本测试单位三', password: pwdTry });
ok('建号传 password 被拒（初始口令只由系统随机生成）',
  mkManual.status === 400 && /随机生成/.test(String(mkManual.data?.message || '')),
  `${mkManual.status} ${show(mkManual.data?.message || mkManual.data?.error)}`);

const mk2 = await A.post('/api/experts', { login_name: `m16aged${stamp}`, name: '第16项乙', org_name: '影子副本测试单位二' });
ok('建号（系统生成初始口令）成功', mk2.status === 200 && !!mk2.data?.id, `${mk2.status} ${show(mk2.data?.message || mk2.data?.error)}`);
const id2 = mk2.data?.id;
const pwd3 = mk2.data?.initial_password;
if (!id1 || !id2) {
  console.error('\n两个用例账号没能建出来，A 段后面的断言全部没有意义（管理员凭据或建号接口出了问题）。');
  teardown();
  process.exit(1);
}
const s2a = await listState(`m16aged${stamp}`);
ok('新建账号尚未换过口令 → pwd_state=never_changed', s2a.row?.pwd_state === PWD_STATE.neverChanged, show(s2a.row?.pwd_state));

/* A-4 本人自改 → 仍 ok，且系统不再持有可回看的初始口令 */
const E2 = client();
const l2a = await E2.post('/api/auth/login', { login_name: `m16aged${stamp}`, password: pwd3 });
ok('自改前登录成功（初始口令未换，仍是须改密状态）', l2a.status === 200 && l2a.data?.user?.must_change_pwd === true, `${l2a.status} must=${show(l2a.data?.user?.must_change_pwd)}`);
const pwd4 = `Misc16$${crypto.randomBytes(6).toString('hex')}`;
const chg = await E2.post('/api/auth/password', { old_password: pwd3, new_password: pwd4 });
ok('本人改密成功（改密后管理员不可回看）', chg.status === 200 && chg.data?.password_hidden_from_admin === true, String(chg.status));
const s2b = await listState(`m16aged${stamp}`);
ok('改过且未到期 → pwd_state=ok', s2b.row?.pwd_state === PWD_STATE.ok, show(s2b.row?.pwd_state));

/* A-5 "改过但到期"要真的由有效期判定出来：把口令时间拨老（模拟 90 天过去），再登录一次 */
fixRun("UPDATE account SET pwd_updated_at = '2020-01-01 00:00:00' WHERE id = ?", [id2]);
const auditBefore = fixGet("SELECT COUNT(*) c FROM audit_log WHERE action='auth.password_expired'").c;
const l2b = await E2.post('/api/auth/login', { login_name: `m16aged${stamp}`, password: pwd4 });
ok('口令时间拨老后仍能登录（到期不拒绝登录，拒绝会被读成"我密码错了"）', l2b.status === 200, String(l2b.status));
ok('下一次登录把 must_change_pwd 置真（有效期判据真的跑到了，不是手搓标记）',
  l2b.data?.user?.must_change_pwd === true, show(l2b.data?.user?.must_change_pwd));
const s2c = await listState(`m16aged${stamp}`);
ok('换过但已到期 → pwd_state=expired', s2c.row?.pwd_state === PWD_STATE.expired, show({ state: s2c.row?.pwd_state, must: s2c.row?.must_change_pwd }));
ok('两种状态在同一个 must_change_pwd=1 下确实分开（never_changed ≠ expired）',
  s1.row?.pwd_state === PWD_STATE.neverChanged && s2c.row?.pwd_state === PWD_STATE.expired
  && s1.row?.must_change_pwd === 1 && s2c.row?.must_change_pwd === 1,
  `甲=${show(s1.row?.pwd_state)} 乙=${show(s2c.row?.pwd_state)}（must 都是 1）`);
const auditAfter = fixGet("SELECT COUNT(*) c FROM audit_log WHERE action='auth.password_expired'").c;
ok('到期这件事留了痕（auth.password_expired 多一条）', auditAfter > Number(auditBefore), `${auditBefore} → ${auditAfter}`);

/* A-6 列表只下发判定结果与口径，不下发密文 */
ok('列表不下发 pwd_enc 密文本身（只下发判定结果）',
  (s1.payload?.experts || []).every(x => !('pwd_enc' in x)) && !('pwd_sealed' in s1.row),
  Object.keys(s1.row || {}).join(',').slice(0, 120));
ok('列表随下发口令口径（有效期天数与强制改密闸）',
  s1.payload?.pwd_policy?.max_age_days === 90 && s1.payload?.pwd_policy?.enforce_change === false, show(s1.payload?.pwd_policy));

/* A-7 "仍可继续评审"不是文案愿望，是这台实例的实际行为：没换初始口令的专家照样取到任务接口 */
const E1 = client();
const l1 = await E1.post('/api/auth/login', { login_name: `m16never${stamp}`, password: mk1.data?.initial_password });
const tasksR = await E1.get('/api/review/tasks');
ok('未换初始口令的专家仍能取任务（ENFORCE_PWD_CHANGE=off 的默认口径：只提醒不拦）',
  l1.status === 200 && l1.data?.user?.must_change_pwd === true && l1.data?.enforce_pwd_change === false && tasksR.status === 200,
  `登录 ${l1.status} / 任务 ${tasksR.status}`);
const credR = await A.get(`/api/experts/${id1}/credential`);
ok('凭据接口令牌同一套判据：credential.pwd_state=never_changed',
  credR.status === 200 && credR.data?.credential?.pwd_state === PWD_STATE.neverChanged && credR.data?.pwd_policy?.enforce_change === false,
  show(credR.data?.credential?.pwd_state));
const credR2 = await A.get(`/api/experts/${id2}/credential`);
ok('到期账号的凭据口也是同一套判据：pwd_state=expired', credR2.data?.credential?.pwd_state === PWD_STATE.expired,
  show(credR2.data?.credential?.pwd_state));

/* A-8 界面只读字段、不许自己算（静态体检） */
{
  const view = fs.readFileSync(path.join(ROOT, 'web/js/views/experts.js'), 'utf8');
  ok('界面读的是服务端下发的 pwd_state，不再自己数 must_change_pwd',
    /pwdTag\(e\.pwd_state, pwdPolicy(?:, true)?\)/.test(view) && !/must_change_pwd \? tag\(/.test(view), '');
  ok('界面两种说法都在，且名单上不再出现旧那句「需首次改密」',
    /未换初始口令/.test(view) && /口令已过期/.test(view) && !/tag\('需首次改密'/.test(view), '');
  ok('界面写明"仍可继续评审"（不写得像被禁止），拦与不拦取自服务端下发',
    /仍可继续评审|不拦登录也不拦打分/.test(view) && /policy\?\.enforce_change|pwd_policy/.test(view), '');
  ok('服务端的判据仍只有一处（界面没有再出现 passwordExpired 之类的算法）',
    !/passwordExpired/.test(view) && /pwd_updated_at/.test(fs.readFileSync(path.join(ROOT, 'server/modules/expert.routes.mjs'), 'utf8')), '');
}

/* =====================================================================
 * A2. 专家删除：只要没真实提交过评分就能删；已提交过（含历史/已撤回）只能停用
 * =================================================================== */
head('A2. 专家删除：没提交过评分可删（含只派过任务的），已提交过评分的只能停用');
{
  /* ① 从未派发的账号 */
  const login = `m17del${stamp}`;
  const mk = await A.post('/api/experts', { login_name: login, name: '第17项待删专家', org_name: '影子副本测试单位' });
  ok('新建一个从未参与评审的专家账号', mk.status === 200 && !!mk.data?.id, `status=${mk.status}`);
  const listed = await A.get(`/api/experts?kw=${encodeURIComponent(login)}&size=50`);
  const row = (listed.data?.experts || [])[0];
  ok('列表把"没提交过评分"的账号标为可删除', !!row && row.deletable === true && !row.delete_block, show(row && { deletable: row.deletable, block: row.delete_block }));
  const del = await A.del(`/api/experts/${mk.data.id}`);
  ok('删除成功（200 / deleted=true）', del.status === 200 && del.data?.deleted === true, `status=${del.status} ${show(del.data)}`);
  const gone = await A.get(`/api/experts?kw=${encodeURIComponent(login)}&size=50`);
  ok('删除后名单里查不到该账号', (gone.data?.total || 0) === 0, `total=${gone.data?.total}`);
  ok('账号行确实已从库里移除', !fixGet(`SELECT id FROM account WHERE id = '${mk.data.id}'`), '');

  /* ② 只派过任务、一次都没提交：可删，任务与评分单随账号一并移除 */
  const target = fixGet(`SELECT p.id AS pid, p.batch_id AS bid FROM project p
      JOIN project_group_link l ON l.project_id = p.id
      JOIN score_template st ON st.batch_id = p.batch_id AND st.status = 'active'
     WHERE p.status IN ('grouped','reviewing')
       AND NOT EXISTS (SELECT 1 FROM summary_snapshot s WHERE s.batch_id = p.batch_id AND s.locked = 1)
     ORDER BY p.recommend_seq, p.id LIMIT 1`);
  const mk2 = target ? await A.post('/api/experts', {
    login_name: `m17task${stamp}`, name: '第17项只派未交专家', org_name: `外部测试大学${stamp}`,
  }) : { status: 0, data: null };
  const assigned = target && mk2.data?.id
    ? await A.post('/api/assign/one', { batch_id: target.bid, project_id: target.pid, expert_id: mk2.data.id })
    : { status: 0, data: null };
  ok('造一条"已派发但未提交"的任务', !!target && assigned.status === 200, `assign=${assigned.status} ${show(assigned.data && assigned.data.error)}`);
  if (target && mk2.data?.id) {
    const l2 = await A.get(`/api/experts?kw=${encodeURIComponent(`m17task${stamp}`)}&size=50`);
    const r2 = (l2.data?.experts || [])[0];
    ok('只派过任务、没提交过评分：列表仍标为可删除', !!r2 && r2.deletable === true && !!(r2.task_count > 0), show(r2 && { deletable: r2.deletable, task_count: r2.task_count }));
    const d2 = await A.del(`/api/experts/${mk2.data.id}`);
    ok('删除成功，并回报移除了任务/草稿', d2.status === 200 && Number(d2.data?.removed_tasks || 0) >= 1,
      `status=${d2.status} tasks=${d2.data?.removed_tasks} drafts=${d2.data?.removed_drafts}`);
    ok('该专家的任务与评分单确实随账号移除',
      !fixGet(`SELECT id FROM assign_task WHERE expert_id = '${mk2.data.id}'`)
      && !fixGet(`SELECT id FROM review_sheet WHERE expert_id = '${mk2.data.id}'`)
      && !fixGet(`SELECT id FROM account WHERE id = '${mk2.data.id}'`), '');
  }

  /* ③ 真实提交过评分（含已撤回/历史版）：必须拒绝，账号仍在 */
  const target3 = fixGet(`SELECT p.id AS pid, p.batch_id AS bid FROM project p
      JOIN project_group_link l ON l.project_id = p.id
      JOIN score_template st ON st.batch_id = p.batch_id AND st.status = 'active'
     WHERE p.status IN ('grouped','reviewing')
       AND NOT EXISTS (SELECT 1 FROM summary_snapshot s WHERE s.batch_id = p.batch_id AND s.locked = 1)
     ORDER BY p.recommend_seq, p.id LIMIT 1`);
  /* 新增专家的首次提交同样受评审截止约束；只改这份副本，避免历史演示届次到期后无法验证删除保护。 */
  if (target3) extendFixtureReviewWindow(target3.bid);
  const mk3 = target3 ? await A.post('/api/experts', {
    login_name: `m17sub${stamp}`, name: '第17项已交分专家', org_name: `已交分测试大学${stamp}`,
  }) : { status: 0, data: null };
  const asg3 = target3 && mk3.data?.id
    ? await A.post('/api/assign/one', { batch_id: target3.bid, project_id: target3.pid, expert_id: mk3.data.id })
    : { status: 0, data: null };
  const E3 = client();
  const login3 = mk3.data?.initial_password
    ? await E3.post('/api/auth/login', { login_name: `m17sub${stamp}`, password: mk3.data.initial_password })
    : { status: 0 };
  const sub3 = asg3.data?.task_id && login3.status === 200
    ? await E3.post(`/api/review/task/${asg3.data.task_id}/submit`, { total_score: 80, overall_opinion: '回归测试：真实提交', acknowledged: true })
    : { status: 0 };
  ok('造一条真实提交的评分', sub3.status === 200, `submit=${sub3.status} ${show(sub3.data && sub3.data.message)}`);
  const blocked = mk3.data?.id ? await A.del(`/api/experts/${mk3.data.id}`) : { status: 0, data: null };
  ok('已提交过评分的专家：删除被拒（409，提示只能停用）',
    blocked.status === 409 && /只能停用/.test(String(blocked.data?.message || '')), `status=${blocked.status}`);
  ok('被拒后账号仍在库里（没有被删掉）', !!mk3.data?.id && !!fixGet(`SELECT id FROM account WHERE id = '${mk3.data.id}'`), mk3.data?.id || '');
}

/* =====================================================================
 * B. 第 12 项：管理员口令找回 CLI
 * =================================================================== */
head('B. 第 12 项：`cli.mjs admin-password` 是管理员口令的第二条路');
const cliText = fs.readFileSync(path.join(ROOT, 'server/db/cli.mjs'), 'utf8');
ok('命令已进 usage（admin-password 出现在帮助文本里）', /admin-password/.test(cliText) && /用法:/.test(cliText), '');
ok('usage 里提醒"换密钥前先确认全部专家已改密"',
  /AUTH_SECRET/.test(cliText) && /初始口令|pwd_enc/.test(cliText) && /解不开|再也解不开|回 null|返回 null/.test(cliText), '');
ok('CLI 调用了鉴权缓存失效（不作废就会"界面还显示已改密"）',
  /invalidateAccountCache\(acc\.id\)/.test(cliText) && /invalidateAccountCache/.test((cliText.match(/import \{[^}]*\} from '\.\.\/lib\/auth\.mjs'/) || [''])[0]), '');
ok('CLI 用现成的审计兜底路径留痕（auditSystem），没有改 audit.mjs',
  /auditSystem\(\{/.test(cliText) && /action: 'auth\.change_password'/.test(cliText)
  && /export async function auditSystem/.test(fs.readFileSync(path.join(ROOT, 'server/lib/audit.mjs'), 'utf8')), '');

/* B-1 参数与门槛 */
const badCmd = runCli(['no-such-command'], {});
ok('未知命令退出码为 1（原先硬写 process.exit(0) 会把失败报成成功）', badCmd.code === 1, `code=${badCmd.code}`);
const noLogin = cli([]);
ok('缺登录名 → 退出码 1 并给出用法', noLogin.code === 1 && /缺少登录名/.test(noLogin.out), `code=${noLogin.code}`);
const ghost = cli(['不存在账号xyz']);
ok('库里没有这个账号 → 拒绝且不建号', ghost.code === 1 && /没有登录名/.test(ghost.out), ghost.out.split('\n')[0]?.slice(0, 60));
const notAdmin = cli([`m16never${stamp}`]);
ok('拿它改专家口令被拒绝（专家走界面「重置密码」，不留通用后门）',
  notAdmin.code === 1 && /不是管理员/.test(notAdmin.out), notAdmin.out.split('\n')[0]?.slice(0, 70));
const stillExpert = await E1.post('/api/auth/login', { login_name: `m16never${stamp}`, password: mk1.data?.initial_password });
ok('被拒之后那位专家的口令没被动（仍按原初始口令登录）', stillExpert.status === 200, String(stillExpert.status));
const ADMIN_BOOT = ADMIN_CURRENT;   // 进入 B 段时副本里那份可用口令（ADMIN_PW 给了且对得上时就是它）
const weak = cli(['admin', 'abc'], {});
ok('弱口令被复杂度规则挡下（退出码 1，且不回显口令）',
  weak.code === 1 && /复杂度/.test(weak.out) && !/abc\b/.test(weak.out.replace(/复杂度要求：[^\n]*/g, '')), `code=${weak.code}`);
const adminOk = await A.post('/api/auth/login', { login_name: 'admin', password: ADMIN_BOOT });
ok('上面这些失败都没改管理员口令（原口令仍登录得上）', adminOk.status === 200, String(adminOk.status));

/* B-2 生产环境的显式闸 */
const prodNoSrc = cli(['admin'], { env: { NODE_ENV: 'production', ALLOW_UNSAFE_NODE: '1', ADMIN_INIT_PASSWORD: 'Whatever#2026', REQUIRE_HTTPS_IN_PRODUCTION: 'off', PUBLIC_BASE_URL: 'http://127.0.0.1' } });
ok('生产环境不给显式口令来源 → 拒绝执行（防一条命令悄悄改掉口令）',
  prodNoSrc.code === 1 && /生产环境必须显式/.test(prodNoSrc.out), `code=${prodNoSrc.code}`);
const prodAfter = await A.post('/api/auth/login', { login_name: 'admin', password: ADMIN_BOOT });
ok('被拒之后管理员口令仍未变（拒绝确实没落库）', prodAfter.status === 200, String(prodAfter.status));

/* B-3 先给 admin 埋一处"登录被锁定 + 失败计数"，验证清零 */
fixRun('UPDATE account SET failed_count = 4, locked_until = ? WHERE login_name = ?', ['2099-01-01 00:00:00', 'admin']);
const lockRow0 = fixGet("SELECT failed_count c, locked_until l FROM account WHERE login_name='admin'");
const lockedTry = client();
const lockedLogin = await lockedTry.post('/api/auth/login', { login_name: 'admin', password: ADMIN_BOOT });
ok('前置：账号处于临时锁定时登录被挡（这一条是给下一句铺路）',
  lockedLogin.status === 401 && /锁定/.test(lockedLogin.text), `预置=${show(lockRow0)} 响应=${lockedLogin.status} ${lockedLogin.text.slice(0, 70)}`);
const NEWPW = `Misc12#${crypto.randomBytes(8).toString('hex')}`;
const set1 = cli(['admin', '--stdin'], { input: NEWPW });
ok('CLI 用 --stdin 改管理员口令：退出码 0', set1.code === 0 && /已重置管理员/.test(set1.out), `code=${set1.code}`);
ok('CLI 没有把传进去的新口令回显出来（"未回显"那句在，口令本身不在输出里）',
  !set1.out.includes(NEWPW) && /未回显/.test(set1.out), '');
const afterLock = fixGet("SELECT failed_count c, locked_until l FROM account WHERE login_name='admin'");
ok('失败计数清 0、锁定清 NULL（口令找回后不会再被"账号已锁定"挡在门外）',
  Number(afterLock.c) === 0 && afterLock.l === null, show(afterLock));
const newLogin = await client().post('/api/auth/login', { login_name: 'admin', password: NEWPW });
ok('新口令登录成功', newLogin.status === 200 && newLogin.data?.user?.role === 'admin', String(newLogin.status));
ok('must_change_pwd=1 生效：登录后界面读到"须改密"',
  newLogin.data?.user?.must_change_pwd === true, show(newLogin.data?.user?.must_change_pwd));
const oldLogin = await client().post('/api/auth/login', { login_name: 'admin', password: ADMIN_BOOT });
ok('旧口令立即失效（401 且文案不区分账号是否存在）', oldLogin.status === 401, String(oldLogin.status));
const rowB = fixGet("SELECT pwd_enc, pwd_updated_at, must_change_pwd FROM account WHERE login_name='admin'");
ok('pwd_enc 不留可解副本（管理员口令不进"可回看初始口令"那套存储），口令时间已更新',
  rowB?.pwd_enc === null && Number(rowB?.must_change_pwd) === 1 && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(rowB?.pwd_updated_at)),
  show(rowB));
const trace = fixGet("SELECT COUNT(*) c FROM audit_log WHERE action='auth.change_password' AND object_type='account' AND actor_role='system'");
ok('留痕落库一条（角色记 system，动作复用已登记的 auth.change_password）', Number(trace.c) >= 1, show(trace));
const traceDetail = fixGet("SELECT detail_json d FROM audit_log WHERE action='auth.change_password' AND actor_role='system' ORDER BY created_at DESC LIMIT 1");
ok('审计详情里没有口令明文', Number(trace.c) >= 1 && !String(traceDetail?.d || '').includes(NEWPW), String(traceDetail?.d || '').slice(0, 120));

/* B-4 鉴权缓存的可见性：CLI 改完之后，正在跑的实例**不重启**也能在缓存的一个 TTL 内读到新状态。
   先把 must_change_pwd 抹成 0（模拟"这个管理员早就自己设过口令了"），等缓存里那一份旧的过期，
   再用 me 接口把"假"填进缓存——这样 CLI 置回 1 之后翻不翻得动才是要判的事，
   否则改前改后都是真，这条断言就成了没在判定任何事的空话。 */
fixRun("UPDATE account SET must_change_pwd = 0 WHERE login_name = 'admin'");
await new Promise(r => setTimeout(r, 5000));          // 等 A 段那些请求留下的缓存项自然过期（TTL 默认 4 秒）
const probe = client();
const probeLogin = await probe.post('/api/auth/login', { login_name: 'admin', password: NEWPW });
const me1 = await probe.get('/api/auth/me');
const NEWPW2 = `Misc12$${crypto.randomBytes(8).toString('hex')}`;
const set2 = cli(['admin', '--stdin'], { input: NEWPW2 });
ok('第二次改口令（--stdin 换值）仍成功', set2.code === 0, `code=${set2.code}`);
await new Promise(r => setTimeout(r, 6000));        // > AUTH_CACHE_TTL_MS（默认 4 秒，上限 30 秒）
const me2 = await probe.get('/api/auth/me');
/* H3 之后语义升级：改密后旧会话在一个鉴权缓存 TTL 内被整体吊销——票据绑定了口令版本（pwd_ver），
   库里 pwd_updated_at 一变，旧票据验签后就地作废。me 接口对无会话照常 200（匿名语义），
   吊销的信号是 user 变回 null：改前还能读到账号与 must=false，改后连账号都拿不到了。 */
ok('改密后旧会话在一个鉴权缓存 TTL 内被吊销（me 读不到账号了，必须重新登录）',
  probeLogin.status === 200 && me1.status === 200 && me1.data?.user?.must_change_pwd === false
  && me2.status === 200 && me2.data?.user === null,
  `改前 must=${show(me1.data?.user?.must_change_pwd)} → 改后 user=${show(me2.data?.user)}`);
const reLogin = await probe.post('/api/auth/login', { login_name: 'admin', password: NEWPW2 });
ok('用新口令重新登录成功并读到新状态（must_change_pwd=true）',
  reLogin.status === 200 && reLogin.data?.user?.must_change_pwd === true, String(reLogin.status));
ok('CLI 把"秒级窗口"说给操作者听（输出里写明实例要等一个鉴权缓存 TTL 才读到新状态）',
  /鉴权缓存 TTL/.test(set2.out) && /默认 4 秒/.test(set2.out), '');

/* B-5 生成模式：只打印一次，打印出来的口令能用 */
const genRun = cli(['admin', '--generate']);
const genLine = (genRun.out.match(/只打印这一次[^\n]*\n\s{4}(\S+)/) || [])[1] || '';
ok('--generate 生成并打印一次口令', genRun.code === 0 && !!genLine && /只打印这一次/.test(genRun.out), `code=${genRun.code}`);
const genLogin = await client().post('/api/auth/login', { login_name: 'admin', password: genLine });
ok('用生成的口令登录成功', genLogin.status === 200 && genLogin.data?.user?.must_change_pwd === true, String(genLogin.status));
ok('生成的口令在输出里只出现一次', (genRun.out.split(genLine).length - 1) === 1, `${genRun.out.split(genLine).length - 1} 次`);

/* B-6 收尾把副本里的管理员口令恢复成进 B 段那一份（调用方给了对的 ADMIN_PW 时就恢复成它） */
const restore = cli(['admin', '--stdin'], { input: ADMIN_BOOT });
ADMIN_CURRENT = ADMIN_BOOT;
ok('收尾恢复原口令（副本实例留给别人接着用时口令可预期）', restore.code === 0, `code=${restore.code}`);
const back = await client().post('/api/auth/login', { login_name: 'admin', password: ADMIN_BOOT });
ok('恢复后原口令登录成功，且仍标记须改密（本命令一律置 1）',
  back.status === 200 && back.data?.user?.must_change_pwd === true, String(back.status));
/* H3：CLI 改密（哪怕最后恢复成同一串口令）会更新 pwd_updated_at，把 A 手里那份旧会话一并吊销。
   C 段全部管理员接口（凭据、重置口令、换评委）都走 A，不重登就是整片 401。 */
const reloginA = await A.post('/api/auth/login', { login_name: 'admin', password: ADMIN_CURRENT });
ok('脚本自己的管理员会话在 B 段改密后重新登录成功（H3 吊销旧票据后的自愈）',
  reloginA.status === 200, String(reloginA.status));

/* B-7 密钥轮换后那份可回看的初始口令永久解不开（第 12 项附带的口径事实） */
{
  const { sealPassword, unsealPassword } = await import('../server/lib/auth.mjs');
  const sentinel = `Rot#${crypto.randomBytes(6).toString('hex')}`;
  const sealed = sealPassword(sentinel);
  ok('同一把密钥下 seal/unseal 往返一致（下面那条 null 才是"换密钥"造成的）',
    !!sealed && unsealPassword(sealed) === sentinel, '');
  const other = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const { unsealPassword } = await import('./server/lib/auth.mjs');`
    + `let v = 'NOT-RUN', threw = false;`
    + `try { v = unsealPassword(process.env.SEALED_PROBE); } catch (e) { threw = true; v = String(e.message).slice(0, 60); }`
    + `console.log(JSON.stringify({ v, threw }));`], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'local', AUTH_SECRET: SECRET_B, DB_FILE: path.join(FIX, 'scratch-never-opened.db'), SEALED_PROBE: sealed },
  });
  const parsed = (() => { try { return JSON.parse((other.stdout || '').trim()); } catch { return null; } })();
  ok('换密钥后解不开那份密封口令：unsealPassword 返回 null 而不抛错（子进程实测）',
    other.status === 0 && parsed && parsed.threw === false && parsed.v === null,
    `code=${other.status} ${String(other.stdout || other.stderr).trim().slice(0, 90)}`);
  ok('密钥不同的两次判定确实对得上"解不开"这件事（同密钥能解、异密钥给 null）',
    parsed?.v === null && unsealPassword(sealed) === sentinel, '');
}

/* =====================================================================
 * C. 第 17 项：一键导出的明细表带「总体意见」
 * =================================================================== */
head('C. 第 17 项：一键导出「评分明细与意见」里有意见正文');
const batchRow = fixGet("SELECT id, name, status, review_end FROM batch WHERE status = 'reviewing' ORDER BY year DESC LIMIT 1");
const batchId = batchRow?.id || '';
if (!ok('副本里有正在评审的届次', !!batchId, show(batchRow?.name))) {
  skip('明细表意见列的全部断言', '副本里没有 reviewing 的届次');
} else {
  /* 演示数据的截止日期会随真实时间过去；导出链路需要能实际补交，而不是验证一个已关闭的窗口。 */
  extendFixtureReviewWindow(batchId);
  /* C-1 先把没交的都交掉（一键导出只在评完时放行），其中一条交**带换行**的意见 */
  const pending = fixAll(`SELECT t.id, t.expert_id, a.login_name FROM assign_task t JOIN account a ON a.id = t.expert_id WHERE t.batch_id='${batchId}' AND t.active_key IS NOT NULL AND t.status NOT IN ('submitted','resubmitted')`);
  const multilineOpinion = `一、评审对象设计：目标清晰，路径完整。\n二、创新点：两处机制创新可验证。\n\n三、推荐意见：同意按对应档位评定。\n（本行由回归脚本写入，用于验证导出件保留单元格内换行）`;
  let submittedOk = 0;
  for (const [i, p] of pending.entries()) {
    const c = await expertClient({ login_name: p.login_name, id: p.expert_id });
    if (!c) continue;
    const op = i === 0 ? multilineOpinion : `回归补交意见：第 ${i + 1} 条，整体达到推荐档位。`;
    const sb = await c.post(`/api/review/task/${p.id}/submit`, { total_score: 85 + (i % 6), overall_opinion: op, acknowledged: true });
    if (sb.status === 200) submittedOk++;
  }
  ok('补齐未交任务（一键导出要求全部评完）', submittedOk === pending.length, `${submittedOk}/${pending.length} 条`);
  const live = await A.get(`/api/summary/live?batch_id=${batchId}`);
  ok('实时口径已 complete', live.status === 200 && live.data?.stats?.complete === true, show(live.data?.stats));

  /* C-2 造一条"被移出名单"的留痕：换掉一位已交过分的评委，替他的人补交一次。
        换人必须挑没有回避关系的组合，所以带一个候选循环。 */
  const scoredCells = fixAll(`SELECT t.id task_id, t.expert_id, t.project_id, a.name ename, p.recommend_seq
      FROM assign_task t JOIN account a ON a.id = t.expert_id JOIN project p ON p.id = t.project_id
      WHERE t.batch_id='${batchId}' AND t.active_key IS NOT NULL AND t.status IN ('submitted','resubmitted')
        AND EXISTS (SELECT 1 FROM review_submission s WHERE s.task_id = t.id AND s.status='current' AND s.overall_opinion <> '')
      ORDER BY p.recommend_seq`);
  const candExperts = fixAll("SELECT id, name FROM account WHERE role='expert' AND status='active'");
  let replaced = null;
  for (const cell of scoredCells) {
    for (const ne of candExperts) {
      if (ne.id === cell.expert_id) continue;
      const rp = await A.post('/api/assign/replace', { task_id: cell.task_id, new_expert_id: ne.id, reason: '第17项回归：造一条"已移出名单"的留痕行' });
      if (rp.status === 200) { replaced = { ...cell, new_expert_id: ne.id, new_login: (fixGet(`SELECT login_name FROM account WHERE id='${ne.id}'`) || {}).login_name }; break; }
    }
    if (replaced) break;
  }
  if (!ok('替换评委成功（被换下的人那份分数与意见留痕仍在）', !!replaced, show(replaced?.ename))) {
    skip('不计入行仍带意见的断言', '替换评委没能成功');
  } else {
    const newTaskId = (fixGet(`SELECT id FROM assign_task WHERE project_id='${replaced.project_id}' AND expert_id='${replaced.new_expert_id}' AND active_key IS NOT NULL`) || {}).id;
    const nc = await expertClient({ login_name: replaced.new_login, id: replaced.new_expert_id });
    const nsub = nc
      ? await nc.post(`/api/review/task/${newTaskId}/submit`,
        { total_score: 88, overall_opinion: '第17项回归：接手这位评委补交的意见正文。', acknowledged: true })
      : { status: 0 };
    ok('接手评委补交成功（否则届次不算评完）', nsub.status === 200,
      `${nsub.status} ${String(nsub.data?.message || nsub.data?.error || '')}`);
    const live2 = await A.get(`/api/summary/live?batch_id=${batchId}`);
    ok('补交后仍然 complete', live2.data?.stats?.complete === true, show(live2.data?.stats));

    /* C-3 导出并核对 */
    const fin = await A.xlsx(`/api/export/final?batch_id=${batchId}`);
    ok('一键导出 200 且三张表顺序不变（实时评分→评分明细与意见→说明）',
      fin.status === 200 && (fin.names || []).join('+') === '实时评分+评分明细与意见+说明', (fin.names || []).join('+'));
    const det = fin.sheets?.['评分明细与意见'] || [];
    const dh = (det[0] || []).map(String);
    const drows = det.slice(1).filter(r => r.some(x => String(x).trim() !== ''));
    ok('明细表新增「总体意见」列（放在表尾，不动既有列位）', dh[dh.length - 1] === '总体意见', dh.join('|'));
    ok('「是否计入」仍在第 7 列（既有读表脚本按下标取数，列位不许挪）', dh[6] === '是否计入', dh[6]);
    ok('明细表有真实行', drows.length > 0, `${drows.length} 行`);

    /* 与副本库逐字核对：导出件的"专家"是姓名、"评审对象"是标题，按这两列回库取那份 current 意见 */
    const dbMap = new Map(fixAll(`SELECT p.recommend_seq seq, a.name ename, s.overall_opinion op
        FROM review_submission s JOIN project p ON p.id = s.project_id JOIN account a ON a.id = s.expert_id
        WHERE s.status = 'current'`).map(x => [`${x.seq}|${x.ename}`, x.op]));
    const norm = v => String(v ?? '').replace(/\r\n?/g, '\n').trim();
    const iSeq = dh.indexOf('原始序号'), iName = dh.indexOf('专家'), iOp = dh.indexOf('总体意见'), iUse = dh.indexOf('是否计入');
    let checked = 0, mismatch = [];
    for (const r of drows) {
      const seq = String(r[iSeq] ?? ''), ename = String(r[iName] ?? '');
      if (!seq || !ename || ename === '未评') continue;
      const want = dbMap.get(`${seq}|${ename}`);
      if (want === undefined) continue;                 // 这格没有 current 提交（未评/需重评的行），意见本就该空
      checked++;
      if (norm(r[iOp]) !== norm(want)) mismatch.push(`${seq}/${ename}：导出 ${String(r[iOp]).slice(0, 20)} ≠ 库 ${norm(want).slice(0, 20)}`);
    }
    ok('每一行的意见正文与副本库那份 current 提交逐字一致', mismatch.length === 0 && checked > 0, `核对 ${checked} 行${mismatch.length ? `；不符：${mismatch.slice(0, 2).join(' | ')}` : ''}`);
    const nlRow = drows.find(r => String(r[iOp] || '').includes('\n'));
    ok('含换行的那条：单元格文本保留换行（LF 形态，不是 CRLF 也不是被压成一行）',
      !!nlRow && String(nlRow[iOp]).includes('\n') && !String(nlRow[iOp]).includes('\r'),
      nlRow ? `第 ${nlRow[iSeq]} 项 ${nlRow[iName]}：${String(nlRow[iOp]).split('\n').length} 行` : '导出件里没有带换行的意见');
    const nlWanted = nlRow ? dbMap.get(`${String(nlRow[iSeq])}|${String(nlRow[iName])}`) : null;
    ok('含换行的那条与库里原文完全相等（含每个换行位置）', !!nlRow && norm(nlRow[iOp]) === norm(nlWanted) && nlWanted.split('\n').length === String(nlRow[iOp]).split('\n').length,
      `${nlWanted ? nlWanted.split('\n').length : 0} 行对 ${nlRow ? String(nlRow[iOp]).split('\n').length : 0} 行`);

    const off = drows.find(r => String(r[iUse]) === '不计入（已移出名单）');
    ok('存在"已移出名单"的留痕行，且「是否计入」写明不计入', !!off, off ? `第 ${off[iSeq]} 项 ${off[iName]}` : '没有这一行');
    const offWant = off ? dbMap.get(`${String(off[iSeq])}|${String(off[iName])}`) : null;
    ok('不计入的行照样带着自己的意见，且与库里一致（看得见意见 ≠ 进了均分）',
      !!off && String(off[iOp] || '').trim().length > 0 && norm(off[iOp]) === norm(offWant),
      off ? `「${String(off[iOp]).slice(0, 24)}…」 计入列=${off[iUse]}` : '');
    const noSub = drows.filter(r => String(r[iUse]) === '未提交');
    ok('没有提交的行意见为空（不写 null、不写占位话）',
      noSub.every(r => String(r[iOp] ?? '') === ''), `这类 ${noSub.length} 行`);
    const info = (fin.sheets?.['说明'] || []).map(x => String(x[0] ?? ''));
    ok('「说明」里写清了明细表意见列的口径', info.some(k => k.includes('明细表意见列')), info.slice(0, 20).join('/').slice(0, 90));
    const infoRow = (fin.sheets?.['说明'] || []).find(x => String(x[0] ?? '').includes('明细表意见列'));
    ok('那句说明本身说得对：不计入的行也带意见，但同一行写明不计入',
      /不计入/.test(String(infoRow?.[1] || '')) && /总体意见/.test(String(infoRow?.[1] || '')), String(infoRow?.[1] || '').slice(0, 60));

    /* C-4 过程稿不该被这次改动带出明细表（结构仍是 实时评分 + 未评完清单/说明） */
    const lv = await A.xlsx(`/api/export/live-scores?batch_id=${batchId}`);
    ok('过程稿结构没变（第一张实时评分、最后一张说明、不出明细表）',
      lv.status === 200 && lv.names[0] === '实时评分' && lv.names[lv.names.length - 1] === '说明' && !lv.names.includes('评分明细与意见'),
      lv.names.join('+'));

    /* C-5 独立通道 /api/export/detail 的列集没被动过（两处"明细"各有各的列序） */
    const det2 = await A.xlsx(`/api/export/detail?batch_id=${batchId}`);
    const dh2 = (det2.sheets?.[det2.names?.[0]]?.[0] || []).map(String);
    ok('独立通道「评分明细与意见」的列集原样（总体意见仍在第 7 列）',
      ['专家', '评审对象名称', '总分', '档位', '总体意见'].every(x => dh2.includes(x)) && dh2.length === 14, dh2.join('|'));
  }
}

/* 改动过的文件里不许出现任何口令（本脚本用到的每一份都是运行时随机值或环境里那份） */
{
  const repoText = cliText + fs.readFileSync(path.join(ROOT, 'web/js/views/experts.js'), 'utf8')
    + fs.readFileSync(path.join(ROOT, 'server/modules/expert.routes.mjs'), 'utf8')
    + fs.readFileSync(path.join(ROOT, 'server/services/xlsx-export.mjs'), 'utf8');
  const secrets = [ADMIN_BOOT, ADMIN_PW, NEWPW, NEWPW2, genLine, pwd3, pwd4].filter(x => x && x.length >= 6);
  ok(`改动的四个文件里查不到任何一份口令明文（查了 ${secrets.length} 个运行时口令值）`,
    secrets.length > 0 && secrets.every(pw => !repoText.includes(pw)), secrets.map(() => '·').join(''));
}

/* =====================================================================
 * D. 收台 + 演示库没被动过的核对
 * =================================================================== */
head('D. 收台与演示库核对');
{
  const demo = demoCounts();
  const drift = Object.keys(DEMO_BEFORE).filter(k => demo[k] !== DEMO_BEFORE[k]);
  ok('演示库六项业务行数跑前跑后完全一致（本脚本全程只读演示库）',
    !demo.error && !drift.length,
    demo.error ? `读不到：${demo.error}`
      : drift.length ? `变了：${drift.map(k => `${k} ${DEMO_BEFORE[k]}→${demo[k]}`).join('、')}`
      : `评审对象 ${demo.project} / 生效任务 ${demo.active_task} / 提交 ${demo.submission} / 材料 ${demo.material} / 版本 ${demo.version} / 评分表 ${demo.sheet}`);
  /* 库文件的改动时间与字节数只做**信息**：本机那台 8788 开发实例一旦做 WAL 落盘，
     mtime 与字节数也会变，那与本脚本无关，拿它当断言只会造出一条假红。
     "演示库没被写过"这件事由上面那六项行数与全程只读（唯一的读是 VACUUM INTO）来保证。 */
  const now = (() => { try { const s = fs.statSync(DEMO_DB); return { mtime: s.mtimeMs, size: s.size }; } catch { return null; } })();
  console.log(`  · 信息：演示库文件 ${demoStat && now && now.mtime === demoStat.mtime ? '时间戳与字节数都没变' : '被别的进程动过（本脚本全程只读；八成是 8788 那台的 WAL 落盘）'}`
    + `（mtime ${demoStat?.mtime} → ${now?.mtime}，字节 ${demoStat?.size} → ${now?.size}）`);
  ok('本脚本只用过自己起的端口（没碰 8788 那台开发实例）', PORT >= 8831 && PORT <= 8840, `PORT=${PORT}`);
}

try { child.kill(); } catch { /* 已经不在了 */ }
await new Promise(r => setTimeout(r, 400));
fs.rmSync(FIX, { recursive: true, force: true });
console.log(`\n副本目录已删除：${path.relative(ROOT, FIX)}（实例 pid ${child.pid} 已停）`);

console.log(`\n定点回归（第 16/12/17 项）：${passed} 通过 / ${failed} 失败${skipped ? ` / ${skipped} 跳过` : ''}`);
process.exit(failed ? 1 : 0);
