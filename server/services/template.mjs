import { db } from '../db/index.mjs';
import { newId } from '../lib/util.mjs';
import { badRequest } from '../lib/errors.mjs';

/**
 * 评分参考维度。
 * 现行口径：专家按百分制给出**一个整体总分**，不再分项打分。
 * 下列四个维度仅作为给专家的评审参考提示（名称与提示语可编辑），
 * 其"参考占比"用于提示相对重要性，不参与任何计算，因此允许留空。
 */
export const DEFAULT_INDICATORS = [
  { code: 'SCI', name: '成果科学性', max_score: null, weight: null, min_score: 0, guide: '评审对象是否符合教育规律、是否经过实践检验、方案是否系统完整' },
  { code: 'INN', name: '成果创新性', max_score: null, weight: null, min_score: 0, guide: '理念、机制、模式、方法等方面的原创性与突破性' },
  { code: 'EFF', name: '成果实效性', max_score: null, weight: null, min_score: 0, guide: '解决教学问题的实际效果、育人质量提升与受益面' },
  { code: 'SPR', name: '成果推广性', max_score: null, weight: null, min_score: 0, guide: '评审对象的示范效应、可复制性与推广应用情况' },
];

/**
 * 分档与区分度规则的默认值：唯一一份定义在这里，随届次落库、随接口下发给界面。
 *
 * 为什么要有默认值：一个新建届次原来只拿到"参考维度"，分档和区分度全是空的，
 * 而启用评分表又硬性要求"分档连续覆盖 0~满分 + 至少一条区分度规则"——
 * 每个届次都得从零手工配一遍，配的过程还容易写出 49~50 这种空隙（启用时才报错）。
 * 现在新届次直接拿到一套可用默认值，管理员按本届实际情况分别调整；
 * 调整只作用于本届，其他届次各自的模板不受影响（模板挂在 batch_id 下，启用只归档同届次）。
 *
 * 分档按满分比例换算：满分改成 150 分时默认档跟着走，不会出现"默认档位只适配 100 分"的隐性写死。
 */
export const DEFAULT_TOTAL = 100;

const BAND_PRESETS = [
  { name: '优秀', min_ratio: 0.90, max_ratio: 1 },
  { name: '良好', min_ratio: 0.80, max_ratio: 0.90 },
  { name: '一般', min_ratio: 0.70, max_ratio: 0.80 },
  { name: '较差', min_ratio: 0.00, max_ratio: 0.70 },
];
const r2 = v => Math.round(v * 100) / 100;

/** 由比例算出连续覆盖 0~满分 的分档（档间不留空隙：上一档上限取本档上限比例减 0.01） */
export function defaultBands(total = DEFAULT_TOTAL) {
  const t = Number(total) > 0 ? Number(total) : DEFAULT_TOTAL;
  return BAND_PRESETS.map((b, i) => ({
    name: b.name,
    min: r2(t * b.min_ratio),
    max: b.max_ratio >= 1 ? r2(t) : r2(t * b.max_ratio - 0.01),
    sort: i,
  }));
}

export const RULE_KEYS = [
  { key: 'min_spread', label: '所评评审对象总分极差下限（分）', type: 'number', hint: '低于该值判定区分度不足',
    default_threshold: 10, default_action: 'warn', default_message: '所评项目总分极差偏小，建议拉开区分度' },
  { key: 'min_std', label: '所评评审对象总分标准差下限', type: 'number', hint: '分数过度集中时提示',
    default_threshold: 4, default_action: 'warn', default_message: '所评项目分数过于集中，建议拉开区分度' },
  { key: 'max_band_ratio', label: '同一档位占比上限（0~1）', type: 'number', hint: '如 0.7 表示同一档位不得超过 70%',
    default_threshold: 0.7, default_action: 'warn', default_message: '同一档位占比偏高，建议拉开区分度' },
];
export const RULE_KEYS_BY_KEY = new Map(RULE_KEYS.map(r => [r.key, r]));
export const defaultRules = () => RULE_KEYS.map(r => ({ key: r.key, threshold: r.default_threshold, action: r.default_action, message: r.default_message, enabled: true }));
/**
 * 随接口下发的规则清单与默认值（界面不再抄一份规则名与阈值）。
 * total 传当前满分：默认分档按比例换算，界面「按默认值填充」拿到的就是配得上这张表满分的一套档位。
 */
export const scoringDefaults = total => {
  const t = Number(total) > 0 ? Number(total) : DEFAULT_TOTAL;
  return { rule_defs: RULE_KEYS, defaults: { total_score: t, bands: defaultBands(t), rules: defaultRules() } };
};

const num = v => (v === null || v === undefined || v === '' ? null : Number(v));

/**
 * 启用前完整性校验。
 * 百分制整体打分下，指标项只是参考提示，允许不填占比；
 * 但分档必须完整覆盖 0~满分，否则无法划定等级；区分度阈值至少配一条，否则失去提示意义。
 */
export async function validateTemplateForActivation(templateId, dbo = db) {
  const tpl = await dbo.get('SELECT * FROM score_template WHERE id = ?', [templateId]);
  if (!tpl) throw badRequest('评分表模板不存在');
  const total = Number(tpl.total_score);
  const indicators = await dbo.all('SELECT * FROM score_indicator WHERE template_id = ? ORDER BY sort', [templateId]);
  const bands = await dbo.all('SELECT * FROM grade_band WHERE template_id = ? ORDER BY min_total', [templateId]);
  const rules = await dbo.all('SELECT * FROM score_rule WHERE template_id = ? AND enabled = 1', [templateId]);
  const problems = [];
  const responseMode = String(tpl.response_mode || 'total_only');

  /* 定性评审没有数值总分、分档或区分度规则。过去这里一律套用百分制校验，
     导致预置“教学案例”在管理端根本不能启用。三种响应模式必须各自校验。 */
  if (responseMode === 'qualitative') {
    if (!Number.isFinite(total) || total < 0) problems.push('定性模板满分应为 0 或留空');
    if (!indicators.length) problems.push('至少需要配置一个定性评价项');
  } else {
    if (!Number.isFinite(total) || total <= 0) problems.push('模板满分需为大于 0 的数值（百分制请填 100）');
    if (responseMode === 'indicator') {
      if (!indicators.length) problems.push('指标评分至少需要配置一个数值指标');
      indicators.forEach(i => {
        const max = Number(i.max_score);
        if (!Number.isFinite(max) || max <= 0) problems.push(`指标「${i.name || '未命名'}」需配置大于 0 的上限`);
        const min = Number(i.min_score ?? 0);
        if (!Number.isFinite(min) || min < 0 || min >= max) problems.push(`指标「${i.name || '未命名'}」的下限需满足 0 ≤ 下限 < 上限`);
      });
    }
  }
  indicators.forEach(i => {
    if (!String(i.name || '').trim()) problems.push('存在名称为空的参考维度');
    const w = num(i.weight);
    if (w !== null && (w < 0 || w > 1)) problems.push(`维度「${i.name}」的参考占比应留空或填 0~1 之间的小数`);
  });

  if (responseMode === 'total_only') {
    if (!bands.length) problems.push('至少需要配置一个分档（如 优秀/良好/一般/较差）');
  }
  if (responseMode === 'total_only' && bands.length) {
    const sorted = bands.map(b => ({ name: b.name, min: Number(b.min_total), max: Number(b.max_total) })).sort((a, b) => a.min - b.min);
    for (const b of sorted) {
      if (!String(b.name || '').trim()) problems.push('存在名称为空的档位');
      if (!Number.isFinite(b.min) || !Number.isFinite(b.max)) problems.push(`档位「${b.name || '未命名'}」的区间边界不是有效数字`);
      else if (b.min < 0 || b.max > total || b.min > b.max) problems.push(`档位「${b.name || '未命名'}」的区间需满足 0 ≤ 下限 ≤ 上限 ≤ 满分 ${total}`);
    }
    for (let k = 1; k < sorted.length; k++) {
      if (sorted[k].min <= sorted[k - 1].max) problems.push(`分档「${sorted[k].name}」与「${sorted[k - 1].name}」区间重叠`);
      else if (sorted[k].min > sorted[k - 1].max + 0.01) problems.push(`分档「${sorted[k - 1].name}」与「${sorted[k].name}」之间有空隙（${sorted[k - 1].max}~${sorted[k].min}）`);
    }
    if (sorted[0].min > 0) problems.push(`最低分档应从 0 开始，当前为 ${sorted[0].min}`);
    if (sorted[sorted.length - 1].max < total) problems.push(`最高分档应覆盖到满分 ${total}，当前为 ${sorted[sorted.length - 1].max}`);
  }
  if (responseMode === 'total_only' && !rules.length) problems.push('至少需要启用一条区分度规则，否则无法在提交时提示分数过度集中');
  /* M-18：阈值本身也要校验，否则"极差要求 -5 分""同档占比上限 3（=300%）"这类配置能启用并静默改变提示行为 */
  for (const r of (responseMode === 'total_only' ? rules : [])) {
    const th = Number(r.threshold);
    if (!Number.isFinite(th) || th < 0) { problems.push(`规则「${r.key}」的阈值需为不小于 0 的数字`); continue; }
    if (r.key === 'max_band_ratio' && th > 1) problems.push('规则「同档占比上限」的阈值应在 0~1 之间');
    if (r.key === 'min_spread' && th > total) problems.push(`规则「最小极差」的阈值 ${th} 超过满分 ${total}`);
  }
  if (problems.length) throw badRequest(`评分表不能启用：${[...new Set(problems)].join('；')}`, { problems: [...new Set(problems)] });
  return { ok: true, indicators: indicators.length, bands: bands.length, rules: rules.length };
}

/**
 * 区分度规则的键必须是已定义的三条之一。
 * 写错一个字母（min_spred）不会报错，只是这条规则永远不生效——专家提交时再也提示不了区分度不足，
 * 而这种"配置看着在、实际没跑"的问题事后极难发现，所以在录入这一侧直接挡掉。
 */
export function assertRuleKeys(rules) {
  if (!Array.isArray(rules)) return;
  const unknown = rules.map(r => String(r?.key || '')).filter(k => k && !RULE_KEYS_BY_KEY.has(k));
  if (unknown.length) {
    throw badRequest(`不认识的区分度规则：${[...new Set(unknown)].join('、')}。可用规则：${RULE_KEYS.map(r => `${r.label}（${r.key}）`).join(' / ')}`);
  }
}

/**
 * 把某个模板的分档与区分度规则写成默认值（按该模板自己的满分换算）。
 * 供"覆盖式"数据升级与界面「按默认值填充」复用：只动 bands 与 rules，参考维度与满分保持原样。
 * 管理员自己写过的提示文案保留（文案不是参数，改掉会让专家看到的提示与管理员当初写的不一致）。
 */
export async function applyScoringDefaults(templateId, dbo = db) {
  const tpl = await dbo.get('SELECT id, total_score FROM score_template WHERE id = ?', [templateId]);
  if (!tpl) return null;
  const before = {
    bands: (await dbo.all('SELECT name, min_total, max_total FROM grade_band WHERE template_id = ? ORDER BY sort', [tpl.id])),
    rules: (await dbo.all('SELECT rule_key, threshold, action, message, enabled FROM score_rule WHERE template_id = ?', [tpl.id])),
  };
  const msgs = new Map(before.rules.map(r => [r.rule_key, r.message]));
  await dbo.run('DELETE FROM grade_band WHERE template_id = ?', [tpl.id]);
  await dbo.run('DELETE FROM score_rule WHERE template_id = ?', [tpl.id]);
  const bands = defaultBands(tpl.total_score);
  for (const [i, b] of bands.entries()) {
    await dbo.run('INSERT INTO grade_band (id, template_id, name, min_total, max_total, sort) VALUES (?,?,?,?,?,?)',
      [newId(), tpl.id, b.name, b.min, b.max, i]);
  }
  const rules = defaultRules();
  for (const r of rules) {
    await dbo.run('INSERT INTO score_rule (id, template_id, rule_key, threshold, action, message, enabled) VALUES (?,?,?,?,?,?,?)',
      [newId(), tpl.id, r.key, r.threshold, r.action, msgs.get(r.key) || r.message, 1]);
  }
  return { before, after: { bands, rules } };
}
