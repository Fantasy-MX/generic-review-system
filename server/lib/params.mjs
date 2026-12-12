import { db } from '../db/index.mjs';
import { newId, toNum, toInt, j } from './util.mjs';
import { notFound, badRequest } from './errors.mjs';
/* L-7：写参走严格整型（http.mjs 只依赖 util/errors，这里引入不成环） */
import { toStrictInt } from './http.mjs';

/**
 * 届次参数中心。
 * 需求硬性规定"字数上限、完成人与完成单位人数上限、实践检验年限等做成届次参数配置，不写死在代码里"。
 * 实现方式：PARAM_DEFS 只描述元数据（键名 / 标签 / 类型 / 分组 / 建议默认值），
 * 真实取值一律来自 batch_param 表；代码里不出现魔法数字判断，全部通过 num()/check() 读取。
 * PARAM_DEFS 同时驱动前端"届次参数"配置页，新增参数只需在此追加一行。
 */
export const PARAM_DEFS = [
  { key: 'title_max_chars',        label: '评审对象名称字数上限（含符号）',   type: 'int',   group: 'limit',  hint: '主材料封面要求' },
  { key: 'member_max',             label: '成果完成人人数上限',           type: 'int',   group: 'limit',  hint: '汇总表与主材料一致' },
  { key: 'unit_max',               label: '评审对象完成单位个数上限',         type: 'int',   group: 'limit',  hint: '' },
  { key: 'practice_years_min',     label: '实践检验年限下限',             type: 'float', group: 'limit',  hint: '一般评审对象' },
  { key: 'group_min_projects',     label: '每组评审对象数下限',                 type: 'int',   group: 'group',
    /* 默认 1：导入按表里写了几项就长几项，"某个写法只有 1 项"是常态；下限设成 3 会让这种小组
       在派发前校验里被判阻断（整届派不出去），而它拦的不是错误、只是管理员没料到的分布。 */
    hint: '默认 1。低于下限是阻断级检查（会拦住整组派发），只有确定"一个组至少要评满 N 项"才调大' },
  { key: 'group_max_projects',     label: '每组评审对象数上限',                 type: 'int',   group: 'group',
    /* 上限是**人工归组**的护栏（防手滑把几百项塞进一组）；导入不受它约束、按实际条数抬（需求 §5.2）。 */
    hint: '默认 50。人工把评审对象分进组时超过上限会先问你是否把该组上限抬到实际条数；导入自动建组/归组不受此约束' },
  { key: 'material_max_mb',        label: '单材料大小上限（MB）',         type: 'int',   group: 'file',   hint: '' },
  { key: 'material_allowed_ext',   label: '材料格式白名单（逗号分隔）',   type: 'text',  group: 'file',   hint: '' },
  { key: 'summary_strategy',       label: '默认汇总策略',                 type: 'enum',  group: 'summary', options: ['plain_avg', 'drop_high_low', 'vote', 'recommendation', 'consensus'], hint: '' },
  { key: 'summary_drop_high',      label: '去掉最高分个数',               type: 'int',   group: 'summary', hint: '' },
  { key: 'summary_drop_low',       label: '去掉最低分个数',               type: 'int',   group: 'summary', hint: '' },
  { key: 'summary_missing_policy', label: '缺失分处理策略',               type: 'enum',  group: 'summary', options: ['exclude', 'zero', 'abort'], hint: '' },
  { key: 'summary_overdue_policy', label: '逾期分处理策略',               type: 'enum',  group: 'summary', options: ['exclude', 'include', 'abort'], hint: '' },
  { key: 'disc_min_samples',       label: '区分度判定所需最少已评评审对象数', type: 'int',   group: 'summary', hint: '已评数量不足时不提示区分度' },
  { key: 'few_experts_policy',     label: '评委数不齐时的排名口径',       type: 'enum',  group: 'summary', options: ['mark', 'single', 'block'],
    hint: '回避跳过导致某些评审对象的评委数少于同组其他评审对象时，排名怎么处理' },
  { key: 'deadline_reminder_hours', label: '截止前多久自动提醒（小时）',  type: 'int',   group: 'notify',
    hint: '默认在评审结束前 48 小时给未评完的专家发一次提醒；填 0 表示不发这一条（手动添加的提醒不受影响）' },
];

const DEF_MAP = new Map(PARAM_DEFS.map(d => [d.key, d]));
const GROUP_LABEL = { limit: '数量与字数上限', group: '分组评审对象数上下限', file: '材料限制', summary: '汇总策略' };

/**
 * 枚举取值的中文说明（唯一一份，界面上的下拉、快照详情、报错文案都读这里）。
 * 这三张表原先散在 summary.mjs / summary.js / batches.js / export.js / dashboard.js，
 * 同一个 plain_avg 出现过「全部平均」「全部取平均」两种说法，管理员在参数页选的词和快照上显示的词对不上，
 * 只能靠猜。字典放在参数中心这一侧：新增一个枚举参数只在这里加一行。
 * weighted 已停用，但历史快照存过这个值，保留一行标注，回看旧届次时才读得懂。
 */
export const STRATEGY_LABEL = { plain_avg: '全部取平均', drop_high_low: '去掉最高最低后平均', weighted: '指标加权平均（已停用策略）', vote: '票数汇总', recommendation: '推荐意见汇总', consensus: '共识汇总' };
export const MISSING_POLICY_LABEL = { exclude: '不计入', zero: '按 0 分计入', abort: '中止并报错' };
export const OVERDUE_POLICY_LABEL = { exclude: '不计入', include: '计入', abort: '中止并报错' };
/**
 * 评委数不齐时的排名口径（回避跳过留下的缺口没补上时，某些评审对象的评委数会比同组其他评审对象少一位）。
 * 默认 mark：照常排名，但界面与导出都标出"本项评委 N 人（本组 M 人）"——
 * 让落选方追问时系统能当场答上来，比悄悄抹平或干脆不派更符合评审的公信力要求。
 */
export const FEW_EXPERTS_POLICY_LABEL = {
  mark: '照常排名并标注评委数', single: '不排入名次，单列为「评委不足」', block: '阻断派发，先补齐评委',
};
export const ENUM_LABELS = { ...STRATEGY_LABEL, ...MISSING_POLICY_LABEL, ...FEW_EXPERTS_POLICY_LABEL, include: '计入' };
export const enumLabel = v => ENUM_LABELS[String(v)] ?? String(v ?? '');
for (const def of PARAM_DEFS) {
  if (def.type === 'enum') def.option_labels = Object.fromEntries(def.options.map(o => [o, enumLabel(o)]));
}
/** 报错文案用的"可选值"清单：中文在前、key 在后，管理员看得懂也改得对 */
export const enumOptionsText = def => (def.options || []).map(o => `${enumLabel(o)}（${o}）`).join(' / ');

/**
 * 已废弃的参数键：迁移时从 batch_param 清掉，界面上不再出现。
 * 关键词个数与四章节字数上限随「评审对象的基本信息」精简一并退役（正文不再录入系统），
 * 依托教改项目数量上限随教改项目清单一起退役（清单只在主材料 PDF 里）。
 */
export const RETIRED_PARAM_KEYS = ['project_min_experts', 'expert_max_projects', 'group_min_experts', 'group_max_experts',
  'annex_report_max_chars', 'practice_years_min_high',
  'keyword_max', 'section1_max_chars', 'section2_max_chars', 'section3_max_chars', 'section4_max_chars', 'reform_project_max'];

/**
 * 建议初始值：仅用于"新建届次时按模板落库"，业务判断不直接引用。
 * 分组上下限（需求方 2026-10-20 拍定）：下限 1、上限 50。
 * 下限写 1 是为了"只放了 1 项的组也派得出去任务"——低于下限拦的是人工建组的草率，
 * 不该拦住已经确认过的分组；上限 50 只是新建组与页面归组的初始护栏，
 * 真正的护栏在归组那一步：超过上限要管理员表态（见 services/group-cap.mjs）。
 */
export const PARAM_PRESETS = {
  校级: { title_max_chars: 35, member_max: 10, unit_max: 5,
    practice_years_min: 2,
    group_min_projects: 1, group_max_projects: 50,
    material_max_mb: 300, material_allowed_ext: 'pdf,doc,docx,xls,xlsx,ppt,pptx,zip,rar,jpg,jpeg,png',
    summary_strategy: 'plain_avg', summary_drop_high: 0, summary_drop_low: 0,
    summary_missing_policy: 'exclude', summary_overdue_policy: 'exclude', disc_min_samples: 4,
    few_experts_policy: 'mark' },
};

export const paramDef = key => DEF_MAP.get(key);

async function loadRows(batchId, runner = db) {
  const rows = await runner.all('SELECT param_key, param_value, value_type FROM batch_param WHERE batch_id = ?', [batchId]);
  const out = {};
  for (const r of rows) {
    out[r.param_key] = r.value_type === 'int' ? toInt(r.param_value)
      : r.value_type === 'float' ? toNum(r.param_value)
        : r.value_type === 'json' ? j(r.param_value, {})
          : r.value_type === 'bool' ? r.param_value === '1' || r.param_value === 'true'
            : r.param_value;
  }
  return out;
}

export async function getParams(batchId, runner = db) {
  const stored = await loadRows(batchId, runner);
  const merged = { ...stored };
  for (const def of PARAM_DEFS) if (!(def.key in merged)) merged[def.key] = undefined;
  return merged;
}

/** 取参数；届次未配置该键时报错，杜绝隐式默认值 */
export async function num(batchId, key) {
  const v = (await loadRows(batchId))[key];
  if (v === undefined || v === null || v === '') throw badRequest(`届次参数「${DEF_MAP.get(key)?.label || key}」尚未配置，请先在届次参数中填写`);
  return v;
}

export async function setParams(batchId, map) {
  const existed = await loadRows(batchId);
  const changed = [];
  const writes = [];
  /* 先完整规范化并校验整份 map，再开始写：未知键或非法值不能留下"前一项已写、后一项报错"的半套参数。 */
  for (const [key, raw] of Object.entries(map || {})) {
    const def = DEF_MAP.get(key);
    if (!def) throw badRequest(`未知参数：${key}`);
    let value = raw;
    /* L-7：int 参数写库前严格校验——`summary_drop_high=1.9` 静默成 1 会少扣一个最高分，
       这种"以为设了 2 实际是 1"的口径错位必须当场 400，不能存进去一个被悄悄改小的值。
       字符串先去首尾空白（界面输入框可能带空格），数字类型原样进 toStrictInt。 */
    if (def.type === 'int') {
      value = toStrictInt(typeof raw === 'string' ? raw.trim() : raw, 0, def.label);
      if (!(Number.isFinite(value) && value >= 0)) throw badRequest(`${def.label} 需为非负整数`);
    }
    else if (def.type === 'float') { value = toNum(raw, NaN); if (!Number.isFinite(value)) throw badRequest(`${def.label} 需为数字`); }
    else if (def.type === 'enum') { if (!def.options.includes(String(raw))) throw badRequest(`${def.label} 只能是：${enumOptionsText(def)}，收到「${raw}」`); value = String(raw); }
    else value = String(raw ?? '').trim();
    if (String(existed[key] ?? '') === String(value)) continue;
    writes.push({ key, value: String(value), type: def.type === 'json' ? 'json' : def.type, remark: def.hint || '' });
    changed.push({ key, label: def.label, from: existed[key] ?? null, to: value });
  }
  await db.tx(async t => {
    for (const item of writes) {
      const updated = await t.run('UPDATE batch_param SET param_value = ? WHERE batch_id = ? AND param_key = ?', [item.value, batchId, item.key]);
      /* 不按事务外快照决定 INSERT/UPDATE：并发先写入时改为更新，避免同键重复或整批失败。 */
      if (Number(updated?.changes ?? 0) > 0) continue;
      await t.run('INSERT INTO batch_param (id, batch_id, param_key, param_value, value_type, remark) VALUES (?,?,?,?,?,?)',
        [newId(), batchId, item.key, item.value, item.type, item.remark]);
    }
  });
  return changed;
}

/** 为新建届次按模板一次性落库参数（值仍可随后在后台修改）。统一使用 SQLite 可执行的写法 */
export async function applyPreset(batchId, level = '校级', overrides = {}) {
  const preset = { ...(PARAM_PRESETS[level] || PARAM_PRESETS['校级']), ...overrides };
  const existed = await loadRows(batchId);
  let n = 0;
  for (const def of PARAM_DEFS) {
    if (preset[def.key] === undefined) continue;
    // 预设也走一遍枚举校验：改了 PARAM_PRESETS 里一个字，宁可建届次时就报错，也不要留下一个界面显示成英文 key 的库
    if (def.type === 'enum' && !def.options.includes(String(preset[def.key]))) {
      throw badRequest(`${def.label} 预设值非法，只能是：${enumOptionsText(def)}，收到「${preset[def.key]}」`);
    }
    const value = String(preset[def.key]);
    const type = def.type === 'json' ? 'json' : def.type;
    if (def.key in existed) {
      await db.run('UPDATE batch_param SET param_value = ? WHERE batch_id = ? AND param_key = ?', [value, batchId, def.key]);
    } else {
      await db.run('INSERT INTO batch_param (id, batch_id, param_key, param_value, value_type, remark) VALUES (?,?,?,?,?,?)',
        [newId(), batchId, def.key, value, type, def.hint || '']);
    }
    n += 1;
  }
  return n;
}

/**
 * 单材料大小上限（字节）。**不做静默兜底**：原先两处调用各写了一份 `Number(p.material_max_mb) || 50`，
 * 管理员把上限填成 0（想表达"不限制"）时拿到的是 50MB 且没有任何提示，
 * 而两处兜底值还不一样（一处 50、一处跟 UPLOAD_MAX_BYTES），同一个参数在两条通道上限不同。
 * 0 / 负数 / 非数字一律当场给可操作的中文原因——这个参数决定"能不能传上来"，猜不得。
 */
export function materialMaxBytes(p) {
  const raw = p?.material_max_mb;
  const n = Number(raw);
  if (raw === undefined || raw === null || String(raw).trim() === '' || !Number.isFinite(n) || n <= 0) {
    throw badRequest(`届次参数「单材料大小上限（MB）」当前为「${raw ?? '未配置'}」，必须是 1 以上的数字；请到「届次与参数 → ③ 数量与字数上限」改正后再上传`);
  }
  return Math.round(n * 1024 * 1024);
}

/** 校验项目基本信息是否越界（导入与手工录入共用）：只校验现在真正落库的那几项。
    loadedParams 供批量导入传入预载结果；未传时仍按原路径实时读取，保持手工录入口径。 */
export async function checkProjectLimits(batchId, proj, loadedParams = null) {
  const p = loadedParams || await getParams(batchId);
  return checkProjectLimitsWithParams(proj, p);
}

/** 纯校验分支：参数已在批次入口预载时使用，不再为每一行重复查询数据库。 */
export function checkProjectLimitsWithParams(proj, p) {
  const need = ['title_max_chars', 'member_max', 'unit_max', 'practice_years_min'];
  for (const k of need) if (p[k] === undefined) throw badRequest(`届次参数「${DEF_MAP.get(k)?.label}」未配置，无法校验`);
  const issues = [];
  const push = (field, reason, value) => issues.push({ field, reason, value });
  if (proj.title && String(proj.title).replace(/\s/g, '').length > p.title_max_chars) push('title', `评审对象名称超过 ${p.title_max_chars} 字`, String(proj.title).length);
  /* 完成人个数按「成果完成人」这一条姓名串实算，不再单独存总人数列 */
  const memberCount = proj.member_count ?? String(proj.members_text || '').split(/[、,，;；]/).map(s => s.trim()).filter(Boolean).length;
  if (memberCount != null && memberCount > p.member_max) push('members_text', `完成人超过 ${p.member_max} 人`, memberCount);
  const unitCount = proj.unit_count ?? String(proj.member_units || '').split(/[、,，;；]/).map(s => s.trim()).filter(Boolean).length;
  if (unitCount != null && unitCount > p.unit_max) push('member_units', `完成单位超过 ${p.unit_max} 个`, unitCount);
  if (proj.practice_years != null && proj.practice_years < p.practice_years_min) push('practice_years', `实践检验期不足 ${p.practice_years_min} 年`, proj.practice_years);
  return { ok: issues.length === 0, issues, params: p };
}

export function paramGroups() {
  const groups = {};
  for (const def of PARAM_DEFS) {
    (groups[def.group] ||= { label: GROUP_LABEL[def.group] || def.group, items: [] }).items.push(def);
  }
  return Object.values(groups);
}

export { notFound };
