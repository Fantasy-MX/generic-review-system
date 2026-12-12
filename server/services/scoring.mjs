import { db } from '../db/index.mjs';
import { toStrictNum } from '../lib/util.mjs';
import { badRequest } from '../lib/errors.mjs';

/**
 * 计分内核（纯函数，便于单测与替换策略）。
 * 总分 = 模板满分 × Σ(归一化权重 × 指标得分 / 指标满分)
 * 这样"分值"与"权重"两个配置项彼此独立，权重合计不为 1 也能得到正确刻度。
 */
export function normalizeWeights(indicators) {
  const sum = indicators.reduce((a, x) => a + Number(x.weight || 0), 0);
  if (sum <= 0) return indicators.map(() => 1 / indicators.length);
  return indicators.map(x => Number(x.weight || 0) / sum);
}

export function calcTotal({ indicators, items, totalScore }) {
  if (!indicators?.length) return { total: null, parts: [] };
  const byId = new Map(items.map(it => [it.indicator_id, it]));
  const parsed = indicators.map(ind => {
    const it = byId.get(ind.id);
    const raw = it ? toStrictNum(it.score) : null;
    return { ind, raw, required: Number(ind.required) };
  });
  /* 可选指标留空 = 不适用：不进入加权分母（否则会被当成 0 分拉低总分）。
     必填指标即使未答也保留在分母里（草稿试算按 0 计），同时 complete=false 阻止正式提交。 */
  const applicable = parsed.filter(x => x.required || x.raw !== null);
  if (!applicable.length) return { total: null, complete: parsed.every(x => !x.required), parts: [] };
  const w = normalizeWeights(applicable.map(x => x.ind));
  let acc = 0, complete = true;
  const parts = parsed.map(({ ind, raw, required }) => {
    const max = Number(ind.max_score) || 0;
    if (raw === null && required) complete = false;
    const idx = applicable.findIndex(x => x.ind === ind);
    const weight = idx >= 0 ? w[idx] : 0;
    const ratio = raw === null || max <= 0 ? 0 : Math.min(1, Math.max(0, raw / max));
    acc += weight * ratio;
    return {
      indicator_id: ind.id, code: ind.code, name: ind.name, weight: Number(ind.weight),
      norm_weight: Math.round(weight * 10000) / 10000, max_score: max, score: raw,
      skipped: idx < 0,
      converted: Math.round(weight * ratio * Number(totalScore) * 100) / 100,
    };
  });
  return {
    total: Math.round(acc * Number(totalScore) * 100) / 100,
    complete, parts,
  };
}

export async function loadTemplate(templateId) {
  const tpl = await db.get('SELECT * FROM score_template WHERE id = ?', [templateId]);
  if (!tpl) return null;
  const indicators = await db.all('SELECT * FROM score_indicator WHERE template_id = ? ORDER BY sort, code', [templateId]);
  const bands = await db.all('SELECT * FROM grade_band WHERE template_id = ? ORDER BY sort', [templateId]);
  return { tpl, indicators: indicators.map(x => ({ ...x, options_json: parseIndicatorOptions(x) })), bands: bands.map(b => ({ ...b, min_total: Number(b.min_total), max_total: Number(b.max_total) })) };
}

/**
 * 指标选项必须是 JSON 数组。历史脏数据/手工改库可能写进截断或非法 JSON：
 * 裸 JSON.parse 会抛 SyntaxError，让评分加载、实时汇总、导出全部变成 500 且没有业务含义。
 * 这里转成带模板/指标 ID 的 400，至少让管理员知道是哪条配置坏了；不静默当成空数组，
 * 因为那会让 choice 指标的合法选项凭空消失、评分口径被悄悄改变。
 */
function parseIndicatorOptions(ind) {
  const raw = ind.options_json;
  if (raw == null || raw === '') return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('not an array');
    return parsed;
  } catch {
    throw badRequest(`指标「${ind.name || ind.code || ind.id}」的选项配置损坏（不是合法的 JSON 数组），请在评审类型/评分模板中重新保存该指标`,
      { indicator_id: ind.id, template_id: ind.template_id });
  }
}

/** 依据模板取分档名 */
export function bandName(bands, total) {
  if (total === null || total === undefined) return null;
  const hit = bands.find(b => total >= b.min_total && total <= b.max_total);
  return hit ? hit.name : null;
}

/**
 * 去掉最高最低：仅在样本足够时裁剪，否则原样返回。
 * dropped 按排序后的**多重集逐实例**摘除（重复值各算各的）：`[90,80,80]` 各去一个最高/最低时
 * kept=[80]、dropped=[80,90]；若写成 `!kept.includes(v)` 那种按值过滤，
 * 那个被摘掉的 80 会因为"kept 里还有 80"而在明细里凭空消失——
 * 而 summary_row.detail_json.dropped_extremes 正是事后解释这项均分的唯一依据。
 */
export function dropExtreme(values, dropHigh, dropLow) {
  const sorted = [...values].sort((a, b) => a - b);
  const lo = Math.max(0, Number(dropLow) || 0), hi = Math.max(0, Number(dropHigh) || 0);
  const keptSlice = sorted.slice(lo, Math.max(lo, sorted.length - hi));
  if (!keptSlice.length) return { kept: sorted, dropped: [] };
  /* 从排好序的数组尾部逐项摘掉 keptSlice 的前若干项，剩下的就是被剔除的那些（重复值各算各的） */
  const dropped = sorted.slice();
  for (const v of keptSlice) { const i = dropped.indexOf(v); if (i >= 0) dropped.splice(i, 1); }
  return { kept: keptSlice, dropped };
}

export const mean = arr => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null);

/**
 * 并列同名次（dense 会跳号，此处用 1224 制）。
 *
 * `few_experts='single'` 时，评委数少于本组的评审对象**不排入名次**（rank_no 置空并标注），
 * 因为它们与评委齐整的评审对象不是同一个测量——两位评委的均分和三位评委的均分直接比大小，
 * 差异既可能来自评审对象本身也可能来自评委松紧。默认 'mark' 仍照常排名，只是把评委数摆出来。
 */
export function assignRanks(rows, opt = {}) {
  const single = opt.few_experts === 'single';
  const sorted = [...rows].sort((a, b) => (b.avg_total ?? -1) - (a.avg_total ?? -1));
  let lastScore, rank = 0, rankedPos = 0;
  for (const r of sorted) {
    if (r.avg_total === null || r.avg_total === undefined) { r.rank_no = null; continue; }
    if (single && r.short_panel) {
      r.rank_no = null;
      r.rank_note = `评委不足（本组 ${r.expected_experts} 位，本项 ${r.assigned_count} 位），不排入名次`;
      /* 说明文字必须跟着行进快照：summary_row 没有单独的 rank_note 列，
         而"这一行为什么没有名次"正是事后（含锁定后回看旧快照）最需要留下的一句话 */
      r.detail = { ...(r.detail || {}), rank_note: r.rank_note };
      continue;
    }
    /* 1224 制：名次取"已排入名次的真实位置"，并列后跳号；不排名的行不占位。
       dense（遇到新分数 rank+1）会把 1,2,2,4 写成 1,2,2,3，已由交叉审查复现。 */
    rankedPos += 1;
    if (r.avg_total !== lastScore) { rank = rankedPos; lastScore = r.avg_total; }
    r.rank_no = rank;
  }
  return sorted;
}
