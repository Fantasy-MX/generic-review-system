import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import config from '../config.mjs';
import { normParams, nowStr } from '../lib/util.mjs';

/**
 * 数据访问层。业务代码只调用 db.all / db.get / db.run / db.tx / db.exec，
 * 全部使用 `?` 占位符，统一使用 SQLite SQL。
 *
 * 并发语义（重要）：
 *   SQLite  单连接同步执行。若不加约束，一个 `db.tx()` 回调在 `await` 期间，
 *           别的请求的语句会插进同一个连接——既写进别人未提交的事务（对方回滚时被连带抹掉），
 *           又读到别人未提交的数据。这里用「FIFO 队列 + AsyncLocalStorage 事务上下文」
 *           把事务变成真正的临界区：事务体内的语句直接执行（不自等待、支持嵌套加入外层），
 *           事务外的语句一律排队，等临界区结束再跑。
 */

function sqliteAdapter() {
  fs.mkdirSync(path.dirname(config.db.file), { recursive: true });
  const raw = new DatabaseSync(config.db.file);
  const busy = config.db.sqlite;
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  /* 撞锁先等一会儿而不是立刻报错：时长可配（默认 2 秒，理由见 config.db.sqlite 注释——
     SQLite 是同步 API，等太久等于整个事件循环跟着停）。 */
  raw.exec(`PRAGMA busy_timeout = ${Math.max(0, Number(busy?.busyTimeoutMs ?? 2000))}`);

  const prep = sql => raw.prepare(sql);
  const txStore = new AsyncLocalStorage();
  const stats = { statements: 0, transactions: 0, queue_max: 0, wait_ms: 0, wait_max_ms: 0, tx_ms: 0, tx_max_ms: 0, busy_retries: 0, busy_exhausted: 0, orphan_tx_context: 0 };

  /**
   * 是不是"锁被别的进程占着"这类可重试错误。
   * node:sqlite 抛的是 `ERR_SQLITE_ERROR` + `errcode: 5(SQLITE_BUSY)/6(SQLITE_LOCKED)`，
   * message 里是 `database is locked`；三个判据有一个命中就算，避免版本间文案差异把重试漏掉。
   */
  const isBusy = e => {
    if (!e) return false;
    const errcode = Number(e.errcode);
    if (errcode === 5 || errcode === 6) return true;
    const code = String(e.code || '');
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return true;
    return /database( table)? is locked/i.test(String(e.message || ''));
  };

  /**
   * 单个排队任务的重试：只对 BUSY/LOCKED，最多 busyRetries 次，退避 retryBaseMs×2^n + 抖动。
   *
   * **只重做"还没开始干活"的那一次**：语句级失败说明这条语句没执行；事务级失败只有在
   * `BEGIN IMMEDIATE` 就撞锁时才可重做（回调一行都没跑）。事务体执行到一半再撞锁（极少见）
   * 会在 catch 里被打上 `txStarted`，这里见到它就不再重试——重做可能把回调里的
   * 外部副作用（写文件、发通知）做两遍，那比一次失败更难收拾。
   */
  const retryJob = async run => {
    const retries = Math.max(0, Number(busy?.busyRetries ?? 3));
    const base = Math.max(1, Number(busy?.retryBaseMs ?? 60));
    for (let attempt = 0; ; attempt++) {
      try { return await run(); }
      catch (e) {
        if (e?.txStarted || !isBusy(e)) throw e;
        if (attempt >= retries) { stats.busy_exhausted += 1; throw e; }
        stats.busy_retries += 1;
        const wait = base * (2 ** attempt) + Math.floor(Math.random() * base);
        await new Promise(r => setTimeout(r, wait));
      }
    }
  };

  /* FIFO 临界区调度：tail 始终是"最后一个已排队的任务"，新任务挂在它后面 */
  let tail = Promise.resolve();
  let queued = 0;

  /**
   * 现在是不是在**还活着的事务临界区**里。
   *
   * 判据必须是 `ctx.active` 而不是"store 存不存在"（2026-10-22 交叉复核 #5）：
   * `AsyncLocalStorage` 的上下文是被**异步任务继承**的，事务回调里只要有一个 `db.*` 没被 await，
   * 那个浮游任务在 `COMMIT/ROLLBACK` 之后仍然看得见 store。把它当成"还在临界区内"就地执行，
   * 等于让它绕过 FIFO 队列、又不落在任何事务里——并发下它就和别的请求交错读写同一个连接。
   * 现在这种情况改为排队（和其他请求一样等临界区结束），并记一次数供 `/api/health` 看出苗头。
   */
  const inTx = () => {
    const ctx = txStore.getStore();
    if (!ctx) return false;
    if (ctx.active) return true;
    stats.orphan_tx_context += 1;
    return false;
  };

  const schedule = run => {
    if (inTx()) return Promise.resolve(run());          // 已在事务临界区内，直接执行
    queued += 1;
    if (queued > stats.queue_max) stats.queue_max = queued;
    const enqueuedAt = performance.now();
    const job = () => {
      queued -= 1;
      const waited = performance.now() - enqueuedAt;
      stats.wait_ms += waited;
      /* 排队里最久的一次等了多少：平均值看不出"有一次被长事务卡了 3 秒"这种尾延迟 */
      if (waited > stats.wait_max_ms) stats.wait_max_ms = waited;
      return retryJob(run);
    };
    const p = tail.then(job, job);                      // 前一个任务失败不能把队列卡死
    tail = p.then(() => {}, () => {});
    return p;
  };

  const execSync = (kind, sql, params) => {
    stats.statements += 1;
    const st = prep(sql);
    if (kind === 'all') return st.all(...normParams(params)).map(r => ({ ...r }));
    if (kind === 'get') { const r = st.get(...normParams(params)); return r ? { ...r } : null; }
    const r = st.run(...normParams(params));
    return { changes: Number(r.changes ?? 0), lastInsertRowid: r.lastInsertRowid ?? null };
  };

  const adapter = {
    dialect: 'sqlite',
    all: (sql, params = []) => schedule(() => execSync('all', sql, params)),
    get: (sql, params = []) => schedule(() => execSync('get', sql, params)),
    run: (sql, params = []) => schedule(() => execSync('run', sql, params)),
    exec: sql => schedule(() => { stats.statements += 1; raw.exec(sql); }),
    async tx(fn) {
      if (inTx()) return fn(adapter);                   // 嵌套：加入外层事务，不重复 BEGIN
      /* 上下文对象带 `active`，COMMIT/ROLLBACK 后立刻置假：见 inTx() 的注释——
         事务回调里没被 await 的浮游任务会继承这个 store，靠"存不存在"判会在事务结束后还冒充临界区。 */
      const ctx = { active: true };
      return schedule(() => txStore.run(ctx, async () => {
        stats.transactions += 1;
        const started = performance.now();
        /* BEGIN IMMEDIATE 在锁被别的进程占着时会抛 BUSY：此时回调一个字节都没执行，
           排队器的重试是安全的。所以它**放在内层 try 之外**——进到这里之后出的错，
           一律打上 txStarted，重试器不再碰它（见 retryJob 的注释）。 */
        raw.exec('BEGIN IMMEDIATE');
        try {
          const out = await fn(adapter);
          raw.exec('COMMIT');
          return out;
        } catch (e) {
          try { raw.exec('ROLLBACK'); } catch { /* 回滚失败也要把原始错误抛出去 */ }
          if (e && (typeof e === 'object' || typeof e === 'function')) {
            try { e.txStarted = true; } catch { /* 冻结对象之类改不了就算了，宁可少重试 */ }
          }
          throw e;
        } finally {
          ctx.active = false;                           // 这一步之后任何继承到 ctx 的任务都只能排队
          const spent = performance.now() - started;
          stats.tx_ms += spent;
          if (spent > stats.tx_max_ms) stats.tx_max_ms = spent;
        }
      }));
    },
    /** 等队列排空（关连接、重建库前必须调用，否则未完成的语句会打到已关闭的连接上） */
    drain: () => tail.then(() => {}, () => {}),
    dbStats: () => ({
      driver: 'sqlite', statements: stats.statements, transactions: stats.transactions,
      queue: queued, queue_max: stats.queue_max,
      wait_ms: Math.round(stats.wait_ms), wait_max_ms: Math.round(stats.wait_max_ms),
      tx_ms_avg: stats.transactions ? Math.round(stats.tx_ms / stats.transactions) : 0,
      tx_max_ms: Math.round(stats.tx_max_ms),
      /* 撞锁换来的重试次数与"重试到上限仍失败"的次数：两个都该常年为 0；
         一旦增长，说明库外有进程在长期持锁（命令行工具、第二个实例），要去看是谁。 */
      busy_retries: stats.busy_retries, busy_exhausted: stats.busy_exhausted,
      /* 事务结束后才被继承到的上下文触发的 db 调用次数：正常恒为 0。
         增长说明有人在 `db.tx` 回调里起了一个没 await 的库调用（见 inTx 注释）——
         它现在会被安全地排队，但这是代码味道，得按这个数去把出处找出来。 */
      orphan_tx_context: stats.orphan_tx_context,
    }),
    async close() { await adapter.drain(); raw.close(); },
  };
  return adapter;
}

/**
 * 同步 / 异步统一门面：SQLite 走 FIFO 队列（单连接串行执行）。
 * 业务层统一 `await db.all(...)`。
 */
let _db = null;

export async function initDb() {
  if (_db) return _db;
  _db = sqliteAdapter();
  return _db;
}

export const db = new Proxy({}, {
  get(_, prop) {
    if (!_db) throw new Error('数据库尚未初始化，请先调用 initDb()');
    const v = _db[prop];
    return typeof v === 'function' ? v.bind(_db) : v;
  },
  has: () => true,
});

/** 运行时指标（供 /api/health 与压测脚本判定）：适配器没实现就如实返回 null，不编数 */
export function dbStats() { try { return _db?.dbStats ? _db.dbStats() : null; } catch { return null; } }

/**
 * 等数据库队列排空：关连接、重建库、进程退出前必须调用，否则在途语句会打到已关闭的连接上。
 * @returns 是否确认排空（队列里已无待发语句）。关停路径靠这个返回值决定"撤不撤实例心跳"——
 *   原先它没有返回值，`if (drained)` 恒假，于是每次正常关停都保留一条死心跳 30 秒，
 *   另一台实例在这段窗口里做系统回退会被误判成"多实例在线"而拒绝。
 */
export async function drainDb() {
  try {
    if (!_db?.drain) return false;
    await _db.drain();
    return Number(_db.dbStats?.().queue || 0) === 0;
  } catch { return false; /* 排空失败不阻塞退出，但调用方必须知道没排干净 */ }
}

/**
 * 排空并关闭当前连接，把库文件让出来给"换文件"这种操作（系统回退要用）。
 * 与 reset() 的区别：不删文件、不重建，只是断开——文件还在，句柄没了，
 * 于是调用方可以安全地 rename/覆盖库文件，之后再 reopenDb() 接上。
 * @returns 排空+关闭是否干净（false＝还有语句没跑完，调用方必须拒绝换文件，否则会写进半截事务）
 */
export async function closeForSwap() {
  if (!_db) return true;
  try {
    if (_db.drain) await _db.drain();
    await _db.close();
    _db = null;
    return true;
  } catch (e) {
    _db = null;                       // 关不上的句柄留着更危险：宁可当作已断，让下一次操作明确报"未初始化"
    throw new Error(`断开数据库连接失败：${e.message}`);
  }
}

/** 换完文件后重新接上（幂等：已接上就直接返回） */
export async function reopenDb() {
  if (_db) return _db;
  return initDb();
}

/* 实例心跳：恢复换库前据此发现仍在线的其他实例。进程号只用于排障，身份仍以 instance_id 为准。 */
const INSTANCE_HEARTBEAT_INTERVAL_MS = 10_000;
const INSTANCE_HEARTBEAT_FRESH_MS = 30_000;
let heartbeatTimer = null;
let heartbeatStartedAt = null;
let heartbeatInFlight = null;

async function writeInstanceHeartbeat(startedAt, initial = false) {
  const seen = nowStr();
  if (initial) {
    /* 同一部署身份重启时覆盖旧行的 pid/started_at；随后每拍只更新 last_seen。 */
    const updated = await db.run('UPDATE instance_heartbeat SET pid=?, last_seen=?, started_at=? WHERE instance_id=?',
      [process.pid, seen, startedAt, config.instanceId]);
    if (Number(updated?.changes || 0) > 0) return;
    await db.run('INSERT INTO instance_heartbeat (instance_id, pid, last_seen, started_at) VALUES (?,?,?,?)',
      [config.instanceId, process.pid, seen, startedAt]);
    return;
  }
  await db.run('UPDATE instance_heartbeat SET last_seen=? WHERE instance_id=?', [seen, config.instanceId]);
}

/** 应用完成迁移后调用：立即记一拍，之后每 10 秒更新；重复调用不会叠定时器。 */
export async function startInstanceHeartbeat() {
  if (heartbeatTimer) {
    if (heartbeatStartedAt) await writeInstanceHeartbeat(heartbeatStartedAt, true);
    return;
  }
  const startedAt = nowStr();
  await writeInstanceHeartbeat(startedAt, true);
  heartbeatStartedAt = startedAt;
  heartbeatTimer = setInterval(() => {
    if (heartbeatInFlight) return;                 // 单飞：慢库不叠加心跳写
    heartbeatInFlight = writeInstanceHeartbeat(heartbeatStartedAt)
      .catch(e => console.warn(`[heartbeat] 实例心跳更新失败：${e.message}`))
      .finally(() => { heartbeatInFlight = null; });
  }, INSTANCE_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();
}

/** 恢复换库后当前实例的心跳行也被快照替换；只补回本进程身份，不另起定时器。 */
export async function refreshInstanceHeartbeat() {
  if (heartbeatStartedAt) await writeInstanceHeartbeat(heartbeatStartedAt, true);
}

/** 关停或换库前调用：先停定时器并等在途心跳结束，再删除自己的身份。 */
export async function stopInstanceHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  if (heartbeatInFlight) await heartbeatInFlight;
  try {
    await db.run('DELETE FROM instance_heartbeat WHERE instance_id=?', [config.instanceId]);
  } catch (e) {
    /* 连接已经断开时无需再删；否则保留到 30 秒超龄，不能因此阻断进程退出。 */
    if (_db) console.warn(`[heartbeat] 删除实例心跳失败：${e.message}`);
  } finally {
    heartbeatStartedAt = null;
  }
}

/** 返回 30 秒内仍有心跳的其他实例；查询失败必须让恢复拒绝，不能当作“没有其他实例”。 */
export async function liveOtherInstances() {
  const cutoff = nowStr(new Date(Date.now() - INSTANCE_HEARTBEAT_FRESH_MS));
  return db.all('SELECT instance_id, pid, last_seen, started_at FROM instance_heartbeat'
    + ' WHERE instance_id <> ? AND last_seen >= ? ORDER BY last_seen DESC', [config.instanceId, cutoff]);
}

export function schemaPath() {
  return path.join(config.root, 'db', 'schema.sqlite.sql');
}

/** 建表：执行 SQLite schema 文件 */
export async function migrate() {
  const sql = fs.readFileSync(schemaPath(), 'utf8');
  await db.exec(sql);
  const r = { statements: 'file' };
  await ensureColumns();
  await ensureIndexes();
  await rebuildLegacyReviewConstraints();
  await dropLegacyProjectSeqUnique();
  /* 补列/建索引历史上允许失败并只记 warning；启动与恢复不能靠“迁移跑过了”假装结构可用。
     这里回读真实 schema，关键表或列缺失就硬失败，避免带着半套结构接收评审写入。 */
  const runtimeSchema = await validateRuntimeSchema();
  await db.run('UPDATE assign_task SET task_key = NULL WHERE active_key IS NULL AND task_key IS NOT NULL');
  return { ...r, runtime_schema: runtimeSchema };
}

/**
 * 轻量列级升级：CREATE TABLE IF NOT EXISTS 不会给既有表补列，
 * 这里对新增列做幂等 ALTER。
 */
const NEW_COLUMNS = [
  ['account', 'pwd_enc', 'TEXT'],
  ['account', 'department_name', 'TEXT'],
  /* 老库补列也必须是 NOT NULL DEFAULT ''，与新库定义一致；
     裸 TEXT 在 backfillMembers 找不到来源时会留 NULL，破坏"永远非 NULL"的假设。 */
  ['project', 'members_text', "TEXT NOT NULL DEFAULT ''"],
  // 备份租约：跑这份备份的实例身份与心跳时刻（开机收台据此判断"是谁的、还活着吗"）
  ['backup_record', 'run_host', 'TEXT'],
  ['backup_record', 'heartbeat_at', 'TEXT'],
  // 入库顺序号：保留策略要按"最近 keep 份"删，而 created_at 只到秒，同秒内必须靠它定先后
  ['backup_record', 'seq_no', 'INTEGER NOT NULL DEFAULT 0'],
  // 分组的评审窗口：空=沿用届次；建组时把届次的两个时间抄一份，改某一组不会动别的组
  ['review_group', 'review_start', 'TEXT'],
  ['review_group', 'review_end', 'TEXT'],
  // 提交那一刻的生效截止：逾期判定用它，届次/组事后改早不把按期交的分追溯成逾期（2026-11-07 产品决策）
  ['review_submission', 'deadline_at_submit', 'TEXT'],
  // 组内序号：评审对象在该组内的排序位置（1..N），与推荐序号（原始序号）分开，管理员可编辑
  ['project_group_link', 'ordinal', 'INTEGER'],
  // 组顺序：该组在本届次里的排序位置（1..N），管理员在「建组并归组」里拖动调整（判据见 services/group-order.mjs）
  // 注意：这枚列的索引不要写进 schema 文件——schema 是先执行、补列在 ensureColumns 里随后才跑，
  // 旧库上"表已存在、列还没有"时建索引会当场把启动掀掉（见 2026-11-25 交叉检查报告 C-17）。
  ['review_group', 'ordinal', 'INTEGER'],
  // 自动推进暂停：人工回退/解锁时置 1，人工向前推进或重新锁定快照时清 0
  ['batch', 'auto_hold', 'INTEGER NOT NULL DEFAULT 0'],
  // 快照生成时的评分表模板与满分。漂移提示按"记录的 vs 当前启用的"对比，
  // 120→100 这种最该提示的变化不再静默，长期 120 也不会每次都无谓提示
  ['summary_snapshot', 'template_id', 'TEXT'],
  ['summary_snapshot', 'template_total', 'INTEGER'],
  /* 通用评审类型：旧届次先保持 legacy，有效配置由 bootstrap 显式绑定后冻结。 */
  ['batch', 'review_type_code', 'TEXT'],
  ['batch', 'review_type_version_id', 'TEXT'],
  ['batch', 'effective_config_json', 'TEXT'],
  ['batch', 'effective_config_hash', 'TEXT'],
  ['batch', 'workflow_mode', "TEXT NOT NULL DEFAULT 'legacy'"],
  ['review_group', 'stage_id', 'TEXT'],
  ['review_group', 'scope_key', "TEXT NOT NULL DEFAULT 'legacy'"],
  ['project_group_link', 'stage_id', 'TEXT'],
  ['project_group_link', 'scope_key', "TEXT NOT NULL DEFAULT 'legacy'"],
  ['material', 'requirement_code', 'TEXT'],
  ['score_template', 'response_mode', "TEXT NOT NULL DEFAULT 'total_only'"],
  ['score_template', 'version_no', 'INTEGER NOT NULL DEFAULT 1'],
  ['score_template', 'config_hash', 'TEXT'],
  ['score_template', 'source_type_version_id', 'TEXT'],
  ['score_indicator', 'value_type', "TEXT NOT NULL DEFAULT 'number'"],
  ['score_indicator', 'options_json', "TEXT NOT NULL DEFAULT '[]'"],
  ['score_indicator', 'required', 'INTEGER NOT NULL DEFAULT 0'],
  ['batch_stage', 'review_start', 'TEXT'],
  ['batch_stage', 'review_end', 'TEXT'],
  ['review_sheet', 'stage_id', 'TEXT'],
  ['review_sheet', 'template_snapshot_json', "TEXT NOT NULL DEFAULT '{}'"],
  ['review_sheet', 'template_hash', 'TEXT'],
  ['review_submission', 'stage_id', 'TEXT'],
  ['review_submission', 'template_version_no', 'INTEGER'],
  ['review_submission', 'template_snapshot_json', "TEXT NOT NULL DEFAULT '{}'"],
  ['review_submission', 'template_hash', 'TEXT'],
  ['review_submission', 'result_json', "TEXT NOT NULL DEFAULT '{}'"],
  ['review_submission', 'config_hash', 'TEXT'],
  ['review_submission', 'request_id', 'TEXT'],
  ['review_item', 'value_json', 'TEXT'],
  ['assign_task', 'stage_id', 'TEXT'],
  ['assign_task', 'round_no', 'INTEGER NOT NULL DEFAULT 0'],
  ['assign_task', 'task_key', 'TEXT'],
  ['summary_snapshot', 'stage_id', 'TEXT'],
  ['summary_snapshot', 'strategy_version', 'INTEGER NOT NULL DEFAULT 1'],
  ['summary_snapshot', 'config_json', "TEXT NOT NULL DEFAULT '{}'"],
  ['summary_snapshot', 'input_hash', 'TEXT'],
  ['summary_snapshot', 'scope_key', "TEXT NOT NULL DEFAULT 'legacy'"],
  ['summary_row', 'result_json', "TEXT NOT NULL DEFAULT '{}'"],
  ['import_job', 'profile_code', 'TEXT'],
  ['import_job', 'config_hash', 'TEXT'],
  ['import_job_item', 'payload_json', "TEXT NOT NULL DEFAULT '{}'"],
  /* 旧代码仍只写 id/title/applied_at；默认值保证升级期间可同时读写。 */
  ['schema_migration', 'kind', "TEXT NOT NULL DEFAULT 'data'"],
  ['schema_migration', 'checksum', 'TEXT'],
  ['schema_migration', 'status', "TEXT NOT NULL DEFAULT 'applied'"],
];

/**
 * 已废弃的列与表：上线过的库不会因为有新 schema 就自己变瘦，
 * `CREATE TABLE IF NOT EXISTS` 对既有表什么都不做，所以删列/删表必须显式执行一次。
 * 判定按 SQLite pragma 现读现删，幂等。
 * 这些列存的是"成果关键词/曾获奖励/分类名称/起止与申请时间/教改项目清单/工号手机号"等
 * 已从系统移除的信息（正文四章节整张 project_section 表同理），删除是不可逆的：
 * 保留一份字段却没有任何界面读写，只会让下一个人以为它还有用。
 */
const DROP_COLUMNS = [
  ['project', 'category_name'], ['project', 'member_total'], ['project', 'unit_total'],
  ['project', 'first_member_no'], ['project', 'first_member_phone'], ['project', 'recommend_unit_fill'],
  ['project', 'is_joint'], ['project', 'reform_count'], ['project', 'keywords'],
  ['project', 'prize_items'], ['project', 'reform_projects'],
  ['project', 'start_time'], ['project', 'finish_time'], ['project', 'apply_time'],
  /* 完成人的敏感个人信息：出生年月、手机、邮箱、家庭地址、曾获奖励与受处分情况。
     等保二级"个人信息保护"要的是采集最小化——评审与回避只用**姓名与单位**，
     而这七列既没有任何界面读写（前端 grep 零命中）、汇总表导入通道也从不写它们
     （xlsx-import 只落序号与姓名），留着只会让人以为"申报明细需要它们"。
     兄弟系统导出的 41 列模板**列数与列名一律不动**（否则官方表导入不了），
     只是这几列解析后丢弃。 */
  ['project_member', 'birth'], ['project_member', 'phone'], ['project_member', 'mobile'],
  ['project_member', 'email'], ['project_member', 'address'],
  ['project_member', 'awards'], ['project_member', 'punishments'],
];
const DROP_TABLES = ['project_section', 'category_dict'];

/** 届次参数里的废弃键：删列之后还留着上限配置，参数页就会出现"能改但没人用"的项 */
const DROP_PARAM_KEYS = ['keyword_max', 'section1_max_chars', 'section2_max_chars', 'section3_max_chars', 'section4_max_chars', 'reform_project_max'];

async function hasColumn(table, column) {
  const cols = (await db.all(`SELECT * FROM pragma_table_info('${table}')`)).map(c => c.name);
  return cols.includes(column);
}

async function hasTable(table) {
  const rows = await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name = ?", [table]);
  return rows.length > 0;
}

/* 业务代码无分支兼容的关键运行时结构。这里只列“缺了就不能安全接请求”的表与列，
   不代表完整 schema 清单。 */
const RUNTIME_SCHEMA_REQUIREMENTS = {
  account: ['id', 'role', 'department_name', 'status'],
  batch_manager: ['batch_id', 'account_id', 'relation'],
  batch_stage: ['id', 'batch_id', 'stage_key', 'ordinal', 'status'],
  stage_decision: ['id', 'batch_id', 'stage_id', 'project_id'],
  assign_task: ['id', 'batch_id', 'project_id', 'expert_id', 'active_key', 'stage_id', 'round_no', 'task_key'],
  review_group: ['id', 'batch_id', 'name', 'stage_id', 'scope_key', 'ordinal'],
  project_group_link: ['id', 'project_id', 'group_id', 'stage_id', 'scope_key', 'ordinal'],
  review_sheet: ['id', 'task_id', 'stage_id', 'template_snapshot_json'],
  review_submission: ['id', 'sheet_id', 'ver_no', 'stage_id', 'current_key', 'template_snapshot_json', 'request_id'],
  summary_snapshot: ['id', 'batch_id', 'seq_no', 'stage_id', 'scope_key', 'strategy_version', 'config_json'],
  backup_record: ['id', 'status', 'run_host', 'heartbeat_at', 'seq_no', 'day_key'],
  instance_heartbeat: ['instance_id', 'pid', 'last_seen', 'started_at'],
};

/** 迁移后回读关键 runtime schema；启动和恢复换库后的 migrate() 共用这一道硬闸。 */
export async function validateRuntimeSchema() {
  const missing = [];
  for (const [table, columns] of Object.entries(RUNTIME_SCHEMA_REQUIREMENTS)) {
    if (!await hasTable(table)) {
      missing.push({ table, column: '*' });
      continue;
    }
    for (const column of columns) {
      if (!await hasColumn(table, column)) missing.push({ table, column });
    }
  }
  if (missing.length) {
    const detail = missing.map(x => x.column === '*' ? `${x.table}（整表缺失）` : `${x.table}.${x.column}`).join('、');
    const error = new Error(`运行时数据库结构不完整，已拒绝启动或恢复：${detail}。请检查迁移日志并修复后重试`);
    error.code = 'RUNTIME_SCHEMA_INVALID';
    error.details = missing;
    throw error;
  }
  return {
    tables: Object.keys(RUNTIME_SCHEMA_REQUIREMENTS).length,
    columns: Object.values(RUNTIME_SCHEMA_REQUIREMENTS).reduce((n, cols) => n + cols.length, 0),
  };
}

/**
 * 迁移里"该做而没做成"的事（2026-10-22 交叉复核 #13）。
 *
 * 原先补列/删列失败只 `console.warn` 一句就过去。对补列那还只是"少一列"，
 * 对**删列**却是要命的：被删的是完成人的手机、邮箱、住址等已移除的敏感列，
 * 等保自查问的是"这些列现在库里到底还在不在"，而一句只在启动日志里的 warn 谁都不会去翻。
 * 所以现在删完立刻**回读 schema 复核**，凡"以为删了其实还在"的一律记到这里，
 * 由 `/api/health` 的 `schema_warnings` 如实回显（装机验收与外部监控都看得见）。
 */
const migrationIssues = [];
export const schemaWarnings = () => migrationIssues.map(x => ({ ...x }));

/**
 * members_text 补列之后，把既有数据搬进来：
 * 「成果完成人」现在是一条按序拼接的姓名串（张三、李四、王五），
 * 老库里的完成人姓名存在 project_member 表，逐条按 ordinal 拼一次就不丢信息。
 * 一次性回填（只处理 members_text 仍为空的行），所以重复执行 migrate() 不会覆盖管理员后来手改的内容。
 */
async function backfillMembers() {
  let rows;
  try {
    rows = await db.all("SELECT id, first_member_name FROM project WHERE members_text IS NULL OR members_text = ''");
  } catch { return; }                       // 老库还没有 project_member / 表尚未建好：跳过，导入时会写全
  for (const p of rows) {
    let names = [];
    try {
      names = (await db.all('SELECT name FROM project_member WHERE project_id = ? AND name IS NOT NULL AND name <> ? ORDER BY ordinal LIMIT 10', [p.id, '']))
        .map(r => String(r.name).trim()).filter(Boolean);
    } catch { names = []; }
    if (!names.length && p.first_member_name) names = [String(p.first_member_name).trim()];
    if (!names.length) continue;
    await db.run('UPDATE project SET members_text = ? WHERE id = ?', [names.join('、'), p.id]);
  }
}

async function ensureColumns() {
  /* 每次跑迁移都重新攒：一次进程里 migrate() 可能被调用多次（开机、reset），
     上一轮的结论不该在这轮还挂着——列可能已经被后来那次删掉了。 */
  migrationIssues.length = 0;
  for (const [table, column, sqliteType] of NEW_COLUMNS) {
    try {
      if (await hasColumn(table, column)) continue;
      await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${sqliteType}`);
      if (table === 'project' && column === 'members_text') await backfillMembers();
    } catch (e) {
      console.warn(`[migrate] 补列 ${table}.${column} 跳过：${e.message}`);
      migrationIssues.push({ type: 'add_column', table, column, reason: String(e.message || e).slice(0, 200) });
    }
  }
  for (const [table, column] of DROP_COLUMNS) {
    try {
      if (!await hasColumn(table, column)) continue;                    // 已经不在了：这条本来就是幂等的
      await db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      /* 删完**回读复核**：SQLite 的 DROP COLUMN 在建了索引/视图引用该列时会直接失败，
         而失败被上面那句 catch 拦住之前，"已经删掉了"这个假象来自 SQL 本身不报错的情况
         （老版本 SQLite 会把整表重建失败当成成功）。敏感列在不在，只认 schema 的实际回答。 */
      if (await hasColumn(table, column)) {
        console.warn(`[migrate] 删列 ${table}.${column} 执行后仍在库里`);
        migrationIssues.push({ type: 'drop_column_kept', table, column,
          reason: '删除语句执行完但该列仍存在，多半是 SQLite 版本过旧或该列被索引/视图引用' });
      }
    } catch (e) {
      console.warn(`[migrate] 删列 ${table}.${column} 跳过：${e.message}`);
      migrationIssues.push({ type: 'drop_column_failed', table, column, reason: String(e.message || e).slice(0, 200) });
    }
  }
  for (const t of DROP_TABLES) {
    try {
      await db.exec(`DROP TABLE IF EXISTS ${t}`);
      const left = await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name = ?", [t]);
      if (left?.length) {
        console.warn(`[migrate] 删表 ${t} 执行后仍在库里`);
        migrationIssues.push({ type: 'drop_table_kept', table: t, column: '',
          reason: 'DROP TABLE 执行完但该表仍存在' });
      }
    } catch (e) { console.warn(`[migrate] 删表 ${t} 跳过：${e.message}`); migrationIssues.push({ type: 'drop_table_failed', table: t, column: '', reason: String(e.message || e).slice(0, 200) }); }
  }
  try {
    for (const k of DROP_PARAM_KEYS) await db.run('DELETE FROM batch_param WHERE param_key = ?', [k]);
  } catch (e) { console.warn(`[migrate] 清理废弃届次参数跳过：${e.message}`); }
}

/**
 * 依赖"后补列"的索引：不能写进建表脚本。
 * 老库执行 schema 文件时，`ordinal` 还没被 ensureColumns 补上，`CREATE INDEX (group_id, ordinal)`
 * 会以 `no such column` 让整份 schema 失败；所以这类索引统一在补列之后幂等创建。
 */
const NEW_INDEXES = [
  /* 组内序号排序键：待评列表 / 工作台位置 / 导出都按 (group_id, ordinal) 取序 */
  { table: 'project_group_link', name: 'idx_link_group_ordinal', cols: '(group_id, ordinal)' },
  /* 组顺序排序键：分组页卡片、各组下拉、看板分组行与专家端分组先后都按 (batch_id, ordinal) 取序。 */
  { table: 'review_group', name: 'idx_group_batch_ordinal', cols: '(batch_id, ordinal)' },
  /* 阶段、配置快照与任务组合索引：全部放在补列之后，旧库执行 schema 时不会因缺列失败。 */
  { table: 'review_type_version', name: 'idx_type_version_status', cols: '(type_code, status, version_no)' },
  { table: 'batch_stage', name: 'idx_stage_batch_ordinal', cols: '(batch_id, status, ordinal, round_no)' },
  { table: 'batch_stage_history', name: 'idx_stage_history_batch', cols: '(batch_id, created_at)' },
  { table: 'project_field_value', name: 'idx_field_project', cols: '(project_id, field_key)' },
  { table: 'review_group', name: 'idx_group_stage_scope', cols: '(batch_id, stage_id, scope_key)' },
  { table: 'project_group_link', name: 'idx_link_stage_project', cols: '(stage_id, project_id)' },
  { table: 'project_group_link', name: 'idx_link_project_stage', cols: '(project_id, stage_id)' },
  { table: 'material', name: 'idx_material_requirement', cols: '(project_id, requirement_code)' },
  { table: 'score_template', name: 'idx_template_type_version', cols: '(batch_id, source_type_version_id, version_no)' },
  { table: 'review_sheet', name: 'idx_sheet_stage', cols: '(stage_id, batch_id)' },
  { table: 'review_submission', name: 'idx_sub_stage_template', cols: '(stage_id, template_version_no, batch_id)' },
  { table: 'review_submission', name: 'uq_sub_sheet_request', unique: true, cols: '(sheet_id, request_id)' },
  { table: 'assign_task', name: 'idx_task_stage_round', cols: '(stage_id, round_no, batch_id)' },
  { table: 'assign_task', name: 'idx_task_batch_stage_status', cols: '(batch_id, stage_id, status)' },
  { table: 'summary_snapshot', name: 'idx_summary_stage_strategy', cols: '(stage_id, strategy_version, batch_id)' },
  { table: 'summary_snapshot', name: 'idx_summary_scope', cols: '(batch_id, scope_key, stage_id)' },
  {
    table: 'summary_snapshot', name: 'uq_summary_batch_scope_stage_seq', unique: true,
    cols: "(batch_id, COALESCE(group_id, ''), COALESCE(stage_id, 'legacy'), seq_no)",
  },
  { table: 'import_job', name: 'idx_import_profile', cols: '(batch_id, profile_code)' },
  /* legacy 的 NULL stage 统一落到 'legacy'，既保留旧唯一性又允许同一项目进入不同阶段。 */
  {
    table: 'project_group_link', name: 'uq_link_project_stage', unique: true,
    cols: "(project_id, COALESCE(stage_id, 'legacy'))",
  },
  {
    table: 'review_group', name: 'uq_group_batch_stage_name', unique: true,
    cols: "(batch_id, COALESCE(stage_id, 'legacy'), name)",
  },
  /* task_key 为空的历史任务回退到唯一 id；非空 task_key 仍全局唯一。 */
  {
    table: 'assign_task', name: 'uq_task_key', unique: true,
    cols: '(COALESCE(task_key, id))',
  },
];

async function ensureIndexes() {
  for (const { table, name, cols, unique } of NEW_INDEXES) {
    try {
      await db.exec(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${name} ON ${table}${cols}`);
    } catch (e) {
      console.warn(`[migrate] 建索引 ${name} 跳过：${e.message}`);
      migrationIssues.push({ type: 'add_index', table, column: name, reason: String(e.message || e).slice(0, 200) });
    }
  }
}

/**
 * 旧 CHECK / UNIQUE 的 SQLite 受控重建。
 *
 * SQLite 不能 ALTER 掉表级约束，这里在**同一事务内克隆表**（project__review_rebuild），
 * 按 pragma_table_info 显式列拷贝，核对行数后再换名，并原样恢复普通索引与触发器。
 * 运行前务必在库副本演练；PRAGMA foreign_keys=OFF 明确放在事务外，避免父表 DROP 级联删数据。
 */
async function rebuildLegacyReviewConstraints() {
  const quote = name => `"${String(name).replace(/"/g, '""')}"`;
  const tableSql = async table => String((await db.get(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [table]))?.sql || '');
  const uniqueIndexes = async (table, columns) => {
    const rows = await db.all(`SELECT * FROM pragma_index_list('${table}')`);
    const names = [];
    for (const row of rows) {
      if (Number(row.unique) !== 1) continue;
      const info = await db.all(`SELECT * FROM pragma_index_info('${String(row.name).replace(/'/g, "''")}')`);
      const actual = info.map(c => c.name);
      if (actual.length === columns.length && actual.every((c, i) => c === columns[i])) names.push(String(row.name));
    }
    return names;
  };
  const cleanDdl = ddl => ddl
    .replace(/,(\s*),/g, '$1')
    .replace(/,\s*\)(\s*(?:WITHOUT\s+ROWID|STRICT)?\s*)$/i, ')$1');

  const transforms = {
    account: ddl => ddl.replace(
      /CHECK\s*\(\s*role\s+IN\s*\(\s*'admin'\s*,\s*'expert'\s*\)\s*\)/i,
      "CHECK (role IN ('admin','department_admin','expert'))"),
    material: ddl => ddl.replace(
      /CHECK\s*\(\s*kind\s+IN\s*\(\s*'application'\s*,\s*'annex'\s*\)\s*\)/i,
      "CHECK (kind IN ('application','annex','other'))"),
    assign_task: ddl => cleanDdl(ddl.replace(
      /CHECK\s*\(\s*active_key\s+IS\s+NULL\s+OR\s*active_key\s*=\s*project_id\s*\|\|\s*':'\s*\|\|\s*expert_id\s*\)/i, '')),
    summary_snapshot: ddl => cleanDdl(ddl
      .replace(/CHECK\s*\(\s*strategy\s+IN\s*\(\s*'plain_avg'\s*,\s*'drop_high_low'\s*\)\s*\)/i,
        "CHECK (strategy IN ('plain_avg','drop_high_low','vote','recommendation','consensus'))")
      .replace(/,?\s*(?:constr[a-z]+\s+["'`\w]+\s+)?UNIQUE\s*\(\s*batch_id\s*,\s*group_id\s*,\s*seq_no\s*\)/i, '')),
    score_template: ddl => ddl.replace(/CHECK\s*\(\s*total_score\s*>\s*0(?:\.0*)?\s*\)/i, 'CHECK (total_score >= 0)'),
    project_group_link: ddl => cleanDdl(ddl
      .replace(/(\bproject_id\s+TEXT\s+NOT\s+NULL\s+)\s*UNIQUE\b/i, '$1')
      .replace(/,?\s*(?:constr[a-z]+\s+["'`\w]+\s+)?UNIQUE\s*\(\s*project_id\s*\)/i, '')),
    review_group: ddl => cleanDdl(ddl.replace(
      /,?\s*(?:constr[a-z]+\s+["'`\w]+\s+)?UNIQUE\s*\(\s*batch_id\s*,\s*name\s*\)/i, '')),
  };

  const uniqueTargets = {
    project_group_link: ['project_id'],
    review_group: ['batch_id', 'name'],
    summary_snapshot: ['batch_id', 'group_id', 'seq_no'],
  };
  const specs = [];
  for (const [table, transform] of Object.entries(transforms)) {
    const ddl = await tableSql(table);
    if (!ddl) continue;
    const targetColumns = uniqueTargets[table];
    const targetIndexes = targetColumns ? await uniqueIndexes(table, targetColumns) : [];
    if (targetColumns && !targetIndexes.length) continue;
    const changed = transform(ddl);
    if (changed === ddl && !targetColumns) continue;
    const temp = `${table}__review_rebuild`;
    const rebuilt = changed.replace(
      new RegExp(`^create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?["'\x60]?${table}\\b["'\x60]?`, 'i'),
      `CREATE TABLE ${quote(temp)}`);
    if (!rebuilt.includes(`CREATE TABLE ${quote(temp)}`)) throw new Error(`未能构造 ${table} 的重建语句`);
    specs.push({
      table, temp, ddl: rebuilt,
      skipIndexes: new Set(targetColumns ? targetIndexes : []),
    });
  }
  if (!specs.length) return { rebuilt: [], tables: 0 };

  await db.exec('PRAGMA foreign_keys = OFF');
  try {
    await db.tx(async tx => {
      for (const spec of specs) {
        const columns = (await tx.all(`SELECT * FROM pragma_table_info('${spec.table}')`)).map(c => c.name);
        if (!columns.length) throw new Error(`${spec.table} 重建前没有可拷贝的列`);
        const list = columns.map(quote).join(', ');
        const before = Number((await tx.get(`SELECT COUNT(*) AS c FROM ${quote(spec.table)}`))?.c || 0);
        const indexSqls = (await tx.all(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL", [spec.table]))
          .filter(r => !spec.skipIndexes.has(String(r.name))).map(r => String(r.sql));
        const triggerSqls = (await tx.all(
          "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql IS NOT NULL", [spec.table]))
          .map(r => String(r.sql));
        await tx.exec(spec.ddl);
        await tx.exec(`INSERT INTO ${quote(spec.temp)} (${list}) SELECT ${list} FROM ${quote(spec.table)}`);
        const after = Number((await tx.get(`SELECT COUNT(*) AS c FROM ${quote(spec.temp)}`))?.c || 0);
        if (after !== before) throw new Error(`${spec.table} 重建行数不一致（${before} → ${after}），已回滚`);
        await tx.exec(`DROP TABLE ${quote(spec.table)}`);
        await tx.exec(`ALTER TABLE ${quote(spec.temp)} RENAME TO ${quote(spec.table)}`);
        for (const sql of [...indexSqls, ...triggerSqls]) await tx.exec(sql);
      }
      const bad = await tx.all('PRAGMA foreign_key_check');
      if (bad?.length) throw new Error(`评审约束重建后外键校验未通过（${bad.length} 条），已回滚`);
    });
  } finally {
    await db.exec('PRAGMA foreign_keys = ON');
  }
  const fk = await db.get('PRAGMA foreign_keys');
  if (Number(fk?.foreign_keys ?? 0) !== 1) throw new Error('评审约束重建后 foreign_keys 未恢复为 ON');
  const rebuilt = specs.map(s => s.table);
  console.log(`[migrate] 已受控重建 SQLite 评审约束：${rebuilt.join('、')}`);
  return { rebuilt, tables: rebuilt.length };
}

/**
 * 存量库移除 project(batch_id, recommend_seq) 唯一约束。
 *
 * 推荐序号是「单位内部」的相对排序，不同评审对象之间允许重复；建表脚本已不再声明该约束，
 * 但 `CREATE TABLE IF NOT EXISTS` 对既有表什么都不做，老库必须显式拆掉。
 *  · SQLite 不能 DROP 表级 UNIQUE：按 sqlite_master 里的建表语句去掉 UNIQUE 后重建表，
 *    整段在一个事务里完成（外键临时关闭，重建完做一次 foreign_key_check），失败即回滚。
 * 幂等：约束不在时立即返回，不会每次启动都重建表。
 */
async function dropLegacyProjectSeqUnique() {
  /* 判定一律按"唯一索引的列集合是不是 batch_id + recommend_seq"，不看列序：
     列序恰好相反的写法同样是这条约束，按顺序比会静默放过。 */
  const sqliteSeqUniqueIndexes = async () => {
    const list = await db.all("SELECT * FROM pragma_index_list('project')");
    const out = [];
    for (const ix of list) {
      if (Number(ix.unique) !== 1) continue;
      const idxName = String(ix.name || '').replace(/'/g, "''");
      const cols = (await db.all(`SELECT * FROM pragma_index_info('${idxName}')`)).map(c => c.name);
      if (cols.length === 2 && cols.includes('batch_id') && cols.includes('recommend_seq')) out.push(String(ix.name || ''));
    }
    return out;
  };

  const target = await sqliteSeqUniqueIndexes();
  if (!target.length) return false;
  const targetSet = new Set(target);

  const tableRow = await db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='project'");
  const ddl0 = String(tableRow?.sql || '');
  if (!ddl0) return false;
  /* 只搬普通索引：若老库把这条约束写成显式 UNIQUE INDEX，原样重建等于把约束原地装回去 */
  const indexSqls = (await db.all(
    "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='project' AND sql IS NOT NULL"))
    .filter(r => !targetSet.has(String(r.name))).map(r => String(r.sql));
  let ddl = ddl0.replace(/,?\s*unique\s*\(\s*(?:batch_id\s*,\s*recommend_seq|recommend_seq\s*,\s*batch_id)\s*\)/i, '');
  if (ddl === ddl0) {
    /* 老库把约束写成显式 UNIQUE INDEX 时，建表语句里本就没有 UNIQUE 子句——
       直接删索引即可，不必重建表（重建反而会把那条唯一索引原样搬回去）。 */
    for (const name of target) await db.exec(`DROP INDEX "${String(name).replace(/"/g, '""')}"`);
    const left = await sqliteSeqUniqueIndexes();
    if (left.length) {
      console.warn(`[migrate] 拆 project(batch_id, recommend_seq) 唯一索引后仍存在：${left.join('、')}`);
      migrationIssues.push({ type: 'drop_project_seq_unique_kept', table: 'project', column: 'recommend_seq',
        reason: `删除唯一索引执行后仍存在（${left.join('、')}），推荐序号仍无法重复` });
    } else {
      console.log('[migrate] 已移除 project(batch_id, recommend_seq) 唯一索引：推荐序号改为单位内部相对排序');
    }
    return true;
  }
  /* 表名可能带引号：老库经 `ALTER TABLE ... RENAME TO project` 之后，sqlite_master 里存的是
     `CREATE TABLE "project" (...)`；只认不带引号的写法会在这里抛"未能构造重建语句"而中止启动迁移。 */
  ddl = ddl.replace(/^create table\s+(?:if not exists\s+)?["'\x60]?project\b["'\x60]?/i, 'CREATE TABLE project__rebuild');
  if (!ddl.includes('CREATE TABLE project__rebuild')) throw new Error('未能构造 project 重建语句');

  /* 关外键后再重建：DROP TABLE 父表时若外键仍开着，SQLite 会级联删子表数据 */
  await db.exec('PRAGMA foreign_keys = OFF');
  try {
    await db.tx(async t => {
      /* 行数前后都在事务里取：备份回退会在线重跑 migrate()，事务外取基准会被并发插入带偏 */
      const before = Number((await t.get('SELECT COUNT(*) AS c FROM project'))?.c || 0);
      await t.exec(ddl);
      await t.exec('INSERT INTO project__rebuild SELECT * FROM project');
      const after = Number((await t.get('SELECT COUNT(*) AS c FROM project__rebuild'))?.c || 0);
      if (after !== before) throw new Error(`project 重建行数不一致（${before} → ${after}），已回滚`);
      await t.exec('DROP TABLE project');
      await t.exec('ALTER TABLE project__rebuild RENAME TO project');
      for (const sql of indexSqls) await t.exec(sql);
      const bad = await t.all('PRAGMA foreign_key_check');
      if (bad?.length) throw new Error('project 重建后外键校验未通过，已回滚');
    });
  } finally {
    await db.exec('PRAGMA foreign_keys = ON');
  }
  /* 回读复核：约束是否真的没了，只认库的回答，不认"重建语句执行过"这个假象 */
  const left = await sqliteSeqUniqueIndexes();
  if (left.length) {
    console.warn(`[migrate] 拆 project(batch_id, recommend_seq) 唯一约束后仍存在：${left.join('、')}`);
    migrationIssues.push({ type: 'drop_project_seq_unique_kept', table: 'project', column: 'recommend_seq',
      reason: `重建 project 后唯一索引仍在（${left.join('、')}），推荐序号仍无法重复` });
  } else {
    console.log('[migrate] 已移除 project(batch_id, recommend_seq) 唯一约束：推荐序号改为单位内部相对排序');
  }
  return true;
}

export async function reset() {
  await db.close();
  _db = null;
  for (const suffix of ['', '-wal', '-shm']) {
    const f = config.db.file + suffix;
    if (fs.existsSync(f)) fs.rmSync(f);
  }
  await initDb();
  return migrate();
}
