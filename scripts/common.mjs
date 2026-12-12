/**
 * 验收脚本的公共口径：库怎么读、副本怎么建、警告怎么打。
 *
 * 为什么要抽这一支（任务 #149）：`npm run test:all` 原本三十来支脚本**一律硬编码打真实演示库**
 * `data/review.db` + 8788 那台实例。一条链上全是导入、派发、收回、生成快照的**写操作**，
 * 跑一次全量回归就把演示数据改一遍，于是"回归"这件事本身变成对演示库的破坏性操作：
 * 没人敢在演示现场跑，跑坏了也说不清是哪一条链改的。
 *
 * 正确跑法是**影子副本**：`VACUUM INTO` 拷一份库 + 拷一份 `storage/`，
 * 用 `DB_FILE`/`STORAGE_DIR`/`BACKUP_DIR`/`PORT` 起一个独立实例（**给实例进程导的是 `DB_FILE`**），
 * 再用 `FIXTURE_DB`/`PORT`/`STORAGE_DIR`/`BACKUP_DIR`/`ADMIN_PW` 打脚本
 * （**给脚本进程导的是 `FIXTURE_DB`，绝不能把 `DB_FILE` 导进脚本进程**——脚本要的是"读哪份库来核对"，
 * 而实例进程改的是"它自己开起来读写哪份库"，两个变量名各管一头，混用就会出现
 * "脚本对着副本核对、实例还在写演示库"这种最坏情况：断言全绿，数据照旧被改）。
 *
 * 但改造必须**渐进**：不设环境变量时行为与原来完全一致（还是本机演示库、还是 8788），
 * 否则现存"直接 `npm run test:panel` 一把过"的用法全部被打断。
 * 于是这一支同时提供两条：
 *   1) `resolveFixtureDb()` —— 有 `FIXTURE_DB` 用它，没有就回落到本机演示库；
 *   2) `warnIfDemoDbWritable()` —— 回落那份**且脚本要写库**时，开头打一行醒目警告，
 *      让人在敲下回车的那一瞬间就知道自己正在动演示数据。
 *
 * 用法：
 *   import { resolveFixtureDb, warnIfDemoDbWritable, DEMO_DB_WARN } from './common.mjs';
 *   const DB_FILE = resolveFixtureDb();                       // 需要只读核对时传 { readOnly: true }
 *   warnIfDemoDbWritable(DB_FILE, { script: 'check-xxx.mjs', action: '建一次性届次并派发' });
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/* 回归脚本只允许本机安全口径；生产默认值由 config.mjs 独立验证，不被测试环境放宽。 */
process.env.NODE_ENV ||= 'local';

export const ROOT = path.resolve(import.meta.dirname, '..');
/** 本机演示库：未显式给 `FIXTURE_DB` 时脚本读写的就是这一份（保持改造前的默认行为） */
export const DEMO_DB = path.join(ROOT, 'data', 'review.db');
/**
 * 副本约定落地的目录：`VACUUM INTO` 的库、拷出来的 `storage/`、独立实例的 `BACKUP_DIR`/`logs/` 全放这里。
 * 跑完直接删整个目录，不留一地只有一半脚本认得的临时件。
 *
 * **默认落在系统临时目录，不落仓库**（2026-10-20 定）：这是一台会被网盘同步、会被
 * `node --watch` 盯着、会被随手 `git add -A` 的目录，而副本里装的是一份**完整的库**
 * （评审数据、账号散列、评分与审计）。放在仓库里就等于"为了跑得干净，把数据复制了一份到更容易被带走的地方"。
 * 确实要放到别处（比如另一块盘做 IO 压测）时给 `TAAR_FIXTURE_DIR` 一个绝对路径即可。
 */
export const FIXTURE_DIR = (() => {
  const given = String(process.env.TAAR_FIXTURE_DIR || '').trim();
  if (given) return path.resolve(given);
  return path.join(os.tmpdir(), 'grs-review-fixture');
})();
export const DEMO_DB_REL = path.join('data', 'review.db');
/** 警告正文：一支话，说明"现在正写的是演示库"与"影子副本怎么跑"。 */
export const DEMO_DB_WARN =
  `⚠ 未设 FIXTURE_DB，本脚本即将写演示库 ${DEMO_DB_REL}（演示数据会被改动）。`
  + '\n'
  + '   影子副本跑法（推荐，且是 npm run test:all 的默认路径）：先 `node scripts/preflight.mjs --provision`'
  + ' 在临时目录里建副本并起独立端口实例，再按它输出的 FIXTURE_DB / PORT / ADMIN_PW 跑本脚本；'
  + ` 手工等价步骤见 docs/05-开发与质量.md（VACUUM INTO 一份库 + 拷一份 storage/，`
  + '实例进程用 DB_FILE 指副本、脚本进程用 FIXTURE_DB 指同一份，两边同 PORT）。';

/** 本脚本即将读写的库文件：`FIXTURE_DB` 优先（影子副本），未设时回落本机演示库（与改造前一致）。 */
export function resolveFixtureDb() {
  const given = String(process.env.FIXTURE_DB || '').trim();
  return given ? path.resolve(ROOT, given) : DEMO_DB;
}

/** 这个库路径是不是本机演示库（比较一律先 realpath，避免 `./data`、符号链接、相对路径判漏）。 */
export function isDemoDb(dbFile) {
  try { return fs.realpathSync(dbFile) === fs.realpathSync(DEMO_DB); }
  catch { return path.resolve(dbFile) === DEMO_DB; }   // 演示库自身不存在时 realpath 抛错，按字面路径判
}

/**
 * 即将写**默认演示库**时打醒目警告（只在真的会写时打；只读核对的脚本不该有这个噪音）。
 * 注意这一句只负责"说出来"，不改变任何断言与退出码——渐进改造期间默认行为必须原样保留。
 */
export function warnIfDemoDbWritable(dbFile, opt = {}) {
  if (!isDemoDb(dbFile)) return false;
  const { script = '', action = '' } = opt;
  console.warn(DEMO_DB_WARN + (script ? `\n   脚本：${script}` : '') + (action ? `\n   本脚本会写：${action}` : ''));
  return true;
}

/**
 * 管理员口令怎么来（`preflight --provision` 与 `run-suite` 共用这一处，别在两支里各写一遍）。
 *
 * 纪律：**口令一律不落进任何文件**（连副本目录也不写），也不出现在命令行参数里。
 * 候选只有三个来源，每个都拿库里的散列**当场验一次**（只读开库 + `verifyPasswordAsync`），
 * 验得过才采用——好处是"口令对不对"在起跑前就有确定答案，不必等某支脚本红在登录那一步
 * 再回头猜是口令错还是产品坏。
 *   1) `ADMIN_PW` 环境变量（调用方给的正路）；
 *   2) 本机未提交的 `.env` 里的 `FACTORY_ADMIN_PWD`——它本来就是"造这台库时用的那一个"，
 *      而副本是从这台机器的库 `VACUUM INTO` 出来的，两边散列同源；
 *   3) `acceptance-cred.mjs` 的出厂默认（新库还没改过口令时就是它）。
 * 账号名从 `ADMIN_LOGIN` 读（默认 admin），未显式传 `login` 时即取该值；
 * 三个口令候选都不过时明确报错并教怎么传，绝不"猜一个"或悄悄放宽。
 */
export async function resolveAdminPw(dbFile, { login = process.env.ADMIN_LOGIN || 'admin' } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  const { verifyPasswordAsync } = await import('../server/lib/auth.mjs');
  const raw = new DatabaseSync(dbFile, { readOnly: true });
  let row;
  try {
    row = raw.prepare("SELECT password_hash, password_salt FROM account WHERE login_name = ? AND role = 'admin'").get(login);
  } finally { raw.close(); }
  if (!row) throw new Error(`库里查不到管理员账号「${login}」的口令散列：这份库是不是从演示库 VACUUM 出来的？`);
  const cands = [];
  if (process.env.ADMIN_PW) cands.push([process.env.ADMIN_PW, '环境变量 ADMIN_PW']);
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) {
    const m = /(?:^|\n)\s*FACTORY_ADMIN_PWD\s*=\s*"?([^\r\n"]+)"?/.exec(fs.readFileSync(envFile, 'utf8'));
    if (m) cands.push([m[1], '本机 .env 的 FACTORY_ADMIN_PWD（未提交文件）']);
  }
  cands.push([process.env.FACTORY_ADMIN_PWD || 'Admin@2026', '出厂默认（与 acceptance-cred.mjs 同一条兜底）']);
  for (const [pw, from] of cands) {
    if (!pw) continue;
    if (await verifyPasswordAsync(pw, row.password_salt, row.password_hash)) return { pw, from };
  }
  throw new Error(`管理员口令对不上库里的散列：请用 ADMIN_PW=<现用管理员口令> 重新跑一次（例如 \`ADMIN_PW=<口令> npm run test:all\`）。`
    + '本工具绝不把口令写进任何文件或命令行参数，所以这一步只能由调用方给。');
}


/**
 * Windows 上删临时目录常见的 EBUSY/EPERM 兜底：进程句柄回收有延迟，一次 rmSync 就抛错，
 * 于是一个全绿的脚本因为"清场失败"被判红，反复重跑反而掩盖真问题。
 * 统一在这里重试（约 3.5 秒），最终仍失败才抛出——调用方应当让清理失败可见，不要静默吞掉。
 */
export function rmrfRetry(target, { tries = 12, waitMs = 300 } = {}) {
  const wait = ms => { const t = Date.now() + ms; while (Date.now() < t) { /* 同步等待：清理发生在退出路径 */ } };
  let last = null;
  for (let i = 0; i < tries; i++) {
    try { fs.rmSync(target, { recursive: true, force: true }); return; }
    catch (e) { last = e; wait(waitMs); }
  }
  throw last || new Error(`无法删除 ${target}`);
}
