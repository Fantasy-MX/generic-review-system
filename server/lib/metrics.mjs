import { monitorEventLoopDelay } from 'node:perf_hooks';
import errorFs from 'node:fs/promises';
import path from 'node:path';
import config from '../config.mjs';

/**
 * 运行时指标与过载保护。
 *
 * 场景：十几位专家长时间驻留翻阅材料（预览会持续发区间请求），管理员同时在操作。
 * 小实例（1c1g）最坏的不是"慢"，而是所有请求一起被拖死、界面表现为永久转圈。
 * 所以这里做两件事：
 *   1) 在途请求数超过上限时，新请求立刻 503 + Retry-After，让系统"拒绝一部分"而保住整体；
 *   2) 把 in-flight / 延迟分位 / RSS / 事件循环延迟 / 数据库池状态暴露在 /api/health，
 *      运维能一眼看出慢在业务、在数据库，还是已经打满。
 */

const RESERVOIR = 1024;                          // 保留最近 N 个请求耗时用于分位统计（有界，不随时间增长）

const lat = { ring: new Float64Array(RESERVOIR), i: 0, filled: 0 };
let inflight = 0, peakInflight = 0;
let rejected = 0, completed = 0, errors = 0, slow = 0;
/** 没被 await 的 Promise 失败（后台任务、审计落库、上传清理…）：计数 + 留一条样本给健康检查暴露 */
let unhandled = 0, lastUnhandled = null;
const startedAt = Date.now();

/**
 * 长请求的路径前缀。它们占用名额的时间以"秒"计（大 PDF 的多个 Range、整包 zip、分片上传、
 * 备份下载），与毫秒级的评分写请求不是一类。给关键写请求留保底名额时只挡这些路径，
 * 正常列表/详情/草稿不受影响。
 */
const HEAVY_PREFIXES = ['/api/materials/stream/', '/api/export/', '/api/uploads', '/api/backups', '/api/import/'];
const isHeavyRequest = p => HEAVY_PREFIXES.some(x => String(p || '').startsWith(x));

/**
 * 当前生效的在途上限。
 * 每次现算而不是模块加载时定死：回归脚本会把 `config.http.maxInFlight` 临时调小来验证 503，
 * 读缓存值会让那条测试永远看不到拒绝。reserve 最多占一半，保证长请求仍有可用名额。
 */
const inflightLimits = () => {
  const max = Math.max(1, Number(config.http.maxInFlight) || 160);
  const reserve = Math.min(Math.max(0, Number(config.http.criticalReserve) || 0), Math.floor(max / 2));
  return { max, reserve, heavy: Math.max(1, max - reserve) };
};

/**
 * 记一次"逃逸出去的异常"。
 * 为什么要有这个：这类异常发生在请求之外，HTTP 层的 errors 计数看不到，
 * 而它恰恰是最容易"系统已经坏了但界面一切正常"的一类。计数暴露出去，值班的人才有办法发现。
 */
export function noteUnhandled(where, err) {
  unhandled += 1;
  lastUnhandled = { at: new Date().toISOString(), where: String(where || '').slice(0, 40), message: String(err?.message || err || '').slice(0, 200) };
  return lastUnhandled;
}

/**
 * 500 与慢请求的"最近样本"环形缓冲 + 有界的错误日志文件。
 *
 * 为什么值得单独做：界面给用户的一句"系统处理出错（编号 8 位），请把这个编号告诉维护人员"
 * 原先只在 stdout 里对得上——`node server/index.mjs` 直接起、没做输出重定向时，
 * 那个编号事后什么都查不到，等于承诺了一句做不到的话。慢请求同理，只 `console.warn` 一行就没了，
 * 连"慢在哪条路径"都留不下。
 *
 * 两条纪律：① 内存里只留最近 200 条（有界，不随时间增长）；② 落文件失败**绝不能**把
 * 错误处理本身再变成一次错误，所以整段包在 try 里、用异步追加、超限就改名留档而不是无限涨。
 * 不记请求体、不记凭据与口令（等保对鉴别信息的要求同样适用于日志）。
 */
const ERR_RING = 200, SLOW_RING = 50;
const recentErrors = [], recentSlow = [];
let errorLogDropped = 0;
let errorLogQueue = Promise.resolve();

/** 把一行追加到错误日志；串行轮转，失败计数暴露到健康检查，且可被关停流程排空。 */
function appendErrorLine(line) {
  errorLogQueue = errorLogQueue.then(async () => {
    try {
      const file = config.errorLog.file;
      await errorFs.mkdir(path.dirname(file), { recursive: true });
      await errorFs.appendFile(file, line);
      const stat = await errorFs.stat(file);
      if (stat.size > config.errorLog.maxBytes) {
        /* 改名而不是删除：里面的编号还可能正被人拿去对账。只留一份 .old，再超一次就覆盖它。 */
        await errorFs.rename(file, `${file}.old`).catch(() => {});
      }
    } catch {
      errorLogDropped += 1;
    }
  });
}

/** 等待已经受理的错误/慢请求日志全部落盘；关停时调用。 */
export async function flushErrorLog() {
  await errorLogQueue;
}

/**
 * 记一次服务器错误。`trace` 就是界面上下发给用户的那个编号，两边必须同源。
 * 调用方是 `lib/errors.mjs` 与 `app.mjs` 的最终错误处理器，它们都不在请求事务里，所以这里不做任何库操作。
 */
export function recordError({ trace, method, path: p, status = 500, accountId, accountName, message }) {
  const at = new Date().toISOString();
  const row = { at, trace: String(trace || '').slice(0, 12), method: String(method || '').slice(0, 8),
    path: String(p || '').split('?')[0].slice(0, 120), status: Number(status) || 500,
    account: String(accountName || accountId || '').slice(0, 40), message: String(message || '').slice(0, 200) };
  recentErrors.push(row);
  if (recentErrors.length > ERR_RING) recentErrors.shift();
  appendErrorLine(`${at} [${status} ${row.trace}] ${row.method} ${row.path} acct=${row.account || '-'} ${row.message}\n`);
  return row;
}

/** 慢请求落文件的节流窗口（同一条路径 5 秒内只留一行）：压测时慢请求是成片的，全写会把日志刷爆 */
const SLOW_LOG_GAP_MS = 5000;
const slowLogFileGate = new Map();

/** 记一次慢请求（超过 `SLOW_REQUEST_MS` 的那些），只留路径与耗时，不碰任何内容 */
export function recordSlow({ method, path: p, ms, status }) {
  const at = new Date().toISOString();
  const row = { at, method: String(method || '').slice(0, 8), path: String(p || '').split('?')[0].slice(0, 120),
    ms: Math.round(ms), status: Number(status) || 0 };
  recentSlow.push(row);
  if (recentSlow.length > SLOW_RING) recentSlow.shift();
  const last = Number(slowLogFileGate.get(row.path) || 0);
  const now = Date.now();
  if (now - last >= SLOW_LOG_GAP_MS) {
    /* R-05：超过 200 条时淘汰最早的一条，而不是整表清空。整表 clear 会让刚记过的路径
       立刻又能写一次，压测时慢日志出现周期性尖峰；这里让 Map 维持插入序，顺带把本次命中的
       路径重新插到队尾，窗口语义（同路径 5 秒一行）保持不变。 */
    slowLogFileGate.delete(row.path);
    slowLogFileGate.set(row.path, now);
    while (slowLogFileGate.size > 200) slowLogFileGate.delete(slowLogFileGate.keys().next().value);
    appendErrorLine(`${at} [slow ${row.ms}ms ${row.status}] ${row.method} ${row.path}\n`);
  }
  return row;
}

/**
 * 登录验证码被拒的次数（缺失 / 不对 / 过期），只计数、**不写审计日志**。
 * 为什么不写日志：这条路径不需要任何凭据就能触发，恶意刷它会把 audit_log 灌满，
 * 反而把真正要留痕的东西挤掉——留痕的前提是"这是人的操作"。
 * 但计数必须留：管理员想知道"是不是有人在撞登录口"，只看 HTTP 状态码看不出是哪一类拒绝。
 */
const captcha = { missing: 0, bad: 0, expired: 0 };
export function noteCaptcha(status) {
  if (captcha[status] === undefined) captcha.bad += 1;
  else captcha[status] += 1;
  return { ...captcha };
}
export const captchaRejections = () => ({ ...captcha });

let lagSampler = null;
try {
  lagSampler = monitorEventLoopDelay({ resolution: 20 });
  lagSampler.enable();
} catch { /* 老版本 Node 不支持就少一项指标，不影响业务 */ }

/** 单请求计时 + 过载判定（只对 /api 生效，静态资源不占额度） */
export function metricsMiddleware(req, res, next) {
  if (!req.path.startsWith('/api/')) return next();

  const lim = inflightLimits();
  /* C-02：材料预览/导出/上传/备份这类长请求先耗尽自己的额度，最后 reserve 个名额留给
     提交、撤回、草稿这些秒级写请求；否则专家集中翻大 PDF 时会把写请求一起挡成 503。 */
  const heavy = isHeavyRequest(req.path);
  const limit = heavy ? lim.heavy : lim.max;
  if (inflight >= limit) {
    rejected += 1;
    res.setHeader('Retry-After', '2');
    return res.status(503).json({
      error: 'OVERLOADED',
      message: heavy
        ? `材料预览/导出等长请求较多（并发上限 ${limit}），请稍后重试`
        : `系统当前并发已达上限（${limit}），请稍后重试；界面提示"系统繁忙"而不是长时间转圈`,
    });
  }

  inflight += 1;
  if (inflight > peakInflight) peakInflight = inflight;
  const t0 = process.hrtime.bigint();
  const done = () => {
    inflight -= 1;
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    lat.ring[lat.i] = ms;
    lat.i = (lat.i + 1) % RESERVOIR;
    if (lat.filled < RESERVOIR) lat.filled += 1;
    completed += 1;
    if (res.statusCode >= 500) errors += 1;
    if (ms > config.http.slowMs) slow += 1;
    /* 慢请求除了计数，还要留下"慢在哪一条路径"：原先只 console.warn 一行，
       没做输出重定向就等于什么都没留，压测之后无法复现"到底是哪个接口在拖"。 */
    if (ms > config.http.slowMs) recordSlow({ method: req.method, path: req.originalUrl || req.path, ms, status: res.statusCode });
  };
  /* finish 与 close 在正常结束时都会触发；连接也可能在 res.end() 之后、finish 之前断开，
     此时 writableEnded 已为 true，旧的 close 分支会跳过结算，在途数从此只增不减。
     两个事件都走同一个幂等 done：正常结束只统计一次，提前断开也一定能结清。 */
  let settled = false;
  const settle = () => { if (settled) return; settled = true; done(); };
  res.once('finish', settle);
  res.once('close', settle);
  next();
}

function percentile(p) {
  if (!lat.filled) return 0;
  const arr = Array.from(lat.ring.subarray(0, lat.filled)).sort((a, b) => a - b);
  return Math.round(arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] * 10) / 10;
}

/** 供 /api/health 与压测脚本读取 */
export function runtimeStats(dbStatsFn) {
  const mem = process.memoryUsage();
  const lim = inflightLimits();
  return {
    uptime_s: Math.round((Date.now() - startedAt) / 1000),
    inflight, peak_inflight: peakInflight, limit: lim.max,
    /* 长请求额度与关键写请求的保底名额：运维看到 rejected 增长时，先分清是预览打满还是全局打满 */
    heavy_limit: lim.heavy, critical_reserve: lim.reserve,
    rejected, completed, errors, slow, slow_ms: config.http.slowMs,
    unhandled, last_unhandled: lastUnhandled,
    captcha_rejected: { ...captcha },
    latency_ms: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) },
    /* 最近若干条 500 与慢请求：值班拿到用户报的 8 位编号，在这里就能直接对上路径与时刻，
       不再依赖"有人把 stdout 存下来了"。只回最近 10 条，量小且不含内容。 */
    recent_errors: recentErrors.slice(-10),
    recent_slow: recentSlow.slice(-10),
    error_log_dropped: errorLogDropped,
    rss_mb: Math.round(mem.rss / 1048576),
    heap_used_mb: Math.round(mem.heapUsed / 1048576),
    event_loop_delay_ms: lagSampler ? Math.round(lagSampler.percentile(99) / 1e6 * 10) / 10 : null,
    db: typeof dbStatsFn === 'function' ? dbStatsFn() : null,
  };
}

/** 测试用：重置计数，避免用例之间互相污染 */
export function resetStats() {
  inflight = 0; peakInflight = 0; rejected = 0; completed = 0; errors = 0; slow = 0;
  unhandled = 0; lastUnhandled = null;
  captcha.missing = 0; captcha.bad = 0; captcha.expired = 0;
  lat.i = 0; lat.filled = 0; lat.ring.fill(0);
}
