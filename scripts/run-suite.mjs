/**
 * 全量回归的跑法：链首先自检 → 准备影子副本 → **逐条跑、逐条记、末尾汇总**（任务 #149）
 *
 * 为什么不再是 `a && b && c …` 一条 31 项的链：
 *   `&&` 的语义是"任何一项红，后面全部不跑"。于是回归的真实形态是——
 *   ① 一条红吃掉后面三十项：全量覆盖当场归零，而输出里只看得到第一条红，
 *      人修完第一条再跑，又撞第二条红，一轮回归要来回跑十几遍；
 *   ② 环境问题（实例没起来 / Node 版本不够 / 口令没传）与产品缺陷混在同一片红字里，
 *      查的人顺着"接口失败"去找接口，而真正的问题是那台进程根本不在；
 *   ③ 全链打的是真实演示库，跑一次就把演示数据改一遍，于是没人敢随便跑。
 *
 * 现在：每一项**仍然独立执行、仍然以脚本自身退出码为判定依据**（与原 `&&` 语义完全一致，
 * 只是不再互相打断），红项末尾汇总点名，退出码在全部跑完后一次给出。
 * 链的内容只有一份出处：`package.json` 的 `test:all`——本脚本读它、拆 `&&`、去掉链首的 preflight，
 * 不再抄一份清单（抄一份就会有一处过期，过期那条链就是没人跑的链）。
 *
 * 用法：
 *   node scripts/run-suite.mjs                 默认：在 preflight 准备好的副本环境里跑完整链
 *   node scripts/run-suite.mjs --full          把每项完整输出直接打到终端（默认只截末尾 30 行）
 *   node scripts/run-suite.mjs 名称片段        只跑脚本名匹配该项的条目（调试用，同样按副本环境）
 *
 * 环境变量：
 *   SUITE_ALLOW_DATA_DRIFT=1   副本里的真实业务表行数与基线不一致时**不**判红（默认判红）
 *   SUITE_ALLOW_STALE_CODE=1   副本实例的服务端代码指纹与当前源码不一致时仍然跑（默认拒绝启动）
 *   ADMIN_PW                   管理员登录口令。**只从环境变量进来，绝不写进任何文件**：
 *                              preflight 拿 ADMIN_PW 逐个对库里的散列验一遍（对不上就明确报"口令没传对"），
 *                              验证结果只有"是哪个账号"这一件事会被记进副本目录的 instance.json，口令本身不落盘。
 *                              专家口令已按人随机生成，脚本经管理员凭据接口按登录号取回，不再需要 EXPERT_PW。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ROOT, FIXTURE_DIR, resolveAdminPw } from './common.mjs';
import { SUITE_ITEMS } from './suite-items.mjs';
import { runtimeIdentity } from '../server/lib/runtime-identity.mjs';

const argv = process.argv.slice(2);
const FULL = argv.includes('--full');
/* 位置参数是**条目过滤器**（可给多个，任一命中即入选），只为调试与分批跑：
   `node scripts/run-suite.mjs check-readiness check-panel-import` */
const FILTERS = argv.filter(a => !a.startsWith('--'));

/* ---------------- 链的内容只有一个出处：scripts/suite-items.mjs ----------------
   早先这里是"读 package.json 的 test:all 再拆 &&"——而 `test:all` 本身就是
   `preflight && preflight --provision && run-suite`，于是本脚本会把自己解析成一个条目、
   再把自己跑起来，无限递归。清单搬进 suite-items.mjs 之后：命令体仍只在 package.json 一份，
   顺序与入选范围只在这份数组一份。 */
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
if (!FILTERS.length) {
  /* 全量跑之前先确认清单与 package.json 对得上：漏注册比漏写条目更难发现 */
  const missing = SUITE_ITEMS.filter(k => !PKG.scripts?.[k]);
  if (missing.length) {
    console.error(`suite-items.mjs 里有 ${missing.length} 个键在 package.json 中没有对应 script：${missing.join('、')}`);
    process.exit(1);
  }
}
const items = SUITE_ITEMS
  /* 位置参数是条目过滤器（任一命中即入选），只为调试与分批跑 */
  .filter(k => !FILTERS.length || FILTERS.some(f => k.includes(f) || String(PKG.scripts?.[k] || '').includes(f)))
  .map(k => {
    const cmd = String(PKG.scripts?.[k] || '').trim();
    /* 递归保护：清单里任何一条都不许再指回本脚本或 preflight */
    if (!cmd || /run-suite|preflight|npm(\.cmd)? run test:all/.test(cmd)) {
      console.error(`条目 ${k} 的命令不合法（会造成递归或空跑）：${cmd || '（缺）'}`);
      process.exit(1);
    }
    return `${k} :: ${cmd}`;
  });
if (!items.length) { console.error(`没有匹配的条目（过滤器=${FILTERS.join(' ') || '（空）'}）`); process.exit(1); }

/* ---------------- 副本环境：没有它就拒绝跑，而不是退回演示库 ---------------- */
const metaFile = path.join(FIXTURE_DIR, 'instance.json');
const baselineFile = path.join(FIXTURE_DIR, 'baseline.json');
if (!fs.existsSync(metaFile)) {
  console.error(`没有影子副本环境（${path.relative(ROOT, metaFile)} 不在）。`);
  console.error('本套件**不接受**直接打演示库跑：请先 `node scripts/preflight.mjs --provision` 准备副本，');
  console.error('或直接 `npm run test:all`（它会先做这一步）。');
  process.exit(1);
}
const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
/* 口令只从"调用方环境 → 本机未提交的 .env 的出厂值 → acceptance-cred 的出厂默认"这三个候选里取，
   每个候选都拿**副本库里的散列**当场验一次（`resolveAdminPw`，只读开库，不走 HTTP 因此不写留痕）。
   验不过就明确报错退出：绝不把口令写进任何文件（连 `.fixture/` 也不写），也不打印它——
   本项目要的正是"口令只在内存里存在那一瞬间"。所以 `npm run test:all` 要么带 `ADMIN_PW=<口令>` 跑，
   要么本机 `.env` 里本来就有那行出厂值。管理员账号名同理走 `ADMIN_LOGIN`（默认 admin）。 */
const ADMIN_LOGIN = process.env.ADMIN_LOGIN || 'admin';
let ADMIN_PW = '';
try {
  const resolved = await resolveAdminPw(meta.db, { login: ADMIN_LOGIN });
  ADMIN_PW = resolved.pw;
  console.log(`管理员口令已用副本库的散列验过（来源：${resolved.from}）`);
} catch (e) {
  console.error(`${e.message}`);
  process.exit(1);
}
if (!fs.existsSync(baselineFile)) {
  console.error(`缺少影子副本基线（${path.relative(ROOT, baselineFile)}），已拒绝运行：不能跳过业务数据漂移核对。`);
  console.error('请重新执行 `node scripts/preflight.mjs --provision` 或 `npm run test:all`。');
  process.exit(1);
}
const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
const logsDir = path.join(FIXTURE_DIR, 'logs');
fs.mkdirSync(logsDir, { recursive: true });

/* ---------------- 开跑前先问一句：实例里跑的是不是当前这份服务端代码 ----------------
   副本实例是 `node server/index.mjs` 起的，**没有 --watch**，改了 `server/**` 不重启它是不会重载的。
   本轮就撞上过：给落后判定加了 `expired` 字段，脚本断言连红三条，看上去像"实现没做"，
   实际是"实例还是旧进程"。这种红比假绿更浪费人，所以把它变成开跑前的一句话。
   判据只有指纹这一件事：`/api/health` 的 `server_src` 是实例进程**加载时**算的 `server/**` 清单哈希，
   与此刻磁盘上算出来的不一致，就说明中间改过代码没重启。 */
{
  const { serverSrcOf } = await import('../server/lib/version.mjs');
  const want = serverSrcOf();
  let live = null;
  try { live = (await (await fetch(`http://127.0.0.1:${meta.port}/api/health`, { signal: AbortSignal.timeout(5000) })).json())?.server_src || null; } catch { /* 实例没在跑，下面一起说 */ }
  if (!live) {
    console.error(`副本实例 http://127.0.0.1:${meta.port} 没有应答（/api/health 取不到）。先 \`node scripts/preflight.mjs --down\` 收台，再 \`--provision\` 重建。`);
    process.exit(1);
  }
  /* 源码一致不代表库/存储一致：端口上可能是另一份同源码实例。身份不匹配绝不放行。 */
  let identity = null;
  try { identity = (await (await fetch(`http://127.0.0.1:${meta.port}/api/health`, { signal: AbortSignal.timeout(5000) })).json())?.identity || null; } catch { /* 上面已处理无应答 */ }
  const wantedIdentity = runtimeIdentity({ instanceId: meta.identity?.instance_id, dbFile: meta.db, storageDir: meta.storage });
  if (!identity?.instance_id || identity.db_fingerprint !== wantedIdentity.db_fingerprint
    || identity.storage_fingerprint !== wantedIdentity.storage_fingerprint || identity.instance_id !== meta.identity?.instance_id) {
    console.error(`副本实例身份不匹配：端口 ${meta.port} 的进程没有使用 instance.json 中的库/存储副本，已拒绝运行，避免改错库。`);
    console.error('请执行 node scripts/preflight.mjs --down && node scripts/preflight.mjs --provision 重建。');
    process.exit(1);
  }
  console.log(`✔ 副本实例身份与库/存储副本一致（${identity.instance_id}）`);
  if (live !== want) {
    console.error(`副本实例跑的是旧的服务端代码：实例指纹 ${live}，当前源码指纹 ${want}。`);
    console.error('改过 server/** 之后必须重建副本环境，否则这一轮的"绿"测的是改之前的代码：');
    console.error('  node scripts/preflight.mjs --down && node scripts/preflight.mjs --provision');
    console.error('（确实要拿旧实例跑对照实验时，给 SUITE_ALLOW_STALE_CODE=1 明确放行。）');
    if (!process.env.SUITE_ALLOW_STALE_CODE) process.exit(1);
    console.log('⚠ SUITE_ALLOW_STALE_CODE=1：明知实例代码比当前源码旧，继续跑（结果只代表那份旧代码）。');
  } else console.log(`✔ 副本实例的服务端代码与当前源码一致（${want}）`);
}

const env = {
  ...process.env,
  PORT: String(meta.port),
  FIXTURE_DB: meta.db,
  STORAGE_DIR: meta.storage,
  BACKUP_DIR: meta.backup,
  ADMIN_PW,
  LOGIN_RATE_LIMIT_ENABLED: '0', // 功能回归不被高频登录夹具触发；生产默认仍开启，限速另有专项断言
  ADMIN_LOGIN,               // L15：登录名与口令一起贯通到子进程，脚本不再各自写死 'admin'
  /* 专家账号的口令按人随机，脚本经管理员「查看密码」接口取本人那份；不再向子进程下发通用 EXPERT_PW。 */
  ...(baseline ? { FIXTURE_BASELINE: baselineFile } : {}),
};
/* 脚本进程**一律不导 DB_FILE**：`DB_FILE` 是实例进程"我自己开哪份库"的口径，
   导进脚本进程会让任何 `import('../server/config.mjs')` 的验收脚本把它当目标库，
   于是出现"脚本对着副本核对、实例还在写演示库"这种最坏情况。
   副本环境里两边指向同一份文件是刻意的（见 preflight 的 --provision），但变量名不许混用：脚本读 FIXTURE_DB。 */
delete env.DB_FILE;

/* ---------------- 真实业务数据：每跑完一项就重数一遍基线表 ---------------- */
const countNow = () => {
  const raw = new DatabaseSync(meta.db, { readOnly: true });
  try {
    const o = {};
    for (const t of baseline?.tables || []) {
      try { o[t] = raw.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; } catch { o[t] = null; }
    }
    return o;
  } finally { raw.close(); }
};
const drift = (a, b) => Object.keys(b || {}).filter(k => b[k] !== a[k]).map(k => `${k} ${a[k]}→${b[k]}`);

const results = [];
console.log(`全量回归（副本环境）：实例 http://127.0.0.1:${meta.port}，库 ${path.relative(ROOT, meta.db)}，共 ${items.length} 项`
  + (baseline ? `；业务数据基线采于 ${baseline.taken_at}` : '；无基线文件，跳过数据漂移核对'));

for (const [i, entry] of items.entries()) {
  const [key, cmd] = entry.split(' :: ');          // 条目形如 "test:smoke :: node scripts/smoke.mjs"
  const scriptFile = (cmd.match(/node\s+(\S+\.mjs)/) || [])[1] || key;
  const label = path.basename(scriptFile, '.mjs');
  const extraEnv = {};
  const runOne = args => spawnSync(process.execPath, args, {
    cwd: ROOT, env: { ...env, ...extraEnv }, encoding: 'buffer',
    maxBuffer: 128 * 1024 * 1024, killSignal: 'SIGTERM', timeout: Number(process.env.ITEM_TIMEOUT_MS || 600000),
  });
  /* 一条 script 内部可能自己就是 `a && b`（如 test:lint 串两支静态体检）。这里不交给 shell，
     而是自己按 && 拆开依次跑：任一非零就整项判红、后续不再跑——**语义与 `&&` 完全一致**，
     但不依赖平台 shell（Windows 上是 cmd.exe、Linux 上是 sh，交给 shell 反而多一处差异）。 */
  console.log(`\n${'─'.repeat(72)}\n[${i + 1}/${items.length}] ${key}　${cmd}`);
  const t0 = Date.now();
  const segments = cmd.split('&&').map(x => x.trim()).filter(Boolean);
  let r = null; const outs = [];
  for (const seg of segments) {
    const sp = seg.split(/\s+/);
    while (sp.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(sp[0])) {
      const j = sp[0].indexOf('=');
      extraEnv[sp[0].slice(0, j)] = sp[0].slice(j + 1).replace(/^["']|["']$/g, '');
      sp.shift();
    }
    r = runOne(sp[0] === 'node' ? sp.slice(1) : sp);
    outs.push(Buffer.concat([r.stdout || Buffer.alloc(0), r.stderr || Buffer.alloc(0)]));
    if (!r.signal && r.status !== 0) break;
  }
  const ms = Date.now() - t0;
  const out = Buffer.concat(outs);
  const logFile = path.join(logsDir, `item-${String(i + 1).padStart(2, '0')}-${label}.log`);
  fs.writeFileSync(logFile, out);
  const code = r.signal ? 128 : (r.status === null || r.status === undefined ? 1 : r.status);
  const after = baseline ? countNow() : null;
  const itemDrift = baseline ? drift(baseline.counts, after) : [];
  results.push({ key, cmd, code, ms, logFile, label, drift: itemDrift, timeout: !!r.signal || (r.error && /ETIMEDOUT/.test(String(r.error?.code || ''))) });
  if (code === 0) {
    console.log(`  ✔ 通过（${(ms / 1000).toFixed(1)}s）${itemDrift.length ? `｜⚠ 业务表行数变化：${itemDrift.join('，')}` : ''}`);
  } else {
    console.log(`  ✘ 红（退出码 ${code}${r.signal ? `，信号 ${r.signal}` : ''}，${(ms / 1000).toFixed(1)}s）——末尾 30 行：`);
    const tail = out.toString('utf8').split(/\r?\n/).filter(l => l.trim()).slice(-30);
    for (const l of tail) console.log('      ' + l);
    console.log(`      （完整输出：${path.relative(ROOT, logFile)}）`);
    if (itemDrift.length) console.log(`      ⚠ 本项还改动了业务表：${itemDrift.join('，')}`);
  }
  if (FULL) process.stdout.write(out);
}

/* ---------------- 汇总 ---------------- */
const red = results.filter(x => x.code !== 0);
const driftItems = results.filter(x => x.drift.length);
console.log(`\n${'='.repeat(72)}`);
console.log(`全量回归汇总：共 ${results.length} 项，${results.length - red.length} 项过 / ${red.length} 项红`);
if (red.length) {
  console.log('红的项（逐项独立执行，一条红不影响其它项跑完）：');
  for (const x of red) console.log(`  ✘ ${x.key}（${x.label}）  退出码 ${x.code}${x.timeout ? '（超时）' : ''}  日志 ${path.relative(ROOT, x.logFile)}`);
} else {
  console.log('全部通过。');
}
if (baseline) {
  const finalNow = countNow();
  const finalDrift = drift(baseline.counts, finalNow);
  if (finalDrift.length) {
    console.log(`⚠ 副本里的真实业务表行数与基线不一致（这条链改了业务数据；审计不在核对清单里，它只增不减）：`);
    for (const d of finalDrift) console.log(`    ${d}`);
    console.log(`  第一次用副本跑这套链时，这一条正是"原来全链直接写演示库"的直接证据。`
      + `确认每一项的改动都是预期之后，用 SUITE_ALLOW_DATA_DRIFT=1 放行，或重新采基线：`
      + `\`node scripts/preflight.mjs --provision\`。`);
  } else {
    console.log('✔ 副本里的真实业务表行数与基线完全一致：这条链没有改动业务数据（演示库同口径的数据因此可以认为安全）。');
  }
  if (driftItems.length) {
    console.log(`按项看，改动过业务数据的条目：${driftItems.map(x => `${x.label}(${x.drift.length} 张表)`).join('、')}`);
  }
}
const driftFail = !!baseline && drift(baseline.counts, countNow()).length > 0 && !process.env.SUITE_ALLOW_DATA_DRIFT;
if (red.length) console.log(`退出码 1（有 ${red.length} 项红${driftFail ? '，且有业务数据漂移' : ''}）`);
else if (driftFail) console.log('退出码 1（各项都过，但这条链改动了副本里的真实业务数据——见上面的漂移清单）');
process.exit(red.length || driftFail ? 1 : 0);
