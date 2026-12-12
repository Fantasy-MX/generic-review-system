import {
  CONFIG_SCHEMA_VERSION, numericBands, canonicalConfig, validateReviewConfig,
} from './review-config.mjs';

/** 面向管理员的业务模板；只生成现行 config_json，不引入第二套运行模型。 */
export const REVIEW_TYPE_TEMPLATES = [
  {
    code: 'simple_overall', name: '简单整体评分', description: '专家填写一个总分，系统自动判档并计算均分。',
    scoring_label: '整体打分', stage_label: '一轮专家评审', result_label: '平均分 / 去极值', recommended: true,
  },
  {
    code: 'indicator_review', name: '分指标评分', description: '专家按多项指标打分，系统按权重计算总分。',
    scoring_label: '分指标打分', stage_label: '一轮专家评审', result_label: '平均分 / 去极值',
  },
  {
    code: 'qualitative_review', name: '定性评价', description: '专家填写推荐意见和定性量规，不计算数值总分。',
    scoring_label: '定性评价', stage_label: '一轮专家评审', result_label: '推荐意见 / 共识',
  },
  {
    code: 'qualification_vote', name: '资格审核与投票', description: '先做资格审核和专家评分，再由委员会投票形成结果。',
    scoring_label: '整体打分 + 投票', stage_label: '资格审核 → 专家评审 → 委员会投票', result_label: '平均分 / 投票',
  },
  {
    code: 'qualification_confirmation', name: '资格审核与结果确认', description: '资格审核后进行定性评价，并由管理员确认最终推荐。',
    scoring_label: '定性评价 + 确认', stage_label: '资格审核 → 专家评审 → 结果确认', result_label: '推荐意见 / 共识',
  },
];

const clone = value => JSON.parse(JSON.stringify(value));
const stage = (key, name, kind, ordinal) => ({ key, name, kind, ordinal, round_no: 1, config: {} });

function fieldsFor(objectLabel) {
  return [
    { key: 'title', label: `${objectLabel}名称`, type: 'text', required: true, project_column: 'title', max_length: 120 },
    { key: 'owner', label: '负责人', type: 'text', required: true, max_length: 80 },
    {
      key: 'category', label: '类别', type: 'choice', required: false,
      options: [
        { value: 'teaching_reform', label: '教学改革项目' },
        { value: 'course_building', label: '课程建设项目' },
        { value: 'teaching_case', label: '教学案例' },
        { value: 'other', label: '其他' },
      ],
    },
  ];
}

function materialsFor(objectLabel) {
  return [
    { key: 'application', kind: 'application', requirement_code: 'application', name: `${objectLabel}主材料`, min: 1, max: 1, extensions: ['pdf', 'doc', 'docx'] },
    { key: 'support', kind: 'other', requirement_code: 'support', name: '支撑材料', min: 0, max: 20, extensions: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'zip', 'rar', 'jpg', 'jpeg', 'png'] },
  ];
}

function importColumnsFor(fields) {
  return fields.map(field => ({
    key: field.key,
    header: field.label,
    kind: ['int', 'num', 'number'].includes(field.type) ? 'num'
      : ['boolean', 'bool'].includes(field.type) ? 'bool'
        : ['choice', 'enum'].includes(field.type) ? 'code' : 'text',
    required: field.required === true,
  }));
}

function numericScoring() {
  return { mode: 'total_only', response_mode: 'total_only', total_score: 100, indicators: [], bands: numericBands(100) };
}

function indicatorScoring() {
  return {
    mode: 'indicator', response_mode: 'indicator', total_score: 100,
    indicators: [
      { key: 'problem', code: 'PROBLEM', name: '问题导向', value_type: 'number', required: true, weight: 0.25, max_score: 100, min_score: 0, guide: '问题是否真实、紧迫且具有代表性' },
      { key: 'design', code: 'DESIGN', name: '方案设计', value_type: 'number', required: true, weight: 0.25, max_score: 100, min_score: 0, guide: '方案是否系统、可实施' },
      { key: 'practice', code: 'PRACTICE', name: '实践过程', value_type: 'number', required: true, weight: 0.25, max_score: 100, min_score: 0, guide: '是否经过完整实践检验' },
      { key: 'outcome', code: 'OUTCOME', name: '建设成效', value_type: 'number', required: true, weight: 0.25, max_score: 100, min_score: 0, guide: '育人成效与示范推广价值' },
    ],
    bands: numericBands(100),
  };
}

function qualitativeScoring() {
  return {
    mode: 'qualitative', response_mode: 'qualitative', total_score: 0,
    indicators: [
      { key: 'value', code: 'VALUE', name: '整体价值', value_type: 'choice', required: true, weight: 0, max_score: 0, min_score: 0,
        options: [{ value: 'high', label: '突出' }, { value: 'medium', label: '一般' }, { value: 'low', label: '较弱' }] },
      { key: 'innovation', code: 'INNOVATION', name: '创新说明', value_type: 'text', required: true, weight: 0, max_score: 0, min_score: 0 },
      { key: 'evidence', code: 'EVIDENCE', name: '证据充分性', value_type: 'boolean', required: true, weight: 0, max_score: 0, min_score: 0 },
    ],
    bands: [],
  };
}

function numericSummary() {
  return {
    default_strategy: 'plain_avg', strategies: ['plain_avg', 'drop_high_low'],
    drop_high: 0, drop_low: 0, missing_policy: 'exclude', overdue_policy: 'exclude',
  };
}

function qualitativeSummary() {
  return {
    default_strategy: 'recommendation', strategies: ['recommendation', 'consensus'],
    missing_policy: 'exclude', overdue_policy: 'exclude',
    recommendation: { options: ['recommend', 'not_recommend'] },
    consensus: { min_agree_ratio: 0.8 },
  };
}

export function buildReviewTypeConfig(templateCode, input = {}) {
  const template = REVIEW_TYPE_TEMPLATES.find(item => item.code === templateCode);
  if (!template) throw new Error(`未知评审类型模板：${templateCode}`);
  const name = String(input.name || '').trim() || template.name;
  const objectLabel = String(input.objectLabel || input.object_label || '对象').trim() || '对象';
  const description = String(input.description || '').trim() || template.description;
  const fields = fieldsFor(objectLabel);
  const config = {
    meta: {
      schema_version: CONFIG_SCHEMA_VERSION,
      name,
      object_label: objectLabel,
      description,
      tags: [template.name],
      labels: { object: objectLabel, project: objectLabel },
      ...(input.code ? { code: input.code } : {}),
    },
    fields,
    materials: materialsFor(objectLabel),
    import_template: {
      profile_code: `${templateCode}_basic`, legacy: false, sheet_name: `${objectLabel}导入`,
      columns: importColumnsFor(fields), columns_source: 'fields',
    },
    workflow: { mode: 'stage', stages: [stage('expert_review', '专家评审', 'review', 1)] },
    scoring: numericScoring(),
    summary: numericSummary(),
    capabilities: ['dynamic_fields', 'material_requirements', 'staged_workflow'],
  };

  if (templateCode === 'indicator_review') config.scoring = indicatorScoring();
  if (templateCode === 'qualitative_review') {
    config.scoring = qualitativeScoring();
    config.summary = qualitativeSummary();
    config.capabilities.push('recommendation', 'consensus');
  }
  if (templateCode === 'qualification_vote') {
    config.workflow.stages = [
      stage('qualification', '资格审核', 'qualification', 1),
      stage('expert_review', '专家评审', 'review', 2),
      stage('committee_vote', '委员会投票', 'vote', 3),
    ];
    config.summary = { ...numericSummary(), strategies: ['plain_avg', 'vote'], vote: { threshold: 0.5, quorum: 1 } };
    config.capabilities.push('summary_vote');
  }
  if (templateCode === 'qualification_confirmation') {
    config.workflow.stages = [
      stage('qualification', '资格审核', 'qualification', 1),
      stage('expert_review', '专家评审', 'review', 2),
      stage('confirmation', '结果确认', 'confirmation', 3),
    ];
    config.scoring = qualitativeScoring();
    config.summary = qualitativeSummary();
    config.capabilities.push('recommendation', 'consensus');
  }
  return canonicalConfig(config);
}

export function reviewTypeTemplateSummary(config) {
  return {
    fields: (config.fields || []).map(field => field.label || field.key),
    materials: (config.materials || []).map(material => material.name || material.key),
    stages: (config.workflow?.stages || []).map(item => item.name),
    scoring: config.scoring?.response_mode || config.scoring?.mode,
    total_score: config.scoring?.total_score ?? null,
    strategies: config.summary?.strategies || [],
    default_strategy: config.summary?.default_strategy || null,
  };
}

export function previewReviewTypeTemplate(templateCode, input = {}) {
  const config = buildReviewTypeConfig(templateCode, input);
  return { config, validation: validateReviewConfig(config), summary: reviewTypeTemplateSummary(config) };
}

export function cloneReviewTypeTemplate(templateCode, input = {}) {
  return clone(buildReviewTypeConfig(templateCode, input));
}
