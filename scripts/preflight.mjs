/**
 * 全量回归的链首环境自检（任务 #149）
 *
 * 这一支**只读、不写任何业务数据、不起新实例、不绑监听端口**，只回答一件事：
 * 「环境到底具不具备跑回归的条件」。为什么必须先问这一句：
 * `npm run test:all` 原来是三十来支脚本用 `&&` 串起来的——
 *   ① 环境不具备时（Node 版本不够 / 实例没起来 / 口令没传对），第一支红，后面三十来支**根本不跑**，
 *      看起来像"只有一个小问题"，实际上回归覆盖当场归零而没人知道；
 *   ② 更糟的是失败原因被误读成"产品坏了"：实例没起来时所有打实例的脚本都是 `fetch failed`，
 *      三十多条红字全指向接口，人就去查接口，而真正的问题是那台进程不在。
 * 现在链首先把这六件事说清楚，每一项给中文结论，红的那几项写"怎么修"。
 *
 * 检查项：
 *   1. Node 版本 ≥ 22.5（`node:sqlite` 的硬门，低版本是 `ERR_UNKNOWN_BUILTIN_MODULE`）；
 *   2. 目标实例在不在跑（默认 `http://127.0.0.1:${PORT}/api/health`）——连不上就明确报"实例没起来，不是产品坏了"；
 *   3. 即将打到的库文件是哪一份、是不是真实演示库（是则提示应设 FIXTURE_DB）；
 *   4. `storage/`、`backups/`、`logs/` 存在且可写（上传 / 备份 / 错误日志与审计兜底要落盘）；
 *   5. 服务器本地时区偏移与当前时刻（本项目全用本地时间，跑 UTC 会让截止 / 提醒 / 备份整体偏 8 小时）；
 *   6. 端口是否被多个 node 进程争用（只提示，**绝不杀进程**；判定只用 `net.connect`，不 listen）。
 *
 * 用法：
 *   node scripts/preflight.mjs                    纯自检，退出码 0 = 环境可用
 *   node scripts/preflight.mjs --strict-demo      把"对着演示库跑回归"也判成红（默认只提醒）
 *   node scripts/preflight.mjs --json             机器可读输出（`npm run test:all` 的汇总用这个）
 *   node scripts/preflight.mjs --provision        **准备影子副本**（会建文件，见下）
 *   node scripts/preflight.mjs --provision --keep 同上，并把断言基线也写一份到 db/fixture-baseline.json
 *   node scripts/preflight.mjs --down             停掉自己起的副本实例并删除副本目录
 *   ADMIN_PW='现用管理员口令' node scripts/preflight.mjs --provision
 *
 * `--provision` 是本项目唯一**允许**写副本的入口（自检本身不写）：
 * 它先只读地把演示库 `VACUUM INTO` 到 `.fixture/review.db`，拷一份 `storage/`，
 * 用独立端口起一个只指向副本的实例（`DB_FILE`/`STORAGE_DIR`/`BACKUP_DIR` 指副本），
 * 再把脚本侧该设的 `FIXTURE_DB` / `PORT` 打出来。
 * 口令为什么**绝不落到任何文件**（连 `.fixture/` 里也不写）：
 * `test:all` 会在副本环境里逐条拉起三十来个脚本进程，把口令写进文件就等于让它出现在
 * 备份、同步盘、编辑器历史与提交风险里——本项目要的恰恰是"口令只在内存里存在那一瞬间"。
 * 所以这一支只做一件事：**用库里的散列当场验一次**环境给的候选口令
 * （`ADMIN_PW` → 本机未提交的 `.env` 的 `FACTORY_ADMIN_PWD` → 出厂默认），
 * 验不过就直接红并教人怎么传；真正的口令始终留在调用方的环境里。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { FIXTURE_DIR, ROOT, DEMO_DB, resolveAdminPw } from './common.mjs';
import { runtimeIdentity } from '../server/lib/runtime-identity.mjs';

const argv = process.argv.slice(2);
const has = f => argv.includes(f);
const OPT = {
  json: has('--json'),
  strict: has('--strict-demo'),
  provision: has('--provision'),
  down: has('--down'),
  /* 建副本时把"演示库业务表行数基线"写成**提交范围里**的 `db/fixture-baseline.json`。
     默认不写：那个文件会被回归改掉的演示数据牵着变，属于"要人记得 `git add`"的东西；
     给了 `--keep` 才写，写出来是要人把它加回提交的（详见 provision 里的说明）。 */
  keep: has('--keep'),
};
const NODE_MIN = [22, 5];
/** 副本实例的基准端口：刻意避开开发实例的 8788，且只在本机 127.0.0.1 上监听 */
const FIXTURE_BASE_PORT = Number(process.env.FIXTURE_PORT || 8791);
const ADMIN_LOGIN = process.env.ADMIN_LOGIN || 'admin';   // 口令验证用的账号名（只读地拿库里的散列对一遍）
const PID_FILE = path.join(FIXTURE_DIR, 'instance.json');

/* =====================================================================
 * 结果收集：check = { id, level, summary, fix }
 *   level  'pass' 通过 | 'warn' 提醒（不影响退出码） | 'fail' 阻断
 *   「当前打到的是演示库」这一条默认只提醒，给了 `--strict-demo` 才升级为红
 * ===================================================================== */
const rows = [];
const add = (id, level, summary, fix) => { rows.push({ id, level, summary, fix: fix || '' }); return level !== 'fail'; };

/**
 * "真实业务数据"的判据表：副本环境里每支脚本跑完都会重数一遍这几张表的行数，
 * 与建副本那一刻记下的基线比对——对不上就是**这条链把数据改了**，而不是"某个断言没过"。
 * 一律按**全表行数**数（不是"名单内任务"那类局部口径），因为这一条要防的正是局部口径藏住的真实删除。
 * `audit_log` 故意不在清单里：留痕只增不减是硬口径，脚本的合法操作本来就会长它，
 * 把它当"业务数据"来断言等于给每条链都判红。
 */
const BUSINESS_TABLES = ['project', 'assign_task', 'review_submission', 'material', 'material_version',
  'review_sheet', 'batch', 'review_group', 'project_group_link', 'group_expert', 'account'];
const readCounts = dbFile => {
  const raw = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const out = {};
    for (const t of BUSINESS_TABLES) {
      try { out[t] = raw.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; } catch { out[t] = null; }   // 表不存在时不假装是 0
    }
    return out;
  } finally { raw.close(); }
};

/* ---------- 1. Node 版本 ---------- */
{
  const v = process.versions.node;
  const parts = v.split('.').map(Number);
  const enough = parts[0] > NODE_MIN[0] || (parts[0] === NODE_MIN[0] && parts[1] >= NODE_MIN[1]);
  if (!enough) {
    add('node', 'fail', `Node ${v}，低于 \`node:sqlite\` 要求的 ${NODE_MIN.join('.')}`,
      '换 Node ≥ 22.5 再跑：低版本连 `import "node:sqlite"` 都失败，所有打库的脚本会以「未知内置模块」红掉，看起来像代码坏了。');
  } else {
    const supported = (parts[0] === 24 && parts[1] > 22) || (parts[0] === 24 && parts[1] === 22 && parts[2] >= 3)
      || (parts[0] === 22 && parts[1] === 23 && parts[2] >= 5)
      || (parts[0] === 26 && parts[1] >= 13) || parts[0] > 26;
    if (supported) add('node', 'pass', `Node ${v}（满足运行时硬门与生产支持修复线）`);
    else add('node', 'warn', `Node ${v} 仅满足本地运行硬门，不在生产支持修复线`,
      '本地回归可继续，但生产启动会拒绝；部署前升级到 package.json engines 指定的 Node 版本。');
  }
}

/* ---------- 2. 目标实例 ---------- */
const PORT = Number(process.env.PORT || 8788) || 8788;
const BASE = `http://127.0.0.1:${PORT}`;
{
  const deadline = Date.now() + Number(process.env.HEALTH_TIMEOUT_MS || 3000);
  let okFlag = false, body = null, note = '';
  while (!okFlag && Date.now() < deadline) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), Math.max(200, deadline - Date.now()));
      const res = await fetch(`${BASE}/api/health`, { signal: ctl.signal });
      clearTimeout(t);
      body = await res.json().catch(() => null);
      okFlag = res.status === 200 && body?.ok === true;
      if (!okFlag) note = `HTTP ${res.status}，ok=${body?.ok}`;
    } catch (e) {
      note = e?.cause?.code || e?.name || String(e);
      if (Date.now() < deadline) await new Promise(r => setTimeout(r, 200));   // 重试直到超时：给刚起起来的进程留点时间
    }
  }
  if (okFlag) {
    /* 把 health 里"这台实例真的连着库"的证据打出来：`ok` 是 `SELECT 1` 过的结论，
       只显示"进程在"没有意义——本项目要防的正是"进程活着而库答不上来"。 */
    const bits = [`env=${body.env || '?'}`, `库=${body.db || '?'} 探针 ${body.db_probe?.ms ?? '?'}ms`, `启动 ${body.runtime?.uptime_s ?? '?'}s`];
    if (body.runtime?.unhandled) bits.push(`逃逸异常 ${body.runtime.unhandled} 次`);
    add('instance', 'pass', `实例在跑：${BASE}/api/health → ok:true（${bits.join('，')}）`);
  } else {
    add('instance', 'fail', `连不上 ${BASE}/api/health（${note}）`,
      '实例没起来，不是产品坏了：所有打实例的脚本都会变成同一种 `fetch failed`，几十条红字全指向接口，'
      + '但真正的问题是那台进程不在。先把实例起来（默认演示实例 `node server/index.mjs`，端口由 PORT 决定），'
      + '或用 `node scripts/preflight.mjs --provision` 准备一份影子副本再按它给的 PORT 跑。');
  }
}

/* ---------- 3. 即将打到的库文件 ---------- */
const DB_FILE = path.resolve(ROOT, String(process.env.FIXTURE_DB || '').trim() || path.join(ROOT, 'data', 'review.db'));
const isDemo = fs.existsSync(DEMO_DB) && (() => { try { return fs.realpathSync(DB_FILE) === fs.realpathSync(DEMO_DB); } catch { return false; } })();
{
  const exists = fs.existsSync(DB_FILE);
  let detail = '';
  if (exists) {
    const st = fs.statSync(DB_FILE);
    detail = `（${(st.size / 1048576).toFixed(2)} MB，改动于 ${st.mtime.toISOString().slice(0, 19).replace('T', ' ')}）`;
  }
  const where = isDemo ? `${path.relative(ROOT, DB_FILE) || DB_FILE}【真实演示库】` : DB_FILE;
  if (!exists) {
    add('dbfile', 'fail', `库文件不存在：${where}`,
      '要么先 `npm run setup` 建本机库，要么把 FIXTURE_DB 指到副本上去（`--provision` 会自动做这一步）。');
  } else if (isDemo) {
    add('dbfile', OPT.strict ? 'fail' : 'warn',
      `当前要打到的库是真实演示库：${ROOT}${path.sep}${path.join('data', 'review.db')}${detail}`,
      '应设 FIXTURE_DB：回归链里有导入 / 派发 / 收回 / 生成快照的脚本，对着演示库跑一遍就把演示数据改一遍。'
      + '影子副本跑法：`node scripts/preflight.mjs --provision`（VACUUM INTO 一份库 + 拷 storage + 独立端口实例），'
      + '手工等价步骤见 docs/05-开发与质量.md。');
  } else {
    add('dbfile', 'pass', `当前要打到的库是副本：${where}${detail}`);
  }
}

/* ---------- 4. 运行目录可写 ---------- */
{
  /* 可写判定不落地任何文件：对目录本身 fs.access(W_OK)。目录是实例进程真正要写东西的地方
     （材料落 storage、备份落 backups、错误日志与审计兜底落 logs），脚本进程只读不写。 */
  const dirs = [
    ['storage', process.env.STORAGE_DIR || path.join(ROOT, 'storage')],
    ['backups', process.env.BACKUP_DIR || path.join(ROOT, 'backups')],
    ['logs', process.env.LOGS_DIR || path.join(ROOT, 'logs')],
  ];
  for (const [name, dir] of dirs) {
    if (!fs.existsSync(dir)) {
      add(`dir:${name}`, 'fail', `目录不存在：${dir}`,
        `实例进程要往这里写（${name === 'storage' ? '上传材料' : name === 'backups' ? '备份仓，跨盘时一键回退会被自己关掉' : '错误日志与审计兜底文件'}）。建目录并给写权限，或用 STORAGE_DIR / BACKUP_DIR 指到副本目录上。`);
      continue;
    }
    try {
      fs.accessSync(dir, fs.constants.W_OK);
      add(`dir:${name}`, 'pass', `目录存在且可写：${dir}`);
    } catch (e) {
      add(`dir:${name}`, 'fail', `目录不可写：${dir}（${e.code || e.message}）`, '换成当前用户可写的目录，或修正权限；写不进去时表现为上传 500 / 备份失败，而界面只看得到中文报错。');
    }
  }
}

/* ---------- 5. 本地时区与当前时刻 ---------- */
{
  const offMin = -new Date().getTimezoneOffset();
  const now = new Date();
  const hh = String(Math.floor(Math.abs(offMin) / 60)).padStart(2, '0');
  const mm = String(Math.abs(offMin) % 60).padStart(2, '0');
  const label = `UTC${offMin >= 0 ? '+' : '-'}${hh}:${mm}`;
  const local = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} `
    + `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;
  const line = `本地时区 ${label}（IANA ${Intl.DateTimeFormat().resolvedOptions().timeZone || '未知'}），当前本地时刻 ${local}`;
  const suspicious = offMin !== 480 && !process.env.ALLOW_ANY_TZ;
  add('tz', suspicious ? 'warn' : 'pass', line, suspicious
    ? '本项目全部用**本地时间**（截止、定时提醒、备份到点判定、留痕时间戳都是本地串）。'
    + '容器与 CI 默认 UTC，跑在 UTC 上所有"几点几分"整体偏 8 小时：备份会在错的时刻跑、'
    + '截止闸门会提前或推迟 8 小时开、提醒在没人上班的时刻发。要么给容器设 TZ=Asia/Shanghai'
    + '（并保证 tzdata 在镜像里），要么确认这套回归就是要按当前时区跑（设 ALLOW_ANY_TZ=1 静音本条）。'
    : '');
}

/* ---------- 6. 端口争用 ---------- */
{
  /* 只连不绑：preflight 不许占用端口（它若 listen 一个端口，"查端口被谁占了"这件事自己就掺进了答案） */
  const portOpen = p => new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port: p });
    s.setTimeout(700);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
    s.once('error', () => { s.destroy(); resolve(false); });
  });
  /* 候选端口：本机 8788（演示实例）+ 副本基准端口。只列"确实有进程在听"的那些，
     并且按端口去查占用它的 node 进程数——同一端口上多个 node = 争用，跑回归时会被串台。 */
  const ports = [...new Set([PORT, FIXTURE_BASE_PORT])].filter(p => Number.isFinite(p));
  const listening = [];
  for (const p of ports) if (await portOpen(p)) listening.push(p);
  const nodePids = (() => {
    if (process.platform === 'win32') {
      const r = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 6000 });
      return { out: r.stdout || '', kind: 'netstat' };
    }
    const r = spawnSync('sh', ['-c', 'ss -ltnp 2>/dev/null || netstat -ltnp 2>/dev/null'], { encoding: 'utf8', timeout: 6000 });
    return { out: r.stdout || '', kind: 'ss' };
  })();
  const ownersOf = port => {
    const pids = new Set();
    for (const line of nodePids.out.split(/\r?\n/)) {
      if (!/LISTEN/i.test(line)) continue;                        // 只听不看的连接不算占用
      if (!new RegExp(`[:.]${port}(?!\\d)`).test(line)) continue; // 端口 879 不能误命中 8790
      if (process.platform === 'win32') { const m = line.match(/(\d+)\s*$/); if (m) pids.add(m[1]); }
      for (const m of line.matchAll(/pid=(\d+)/g)) pids.add(m[1]);
    }
    return [...pids];
  };
  if (!listening.length) {
    add('port', 'fail', `本机 127.0.0.1 上没有任何实例在听（查过端口 ${ports.join('、')}）`,
      '实例没起来，不是产品坏了——见上一条结论的修法。');
  } else if (listening.every(p => ownersOf(p).length <= 1)) {
    add('port', 'pass', `端口无争用：在听 ${listening.join('、')}`
      + (listening.length > 1 ? `（${listening.join('、')} 各 1 个进程，副本端口与演示端口互不干扰）` : ''));
  } else {
    const clash = listening.filter(p => ownersOf(p).length > 1).map(p => `${p} 被 ${ownersOf(p).length} 个进程听`);
    add('port', 'warn', `端口争用：${clash.join('；')}`,
      '同一个端口上多个进程会导致请求随机落到不同实例上（表现为"上一秒还在的数据下一秒没了"）。'
      + '本脚本**不杀任何进程**：请自己确认哪一个是要用的实例，把另一个换端口或停掉。');
  }
}

/* ---------- 7. 管理员口令能不能对上库里的散列 ---------- */
{
  /* 只读地拿 `account.password_hash` 验一次候选口令，**不走登录接口**：
     真登录会写会话与留痕，自检不许改任何数据（连"只增"的留痕也不该由体检产生）。
     为什么要这一条：`test:all` 现在由 run-suite 把同一个口令注进三十来个子进程，
     口令错就等于三十多项红在登录那一步，而报出来的是 `401`——看起来像"鉴权坏了"。
     提前一问，答案是一句话，不是三十条红。 */
  try {
    const { from } = await resolveAdminPw(DB_FILE, { login: ADMIN_LOGIN });
    add('adminpw', 'pass', `管理员口令对得上库里的散列（来源：${from}；口令不落任何文件）`);
  } catch (e) {
    add('adminpw', 'fail', e.message,
      '传法只有一个：`ADMIN_PW=<现用管理员口令> npm run test:all`（或本机未提交的 `.env` 里那行 `FACTORY_ADMIN_PWD`）。'
      + '口令绝不写进仓库文件，也不打进日志。');
  }
}

/* =====================================================================
 * 可选：准备影子副本 / 收台（只有显式给了 --provision / --down 才动文件）
 * ===================================================================== */
/* 同步盘（BaiduSyncdisk 等）上的占位文件会让 fs.cpSync 原生崩溃：Node 22.22.2 上实测
   退出码 127、无异常、零文件写出。逐文件 copyFileSync 在同一目录上稳定通过 838 个文件，
   且出错时给的是真实 errno 而不是进程消失。语义与 cpSync({recursive:true}) 一致。 */
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const sp = path.join(src, e.name), dp = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(sp, dp);
    else fs.copyFileSync(sp, dp);
  }
}

/**
 * 副本实例换的是**这次现生成**的会话密钥（见 provision 里的 AUTH_SECRET），而库里那份
 * "可回看的初始口令"（`account.pwd_enc`）密封自**源机器**的密钥：密钥一换就永久解不开，
 * 且 `unsealPassword()` 解不开时只回 null、不抛错——`/api/experts/:id/credential` 于是回一句
 * "该专家已自行修改过密码，系统无法再查看"，界面与脚本都会把这条**环境差异**读成"数据本来如此"。
 * 产品对这件事的口径写在 `server/db/cli.mjs` 的 USAGE_NOTES：换了密钥，届时只能批量重置口令。
 * 所以建好副本、起好实例之后，这里走产品自己的重置通道给每位专家重发一份随机初始口令，
 * 密封件随之换成副本实例那把密钥，「查看密码」通道重新可用，
 * `check-exports` / `check-preview` 这类"要拿专家本人口令登录"的脚本才不会红在夹具环境上
 * （本轮全量里那 11 条红就是它造成的：口令取回为空 → 专家登录 400 → 后续权限断言连环假失败）。
 * 三条纪律：
 *   · 口令只在内存里存在那一瞬间——不落文件、不进命令行、不打日志；
 *   · 按 `given` 形态提交，`must_change_pwd` 因此保持 0，不把"须改密"这份额外状态塞进夹具；
 *   · 本机 `.env` 里写了 AUTH_SECRET 时源库与副本同钥，密封件本来就解得开，不重发。
 */
async function reseedExpertPasswords(port, adminPw) {
  const base = `http://127.0.0.1:${port}`;
  const { genPassword } = await import('../server/lib/auth.mjs');
  const jar = new Map();
  const grab = r => {
    for (const s of r.headers.getSetCookie?.() || []) {
      const kv = String(s).split(';')[0];
      const i = kv.indexOf('=');
      if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    }
  };
  const hdr = () => ({ cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'content-type': 'application/json' });

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login_name: ADMIN_LOGIN, password: adminPw }),
  });
  grab(login);
  if (!login.ok) throw new Error(`初始口令重发没做成：副本实例的管理员登录返回 ${login.status}`
    + '（口令刚拿副本库的散列验过，这一步对不上通常是实例没起来或服务源码与当前代码不一致）');

  /* 一次取全专家：列表有分页上限，按 total 翻页取完，别只重发前几十位 */
  const rows = [];
  for (let page = 1, total = Infinity; rows.length < total; page++) {
    const res = await fetch(`${base}/api/experts?size=200&page=${page}`, { headers: hdr() });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`初始口令重发没做成：取专家列表返回 ${res.status}`);
    total = Number(body?.total) || 0;
    const got = body?.experts || [];
    rows.push(...got);
    if (!got.length) break;
  }

  let done = 0;
  for (const e of rows) {
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(`${base}/api/experts/${e.id}/reset-password`, {
        method: 'POST', headers: hdr(), body: JSON.stringify({ password: genPassword() }),
      });
      if (res.ok) { done++; break; }
      const msg = (await res.json().catch(() => null))?.message || `HTTP ${res.status}`;
      /* 随机撞重（与别的专家同号）或复杂度不达标：换一份再来，最多三次 */
      if (attempt < 3 && /已被其他专家使用|复杂度/.test(String(msg))) continue;
      throw new Error(`初始口令重发失败（${e.login_name}）：${msg}`);
    }
  }
  return done;
}

async function provision() {
  const out = { ok: false, steps: [] };
  const step = (name, info) => { out.steps.push({ name, info }); if (!OPT.json) console.log(`  · ${name}：${info}`); };
  try {
    fs.mkdirSync(FIXTURE_DIR, { recursive: true });
    const dbCopy = path.join(FIXTURE_DIR, 'review.db');
    if (!fs.existsSync(DEMO_DB)) throw new Error(`演示库不存在：${DEMO_DB}`);
    /* VACUUM INTO 只读地打开演示库——整个准备过程对演示库与 storage/ 一个字都不写 */
    const src = new DatabaseSync(DEMO_DB, { readOnly: true });
    try {
      fs.rmSync(dbCopy, { force: true });
      src.prepare('VACUUM INTO ?').run(dbCopy);
    } finally { src.close(); }
    step('库副本', `${path.relative(ROOT, DEMO_DB)} → ${path.relative(ROOT, dbCopy)}（VACUUM INTO，源库只读）`);

    /* 把"连续登录失败"这个**会话状态**在副本上清零（只动副本，演示库一个字不写）。
       不清的话会出这种莫名所以的红：演示库里某位专家被人在界面上打错过两次口令，
       渐进式验证码那道闸（连续失败 2 次起就要验证码）就被永久带进每一份副本，
       而回归脚本的客户端大多不会解验证码 → `check-exports` 之类的"专家登录"直接 401，
       看着像导出的错，其实夹具状态在跟口令较劲。
       这不改任何业务事实：`failed_count`/`locked_until` 是登录尝试的临时计数，
       既不进导出也不进汇总，`account` 的行数不变，所以数据漂移判定不受影响。 */
    {
      const fix = new DatabaseSync(dbCopy);
      try {
        const r = fix.prepare('UPDATE account SET failed_count = 0, locked_until = NULL WHERE failed_count <> 0 OR locked_until IS NOT NULL').run();
        step('登录失败计数', Number(r.changes) > 0
          ? `副本里 ${Number(r.changes)} 个账号的失败计数/锁定期已清（否则验证码闸会让不带验证码的脚本一律 401）`
          : '副本没有遗留的失败计数，无需清');
      } finally { fix.close(); }
    }

    const storageCopy = path.join(FIXTURE_DIR, 'storage');
    fs.rmSync(storageCopy, { recursive: true, force: true });
    copyDir(path.join(ROOT, 'storage'), storageCopy);
    step('材料副本', `storage/ → ${path.relative(ROOT, storageCopy)}`);

    /* 口令当场验一次（候选 = ADMIN_PW → 本机未提交的 .env → 出厂默认，逐个拿副本库的散列验），
       验不过就直接失败并教怎么传。**绝不把口令写进任何文件**——`.fixture/` 里也不写。 */
    const { pw: adminPw, from } = await resolveAdminPw(dbCopy, { login: ADMIN_LOGIN });
    step('管理员口令', `已用副本库里的散列当场验过（来源：${from}；口令只留在调用方的环境变量里，不落文件）`);

    /* 会话密钥：本机有 .env 就沿用那一行（副本库里的历史会话就是它签的，票据能接着用）；
       没有就现生成一把随机值——不接受 config 的开发默认密钥当兜底，
       因为"副本用了个所有人都知道的密钥"这种事实一旦被写进日志与文档，就会有人照抄到生产上。 */
    const port = FIXTURE_BASE_PORT;
    /* N-01（复审）：端口固定 8791。若这台机器上已经有别的实例占着它，新起的子进程会绑定失败，
       而下面的健康轮询会命中**那个旧实例**，随后 reseedExpertPasswords() 就对它重置口令——
       等于测试工具改了不是本轮的数据。所以动手之前先确认端口是空的。 */
    const portBusy = await new Promise(resolve => {
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => resolve(false));
    });
    if (portBusy) {
      throw new Error(`端口 ${port} 已被占用：可能上一轮副本实例还没退出。请先 \`node scripts/preflight.mjs --down\`，`
        + `或用 PORT=${port + 1} 之类的空闲端口重试（本工具不会去连别人的实例重置口令）。`);
    }
    const backupDir = path.join(FIXTURE_DIR, 'backups');
    const logsDir = path.join(FIXTURE_DIR, 'logs');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });
    const envFile = path.join(ROOT, '.env');
    const secretFromEnv = fs.existsSync(envFile)
      ? /(?:^|\n)\s*AUTH_SECRET\s*=\s*"?([^\r\n"]+)"?/.exec(fs.readFileSync(envFile, 'utf8'))?.[1] || '' : '';

    const env = {
      ...process.env,
      PORT: String(port),
      DB_FILE: dbCopy,
      STORAGE_DIR: storageCopy,
      BACKUP_DIR: backupDir,
      BIND_HOST: '127.0.0.1',       // 副本实例只对本机可见：回归不需要"同事连进来验收"，少一个暴露面
      NODE_ENV: process.env.NODE_ENV || 'local',
      AUTH_SECRET: secretFromEnv || crypto.randomBytes(32).toString('hex'),
      ERROR_LOG_FILE: path.join(logsDir, 'errors.log'),
      AUDIT_FALLBACK_FILE: path.join(logsDir, 'audit-fallback.jsonl'),
      BACKUP_ENABLED: 'off',        // 副本实例不许碰备份：它只是回归用的靶子，多一个定时器就多一处时间相关的假红
      SEED_ON_START: 'false',       // 绝不给副本补种子数据：断言基线必须是"演示库原样"
    };
    /* N-9：部署旁证必须剔除。副本实例 NODE_ENV=local，若开发者 shell/.env 里带着公网
       PUBLIC_BASE_URL、对象存储等旁证，config 的硬闸会把它判成"local+部署配置"
       拒绝启动——本机回归在"准备副本"这一步就失败。副本自备库/存储/密钥，这些变量对它毫无意义。 */
    for (const k of ['PUBLIC_BASE_URL', 'STORAGE_DRIVER', 'TENCENTCLOUD_RUNENV', 'K_SERVICE', 'ALLOW_LOCAL_IN_PROD']) delete env[k];
    const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.mjs')],
      { cwd: ROOT, env, detached: true, stdio: 'ignore' });
    const meta = {
      pid: child.pid, port, node: process.execPath, db: dbCopy, storage: storageCopy,
      backup: backupDir, logs: logsDir, started_at: new Date().toISOString(),
    };
    fs.writeFileSync(PID_FILE, JSON.stringify(meta, null, 2));
    child.unref();
    step('副本实例', `pid ${child.pid} 监听 127.0.0.1:${port}（DB_FILE/STORAGE_DIR/BACKUP_DIR 全部指副本，不碰演示库）`);

    let up = false;
    let instanceSrc = null;
    for (let i = 0; i < 60 && !up; i++) {
      await new Promise(r => setTimeout(r, 300));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        const body = await res.json().catch(() => null);
        up = res.status === 200 && body?.ok === true;
        if (up) {
          instanceSrc = body?.server_src || null;
          const identity = body?.identity;
          const wanted = runtimeIdentity({ instanceId: identity?.instance_id, dbFile: dbCopy, storageDir: storageCopy });
          if (!identity?.instance_id || identity.db_fingerprint !== wanted.db_fingerprint || identity.storage_fingerprint !== wanted.storage_fingerprint) {
            throw new Error(`副本实例身份不匹配：端口 ${port} 上的进程没有使用本轮库/存储副本，已拒绝重置专家口令或运行回归`);
          }
          meta.identity = identity;
        }
      } catch (e) {
        if (/副本实例身份不匹配/.test(String(e?.message || ''))) throw e;
        /* 还没起来 */
      }
    }
    if (!up) throw new Error(`副本实例 20 秒内没就绪（pid ${child.pid}）：看 ${path.relative(ROOT, logsDir)} 与 \`node scripts/preflight.mjs --down\` 收台`);
    /* 把实例**自己报的**服务端源码指纹记进 instance.json：run-suite 开跑前拿它跟当前源码比一次。
       这一条治的是"改了 server/** 但副本实例还是旧进程"的假绿——副本实例是裸 node 起的、没有 --watch，
       代码不会自动重载，而断言全绿最容易让人以为"改的东西测过了"。 */
    meta.server_src = instanceSrc;
    fs.writeFileSync(PID_FILE, JSON.stringify(meta, null, 2));
    step('健康探针', `http://127.0.0.1:${port}/api/health 已返回 ok:true（服务端源码指纹 ${instanceSrc || '未回显'}）`);

    /* 副本换了会话密钥 → 源密钥密封的那份初始口令解不开，按产品口径重发一遍（理由见上面的函数注释）。 */
    if (secretFromEnv) {
      step('初始口令', '本机 .env 里配了 AUTH_SECRET，副本沿用同一把密钥，源库那份可回看口令照样解得开，不必重发');
    } else {
      const n = await reseedExpertPasswords(port, adminPw);
      step('初始口令', n
        ? `副本实例用的是现生成的会话密钥，源库里密封的那份初始口令解不开（解不开只回 null，界面会写成"专家已自行改过密码"）；已走产品重置通道给 ${n} 位专家各重发一份可回看的随机口令，口令只在这一次请求体里存在`
        : '副本里没有专家账号，无需重发');
    }

    /* 断言基线：把副本库这一刻（= 演示库原样）的业务表行数记一份，副本环境里每支脚本跑完重数一遍比对。
       默认只落在 `.fixture/baseline.json`（随副本目录整体删除）；给了 `--keep` 才**同时**写提交范围内的
       `db/fixture-baseline.json`。为什么默认不进提交：那十支导入型脚本本来就会真改演示数据，
       基线因此会随演示库变；把它当提交文件等于逼人在「重新采一次基线并 git add」与「看着它红」之间二选一，
       而后者会被人直接改成跳过——那正是本轮要消灭的假绿。 */
    const baseline = { taken_at: new Date().toISOString(), source: path.relative(ROOT, DEMO_DB).replace(/\\/g, '/'), tables: BUSINESS_TABLES, counts: readCounts(dbCopy) };
    fs.writeFileSync(path.join(FIXTURE_DIR, 'baseline.json'), JSON.stringify(baseline, null, 2));
    step('断言基线', `${path.relative(ROOT, path.join(FIXTURE_DIR, 'baseline.json'))}（${Object.keys(baseline.counts).length} 张表）`);
    if (OPT.keep) {
      const trackedFile = path.join(ROOT, 'db', 'fixture-baseline.json');
      fs.mkdirSync(path.dirname(trackedFile), { recursive: true });
      fs.writeFileSync(trackedFile, JSON.stringify(baseline, null, 2));
      step('断言基线（提交范围）', `${path.relative(ROOT, trackedFile)} 已更新——这个文件默认被 .gitignore 排除，`
        + '要用它当提交里的基线请 `git add -f db/fixture-baseline.json` 并连同本轮改动一起提交；`test:all` 每次准备副本都会重采它。');
    }
    out.ok = true;
    /* 注意这里**不含口令本体**：`--json` 会被 CI 采集、会被粘进聊天记录，
       而本工具的纪律是"口令只在内存里存在那一瞬间"——既不落文件，也不落 stdout。 */
    out.env = {
      FIXTURE_DB: dbCopy, PORT: String(port), STORAGE_DIR: storageCopy, BACKUP_DIR: backupDir,
      PID_FILE, BASELINE_FILE: path.join(FIXTURE_DIR, 'baseline.json'),
    };
  } catch (e) {
    out.error = e.message || String(e);
  }
  return out;
}

/** PID 会被复用：删副本前必须确认它仍是本项目启动的实例，不能只凭 instance.json 里的数字。 */
function fixturePidOwnsServer(meta) {
  const pid = Number(meta?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const script = path.join(ROOT, 'server', 'index.mjs').replace(/\\/g, '/').toLowerCase();
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8', timeout: 5000 });
      return r.status === 0 && String(r.stdout || '').replace(/\\/g, '/').toLowerCase().includes(script);
    }
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').replace(/\\/g, '/').toLowerCase().includes(script);
  } catch { return false; }
}

/** 进程是否存活。kill(pid,0) 抛 ESRCH 即不存在；EPERM 说明进程存在但无权发信号（Windows 上常见），也算存活。 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === 'EPERM'; }
}

/**
 * 列真正在监听某个端口的 PID。
 * 返回 null = 判不出来（工具缺失/解析失败），调用方必须按保守口径处理；
 * 返回空数组 = 端口上确实没有监听者，那条 instance.json 记录就是陈旧残留。
 * 为什么需要这一手：PID 会被操作系统复用，`pidAlive` 为真不代表影子实例还活着
 * （本轮实测：影子实例退出后 PID 被 Qoder 自身进程占用，命令行校验自然对不上，
 * 于是收台永久拒绝，`test:all` 卡在预检，只能人工删文件）。
 */
function listeningPids(port) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('netstat.exe', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000 });
      if (r.status !== 0 || !r.stdout) return null;
      const out = new Set();
      for (const line of String(r.stdout).split(/\r?\n/)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 5 || !/LISTENING/i.test(cols[3])) continue;
        if (!cols[1].endsWith(`:${p}`)) continue;
        const owner = Number(cols[cols.length - 1]);
        if (Number.isInteger(owner)) out.add(owner);
      }
      return [...out];
    }
    const r = spawnSync('ss', ['-ltnp'], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0 || !r.stdout) return null;
    const out = new Set();
    for (const line of String(r.stdout).split(/\r?\n/)) {
      if (!new RegExp(`[:.]${p}\\b`).test(line) || !/LISTEN/i.test(line)) continue;
      const m = /pid=(\d+)/.exec(line);
      if (m) out.add(Number(m[1]));
    }
    return [...out];
  } catch { return null; }
}

async function down() {
  const res = { ok: true, notes: [] };
  try {
    if (fs.existsSync(PID_FILE)) {
      const meta = JSON.parse(fs.readFileSync(PID_FILE, 'utf8').replace(/^\uFEFF/, ''));
      if (!fixturePidOwnsServer(meta)) {
        /* PID 归属校验失败有两种可能：影子实例已自行退出（instance.json 陈旧残留，PID 复用导致
           cmdline 对不上）或 PID 被无关进程占用。前者可直接清理记录后继续收台，否则每次影子实例
           异常退出后 test:all 都会永久卡在预检；后者保守拒绝，绝不清错目录。
           只有"记录里确实写着有效 PID 且该进程已退出"才算陈旧残留；pid 缺失/损坏时无法确认
           实例是否还在跑，同样保守拒绝，避免误删仍在使用的副本目录。 */
        const pid = Number(meta?.pid);
        if (!Number.isInteger(pid) || pid <= 0) {
          throw new Error('instance.json 缺少有效 pid，无法确认副本实例状态，已保留目录，请人工确认');
        }
        if (!pidAlive(pid)) {
          fs.rmSync(PID_FILE, { force: true });
          res.notes.push(`instance.json 指向的 pid ${meta?.pid} 已退出，判定为陈旧残留，清理后继续`);
        } else {
          /* PID 活着但命令行不是本项目：还有"PID 被别的进程复用、影子实例其实早退了"这一种。
             端口才是实例是否真在跑的直接证据——端口没有监听者就按陈旧残留清理；
             端口仍有人监听（无论是不是我们的进程）一律保守拒绝，绝不误删仍在用的副本目录。 */
          const owners = listeningPids(meta?.port);
          if (owners && owners.length === 0) {
            fs.rmSync(PID_FILE, { force: true });
            res.notes.push(`instance.json 的 pid ${pid} 已被其它进程复用，且端口 ${meta?.port} 无监听：判定为陈旧残留，清理后继续`);
          } else {
            throw new Error(`PID ${pid} 正在运行但不属于本项目副本实例`
              + `${owners && owners.length ? `（端口 ${meta.port} 的监听者是 pid ${owners.join('/')}）` : ''}，已拒绝停止或删除目录`);
          }
        }
      } else {
      let stopped = false;
      try { process.kill(meta.pid); }
      catch (e) { if (e?.code === 'ESRCH') stopped = true; else throw e; }
      /* Windows 的 process.kill 返回不代表句柄已经释放；只轮询自己已核验归属的 pid。
         必须确认 ESRCH 后才删库，避免进程仍在写时留下 EPERM 或删掉活跃副本。 */
      for (let i = 0; i < 100 && !stopped; i++) {
        try { process.kill(meta.pid, 0); }
        catch (e) { if (e?.code === 'ESRCH') { stopped = true; break; } }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      if (!stopped) throw new Error(`副本实例 pid ${meta.pid} 在 10 秒内未退出，已保留目录，请人工确认`);
      res.notes.push(`已停止副本实例 pid ${meta.pid}`);
      }
    } else res.notes.push('没有 instance.json，跳过停进程');
    fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
    res.notes.push(`已删除副本目录 ${path.relative(ROOT, FIXTURE_DIR)}`);
  } catch (e) { res.ok = false; res.error = e.message || String(e); }
  return res;
}

if (OPT.down) {
  const r = await down();
  if (OPT.json) console.log(JSON.stringify(r));
  else {
    for (const n of r.notes) console.log(`  · ${n}`);
    if (!r.ok) console.error(`副本收台失败：${r.error}`);
  }
  process.exit(r.ok ? 0 : 1);
}

if (OPT.provision) {
  const r = await provision();
  if (OPT.json) { console.log(JSON.stringify(r)); }
  else if (r.ok) {
    console.log('\n副本就绪。跑回归（口令一律从环境变量进，本工具不把它写进任何文件）：');
    console.log('  ADMIN_PW=<现用管理员口令> npm run test:all');
    console.log('  或已在副本环境里时：ADMIN_PW=<现用管理员口令> node scripts/run-suite.mjs');
    console.log('手工单跑某一支（注意给的是 FIXTURE_DB，不是 DB_FILE——DB_FILE 只给实例进程用）：');
    console.log(`  FIXTURE_DB="${r.env.FIXTURE_DB}" PORT=${r.env.PORT} STORAGE_DIR="${r.env.STORAGE_DIR}"`
      + ` BACKUP_DIR="${r.env.BACKUP_DIR}" ADMIN_PW=<现用管理员口令> node scripts/check-panel-import.mjs`);
    console.log(`要把"哪些演示数据会被回归改动"的基线清单写进提交范围（默认只留在副本目录里）：`);
    console.log('  node scripts/preflight.mjs --provision --keep');
    console.log('跑完收台并删副本：');
    console.log('  node scripts/preflight.mjs --down');
  } else {
    console.error(`副本准备失败：${r.error}`);
  }
  process.exit(r.ok ? 0 : 1);
}

/* =====================================================================
 * 汇总输出
 * ===================================================================== */
const fails = rows.filter(r => r.level === 'fail');
const warnRows = rows.filter(r => r.level === 'warn');
if (OPT.json) {
  console.log(JSON.stringify({
    ok: fails.length === 0,
    port: PORT,
    db_file: DB_FILE,
    is_demo_db: isDemo,
    checks: rows,
    exit_code: fails.length ? 1 : 0,
  }, null, 2));
} else {
  console.log('链首环境自检（preflight）');
  for (const r of rows) {
    const mark = r.level === 'pass' ? '✔' : r.level === 'warn' ? '▲' : '✘';
    console.log(`  ${mark} [${r.id}] ${r.summary}`);
    if (r.fix) console.log(`      → ${r.fix}`);
  }
  console.log(`\n自检结论：${rows.length} 项，红 ${fails.length} 项，提醒 ${warnRows.length} 项。`);
  if (fails.length) console.log('环境不具备跑回归的条件：先按上面每条「→」修，再来一遍。修完之前跑 `test:all` 只会得到一批与产品无关的红。');
  else if (warnRows.length) console.log('可以跑，但有提醒项值得先处理（尤其"当前打到的是演示库"那一条）。');
  else console.log('可以跑：`npm run test:all` 会自动准备影子副本并在副本环境里跑完整链，演示库不会被改动。');
}
process.exit(fails.length ? 1 : 0);
