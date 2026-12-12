/** 小工具集：ID、时间、参数规范化、JSON 安全读写 */
import crypto from 'node:crypto';

export const newId = () => crypto.randomBytes(16).toString('hex');

const p2 = n => String(n).padStart(2, '0');

/** 统一 'YYYY-MM-DD HH:MM:SS'（本地时间），字典序即时间序 */
export function nowStr(d = new Date()) {
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}
export const todayStr = (d = new Date()) => nowStr(d).slice(0, 10);
/**
 * 时间串归一：`nowStr()` 用空格分隔日期与时间，而 `<input type="datetime-local">` 交来的是 `T` 分隔，
 * 历史库里两种形态都出现过。JS 字符串按码元比较，第 11 位 `' '`(0x20) < `'T'`(0x54)——
 * 只要日期相同，"2026-10-18 23:59:59" 竟然小于 "2026-10-18T18:00"，于是**截止当天整天闸门都不生效**。
 * 所有跨形态比较一律先过这里；写入侧也已统一成空格形态（`normReviewTime`）。
 */
export const normTime = s => String(s ?? '').trim().replace('T', ' ');
/**
 * 截止时刻的"有效终值"：纯日期（`2026-10-19`）补成当天 `23:59:59`，其余原样返回。
 * 单独抽出来是因为 SQL 侧也要用同一个数（`WHERE submitted_at > ?` 那条批量取逾期分），
 * 判据留两处的话，界面上的"逾期"和导出的"逾期分"迟早对不上——这与 #112 修的是同一族错。
 */
export const deadlineMoment = reviewEnd => {
  const end = normTime(reviewEnd);
  if (/^\d{4}-\d{2}-\d{2}$/.test(end)) return `${end} 23:59:59`;
  /* 写入口落库的是"到分"形态（无秒）。补 :00 后，18:00:00 仍开放、18:00:01 才过期，
     与下方注释"等于截止时刻那一秒仍算未过期"一致；不补会把整个 18:00 分钟判成已过期。 */
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(end) ? `${end}:00` : end;
};
/**
 * 截止是否已过（等于截止时刻那一秒仍算未过期，过一秒即过期）；空值一律算"没有截止"。
 *
 * 只到日的截止（`2026-10-19`）按**当天 23:59:59** 算：写入口 `normReviewTime` 现在会要求填到时分，
 * 但库里可能躺着更早的形态，而"截止只写了日期"在行政口径里从来指的是"这一天结束之前"。
 * 按 00:00 算会把截止当天整天变成"已过期"——提交、草稿、撤回三道闸一起关掉，
 * 且和 #112 那次修的是同一类错（字符串比较的第 11 位差异让"当天"判定失真）。
 */
export const deadlinePassed = (reviewEnd, now = nowStr()) => {
  const end = deadlineMoment(reviewEnd);
  return !!end && normTime(now) > end;
};
/** 时间串→Date。**空值与解不开的值统一返回 null**，不再混着返回 Invalid Date：
 *  调用方只要写 `parseStr(x).getTime()` 就会在 null 上抛 TypeError（把 500 换成一句中文原因），
 *  而在 Invalid Date 上拿到 NaN——NaN 参与"还剩几小时"的判定会静默算出错误的提醒时刻。 */
export const parseStr = s => {
  if (!s) return null;
  const d = new Date(normTime(s).replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d;
};
const mustTime = s => {
  const d = parseStr(s);
  if (!d) throw new Error(`时间串无法解析：「${String(s ?? '').slice(0, 40)}」（应为「年-月-日 时:分:秒」形态）`);
  return d;
};
export function addMinutes(s, m) { return nowStr(new Date(mustTime(s).getTime() + m * 60000)); }
export function addHours(s, h) { return addMinutes(s, Number(h) * 60); }
export function diffMinutes(a, b) { return (mustTime(b) - mustTime(a)) / 60000; }

/** node:sqlite 只接受 null|number|string|bigint|Buffer，需先规范化 */
export function normParams(params = []) {
  return params.map(v => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    /* Buffer 必须在 object 分支之前放行：`typeof Buffer === 'object'`，
       一旦哪天要写 BLOB 列，走到 JSON.stringify 就会把字节存成
       `{"type":"Buffer","data":[...]}` 这种字符串——不报错、不可逆、事后还查不出来。 */
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return v;
    if (v instanceof Date) return nowStr(v);
    if (typeof v === 'object') return JSON.stringify(v);
    return v;
  });
}

export const j = (v, d = null) => {
  if (v === null || v === undefined || v === '') return d;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return d; }
};
export const js = v => (v === null || v === undefined ? null : JSON.stringify(v));

export const toInt = (v, d = 0) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
export const toNum = (v, d = null) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
/**
 * 严格取数：只认真正的数值，或"肉眼就是一个数"的字符串。
 * toNum 走的是 Number()，而 Number('')=0、Number(' ')=0、Number(true)=1、Number([88])=88——
 * 用在评分这类要写进结果的地方，就是"界面漏传值被静默记成 0 分"的源头。
 * 返回 null 表示"这不是一个数"，调用方据此给中文提示，绝不静默取默认值。
 */
export const toStrictNum = v => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s || !/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** 去空白、截断，用于导入文本字段 */
export const clean = (v, max = 500) => {
  if (v === null || v === undefined) return '';
  return String(v).replace(/\r/g, '').replace(/\u00a0/g, ' ').trim().slice(0, max);
};

/** 中文字数口径：非空白字符计数（与"含符号不超过 N 字"一致） */
export const charCount = s => (s ? String(s).replace(/\s/g, '').length : 0);

/**
 * 表单里的"是/否"：multipart 传来的值一律是字符串，勾选框没勾时字段根本不出现。
 * 只认这几种写法，其余（包括拼错的 ture）一律当"否"——导入的确认类开关宁可当作没确认。
 */
export const formYes = v => ['1', 'true', 'on', 'yes'].includes(String(v ?? '').trim().toLowerCase());

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
export function hmac(secret, data) { return crypto.createHmac('sha256', secret).update(data).digest('base64url'); }
export const safeEq = (a, b) => {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};

/** 数组去重保序 */
export const uniq = arr => [...new Set(arr)];
