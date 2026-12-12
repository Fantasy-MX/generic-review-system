import { badRequest } from '../lib/errors.mjs';
import { toStrictNum, clean } from '../lib/util.mjs';
import { calcTotal, bandName } from './scoring.mjs';

const VALUE_TYPES = new Set(['number', 'choice', 'text', 'boolean']);

function valueOf(ind, raw) {
  const type = String(ind.value_type || (ind.max_score != null ? 'number' : 'text'));
  if (!VALUE_TYPES.has(type)) throw badRequest(`指标「${ind.name}」的响应类型不受支持：${type}`);
  const empty = raw === undefined || raw === null || raw === '';
  if (empty) {
    if (Number(ind.required)) throw badRequest(`请填写${ind.name}`);
    return null;
  }
  if (type === 'number') {
    const n = toStrictNum(raw);
    if (n === null) throw badRequest(`${ind.name}必须是数字`);
    const min = Number(ind.min_score ?? 0), max = Number(ind.max_score ?? 0);
    if (Number.isFinite(min) && n < min) throw badRequest(`${ind.name}不能低于 ${min}`);
    if (Number.isFinite(max) && max > 0 && n > max) throw badRequest(`${ind.name}不能高于 ${max}`);
    return Math.round(n * 100) / 100;
  }
  if (type === 'boolean') {
    /* 非法值不能静默转 false：手误/脏数据会把"是"存成"否"并进入统计。
       只接受明确的布尔表示，其余按 400 拒绝。 */
    if (raw === true || raw === 1) return true;
    if (raw === false || raw === 0) return false;
    const s = String(raw).trim().toLowerCase();
    if (['1', 'true', 'yes', '是'].includes(s)) return true;
    if (['0', 'false', 'no', '否'].includes(s)) return false;
    throw badRequest(`${ind.name}必须选择"是"或"否"`);
  }
  if (type === 'choice') {
    const options = Array.isArray(ind.options_json) ? ind.options_json : [];
    const value = String(raw);
    if (options.length && !options.some(x => String(typeof x === 'string' ? x : x?.value) === value)) {
      throw badRequest(`${ind.name}的值不在允许范围内`);
    }
    return value;
  }
  return clean(raw, 5000);
}

/** 将专家提交载荷规范化为总分、分项和通用结果；total_only 保持旧行为。 */
export function normalizeReviewResponse({ template, payload = {}, recommendationOptions = [] }) {
  const mode = String(template?.tpl?.response_mode || 'total_only');
  if (mode === 'total_only') {
    const total = toStrictNum(payload.total_score ?? payload.totalScore);
    if (total === null) throw badRequest('请填写总分');
    const max = Number(template?.tpl?.total_score);
    if (!Number.isFinite(max) || max <= 0) throw badRequest('评分模板满分未正确配置');
    if (total < 0 || total > max) throw badRequest(`总分需在 0~${max} 之间`);
    const rounded = Math.round(total * 100) / 100;
    return { mode, total: rounded, grade: bandName(template.bands || [], rounded), items: [], result: { total_score: rounded } };
  }
  const indicators = template?.indicators || [];
  if (!indicators.length && mode !== 'qualitative') throw badRequest('评分模板没有配置指标');
  const incoming = Array.isArray(payload.items) ? payload.items : [];
  const byId = new Map(incoming.map(x => [String(x.indicator_id || x.code || ''), x]));
  const items = indicators.map(ind => {
    const rawItem = byId.get(String(ind.id)) || byId.get(String(ind.code)) || {};
    const value = valueOf(ind, rawItem.value ?? rawItem.score);
    return {
      indicator_id: ind.id, indicator_code: ind.code, indicator_name: ind.name,
      value, score: String(ind.value_type || 'number') === 'number' ? value : null,
      max_score: ind.max_score ?? null, comment: clean(rawItem.comment ?? '', 5000), sort: Number(ind.sort) || 0,
    };
  });
  if (mode === 'indicator') {
    const totalScore = Number(template.tpl.total_score);
    if (!Number.isFinite(totalScore) || totalScore <= 0) throw badRequest('评分模板满分未正确配置');
    const calc = calcTotal({ indicators, items, totalScore });
    if (!calc.complete) throw badRequest('还有必填指标未评分');
    /* 全部指标都是"可选"时，一个都没填也会得到 complete=true（可选留空不进分母），
       于是总分是 null：null 总分进汇总会既不计入也不算缺评，看起来像"这位评委评过了"。
       指标模式必须至少给出一项得分才允许提交。 */
    if (calc.total === null || calc.total === undefined) {
      throw badRequest('指标全部留空无法计算总分：请至少给出一项指标的得分');
    }
    return { mode, total: calc.total, grade: bandName(template.bands || [], calc.total), items, result: { total_score: calc.total, parts: calc.parts } };
  }
  const allowed = Array.isArray(recommendationOptions) ? recommendationOptions.map(String) : [];
  const recommendation = clean(payload.recommendation ?? payload.overallGrade ?? payload.overall_grade ?? '', 100);
  if (allowed.length && !allowed.includes(recommendation)) {
    throw badRequest(recommendation ? '推荐意见不在本评审类型允许的选项中' : '请选择推荐意见');
  }
  const result = {
    ...(payload.result && typeof payload.result === 'object' ? payload.result : {}),
    items: items.map(x => ({ code: x.indicator_code, name: x.indicator_name, value: x.value, comment: x.comment })),
    overall_opinion: clean(payload.overall_opinion ?? payload.overallOpinion ?? '', 5000),
    recommendation,
  };
  return { mode, total: null, grade: result.recommendation || null, items, result };
}

export function templateSnapshot(template) {
  return {
    id: template?.tpl?.id,
    name: template?.tpl?.name,
    total_score: Number(template?.tpl?.total_score) || 0,
    response_mode: template?.tpl?.response_mode || 'total_only',
    version_no: Number(template?.tpl?.version_no) || 1,
    indicators: (template?.indicators || []).map(x => ({ ...x })),
    bands: (template?.bands || []).map(x => ({ ...x })),
  };
}
