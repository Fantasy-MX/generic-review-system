/**
 * SQLite 撞锁的行为验证：busy_timeout 真的在等、重试真的会重做、等不到时真的会失败。
 *
 * 为什么必须用两个进程：SQLite 的 `DatabaseSync` 是**同步 API**，同一线程里自己持锁再发写请求
 * 会把事件循环整个堵住（连"松锁"的定时器都跑不了），只能等 busy_timeout 超时——测出来的
 * 是"自锁死"，不是"两个进程抢锁"。所以由父进程拿一条独立连接持写锁，子进程走真实的
 * `server/db/index.mjs` 适配器去写。
 *
 * 为什么要用 `__READY__` 握手而不是"睡一会儿再放锁"：子进程导入模块 + 打开库在这台机器上
 * 要几百毫秒（仓库在同步盘上），按固定时长放锁会变成"锁早放完了、子进程才刚连上"，
 * 测出来的成功与重试无关（本轮第一版就栽在这里：B 场景 0 次重试却"成功"）。
 *
 * 三个撞锁场景：
 *   A 锁在 busy_timeout 内就松（100ms < 500ms）：不重试也应成功——证明锁等待生效；
 *   B 锁在 busy_timeout 之后才松（700ms > 200ms）：必须靠重试救回来，并计入 busy_retries；
 *   C 锁一直不松（2000ms）：重试到上限要**快速失败**（不是无限等），并计入 busy_exhausted。
 * 另加两条同族但判据不同的：
 *   D 失败的事务整体回滚，不留半截；
 *   E 事务回调里那个**没被 await** 的任务，在 COMMIT 之后醒来发语句时不许再冒充临界区（见该段注释）。
 *
 * 不需要起 HTTP 实例、不碰演示库；临时库建在系统临时目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const ok = (name, cond, info = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✔\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 190) : ''}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 240) : ''}`); }
};

/* =========================================================================
 * 子进程模式 D：事务上下文泄漏（2026-10-22 交叉复核 #5）
 *
 * 要复现的是一句"接口全绿而判据是错的"：`AsyncLocalStorage` 的上下文是被异步任务**继承**的，
 * 事务回调里起了一个没 await 的任务，它在 COMMIT 之后才发出 `db.get`，
 * 那时 store 还在——旧写法按"store 存不存在"判临界区，于是这条语句**既不进 FIFO 队列、
 * 也不在任何事务里**，直接打到连接上，和同时排队的别的请求交错。
 *
 * 判据设计成"读到的是什么值"，因为这是唯一能区分两条路径的观测点（时间窗都留到 150~400ms 量级，
 * 这台机器上定时器会晚 15ms 触发，按 5ms 的余量排班必然排错——第一版就是这么假红的）：
 *   t≈0    事务 A 打开，写 marker='tx-open'，起一个 150ms 后才发语句的浮游任务，随即提交（marker='tx-end'）
 *   t≈30   另一个事务 R 排队并开始持有临界区：它先睡 400ms，**醒来才**把 marker 改成 'queued'
 *   t≈150  浮游任务发出它的 db.get —— 此刻 R 正握着临界区、且还没写
 * 绕过队列（旧行为）→ 当场执行，读到 A 提交后的 'tx-end'（而且它就发生在别人未提交的事务里）；
 * 老老实实排队（现在的行为）→ 排在 R 后面，400ms 之后执行，读到 'queued'。
 * 两个值都不是"差不多"，是各自唯一确定的出处。
 * ========================================================================= */
if (process.argv.includes('--leak')) {
  const out = { observed: null, orphan: null, error: null };
  try {
    const { initDb, db, dbStats } = await import('../server/db/index.mjs');
    await initDb();
    await db.exec('CREATE TABLE IF NOT EXISTS leak_marker (id INTEGER PRIMARY KEY, note TEXT)');
    await db.run('DELETE FROM leak_marker');
    await db.run("INSERT INTO leak_marker (id, note) VALUES (1, 'init')");
    let orphan;
    await db.tx(async t => {
      await t.run("UPDATE leak_marker SET note = 'tx-open' WHERE id = 1");
      /* 故意不 await：这个闭包继承了事务上下文，而它真正发语句的时刻在事务结束之后 */
      orphan = (async () => {
        await sleep(150);
        return db.get('SELECT note FROM leak_marker WHERE id = 1');
      })();
      await t.run("UPDATE leak_marker SET note = 'tx-end' WHERE id = 1");
    });
    await sleep(30);
    /* R：排在浮游任务之前一点点，并且自己握着临界区 400ms 才写——它就是把"绕没绕过队列"照出来的那面镜子 */
    const r = db.tx(async t => {
      await sleep(400);
      await t.run("UPDATE leak_marker SET note = 'queued' WHERE id = 1");
    });
    const row = await orphan;
    await r;
    out.observed = String(row?.note ?? '');
    out.orphan = Number(dbStats()?.orphan_tx_context ?? -1);
  } catch (e) {
    out.error = String(e?.message || e);
  }
  process.stdout.write('\n__RESULT__' + JSON.stringify(out) + '\n');
  process.exit(0);
}

/* =========================================================================
 * 子进程模式：走真实适配器写一次（一条语句 + 一个事务），把结果打成 JSON
 * ========================================================================= */
if (process.argv.includes('--child')) {
  const out = { ok: true, error: null, errcode: null, stats: null };
  let started = 0;
  try {
    const { initDb, db, dbStats } = await import('../server/db/index.mjs');
    await initDb();
    /* 握手：告诉父进程"适配器已就绪，马上要写了"。父进程收到之后才开始计持锁时长。 */
    process.stdout.write('__READY__\n');
    started = Date.now();
    await db.run('INSERT INTO busy_probe (note) VALUES (?)', ['run-outside-tx']);
    await db.tx(async t => {
      await t.run('INSERT INTO busy_probe (note) VALUES (?)', ['inside-tx']);
    });
    out.stats = dbStats();
  } catch (e) {
    out.ok = false;
    out.error = String(e?.message || e);
    out.errcode = Number(e?.errcode ?? NaN);
    try { const { dbStats } = await import('../server/db/index.mjs'); out.stats = dbStats(); } catch { /* 适配器都没起来 */ }
  }
  out.ms = started ? Date.now() - started : null;
  process.stdout.write('\n__RESULT__' + JSON.stringify(out) + '\n');
  process.exit(0);
}

/* =========================================================================
 * 父进程：建临时库、持锁、起子进程、判读
 * ========================================================================= */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-busy-'));
const DBF = path.join(TMP, 'busy.db');
{
  const d = new DatabaseSync(DBF);
  d.exec('PRAGMA journal_mode = WAL');
  d.exec('CREATE TABLE busy_probe (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT)');
  d.close();
}

/** 起子进程；`ready` 在子进程打印 __READY__ 时 resolve，`done` 在退出时给结果。
 *  `--leak` 模式不需要外部持锁，所以它不会打 __READY__，调用方只等 done（ready 会在超时后自行放行）。 */
const runChild = (env, flags = ['--child']) => {
  let resolveReady;
  const ready = new Promise(r => { resolveReady = r; });
  let buf = '';
  const child = spawn(process.execPath, [SELF, ...flags], {
    cwd: ROOT,
    env: { ...process.env, ...env, DB_FILE: DBF, SEED_ON_START: 'false', BACKUP_ENABLED: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onData = b => {
    buf += b;
    if (/__READY__/.test(buf)) resolveReady();
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const done = new Promise(resolve => child.on('close', code => {
    const m = /__RESULT__(\{.*\})/s.exec(buf);
    let json = null;
    try { json = m ? JSON.parse(m[1]) : null; } catch { json = null; }
    resolve({ code, json, raw: buf.slice(-500) });
  }));
  return { ready, done };
};

/** 父进程持写锁；返回放锁函数（不自动计时——由调用方在收到子进程 READY 之后再决定持多久） */
const holdLock = () => {
  const d = new DatabaseSync(DBF);
  d.exec('PRAGMA busy_timeout = 5000');
  d.exec('BEGIN IMMEDIATE');
  d.exec("INSERT INTO busy_probe (note) VALUES ('lock-holder')");
  return () => { try { d.exec('COMMIT'); } catch { /* 已回滚 */ } d.close(); };
};

console.log('\n\x1b[36mSQLite 并发写：锁等待 / 重试 / 失败边界\x1b[0m');

/* ---------- A：锁在 busy_timeout 内就松，无需重试 ---------- */
{
  const release = holdLock();
  const c = runChild({ DB_BUSY_TIMEOUT_MS: '500', DB_BUSY_RETRIES: '3', DB_BUSY_RETRY_BASE_MS: '40' });
  await c.ready;
  await sleep(100);
  release();
  const r = await c.done;
  ok('A 短锁（100ms < 500ms）：等到锁后写入成功，不靠重试',
    r.code === 0 && r.json?.ok === true && Number(r.json?.stats?.busy_retries) === 0,
    r.json ? `ms=${r.json.ms} retries=${r.json.stats?.busy_retries}` : r.raw);
  ok('A 语句与事务各写入一条',
    (() => { const d = new DatabaseSync(DBF, { readOnly: true }); try { return d.prepare("SELECT COUNT(*) c FROM busy_probe WHERE note IN ('run-outside-tx','inside-tx')").get().c; } finally { d.close(); } })() === 2, '');
}

/* ---------- B：锁持续到 busy_timeout 之后，必须靠重试 ---------- */
{
  const release = holdLock();
  const c = runChild({ DB_BUSY_TIMEOUT_MS: '200', DB_BUSY_RETRIES: '4', DB_BUSY_RETRY_BASE_MS: '50' });
  await c.ready;
  await sleep(700);
  release();
  const r = await c.done;
  ok('B 锁在超时之后才松：重试把它救回来（写入成功）',
    r.code === 0 && r.json?.ok === true, r.json ? `ms=${r.json.ms} retries=${r.json.stats?.busy_retries} exhausted=${r.json.stats?.busy_exhausted}` : r.raw);
  ok('B 确实发生过重试（不是碰巧一次就过）', Number(r.json?.stats?.busy_retries) >= 1, `retries=${r.json?.stats?.busy_retries}`);
  ok('B 期间既没有把重试计入失败（busy_exhausted=0）', Number(r.json?.stats?.busy_exhausted) === 0, `exhausted=${r.json?.stats?.busy_exhausted}`);
}

/* ---------- C：锁一直不松，重试到上限必须快速失败 ---------- */
{
  const release = holdLock();
  const c = runChild({ DB_BUSY_TIMEOUT_MS: '100', DB_BUSY_RETRIES: '1', DB_BUSY_RETRY_BASE_MS: '50' });
  await c.ready;
  const r = await c.done;                 // 子进程自己会在 1 次超时 + 1 次重试后失败，不必等 2 秒
  release();
  ok('C 重试耗尽：如实失败（errcode=5 database is locked），不是静默成功',
    r.json?.ok === false && r.json?.errcode === 5, r.json ? `${r.json.errcode} ${String(r.json.error).slice(0, 60)}` : r.raw);
  ok('C 失败得足够快（1 次超时 + 1 次重试，远小于持锁的 2 秒）',
    Number(r.json?.ms) < 1200, `ms=${r.json?.ms}`);
  ok('C 计入 busy_exhausted（运维据此判断"库外有进程长期持锁"）',
    Number(r.json?.stats?.busy_exhausted) >= 1, `exhausted=${r.json?.stats?.busy_exhausted}`);
}

/* ---------- D：失败的事务整体回滚，不留半截 ---------- */
{
  const d = new DatabaseSync(DBF, { readOnly: true });
  const outside = d.prepare("SELECT COUNT(*) c FROM busy_probe WHERE note = 'run-outside-tx'").get().c;
  const inside = d.prepare("SELECT COUNT(*) c FROM busy_probe WHERE note = 'inside-tx'").get().c;
  d.close();
  ok('D 两轮成功各留下一条语句 + 一条事务记录，C 的失败没有留下半截事务',
    outside === 2 && inside === 2, `outside=${outside} inside=${inside}`);
}

/* ---------- E：事务上下文不许在提交之后继续冒充临界区（交叉复核 #5） ---------- */
{
  const c = runChild({ DB_BUSY_TIMEOUT_MS: '500' }, ['--leak']);
  const r = await c.done;
  ok('E 事务结束后才醒来的浮游任务：排在队列后面执行，读到的是后来那个事务写的值（不是提交前的中间值）',
    r.code === 0 && r.json && !r.json.error && r.json.observed === 'queued',
    r.json ? `observed=${r.json.observed} err=${r.json.error || ''}` : r.raw);
  ok('E 这类"继承了已结束事务上下文"的调用被计数（运维能在 /api/health 的 runtime.db 里看见它）',
    Number(r.json?.orphan) >= 1, `orphan_tx_context=${r.json?.orphan}`);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\nSQLite 撞锁处理自检：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
