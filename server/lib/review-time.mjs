/**
 * 评审起止时间的唯一写入口（届次与分组共用）。
 *
 * 这两个字符串既驱动界面的倒计时，也是"截止后不能再提交/撤回"的判定依据（按字符串比较），
 * 所以 "2034-13-45T99:99" 这种值一旦落库，倒计时与截止都会失真且不报错；
 * 混用 "2034-06-01 09:00" 与 "2034-06-01T09:00" 还会让先后比较结果不确定。
 * 原来它只在 batch.routes.mjs 里，分组也要填同一类时间之后必须共用一份判据——
 * 各写一遍的结果就是"届次拦住了、分组放过去了"。
 */
import { assert, badRequest } from './errors.mjs';
import { normTime } from './util.mjs';

const TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

export function normReviewTime(raw, label) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const s = String(raw).trim();
  const m = TIME_RE.exec(s);
  assert(m, `${label}格式应为「年-月-日 时:分」，例如 2028-01-05T09:00`);
  /* **必须填到时分**：正则里那一段是可选的，写 "2026-10-19" 也能过，然后被补成 `00:00`——
     对截止时间而言那等于"截止日当天 0 点就关门"，整个最后一天草稿、提交、撤回三道闸全关，
     而管理员的直觉是"19 号结束之前都行"（与 #112 的 T/空格同一类：形态差一位，判定差一天）。
     宁可在这里要一句明确的时分，也不替他猜一个会关掉整天的值。 */
  assert(m[4] !== undefined && m[5] !== undefined, `${label}要填到"时:分"（例如 2028-01-05 18:00），只填日期会被当成当天 00:00 截止`);
  const [, y, mo, d, hh] = m;
  const mm = m[5];
  const leap = (+y % 4 === 0 && +y % 100 !== 0) || +y % 400 === 0;
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][+mo - 1];
  assert(+mo >= 1 && +mo <= 12 && +d >= 1 && +d <= dim, `${label}不是有效日期（${y}-${mo}-${d}）`);
  assert(+hh <= 23 && +mm <= 59, `${label}的时间部分不合法`);
  /* 落库一律用空格形态（与 nowStr() 同族）：'T' 与 ' ' 混在字典序里会让"截止当天"的比较全部失真，
     界面上的 datetime-local 控件交来 'T' 只到这里为止，出去前必须换掉。 */
  return `${y}-${mo}-${d} ${hh}:${mm}`;
}

export function assertReviewOrder(start, end, label = '评审') {
  if (start && end && normTime(end) <= normTime(start)) throw badRequest(`${label}截止时间必须晚于开始时间`);
}

/**
 * 一个分组"实际生效"的评审窗口：组上填了用组的，没填沿用届次。
 * 读侧只留这一份出处；写入侧一律落库（见 group.routes 的建组与 PATCH）。
 */
/**
 * 一条任务实际生效的截止：本组截止与届次截止取**较早的那个**。
 *
 * 为什么取较早而不是"组优先"：届次是全场的外层窗口。管理员把届次截止提前（提前收口、
 * 紧急关闭）时必须能把所有组一起关掉；而某一个组要延期，走的是"先提示、确认后把届次一并推后"
 * （见 group.routes 的 PATCH），推完之后两者相等，取早也不会有歧义。反过来若取"组优先"，
 * 一次把届次改早就对已建组失效了——那等于把紧急截止这道闸从系统里拿掉。
 */
export const effectiveEnd = (groupEnd, batchEnd, stageEnd = null) => {
  const values = [groupEnd, batchEnd, stageEnd].map(v => String(v || '')).filter(Boolean).sort((a, b) => normTime(a) <= normTime(b) ? -1 : 1);
  return values[0] || '';
};

export const windowOf = (group, batch, stage = null) => {
  const end = effectiveEnd(group && group.review_end, batch && batch.review_end, stage && stage.review_end);
  return {
    start: String((stage && stage.review_start) || (group && group.review_start) || (batch && batch.review_start) || ''),
    end,
    from_group: !!((group && group.review_end) && end === group.review_end),
    from_stage: !!((stage && stage.review_end) && end === stage.review_end),
  };
};
