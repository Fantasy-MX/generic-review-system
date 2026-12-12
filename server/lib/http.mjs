import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { db } from '../db/index.mjs';
import { handleError, ApiError, isUniqueClash, badRequest } from './errors.mjs';
import { newId, nowStr, j, js, toStrictNum, sha256 } from './util.mjs';
import { noteWriteDenied } from './audit.mjs';

/**
 * async 包装：Express 4 不自动捕获 Promise reject。
 * 顺带承担"被拒的写操作要留痕"——判据与理由只在 `audit.mjs` 的 `noteWriteDenied()` 一处，
 * 这条通道同时被 `lib/auth.mjs` 的两道 403 复用（权限判定、强制改密闸）。
 */
export const h = fn => async (req, res, next) => {
  try { await fn(req, res, next); }
  catch (e) {
    const { status, code, message, ...extra } = handleError(e, req);
    if (status === 403) Promise.resolve(noteWriteDenied(req, code, message)).catch(() => { /* 留痕失败不改变这次拒绝的答复 */ });
    /* 响应头已发出后不能再走一次 status().json()：那会抛 ERR_HTTP_HEADERS_SENT，
       把一次普通的响应流异常升级成 unhandledRejection。此时只剩断开连接，
       由客户端按下载/预览失败处理；错误编号与日志已经由 handleError 留下。 */
    if (res.headersSent || res.writableEnded) { res.destroy?.(); return; }
    res.status(status).json({ error: code || (e instanceof ApiError ? e.code : 'INTERNAL'), message, ...extra });
  }
};

export const ok = (res, data = {}) => res.json({ ok: true, ...data });

/** CSV 文本统一防公式注入；number 原样保留，数值列不会被加单引号。 */
export function csvCell(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value ?? '');
  const safe = /^[=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}
export const csvRow = row => row.map(csvCell).join(',');

/**
 * L7：严格整数入参。util 的 toInt 走 parseInt，`'12abc'`→12、`'1.9'`→1 都是静默改写，
 * 用在分页/去极值时"少扣一个高分"或"翻到别的页"都没人察觉。这里基于 toStrictNum
 * （只认肉眼就是一个数的字符串）加 Number.isInteger 判整，非法值一律 400 中文提示；
 * 留空/undefined 仍回落默认值，合法数字字符串（含负数、带前导零）行为不变。
 */
export function toStrictInt(v, d = 0, label = '参数') {
  if (v === undefined || v === null || v === '') return d;
  const n = toStrictNum(v);
  if (n === null || !Number.isInteger(n)) throw badRequest(`${label}必须是整数`);
  return n;
}

/** 列表分页与排序：白名单防注入 */
export function pageOf(req, defSize = 20, max = 200) {
  const page = Math.max(1, toStrictInt(req.query.page, 1, '页码'));
  const size = Math.min(max, Math.max(1, toStrictInt(req.query.size, defSize, '每页条数')));
  const offset = (page - 1) * size;
  if (!Number.isSafeInteger(offset)) throw badRequest('页码过大，请缩小页码后重试');
  return { page, size, offset };
}

export function orderBy(req, allow, def) {
  const key = String(req.query.sort || '');
  const dir = String(req.query.dir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  if (!allow.includes(key)) return def;
  return `${key} ${dir}`;
}

/**
 * LIKE 关键词包装：管理员输入什么就该按字面量搜什么。
 * 老写法只剥掉 %（保留 _ 让审计页能按动作名 expert.view_credential 这类筛），
 * 结果是两个副作用：% 被静默删掉（搜 "100%" 实际搜的是 "100"，命中范围反而变大），
 * 而 _ 仍是单字通配（搜 "A_B" 会把 "AXB" 也捞出来）。
 * 这里改成标准 SQL 的 ESCAPE '!'：三种方言一致的写法，%、_、! 全部按字面量匹配。
 */
export const like = v => `%${String(v ?? '').replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_')}%`;

/**
 * 幂等：写请求带 X-Request-Id（前端自动生成 UUID）。
 * 同 request_id 重复命中直接回放首次结果，避免并发或重试产生脏数据。
 * 回放前必须核对 scope：仅按 request_id 全局命中会让"换了参数重发同一请求号"
 * 被当成同一操作返回旧结果，属于静默错误，排查代价极高。
 * 顺带做一次过期键清理（默认 7 天），避免这张表只增不减。
 *
 * **占位先行**（不是"查一下没有就跑"）：这张表 request_id 是主键，
 * 早先的写法是 get → handler → INSERT，两个同请求号的并发请求都通不过判重、
 * 各自把业务跑了一遍，第二条在 INSERT 上撞主键——用户看到的是"系统处理出错（编号 …）"，
 * 而这条通道存在的意义恰恰是"重复请求不该重复执行"。现在先 INSERT 一条 `__pending` 占位：
 *   · 抢到占位 = 我是首次，正常执行，跑完把结果写回去；业务失败则删掉占位，不挡"改一下再提交"；
 *   · 没抢到 = 有人正在用同一个请求号提交，等它的结果（上限 5 秒）再回放，
 *     对方失败撤了占位就自己接手，等不到就明确回 409"同样的提交正在处理中"。
 */
/* 占位标记用一段"不是合法 JSON 对象"的裸串，而不是 `{"__pending":1}`：
   业务结果本身就可能是 null / {} / {ok:true}，拿对象里的某个键当"还在处理中"的记号，
   迟早会把一个真的空结果误判成没结果（然后让后到的请求白等 5 秒再吃一句 409）。 */
const PENDING = '__pending__';
const WAIT_MS = 5000;
const WAIT_STEP_MS = 50;

/**
 * L6：进程内短期回放缓存，只兜"结果写回 DB 失败 + 紧邻重试"这一条缝。
 * 旧做法写回失败就删占位，同请求号再交一次会真的把业务重跑一遍（建号、快照、批量提交都可能出两份）。
 * 这里在写回失败时按 `request_id + scope` 缓存成功结果 60 秒，重试直接回放同一份答复；
 * 超过 60 秒、或换进程重试，仍回 DB 幂等表处理（那张表才是跨进程权威）。
 * 选缓存而不是"保留占位回 409"：业务已经成功时回 409 会让调用方误判为没成功，
 * 而缓存回放与正常的 DB 回放返回同一形状的结果，语义一致。
 */
const REPLAY_CACHE_TTL_MS = 60000;
const REPLAY_CACHE_MAX = 512;
const REPLAY_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const replayCache = new Map();
let replayCacheBytes = 0;
const replayKey = (rid, scope) => `${rid}\u0000${scope}`;
function cacheReplay(key, result) {
  let bytes = 0;
  try { bytes = Buffer.byteLength(JSON.stringify(result ?? null)); } catch { return; }
  if (bytes > REPLAY_CACHE_MAX_BYTES) return;
  const old = replayCache.get(key);
  if (old) { replayCacheBytes -= old.bytes; replayCache.delete(key); }
  replayCache.set(key, { result: result ?? null, at: Date.now(), bytes });
  replayCacheBytes += bytes;
  while (replayCache.size > REPLAY_CACHE_MAX || replayCacheBytes > REPLAY_CACHE_MAX_BYTES) {
    const first = replayCache.keys().next().value;
    const victim = replayCache.get(first);
    replayCache.delete(first);
    replayCacheBytes -= victim?.bytes || 0;
  }
}
function replayFromCache(key) {
  const hit = replayCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= REPLAY_CACHE_TTL_MS) { replayCache.delete(key); replayCacheBytes -= hit.bytes || 0; return null; }
  return { ...(hit.result || {}), replayed: true };
}

/**
 * 请求体的稳定指纹（scope 的一部分，2026-10-22 交叉复核 #4）。
 *
 * 只按"方法 + 路径"判重会出这样一件事：客户端拿着同一个 `X-Request-Id` **改了分数再交一次**，
 * 第二条命中第一条的结果被原样回放，界面显示"提交成功"，而新分数根本没落库。
 * 这比重复提交更难查——它是绿的。所以 scope 必须把"这一次到底要干什么"也算进去。
 *
 * 序列化前先递归排序对象键：`{a,b}` 与 `{b,a}` 是同一个请求体（键的顺序不该改变语义），
 * 否则客户端换个字段顺序就变成"新请求"，幂等层形同虚设。
 * 上传的文件字段（multer 的 `req.file`/`req.files`）也进指纹：拿同一个请求号换一份文件重传，
 * 那是**另一个操作**，不该回放上一次的结果。
 * 真拿不到稳定指纹（循环引用这类）就返回一个每次不同的值——宁可"判不出重复、两条都真跑"，
 * 也绝不能"判成同一条、静默回放"。
 */
function canon(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return `~buf:${v.byteLength}:${sha256(Buffer.from(v)).slice(0, 16)}`;
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = canon(v[k]);
    return out;
  }
  return String(v);                                   // Date / 函数等：按字面参与，至少稳定
}

async function diskFileDigest(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

async function bodyDigest(req) {
  const parts = [];
  try {
    const b = req.body;
    parts.push(typeof b === 'string' || Buffer.isBuffer(b)
      ? `raw:${sha256(Buffer.isBuffer(b) ? b : Buffer.from(b)).slice(0, 16)}`
      : `json:${sha256(JSON.stringify(canon(b ?? null)) ?? '').slice(0, 16)}`);
    /* multer 挂在 req 上、不在 req.body 里 */
    const fs_ = [req.file, ...(Array.isArray(req.files) ? req.files : [])].filter(Boolean);
    /* 文件名 + 大小 + **内容摘要**：同请求号、同名等长的两个文件（AAAA→BBBB）不能互相回放 */
    if (fs_.length) {
      const digests = [];
      for (const [i, f] of fs_.entries()) digests.push(`${f.fieldname || i}:${f.originalname || ''}|${f.size}|${(f.buffer ? sha256(f.buffer) : await diskFileDigest(f.path)).slice(0, 16)}`);
      parts.push(`files:${digests.join(';')}`);
    }
  } catch {
    return `unstable:${Math.random().toString(36).slice(2, 10)}`;
  }
  return parts.join('~');
}

/**
 * 写幂等表之前抹掉明文初始口令（H-02）：result_json 会保留 7 天并进数据库备份，
 * 而初始口令本身已有 pwd_enc 的加密副本与「查看密码」入口，不需要再以明文存一份。
 * 首次响应不受影响（调用方拿到的仍是 handler 的原始返回值）；只有重放时才看不到口令。
 */
function redactForReplay(v) {
  if (Array.isArray(v)) return v.map(redactForReplay);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (k === 'initial_password' && typeof val === 'string' && val) {
      out[k] = null;
      out.initial_password_redacted = true;
    } else out[k] = redactForReplay(val);
  }
  return out;
}

export async function idempotent(req, handler) {
  const rid = req.get('x-request-id') || req.body?.request_id || null;
  if (!rid) return handler();
  /* scope 必须是**完整请求路径 + 请求体指纹**：Express 挂载的子路由里 `req.baseUrl` 恒为挂载前缀（`/api/assign`）、
     `req.path` 是子路径（`/one`），原先 `req.baseUrl || req.path` 永远取到前缀，
     于是同一模块下的任意两个接口共用一个 scope——拿着同一个 X-Request-Id 先打 preview 再打 commit，
     commit 会被回放成 preview 的旧结果：**一条都没写，界面显示成功**。
     路径这一半 2026-10 已修；体这一半是 2026-10-22 交叉复核 #4 补的，理由见 bodyDigest()。 */
  /* scope 再并入**发起者账号**：请求号是客户端给的、可被旁人获知；不绑账号的话，
     拿到他人 X-Request-Id 后同参重发就能回放他人的结果（含建专家返回的初始口令）。
     同一账号重试照旧回放，跨账号一律按新请求处理。 */
  const scope = `${req.method} ${String(req.originalUrl || req.url || req.path || '').split('?')[0]} ${await bodyDigest(req)} @${req.account?.id || 'anon'}`;
  const cacheKey = replayKey(rid, scope);
  const cached = replayFromCache(cacheKey);
  if (cached) return cached;                        // L6：DB 写回失败后的紧邻重试，回放同一份结果
  const hit = await db.get('SELECT scope, result_json FROM idempotency_key WHERE request_id = ?', [rid]);
  if (hit && String(hit.scope) === scope) {
    const done = await replayOrTake(rid, scope);
    if (done) return done;
  } else if (hit) {
    /* 请求号只能属于首次请求。删除旧行会让原请求重试再次执行，破坏幂等性。 */
    throw new ApiError(409, 'IDEMPOTENCY_SCOPE_CONFLICT', '同一请求号已用于另一次提交，请更换请求号后再试');
  }
  if (!await claim(rid, scope)) {
    const done = await replayOrTake(rid, scope);
    if (done) return done;
    /* replayOrTake 返回 null 表示占位已被撤/被别的 scope 占了。此时必须再抢一次：
       抢不到就不能往下走，否则会绕过幂等层直接执行业务（并发方随后还能再抢到一次）。 */
    if (!await claim(rid, scope)) {
      throw new ApiError(409, 'IDEMPOTENT_IN_PROGRESS',
        '同样的提交正在处理中，请不要重复点击；稍后可在列表里确认这条是否已经生效');
    }
  }
  let result;
  try {
    result = await handler();
  } catch (err) {
    await db.run('DELETE FROM idempotency_key WHERE request_id = ?', [rid]);   // 失败不占坑，否则"改完再交"被同一个请求号挡住
    throw err;
  }
  /* 幂等结果会落库并进备份：初始口令不能明文留在 result_json 里（H-02）。
     首次响应仍原样返回，只有"重放用的那份"被抹掉并打标记。 */
  const replayable = redactForReplay(result);
  /* **结果写不回去，不能把已经成功的业务改成 500**（2026-10-22 交叉复核 #12）。
     走到这一行时 `handler()` 已经跑完并落库，对专家/管理员来说这次操作就是成了。
     原先让它抛出去：界面报"系统处理出错（编号…）"，人再点一次——而占位行还挂着，
     同请求号那次要先白等 5 秒。现在撤占位 + 记一行日志，答复照常返回；
     L6 补上进程内 60 秒回放缓存：紧邻重试会回放本次结果，不再真的重跑业务
     （超过窗口/跨进程仍回 DB 幂等表，业务层自己的判重照旧是最后一道）。 */
  try {
    await saveResult(rid, scope, replayable ?? null);
  } catch (e) {
    await db.run('DELETE FROM idempotency_key WHERE request_id = ?', [rid]).catch(() => {});
    /* L6：占位已撤，靠进程内缓存挡住紧邻重试；不缓存失败结果，
       业务失败时下一请求照常重跑（fail 分支上面已经撤坑，语义不变）。 */
    cacheReplay(cacheKey, replayable ?? null);
    console.warn(`[idempotent] 结果未能写回（${scope}）：${e.message}`);
  }
  pruneIdempotencyKeys();
  return result;
}

/**
 * 把结果写回这一行。不能只用 UPDATE：走到这里时占位可能已经不在了
 * （持有者失败撤了坑，或本请求没抢到坑却等不到结果、自己执行了），
 * 也不用 `INSERT OR REPLACE`——那是 SQLite 专有写法，本项目的 SQL 不许依赖方言语法（`test:sql` 盯这条纪律）。
 * 照本项目的惯例：先 UPDATE，一条都没改到再 INSERT，插入撞主键就退回 UPDATE。
 */
async function saveResult(rid, scope, result) {
  const upd = await db.run('UPDATE idempotency_key SET result_json = ?, scope = ? WHERE request_id = ?', [js(result), scope, rid]);
  if (Number(upd?.changes || 0) > 0) return;
  try {
    await db.run('INSERT INTO idempotency_key (request_id, scope, result_json, created_at) VALUES (?,?,?,?)',
      [rid, scope, js(result), nowStr()]);
  } catch (e) {
    if (isUniqueClash(e, 'request_id')) {
      await db.run('UPDATE idempotency_key SET result_json = ?, scope = ? WHERE request_id = ?', [js(result), scope, rid]);
      return;
    }
    throw e;
  }
}

/** 抢占位：抢到返回 true；撞主键说明并发的另一方已经占到了（普通 INSERT + 捕获冲突，不用方言语法） */
async function claim(rid, scope) {
  try {
    await db.run('INSERT INTO idempotency_key (request_id, scope, result_json, created_at) VALUES (?,?,?,?)',
      [rid, scope, PENDING, nowStr()]);
    return true;
  } catch (e) {
    if (isUniqueClash(e, 'request_id')) return false;
    throw e;
  }
}

/**
 * 别人占着同一个请求号时：等它出结果并回放；它失败了（占位被撤）就自己接手；
 * 等不到结果就抛 409——"重复请求正在处理中"是一个诚实的、可操作的答复，
 * 而不是让两条请求都真的跑一遍业务（那才是幂等层要防的事）。
 */
async function replayOrTake(rid, scope) {
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    const row = await db.get('SELECT scope, result_json FROM idempotency_key WHERE request_id = ?', [rid]);
    if (!row) return null;                                     // 占位已撤：交回调用方重新抢
    if (String(row.scope) !== scope) throw new ApiError(409, 'IDEMPOTENCY_SCOPE_CONFLICT', '同一请求号已用于另一次提交，请更换请求号后再试');
    if (String(row.result_json) !== PENDING) return { ...j(row.result_json, {}), replayed: true };
    await new Promise(r => setTimeout(r, WAIT_STEP_MS));
  }
  throw new ApiError(409, 'IDEMPOTENT_IN_PROGRESS',
    '同样的提交正在处理中，请不要重复点击；稍后可在列表里确认这条是否已经生效');
}

const KEY_TTL_DAYS = 7;
const PENDING_TTL_MIN = 15;
let lastPrune = 0;
/** 低频清理：每小时最多一次，避免每次写请求都扫表 */
function pruneIdempotencyKeys() {
  const now = Date.now();
  if (now - lastPrune < 3600 * 1000) return;
  lastPrune = now;
  const stamp = minutes => {
    const d = new Date(now - minutes * 60000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} `
      + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  };
  /* 清理是尽力而为：不 await（不拖慢写请求），但必须吃掉 rejection，
     否则浮游 Promise 一旦失败就是 unhandledRejection。 */
  Promise.resolve(db.run('DELETE FROM idempotency_key WHERE created_at < ?', [stamp(KEY_TTL_DAYS * 1440)]))
    .catch(() => { /* 清理失败下次再试 */ });
  /* 占位行也要收：持有者进程被杀时来不及撤坑，那条坑会让同一个请求号后续每次都白等 5 秒再吃一句 409。
     正常路径下占位活不过一次请求（毫秒级），15 分钟还挂着的一定是死坑。 */
  Promise.resolve(db.run('DELETE FROM idempotency_key WHERE created_at < ? AND result_json = ?', [stamp(PENDING_TTL_MIN), PENDING]))
    .catch(() => { /* 同上 */ });
}

/** 事务包装 */
export const tx = fn => db.tx(fn);

/** 批量 insert：调用方给 [sql, rows[]] */
export async function insertMany(dbo, sql, rows) {
  for (const r of rows) await dbo.run(sql, r);
  return rows.length;
}

export const COL = {
  id: newId,
  now: nowStr,
};

/** 空串与 null 归一，避免把 '' 写进数值列 */
export const nz = v => (v === '' ? null : v);
