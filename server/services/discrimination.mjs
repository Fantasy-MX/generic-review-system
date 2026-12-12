import { db } from '../db/index.mjs';
import { deadlinePassed, j } from '../lib/util.mjs';
import { getParams } from '../lib/params.mjs';
import { effectiveEnd } from '../lib/review-time.mjs';
import { versionSetDrift } from './summary-calc.mjs';

/**
 * 区分度校验（届次/模板内可配阈值，命中 warn 或 block）。
 * 口径：同一专家在本届次内所有有效提交分数的分布情况，
 * 因此必须在"本次拟提交分数"合并进历史分布后再判定。
 */
const std = arr => {
  if (arr.length < 2) return 0;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  return Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length);
};
const r1 = v => Math.round(v * 10) / 10;

export async function loadRules(templateId, dbo = db) {
  const rows = await dbo.all('SELECT * FROM score_rule WHERE template_id = ? AND enabled = 1', [templateId]);
  return Object.fromEntries(rows.map(r => [r.rule_key, r]));
}

export async function bandOf(templateId, total) {
  const bands = await db.all('SELECT * FROM grade_band WHERE template_id = ? ORDER BY sort', [templateId]);
  return bands.find(b => total >= b.min_total && total <= b.max_total) || null;
}

/** 该专家本届次已有有效分（不含将被本次替换掉的那份，也不含替换/失效/逾期排除分） */
export async function historyTotals(expertId, batchId, excludeTaskId, dbo = db, params = null) {
  const rows = await dbo.all(
    `SELECT rs.task_id, s.project_id, s.total_score, s.overall_grade, s.ver_set_json,
            s.submitted_at, s.deadline_at_submit
     FROM review_submission s JOIN review_sheet rs ON rs.id = s.sheet_id
     JOIN assign_task t ON t.id = rs.task_id
     WHERE s.expert_id = ? AND s.batch_id = ? AND s.status = 'current' AND s.total_score IS NOT NULL
       AND t.active_key IS NOT NULL AND t.status <> 'replaced'
       AND (? IS NULL OR rs.task_id <> ?)`,
    [expertId, batchId, excludeTaskId || null, excludeTaskId || null]);
  if (!rows.length) return [];
  const policy = params || await getParams(batchId);
  const ids = [...new Set(rows.map(r => r.project_id))];
  const marks = ids.map(() => '?').join(',');
  const [curRows, versions, wins] = await Promise.all([
    dbo.all(`SELECT project_id, material_id, ver_no FROM material_version WHERE project_id IN (${marks}) AND is_current=1`, ids),
    dbo.all(`SELECT project_id, material_id, ver_no, change_type FROM material_version WHERE project_id IN (${marks})`, ids),
    dbo.all(`SELECT l.project_id, g.review_end AS group_end, b.review_end AS batch_end, st.review_end AS stage_end
      FROM project_group_link l JOIN review_group g ON g.id=l.group_id JOIN batch b ON b.id=g.batch_id
      LEFT JOIN batch_stage st ON st.id=l.stage_id WHERE l.project_id IN (${marks})`, ids),
  ]);
  const curBy = new Map(), verBy = new Map(), winBy = new Map();
  for (const v of curRows) { if (!curBy.has(v.project_id)) curBy.set(v.project_id, {}); curBy.get(v.project_id)[v.material_id] = v.ver_no; }
  for (const v of versions) { if (!verBy.has(v.project_id)) verBy.set(v.project_id, []); verBy.get(v.project_id).push(v); }
  for (const w of wins) winBy.set(w.project_id, w);
  return rows.filter(r => {
    if (versionSetDrift(j(r.ver_set_json, {}), curBy.get(r.project_id) || {}, verBy.get(r.project_id) || [])) return false;
    const win = winBy.get(r.project_id);
    const dl = r.deadline_at_submit || effectiveEnd(win?.group_end, win?.batch_end, win?.stage_end) || null;
    return !(deadlinePassed(dl, r.submitted_at) && policy.summary_overdue_policy !== 'include');
  });
}

/** 该专家本届次的在任任务数（区分度要按"分配给他的全部项目"来衡量，而不是本次提交几条） */
export async function assignedCount(expertId, batchId, dbo = db) {
  const row = await dbo.get(
    "SELECT COUNT(*) AS c FROM assign_task WHERE expert_id = ? AND batch_id = ? AND active_key IS NOT NULL AND status <> 'replaced'",
    [expertId, batchId]);
  return row?.c || 0;
}

/**
 * @returns {level:'ok'|'warn'|'block', hits:[], stats:{}, advice:[]}
 */
export async function checkDiscrimination({ templateId, expertId, batchId, excludeTaskId = null, candidateTotals = [], candidateGrade = null, assignedCount: assigned = null, minSamples = null, dbo = db, params = null }) {
  const rules = await loadRules(templateId, dbo);
  const bands = await dbo.all('SELECT * FROM grade_band WHERE template_id = ? ORDER BY sort', [templateId]);
  const hist = await historyTotals(expertId, batchId, excludeTaskId, dbo, params);
  const totals = [...hist.map(x => Number(x.total_score)), ...candidateTotals.map(Number)].filter(Number.isFinite);
  const grades = [...hist.map(x => x.overall_grade), candidateGrade].filter(Boolean);

  /* 样本量门槛：区分度是对"该专家被分配的全部项目"的整体分布判断，不是只看本次提交的那几项。
     两条线取高：届次参数 disc_min_samples（绝对下限，默认 4）与已分配数的一半（相对进度）。
     刚开始打分、只评了少数几项时分布毫无意义，此时一律不提示（不打扰，也不误判）。 */
  const totalAssigned = Number.isFinite(assigned) && assigned > 0 ? assigned : totals.length;
  const floor = Number.isFinite(minSamples) && minSamples > 0 ? Math.trunc(minSamples) : 0;
  const minSample = Math.max(1, floor, Math.ceil(totalAssigned * 0.5));
  if (totals.length < minSample) {
    return {
      level: 'ok', hits: [], advice: [],
      stats: { count: totals.length, assigned: totalAssigned, min_sample: minSample, sample_sufficient: false,
        spread: null, std: null, bandRatio: null, bandCount: {} },
      bands: bands.map(b => ({ name: b.name, min: Number(b.min_total), max: Number(b.max_total) })),
    };
  }

  const hits = [];
  const advice = [];
  const push = (key, rule, msg, tip) => {
    if (!rule) return;
    hits.push({ key, action: rule.action, message: msg, rule: { threshold: Number(rule.threshold) } });
    if (tip) advice.push(tip);
    return rule.action;
  };

  // 1) 极差：同一专家所评项目总分应拉开差距
  const spread = totals.length >= 2 ? r1(Math.max(...totals) - Math.min(...totals)) : null;
  if (rules.min_spread && totals.length >= 2 && spread < Number(rules.min_spread.threshold)) {
    push('min_spread', rules.min_spread,
      `本次评分极差 ${spread} 分，低于要求的最小极差 ${Number(rules.min_spread.threshold)} 分，区分度不足`,
      `建议把最突出与最薄弱的评审对象至少拉开 ${Number(rules.min_spread.threshold)} 分（例如最高 ${r1(Math.max(...totals))}、最低 ${r1(Math.max(...totals) - Number(rules.min_spread.threshold))}）`);
  }

  // 2) 标准差
  const sd = totals.length >= 2 ? r1(std(totals)) : null;
  if (rules.min_std && totals.length >= 2 && sd < Number(rules.min_std.threshold)) {
    push('min_std', rules.min_std,
      `本次评分标准差 ${sd}，低于要求的最小标准差 ${Number(rules.min_std.threshold)}，分数过度集中`,
      '建议按分档重新检视各评审对象的实际水平差异，避免全部落在同一区间');
  }

  // 3) 同一档位占比过高
  const bandCount = {};
  for (const g of grades) bandCount[g] = (bandCount[g] || 0) + 1;
  const topBand = Object.entries(bandCount).sort((a, b) => b[1] - a[1])[0];
  const ratio = topBand && grades.length ? r1(topBand[1] / grades.length * 100) / 100 : null;
  if (rules.max_band_ratio && grades.length >= 2 && ratio > Number(rules.max_band_ratio.threshold)) {
    push('max_band_ratio', rules.max_band_ratio,
      `${topBand[0]} 档占比 ${(ratio * 100).toFixed(0)}%，超过上限 ${(Number(rules.max_band_ratio.threshold) * 100).toFixed(0)}%`,
      `建议将其中 ${Math.max(1, topBand[1] - Math.floor(grades.length * Number(rules.max_band_ratio.threshold)))} 项调整到相邻档位`);
  }

  /* 原先这里还有"第 4 条：单项普遍顶格"，块体只剩一句注释——分项打分从系统撤下之后
     `per_indicator_max_ratio` 就再没有任何判定读它（配套的 checkIndicatorCeil 全仓零调用，
     界面 batches.js 也写明"已废弃，不再出现"）。留着空块的表现是"这条规则在这里处理过了"，
     而下一个人会据此认为配置它有效。真正还在用的三条：min_spread / min_std / max_band_ratio。 */

  const level = hits.some(x => x.action === 'block') ? 'block' : hits.length ? 'warn' : 'ok';
  return {
    level, hits, advice,
    stats: { count: totals.length, assigned: totalAssigned, min_sample: minSample, sample_sufficient: true,
      spread, std: sd, bandRatio: ratio, bandCount },
    bands: bands.map(b => ({ name: b.name, min: Number(b.min_total), max: Number(b.max_total) })),
  };
}

export const bandNames = async templateId => (await db.all('SELECT name FROM grade_band WHERE template_id = ? ORDER BY sort', [templateId])).map(r => r.name);
