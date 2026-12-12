import crypto from 'node:crypto';
import { MATERIAL_KIND, STAGE_KIND, RESPONSE_MODE } from './value-sets.mjs';

/** 评审类型配置的纯函数层：不访问数据库，也不依赖 Express/业务服务。 */
export const CONFIG_SCHEMA_VERSION = 1;

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_CONFIG_DEPTH = 24;
const MAX_ARRAY_ITEMS = 1000;
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const FIELD_TYPES = new Set(['text', 'int', 'num', 'number', 'boolean', 'bool', 'choice', 'enum', 'list', 'date']);
const INDICATOR_VALUE_TYPES = new Set(['number', 'choice', 'text', 'boolean']);
/* 值域与界面词表同源（services/states.mjs 一份定义，随 /api/meta/domain 下发）：
   原先这里、界面向导、域字典各抄一份，加一个阶段类型要改三处，漏一处就出现"配置存得进、界面显示英文原值"。 */
const MATERIAL_KINDS = new Set(Object.keys(MATERIAL_KIND));
const MATERIAL_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'zip', 'rar', 'jpg', 'jpeg', 'png',
]);
const IMPORT_KINDS = new Set(['text', 'int', 'num', 'bool', 'code', 'ignore']);
const STAGE_KINDS = new Set(Object.keys(STAGE_KIND));
const RESPONSE_MODES = new Set(Object.keys(RESPONSE_MODE));
const SUMMARY_STRATEGIES = new Set(['plain_avg', 'drop_high_low', 'vote', 'recommendation', 'consensus']);
const CAPABILITIES = new Set([
  'legacy_import', 'dynamic_fields', 'material_requirements', 'staged_workflow',
  'summary_vote', 'recommendation', 'consensus',
]);
const PROJECT_COLUMNS = new Set([
  'title', 'recommend_seq', 'first_member_name', 'members_text', 'category_code',
  'practice_years', 'is_reform_outcome', 'recommend_unit', 'member_units',
]);
/* legacy 适配器的完整列白名单，必须与 xlsx-import.mjs:IMPORT_COLUMNS 同步。
   纯函数层不能反向依赖业务服务；只有 import_template.legacy=true 才允许这些非 fields 键。 */
const LEGACY_IMPORT_KEYS = new Set([
  'submit_time', 'answer_id', 'answer_seconds', 'submitter', 'recommend_seq', 'title',
  'member_total', 'member1_name', 'member1_no', 'member1_mobile',
  'member2_name', 'member2_no', 'member3_name', 'member3_no', 'member4_name', 'member4_no',
  'member5_name', 'member5_no', 'member6_name', 'member6_no', 'member7_name', 'member7_no',
  'member8_name', 'member8_no', 'member9_name', 'member9_no', 'member10_name', 'member10_no',
  'recommend_unit', 'recommend_unit_fill', 'is_joint', 'member_units', 'category_code',
  'practice_years', 'is_reform_outcome', 'reform_count',
  'reform1', 'reform2', 'reform3', 'reform4', 'reform5', 'group_name',
]);
const TOP_LEVEL_KEYS = ['meta', 'fields', 'materials', 'import_template', 'workflow', 'scoring', 'summary', 'capabilities'];
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const isPlainObject = v => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isFiniteNumber = v => typeof v === 'number' && Number.isFinite(v);
const canonicalValue = (value, seen = new WeakSet()) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('配置包含非有限数字');
    return value;
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value === 'bigint') throw new TypeError('配置不能包含 BigInt');
  if (typeof value !== 'object') throw new TypeError(`配置包含不支持的值：${typeof value}`);
  if (seen.has(value)) throw new TypeError('配置包含循环引用');
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(v => canonicalValue(v, seen) ?? null);
    const entries = Object.keys(value).sort().map(k => [k, canonicalValue(value[k], seen)])
      .filter(([, v]) => v !== undefined);
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
};

/** 递归排序对象键；数组保持顺序。返回可与原配置分离的深拷贝。 */
export function canonicalConfig(config) {
  return canonicalValue(config);
}

/** SHA-256 of canonical JSON；同样内容不因对象键顺序变化而漂移。 */
export function configHash(config) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalConfig(config))).digest('hex');
}

/**
 * 届次覆盖配置：普通对象逐键合并；数组是完整替换，不按下标深合并。
 * 结果深冻结，避免调用方在生成快照后继续改写同一份内存对象。
 */
export function resolveEffectiveConfig(typeConfig, overrides = {}) {
  const merge = (base, patch) => {
    if (patch === undefined) return canonicalConfig(base);
    if (Array.isArray(patch)) return canonicalConfig(patch);
    if (isPlainObject(base) && isPlainObject(patch)) {
      const keys = [...new Set([...Object.keys(base), ...Object.keys(patch)])];
      return Object.fromEntries(keys.map(k => [k, merge(base[k], patch[k])]));
    }
    return canonicalConfig(patch);
  };
  const freeze = v => {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) {
      for (const child of Object.values(v)) freeze(child);
      Object.freeze(v);
    }
    return v;
  };
  return freeze(merge(typeConfig, overrides));
}

export const numericBands = total => [
  { key: 'excellent', name: '优秀', min: 90, max: 100 },
  { key: 'good', name: '良好', min: 80, max: 89.99 },
  { key: 'average', name: '一般', min: 70, max: 79.99 },
  { key: 'poor', name: '较差', min: 0, max: 69.99 },
].map(b => ({ ...b, min: b.min * total / 100, max: b.max * total / 100 }));

const awardFields = [
  { key: 'title', label: '成果名称', type: 'text', required: true, project_column: 'title', max_length: 120 },
  { key: 'recommend_seq', label: '单位推荐序号', type: 'number', required: false, project_column: 'recommend_seq' },
  { key: 'first_member_name', label: '第一完成人姓名', type: 'text', required: false, project_column: 'first_member_name' },
  { key: 'members_text', label: '成果完成人', type: 'text', required: false, project_column: 'members_text' },
  {
    key: 'category_code', label: '成果类别', type: 'choice', required: false, project_column: 'category_code',
    options: Array.from({ length: 14 }, (_, i) => {
      const value = String(i + 1).padStart(2, '0');
      return { value, label: value };
    }),
  },
  { key: 'practice_years', label: '实践检验期（年）', type: 'number', required: false, project_column: 'practice_years', min: 0 },
  { key: 'is_reform_outcome', label: '是否为教改项目转化成果', type: 'boolean', required: false, project_column: 'is_reform_outcome' },
];

const baseMeta = (objectLabel, name, description, tags) => ({
  schema_version: CONFIG_SCHEMA_VERSION,
  object_label: objectLabel,
  name,
  description,
  tags,
  labels: { object: objectLabel, project: objectLabel },
});

/** 三种出厂类型。教学成果奖的 42 列在服务初始化时从 IMPORT_COLUMNS 延迟读取并冻结。 */
export const REVIEW_TYPE_PRESETS = {
  teaching_award: {
    code: 'teaching_award',
    name: '教学成果奖',
    description: '沿用成果奖七项基本信息、两份 PDF 材料与专家整体评分。',
    config: {
      meta: baseMeta('成果', '教学成果奖', '保留 legacy-award 导入、分组、派发和汇总行为。', ['教学成果', '专家评审']),
      fields: awardFields,
      materials: [
        { key: 'application', kind: 'application', requirement_code: 'application', name: '教学成果奖申报书', min: 1, max: 1, extensions: ['pdf', 'doc', 'docx'] },
        { key: 'annex', kind: 'annex', requirement_code: 'annex', name: '教学成果奖申报书附件', min: 1, max: 1, extensions: ['pdf', 'doc', 'docx', 'zip', 'rar'] },
      ],
      import_template: {
        profile_code: 'legacy_award_42', legacy: true, sheet_name: '表格视图', columns: [],
        columns_source: 'server/services/xlsx-import.mjs:IMPORT_COLUMNS',
      },
      workflow: {
        mode: 'legacy',
        stages: [{ key: 'expert_review', name: '专家评审', kind: 'review', ordinal: 1, round_no: 1, config: {} }],
      },
      scoring: { mode: 'total_only', response_mode: 'total_only', total_score: 100, indicators: [], bands: numericBands(100) },
      summary: {
        default_strategy: 'plain_avg', strategies: ['plain_avg', 'drop_high_low'],
        drop_high: 0, drop_low: 0, missing_policy: 'exclude', overdue_policy: 'exclude',
      },
      capabilities: ['legacy_import', 'dynamic_fields', 'material_requirements', 'staged_workflow'],
    },
  },
  teaching_reform: {
    code: 'teaching_reform',
    name: '教改项目',
    description: '教改项目两阶段评审：专家指标评分后进入委员会投票。',
    config: {
      meta: baseMeta('项目', '教改项目', '适用于教学改革、课程与教学团队建设项目。', ['教改项目', '两阶段']),
      fields: [
        { key: 'title', label: '项目名称', type: 'text', required: true, project_column: 'title', max_length: 120 },
        {
          key: 'category', label: '项目类别', type: 'choice', required: true,
          options: [
            { value: 'teaching_reform', label: '教学改革项目' },
            { value: 'course_building', label: '课程建设项目' },
            { value: 'teaching_team', label: '教学团队建设项目' },
          ],
        },
        { key: 'owner', label: '项目负责人', type: 'text', required: true, max_length: 80 },
        { key: 'cycle', label: '建设周期', type: 'text', required: true, max_length: 80 },
      ],
      materials: [
        { key: 'application', kind: 'application', requirement_code: 'application', name: '教改项目申报书', min: 1, max: 1, extensions: ['pdf', 'doc', 'docx'] },
        { key: 'report', kind: 'annex', requirement_code: 'report', name: '教改项目报告', min: 1, max: 1, extensions: ['pdf', 'doc', 'docx'] },
        { key: 'support', kind: 'other', requirement_code: 'support', name: '建设支撑材料', min: 0, max: 20, extensions: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'zip', 'rar', 'jpg', 'jpeg', 'png'] },
      ],
      import_template: {
        profile_code: 'teaching_reform_basic', legacy: false, sheet_name: '项目导入',
        columns: [
          { key: 'title', header: '项目名称', kind: 'text', required: true },
          { key: 'category', header: '项目类别', kind: 'code', required: true },
          { key: 'owner', header: '项目负责人', kind: 'text', required: true },
          { key: 'cycle', header: '建设周期', kind: 'text', required: true },
        ],
      },
      workflow: {
        mode: 'stage',
        stages: [
          { key: 'expert_review', name: '专家评审', kind: 'review', ordinal: 1, round_no: 1, config: {} },
          { key: 'committee_vote', name: '委员会投票', kind: 'vote', ordinal: 2, round_no: 1, config: {} },
        ],
      },
      scoring: {
        mode: 'indicator', response_mode: 'indicator', total_score: 100,
        indicators: [
          { key: 'problem', code: 'PROBLEM', name: '问题导向', value_type: 'number', required: true, weight: 0.25, max_score: 100, min_score: 0, guide: '问题是否真实、紧迫且具有教学代表性' },
          { key: 'design', code: 'DESIGN', name: '改革设计', value_type: 'number', required: true, weight: 0.30, max_score: 100, min_score: 0, guide: '改革方案是否系统、可实施' },
          { key: 'practice', code: 'PRACTICE', name: '实践过程', value_type: 'number', required: true, weight: 0.25, max_score: 100, min_score: 0, guide: '改革是否经过完整实践检验' },
          { key: 'outcome', code: 'OUTCOME', name: '建设成效', value_type: 'number', required: true, weight: 0.20, max_score: 100, min_score: 0, guide: '育人成效与示范推广价值' },
        ],
        bands: numericBands(100),
      },
      summary: {
        default_strategy: 'plain_avg', strategies: ['plain_avg', 'vote'],
        drop_high: 0, drop_low: 0, missing_policy: 'exclude', overdue_policy: 'exclude',
        vote: { threshold: 0.5, quorum: 1 },
      },
      capabilities: ['dynamic_fields', 'material_requirements', 'staged_workflow', 'summary_vote'],
    },
  },
  teaching_case: {
    code: 'teaching_case',
    name: '教学案例',
    description: '教学案例三阶段评审：资格审核、专家定性评价与确认推荐。',
    config: {
      meta: baseMeta('案例', '教学案例', '适用于课程教学案例与典型教学实践案例。', ['教学案例', '三阶段']),
      fields: [
        { key: 'title', label: '案例名称', type: 'text', required: true, project_column: 'title', max_length: 120 },
        { key: 'discipline', label: '所属学科', type: 'text', required: true, max_length: 100 },
        {
          key: 'audience', label: '适用对象', type: 'choice', required: true,
          options: [
            { value: 'undergraduate', label: '本科生' },
            { value: 'postgraduate', label: '研究生' },
            { value: 'teacher', label: '教师' },
            { value: 'social_learner', label: '社会学习者' },
          ],
        },
      ],
      materials: [
        { key: 'case_description', kind: 'application', requirement_code: 'case_description', name: '案例说明', min: 1, max: 1, extensions: ['pdf', 'doc', 'docx'] },
        { key: 'teaching_design', kind: 'annex', requirement_code: 'teaching_design', name: '教学设计', min: 0, max: 1, extensions: ['pdf', 'doc', 'docx'] },
        { key: 'evidence', kind: 'other', requirement_code: 'evidence', name: '实施证据', min: 0, max: 10, extensions: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'zip', 'rar', 'jpg', 'jpeg', 'png'] },
      ],
      import_template: {
        profile_code: 'teaching_case_basic', legacy: false, sheet_name: '案例导入',
        columns: [
          { key: 'title', header: '案例名称', kind: 'text', required: true },
          { key: 'discipline', header: '所属学科', kind: 'text', required: true },
          { key: 'audience', header: '适用对象', kind: 'code', required: true },
        ],
      },
      workflow: {
        mode: 'stage',
        stages: [
          { key: 'qualification', name: '资格审核', kind: 'qualification', ordinal: 1, round_no: 1, config: {} },
          { key: 'expert_review', name: '专家评审', kind: 'review', ordinal: 2, round_no: 1, config: {} },
          { key: 'confirmation', name: '结果确认', kind: 'confirmation', ordinal: 3, round_no: 1, config: {} },
        ],
      },
      scoring: {
        mode: 'qualitative', response_mode: 'qualitative', total_score: 0,
        indicators: [
          {
            key: 'value', code: 'VALUE', name: '案例价值', value_type: 'choice', required: true,
            weight: 0, max_score: 0, min_score: 0,
            options: [{ value: 'high', label: '突出' }, { value: 'medium', label: '一般' }, { value: 'low', label: '较弱' }],
          },
          { key: 'innovation', code: 'INNOVATION', name: '创新说明', value_type: 'text', required: true, weight: 0, max_score: 0, min_score: 0 },
          { key: 'evidence', code: 'EVIDENCE', name: '证据充分性', value_type: 'boolean', required: true, weight: 0, max_score: 0, min_score: 0 },
        ],
        bands: [],
      },
      summary: {
        default_strategy: 'recommendation', strategies: ['recommendation', 'consensus'],
        missing_policy: 'exclude', overdue_policy: 'exclude',
        recommendation: { options: ['recommend', 'not_recommend'] },
        consensus: { min_agree_ratio: 0.8 },
      },
      capabilities: ['dynamic_fields', 'material_requirements', 'staged_workflow', 'recommendation', 'consensus'],
    },
  },
};

/** 校验配置；errors 为阻断项，warnings 为不阻断但需管理员知悉的事项。 */
export function validateReviewConfig(config) {
  const errors = [], warnings = [];
  const err = message => errors.push(message);
  const warn = message => warnings.push(message);
  const section = (key, predicate, label) => {
    const value = config?.[key];
    if (!predicate(value)) err(`${label} ${key} 必须是${typeof value === 'object' ? '有效对象' : '对象'}`);
    return isPlainObject(value) ? value : null;
  };
  const checkKey = (item, path, seen) => {
    const key = String(item?.key ?? item?.field_key ?? item?.code ?? '').trim();
    if (!KEY_RE.test(key)) err(`${path}.key 必须是小写字母开头、仅含小写字母/数字/下划线的键`);
    else if (seen.has(key)) err(`${path}.key 重复：${key}`);
    else seen.add(key);
    return key;
  };
  const checkOptions = (options, path, { required = false } = {}) => {
    if (options === undefined && !required) return;
    if (!Array.isArray(options) || !options.length) { err(`${path}.options 必须是非空数组`); return; }
    const seen = new Set();
    options.forEach((option, i) => {
      const value = isPlainObject(option) ? option.value : option;
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        err(`${path}.options[${i}] 缺少有效 value`);
        return;
      }
      const id = `${typeof value}:${String(value)}`;
      if (seen.has(id)) err(`${path}.options 重复值：${String(value)}`);
      seen.add(id);
    });
  };

  if (!isPlainObject(config)) return { ok: false, errors: ['评审配置必须是 JSON 对象'], warnings };
  const walkErrors = [];
  const walk = (value, path, depth, seen) => {
    if (depth > MAX_CONFIG_DEPTH) { walkErrors.push(`配置深度超过 ${MAX_CONFIG_DEPTH} 层（${path}）`); return; }
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) walkErrors.push(`${path} 不是有限数字`);
      return;
    }
    if (typeof value !== 'object') { walkErrors.push(`${path} 不是 JSON 值`); return; }
    if (seen.has(value)) { walkErrors.push(`${path} 包含循环引用`); return; }
    seen.add(value);
    if (Array.isArray(value)) {
      if (value.length > MAX_ARRAY_ITEMS) walkErrors.push(`${path} 数组项超过 ${MAX_ARRAY_ITEMS}`);
      value.forEach((v, i) => walk(v, `${path}[${i}]`, depth + 1, seen));
    } else {
      for (const [k, v] of Object.entries(value)) {
        if (DANGEROUS_KEYS.has(k)) walkErrors.push(`${path} 包含危险键 ${k}`);
        walk(v, `${path}.${k}`, depth + 1, seen);
      }
    }
    seen.delete(value);
  };
  walk(config, '$', 0, new WeakSet());
  errors.push(...walkErrors);
  try {
    const bytes = Buffer.byteLength(JSON.stringify(config));
    if (bytes > MAX_CONFIG_BYTES) err(`配置 JSON 大小 ${bytes} 字节，超过 ${MAX_CONFIG_BYTES} 字节上限`);
  } catch (e) { err(`配置无法序列化为 JSON：${e.message}`); }
  if (walkErrors.length) return { ok: errors.length === 0, errors: [...new Set(errors)], warnings };

  for (const key of Object.keys(config)) if (!TOP_LEVEL_KEYS.includes(key)) warn(`未知顶层配置段：${key}`);
  for (const key of TOP_LEVEL_KEYS) if (!(key in config)) err(`缺少配置段：${key}`);

  const meta = section('meta', isPlainObject, '基础信息');
  if (meta) {
    if (meta.schema_version !== CONFIG_SCHEMA_VERSION) err(`meta.schema_version 必须为 ${CONFIG_SCHEMA_VERSION}`);
    if (!String(meta.object_label || '').trim()) err('meta.object_label 不能为空');
    if (!String(meta.name || '').trim()) err('meta.name 不能为空');
    if (meta.tags !== undefined && (!Array.isArray(meta.tags) || meta.tags.some(t => typeof t !== 'string' || !t.trim()))) {
      err('meta.tags 必须是字符串数组');
    }
  }

  const fields = config.fields;
  if (!Array.isArray(fields) || !fields.length) err('fields 必须是非空数组');
  else {
    const seen = new Set();
    fields.forEach((field, i) => {
      const path = `fields[${i}]`;
      if (!isPlainObject(field)) { err(`${path} 必须是对象`); return; }
      const key = checkKey(field, path, seen);
      if (!String(field.label || '').trim()) err(`${path}.label 不能为空`);
      if (!FIELD_TYPES.has(field.type)) err(`${path}.type 未知字段类型：${String(field.type)}`);
      if (field.type === 'choice' || field.type === 'enum') checkOptions(field.options, path, { required: true });
      if (field.required !== undefined && typeof field.required !== 'boolean') err(`${path}.required 必须是布尔值`);
      if (field.project_column !== undefined && !PROJECT_COLUMNS.has(field.project_column)) {
        err(`${path}.project_column 未知 project 列：${String(field.project_column)}`);
      }
      if (field.storage !== undefined) {
        const storage = String(field.storage || '').trim();
        if (storage.startsWith('project.') && !PROJECT_COLUMNS.has(storage.slice('project.'.length))) {
          err(`${path}.storage 未知 project 列：${storage}`);
        } else if (storage && !storage.startsWith('project.') && !['dynamic', 'project_field', 'project_field_value'].includes(storage)) {
          err(`${path}.storage 必须是 project.<列> 或 dynamic`);
        }
      }
      if (field.max_length !== undefined && (!Number.isInteger(field.max_length) || field.max_length < 1 || field.max_length > 1000)) {
        err(`${path}.max_length 必须是 1~1000 的整数`);
      }
      if (field.min !== undefined && !isFiniteNumber(field.min)) err(`${path}.min 必须是有限数字`);
      if (field.max !== undefined && !isFiniteNumber(field.max)) err(`${path}.max 必须是有限数字`);
      if (isFiniteNumber(field.min) && isFiniteNumber(field.max) && field.min > field.max) err(`${path}.min 不能大于 max`);
      if (key && !field.project_column && field.required && !['dynamic_fields'].some(c => (config.capabilities || []).includes(c))) {
        warn(`动态字段 ${key} 未声明 dynamic_fields 能力`);
      }
    });
  }

  const materials = config.materials;
  if (!Array.isArray(materials) || !materials.length) err('materials 必须是非空数组');
  else {
    const seen = new Set();
    materials.forEach((material, i) => {
      const path = `materials[${i}]`;
      if (!isPlainObject(material)) { err(`${path} 必须是对象`); return; }
      checkKey(material, path, seen);
      if (!String(material.name || '').trim()) err(`${path}.name 不能为空`);
      if (!MATERIAL_KINDS.has(material.kind)) err(`${path}.kind 未知材料类型：${String(material.kind)}`);
      if (!Number.isInteger(material.min) || material.min < 0 || material.min > 100) err(`${path}.min 必须是 0~100 的整数`);
      if (!Number.isInteger(material.max) || material.max < 0 || material.max > 100) err(`${path}.max 必须是 0~100 的整数`);
      if (Number.isInteger(material.min) && Number.isInteger(material.max) && material.min > material.max) err(`${path}.min 不能大于 max`);
      if (!Array.isArray(material.extensions) || !material.extensions.length) err(`${path}.extensions 必须是非空数组`);
      else material.extensions.forEach((ext, j) => {
        const normalized = typeof ext === 'string' ? ext.trim().replace(/^\./, '').toLowerCase() : '';
        if (!MATERIAL_EXTENSIONS.has(normalized)) err(`${path}.extensions[${j}] 未知扩展名：${String(ext)}`);
      });
    });
  }

  const importTemplate = section('import_template', isPlainObject, '导入模板');
  if (importTemplate) {
    if (!KEY_RE.test(String(importTemplate.profile_code || ''))) err('import_template.profile_code 必须是合法 key');
    if (importTemplate.legacy !== undefined && typeof importTemplate.legacy !== 'boolean') err('import_template.legacy 必须是布尔值');
    const fieldKeys = new Set((Array.isArray(fields) ? fields : [])
      .filter(isPlainObject).map(field => String(field.key || '').trim()).filter(Boolean));
    const legacyKeys = importTemplate.legacy === true ? LEGACY_IMPORT_KEYS : new Set();
    if (!Array.isArray(importTemplate.columns)) err('import_template.columns 必须是数组');
    else {
      if (!importTemplate.legacy && !importTemplate.columns.length) err('非 legacy 导入模板至少需要一列');
      const seen = new Set();
      importTemplate.columns.forEach((column, i) => {
        const path = `import_template.columns[${i}]`;
        if (!isPlainObject(column)) { err(`${path} 必须是对象`); return; }
        const key = String(column.key ?? '').trim();
        if (!KEY_RE.test(key)) err(`${path}.key 必须是小写字母开头、仅含小写字母/数字/下划线的键`);
        else if (seen.has(key)) err(`${path}.key 重复：${key}`);
        else seen.add(key);
        if (key && !fieldKeys.has(key) && !legacyKeys.has(key)) {
          err(`${path}.key 必须引用 fields.key${importTemplate.legacy === true ? '或 legacy 导入白名单' : ''}：${key}`);
        }
        if (column.field_key !== undefined && String(column.field_key).trim() !== key) {
          err(`${path}.field_key 必须与 key 一致，避免表头映射与字段写入指向不同键`);
        }
        if (!String(column.header || '').trim()) err(`${path}.header 不能为空`);
        if (!IMPORT_KINDS.has(column.kind)) err(`${path}.kind 未知导入列类型：${String(column.kind)}`);
        if (column.required !== undefined && typeof column.required !== 'boolean') err(`${path}.required 必须是布尔值`);
      });
    }
  }

  const workflow = section('workflow', isPlainObject, '工作流');
  if (workflow) {
    if (!['legacy', 'stage'].includes(workflow.mode)) err('workflow.mode 只能是 legacy 或 stage');
    if (!Array.isArray(workflow.stages) || !workflow.stages.length) err('workflow.stages 必须是非空数组');
    else {
      const keys = new Set(), ordinals = new Set();
      let reviewCount = 0;
      workflow.stages.forEach((stage, i) => {
        const path = `workflow.stages[${i}]`;
        if (!isPlainObject(stage)) { err(`${path} 必须是对象`); return; }
        checkKey(stage, path, keys);
        if (!String(stage.name || '').trim()) err(`${path}.name 不能为空`);
        if (!STAGE_KINDS.has(stage.kind)) err(`${path}.kind 未知阶段类型：${String(stage.kind)}`);
        if (stage.kind === 'review') reviewCount += 1;
        if (!Number.isInteger(stage.ordinal) || stage.ordinal < 1) err(`${path}.ordinal 必须是正整数`);
        else if (ordinals.has(stage.ordinal)) err(`${path}.ordinal 重复：${stage.ordinal}`);
        else ordinals.add(stage.ordinal);
        if (!Number.isInteger(stage.round_no) || stage.round_no < 1) err(`${path}.round_no 必须是正整数`);
        for (const key of ['review_start', 'review_end']) if (stage[key] !== undefined && stage[key] !== null && stage[key] !== '' && !/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?$/.test(String(stage[key]))) err(`${path}.${key} 必须是年-月-日 时:分格式`);
        if (stage.review_start && stage.review_end && String(stage.review_end).replace('T',' ') <= String(stage.review_start).replace('T',' ')) err(`${path}.review_end 必须晚于 review_start`);
        if (stage.config !== undefined && !isPlainObject(stage.config)) err(`${path}.config 必须是对象`);
      });
      const sorted = [...ordinals].sort((a, b) => a - b);
      if (sorted.length && sorted.some((n, i) => n !== i + 1)) err('阶段 ordinal 必须从 1 开始连续且顺序正确');
      workflow.stages.forEach((stage, i) => {
        if (Number.isInteger(stage?.ordinal) && stage.ordinal !== i + 1) err(`workflow.stages[${i}] 的数组顺序与 ordinal=${stage.ordinal} 不一致`);
      });
      if (!reviewCount) err('workflow.stages 至少需要一个 kind=review 的评审阶段');
    }
  }

  const scoring = section('scoring', isPlainObject, '评分');
  if (scoring) {
    const mode = scoring.mode ?? scoring.response_mode;
    if (!RESPONSE_MODES.has(mode)) err(`scoring.mode 未知评分模式：${String(mode)}`);
    if (scoring.response_mode !== undefined && scoring.response_mode !== mode) err('scoring.mode 与 scoring.response_mode 不一致');
    const total = scoring.total_score;
    if (!isFiniteNumber(total) || total < 0) err('scoring.total_score 必须是有限非负数字');
    else if (mode !== 'qualitative' && total <= 0) err(`${mode} 评分模式的 total_score 必须大于 0`);
    if (!Array.isArray(scoring.indicators)) err('scoring.indicators 必须是数组');
    else {
      const keys = new Set();
      let weightSum = 0;
      scoring.indicators.forEach((indicator, i) => {
        const path = `scoring.indicators[${i}]`;
        if (!isPlainObject(indicator)) { err(`${path} 必须是对象`); return; }
        checkKey(indicator, path, keys);
        if (!String(indicator.name || '').trim()) err(`${path}.name 不能为空`);
        if (!INDICATOR_VALUE_TYPES.has(indicator.value_type)) err(`${path}.value_type 未知值类型：${String(indicator.value_type)}`);
        if (indicator.value_type === 'choice') checkOptions(indicator.options, path, { required: true });
        if (mode === 'indicator' && indicator.value_type !== 'number') err(`${mode} 评分模式的指标必须是 number`);
        if (!isFiniteNumber(indicator.weight) || indicator.weight < 0 || indicator.weight > 1) err(`${path}.weight 必须是 0~1 的数字`);
        else weightSum += indicator.weight;
        if (!isFiniteNumber(indicator.max_score) || indicator.max_score < 0) err(`${path}.max_score 必须是非负数字`);
        if (!isFiniteNumber(indicator.min_score) || indicator.min_score < 0) err(`${path}.min_score 必须是非负数字`);
        if (isFiniteNumber(indicator.min_score) && isFiniteNumber(indicator.max_score) && indicator.min_score > indicator.max_score) {
          err(`${path}.min_score 不能大于 max_score`);
        }
        if (isFiniteNumber(total) && isFiniteNumber(indicator.max_score) && indicator.max_score > total) err(`${path}.max_score 不能超过满分`);
        if (mode === 'qualitative' && indicator.weight !== 0) err('qualitative 模式的指标权重必须为 0');
        if (indicator.required !== undefined && typeof indicator.required !== 'boolean') err(`${path}.required 必须是布尔值`);
      });
      if (mode === 'indicator') {
        if (!scoring.indicators.length) err('indicator 评分模式至少需要一个指标');
        else if (Math.abs(weightSum - 1) > 0.0001) err(`indicator 指标权重合计必须为 1，当前为 ${weightSum}`);
      }
    }
    if (!Array.isArray(scoring.bands)) err('scoring.bands 必须是数组');
    else if (mode === 'qualitative' && scoring.bands.length) warn('qualitative 评分模式通常不需要数值分档');
    else if (mode !== 'qualitative') {
      if (!scoring.bands.length) err(`${mode} 评分模式至少需要一个分档`);
      const names = new Set();
      const bands = scoring.bands.map((band, i) => {
        if (!isPlainObject(band)) { err(`scoring.bands[${i}] 必须是对象`); return null; }
        if (!String(band.name || '').trim()) err(`scoring.bands[${i}].name 不能为空`);
        else if (names.has(band.name)) err(`分档名称重复：${band.name}`);
        else names.add(band.name);
        if (!isFiniteNumber(band.min) || !isFiniteNumber(band.max)) err(`scoring.bands[${i}] 边界必须是有限数字`);
        return band;
      }).filter(Boolean).sort((a, b) => a.min - b.min);
      bands.forEach((band, i) => {
        if (band.min < 0 || band.max > total || band.min > band.max) err(`分档「${band.name}」必须满足 0 ≤ min ≤ max ≤ ${total}`);
        if (i && band.min <= bands[i - 1].max) err(`分档「${band.name}」与上一档重叠`);
        else if (i && band.min > bands[i - 1].max + 0.011) err(`分档「${band.name}」与上一档之间存在空隙`);
      });
      if (bands.length && Math.abs(bands[0].min) > 0.0001) err('最低分档必须从 0 开始');
      if (bands.length && Math.abs(bands[bands.length - 1].max - total) > 0.0001) err(`最高分档必须覆盖到满分 ${total}`);
    }
  }

  const summary = section('summary', isPlainObject, '汇总');
  if (summary) {
    const capabilities = new Set(Array.isArray(config.capabilities) ? config.capabilities : []);
    if (!Array.isArray(summary.strategies) || !summary.strategies.length) err('summary.strategies 必须是非空数组');
    else {
      const seen = new Set();
      summary.strategies.forEach((strategy, i) => {
        if (!SUMMARY_STRATEGIES.has(strategy)) err(`summary.strategies[${i}] 未知策略：${String(strategy)}`);
        else if (seen.has(strategy)) err(`汇总策略重复：${strategy}`);
        else seen.add(strategy);
        const numeric = ['plain_avg', 'drop_high_low'].includes(strategy);
        if ((numeric || strategy === 'vote') && scoring?.mode === 'qualitative') {
          err(`定性评分 ${scoring.mode} 不支持汇总策略 ${strategy}`);
        }
        if (strategy === 'drop_high_low') {
          if (summary.drop_high === undefined || summary.drop_low === undefined) {
            err('drop_high_low 策略必须在 summary 配置 drop_high 与 drop_low');
          }
        }
        if (strategy === 'vote') {
          if (!capabilities.has('summary_vote')) err('vote 汇总策略必须声明 summary_vote 能力');
          if (!isPlainObject(summary.vote)) err('vote 汇总策略必须配置 summary.vote 阈值与法定人数');
        }
        if (strategy === 'recommendation' || strategy === 'consensus') {
          if (scoring?.mode !== 'qualitative') err(`${strategy} 汇总策略只能用于 qualitative 评分`);
          if (!capabilities.has(strategy)) err(`${strategy} 汇总策略必须声明 ${strategy} 能力`);
          if (!isPlainObject(summary[strategy])) err(`${strategy} 汇总策略必须配置 summary.${strategy}`);
        }
      });
      if (!seen.has(summary.default_strategy)) err('summary.default_strategy 必须包含在 strategies 中');
    }
    for (const key of ['drop_high', 'drop_low']) {
      if (summary[key] !== undefined && (!Number.isInteger(summary[key]) || summary[key] < 0)) err(`summary.${key} 必须是非负整数`);
    }
    if (!['exclude', 'zero', 'abort'].includes(summary.missing_policy)) err('summary.missing_policy 未知缺失策略');
    if (!['exclude', 'include', 'abort'].includes(summary.overdue_policy)) err('summary.overdue_policy 未知逾期策略');
    if (summary.vote !== undefined) {
      if (!isPlainObject(summary.vote)) err('summary.vote 必须是对象');
      else {
        if (!isFiniteNumber(summary.vote.threshold) || summary.vote.threshold <= 0 || summary.vote.threshold > 1) err('summary.vote.threshold 必须是 (0,1] 的数字');
        if (!Number.isInteger(summary.vote.quorum) || summary.vote.quorum < 1) err('summary.vote.quorum 必须是正整数');
        if (summary.vote.quorum_ratio !== undefined && (!isFiniteNumber(summary.vote.quorum_ratio) || summary.vote.quorum_ratio < 0 || summary.vote.quorum_ratio > 1)) err('summary.vote.quorum_ratio 必须是 [0,1] 的数字');
        if (summary.vote.denominator !== undefined && !['valid','assigned'].includes(summary.vote.denominator)) err('summary.vote.denominator 只能是 valid 或 assigned');
      }
    }
    if (summary.recommendation !== undefined) {
      if (!isPlainObject(summary.recommendation)) err('summary.recommendation 必须是对象');
      else {
        const options = summary.recommendation.options;
        if (!Array.isArray(options) || !options.length || options.some(x => typeof x !== 'string' || !x.trim())) {
          err('summary.recommendation.options 必须是非空字符串数组');
        } else if (new Set(options).size !== options.length) err('summary.recommendation.options 不能重复');
      }
    }
    if (summary.consensus !== undefined) {
      if (!isPlainObject(summary.consensus)) err('summary.consensus 必须是对象');
      else if (!isFiniteNumber(summary.consensus.min_agree_ratio) || summary.consensus.min_agree_ratio <= 0 || summary.consensus.min_agree_ratio > 1) {
        err('summary.consensus.min_agree_ratio 必须是 (0,1] 的数字');
      }
    }
  }

  if (!Array.isArray(config.capabilities)) err('capabilities 必须是数组');
  else {
    const seen = new Set();
    config.capabilities.forEach((capability, i) => {
      if (!CAPABILITIES.has(capability)) err(`capabilities[${i}] 未知能力：${String(capability)}`);
      else if (seen.has(capability)) warn(`能力重复：${capability}`);
      else seen.add(capability);
    });
  }

  return { ok: errors.length === 0, errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}
