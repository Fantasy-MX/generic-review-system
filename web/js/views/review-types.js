/** 评审类型与版本管理：业务模板 + 简化向导 + 高级 JSON 兼容层。 */
import { api } from '../api.js';
import { h, card, table, tag, note, toast, toastErr, modal, confirmBox, clear } from '../ui.js';
import { setLeaveGuard, clearLeaveGuard } from '../route.js';
import { adminOnlyDenial, entriesOf, labelOf } from '../domain.js';

export const title = '评审类型';

const pretty = value => JSON.stringify(value ?? {}, null, 2);
const FIELD_TYPES = [
  { value: 'text', label: '单行文本' }, { value: 'number', label: '数字' },
  { value: 'date', label: '日期' }, { value: 'choice', label: '单选选项' },
  { value: 'boolean', label: '是否' }, { value: 'list', label: '多值列表' },
];
/* 材料分类/阶段类型/评分方式的中文名来自域字典（服务端 states.mjs 是唯一出处）。
   写成函数而不是常量：字典是登录后异步 loadDomain() 覆盖的，模块加载时求值会固化成兜底副本。 */
const optionsOf = group => entriesOf(group).map(([value, label]) => ({ value, label }));
const materialKinds = () => optionsOf('material_kind');
const stageKinds = () => optionsOf('stage_kind');
/* 说明文案（description）不在词表里，向导卡片要用，这里按值补，标签一律取域字典 */
const MODE_HINTS = {
  total_only: '专家只填一个总分，系统自动判档',
  indicator: '专家按多项指标打分，系统加权计算',
  qualitative: '填写推荐意见和定性量规，不计算数值总分',
};
const responseModes = () => optionsOf('response_mode').map(x => ({ ...x, description: MODE_HINTS[x.value] || '' }));
/* 结果规则的中文名同样来自域字典（与届次参数页、汇总页同一套说法），这里只补向导卡片要的说明 */
const STRATEGY_HINTS = {
  plain_avg: '所有有效分直接平均',
  drop_high_low: '先去掉指定极值再平均',
  vote: '按法定人数、阈值和领先票判断',
  recommendation: '统计专家推荐意见',
  consensus: '按共识比例判断是否达成一致',
};
const summaryStrategies = () => optionsOf('summary_strategy').map(x => ({ ...x, description: STRATEGY_HINTS[x.value] || '' }));
const toLocalDT = value => (value ? String(value).slice(0, 16).replace(' ', 'T') : '');
const fromLocalDT = value => (value ? `${String(value).replace('T', ' ')}${String(value).length <= 16 ? ':00' : ''}` : '');
let configControlSeq = 0;

function configInput(label, value, oninput, { type = 'text', options = [], min, max, step, hint = '', disabled = false } = {}) {
  const id = `config-${++configControlSeq}`;
  const common = { id, name: id, disabled };
  const events = disabled ? {} : (type === 'checkbox' ? { onchange: e => oninput(e.target.checked) } : { oninput: e => oninput(e.target.value) });
  let el;
  if (options.length) el = h('select', { ...common, ...events }, h('option', { value: '' }, '请选择'), ...options.map(v => {
    const val = typeof v === 'string' ? v : v.value;
    return h('option', { value: val, selected: String(value ?? '') === String(val) }, typeof v === 'string' ? v : (v.label ?? val));
  }));
  else if (type === 'checkbox') el = h('input', { ...common, ...events, type: 'checkbox', checked: !!value });
  else if (type === 'textarea') el = h('textarea', { ...common, ...events, rows: 3 }, value ?? '');
  else el = h('input', { ...common, ...events, type, value: value ?? '', min, max, step });
  return h('div', { class: 'field' }, h('label', { for: id }, label), el, hint ? h('div', { class: 'sub' }, hint) : null);
}

function optionText(options) {
  return (options || []).map(o => typeof o === 'object' ? `${o.value ?? ''}|${o.label ?? o.value ?? ''}` : String(o)).join('\n');
}
function parseOptions(text) {
  return String(text || '').split('\n').map(s => s.trim()).filter(Boolean).map(line => {
    const [value, ...rest] = line.split('|');
    return rest.length ? { value: value.trim(), label: rest.join('|').trim() || value.trim() } : value.trim();
  });
}
function autoKey(label, index, prefix) {
  const ascii = String(label || '').trim().toLowerCase().match(/[a-z][a-z0-9_ -]*/)?.[0]?.replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return ascii || `${prefix}_${index + 1}`;
}
function fieldType(value) {
  if (['int', 'num', 'number'].includes(value)) return 'number';
  if (['boolean', 'bool'].includes(value)) return 'boolean';
  if (['choice', 'enum'].includes(value)) return 'choice';
  return value || 'text';
}
function fieldTypeLabel(value) {
  return FIELD_TYPES.find(x => x.value === fieldType(value))?.label || value || '文本';
}
function defaultBands(total = 100) {
  return [
    { key: 'excellent', name: '优秀', min: total * 0.9, max: total },
    { key: 'good', name: '良好', min: total * 0.8, max: total * 0.9 - 0.01 },
    { key: 'average', name: '一般', min: total * 0.7, max: total * 0.8 - 0.01 },
    { key: 'poor', name: '较差', min: 0, max: total * 0.7 - 0.01 },
  ];
}
function defaultIndicators(mode, total = 100) {
  if (mode === 'indicator') return ['问题导向', '方案设计', '实践过程', '建设成效'].map((name, i) => ({
    key: `indicator_${i + 1}`, code: `I${i + 1}`, name, value_type: 'number', required: true,
    weight: 0.25, min_score: 0, max_score: total, guide: '',
  }));
  if (mode === 'qualitative') return [
    { key: 'value', code: 'VALUE', name: '整体价值', value_type: 'choice', required: true, weight: 0, min_score: 0, max_score: 0,
      options: [{ value: 'high', label: '突出' }, { value: 'medium', label: '一般' }, { value: 'low', label: '较弱' }] },
    { key: 'innovation', code: 'INNOVATION', name: '创新说明', value_type: 'text', required: true, weight: 0, min_score: 0, max_score: 0 },
    { key: 'evidence', code: 'EVIDENCE', name: '证据充分性', value_type: 'boolean', required: true, weight: 0, min_score: 0, max_score: 0 },
  ];
  return [];
}

/** 紧凑卡片列表：默认折叠，详细字段按需展开，避免一次渲染数十个高表单。 */
function compactList(items, columns, makeDefault, onChange, onStructure, summarize, { openFirst = true } = {}) {
  const host = h('div', { class: 'config-compact-list' });
  function draw() {
    clear(host);
    if (!items.length) host.append(h('div', { class: 'empty' }, '暂无条目，请点击下方新增'));
    items.forEach((item, index) => {
      const details = h('details', { class: 'config-compact-item', open: openFirst && index === 0 });
      details.append(h('summary', {}, h('span', {}, summarize(item, index)), h('span', { class: 'sub' }, '点击展开设置')));
      const body = h('div', { class: 'config-compact-body' });
      body.append(h('div', { class: 'form-grid' }, ...columns.map(col => {
        const raw = item[col.key];
        const value = col.optionsText ? optionText(raw) : col.input ? col.input(raw) : raw;
        return configInput(col.label, value, v => {
          item[col.key] = col.transform ? col.transform(v, item, index) : col.number ? (v === '' || v === null ? null : Number(v)) : col.optionsText ? parseOptions(v) : v;
          onChange?.(item, index);
        }, { ...col, disabled: col.disabled === true });
      })));
      body.append(h('div', { class: 'row end' }, h('button', { class: 'btn sm danger', type: 'button', onclick: () => {
        /* 删除没有"被改的那个条目"：per-item 的 onChange(item,index)（同步键名等）跳过，
           结构性副作用走 onStructure（如字段的导入列重算、阶段的重新编号）。 */
        items.splice(index, 1); onStructure?.(); draw();
      } }, '删除')));
      details.append(body);
      host.append(details);
    });
    host.append(h('button', { class: 'btn sm ghost', type: 'button', onclick: () => {
      /* 新增必须把新条目（和它的下标）传给 onChange：评分指标/字段/材料/阶段的回调都会读
         item.key 做"默认键→按名称重算"的同步，无参调用会让 item 为 undefined 直接抛
         "Cannot read properties of undefined (reading 'key')"（评审类型配置向导崩溃的根因）。 */
      const item = makeDefault(items);
      items.push(item);
      onChange?.(item, items.length - 1);
      onStructure?.();
      draw();
    } }, '新增条目'));
  }
  draw();
  return host;
}

function syncImportColumns(c) {
  if (c.import_template?.legacy) return;
  c.import_template ||= { columns: [] };
  const old = new Map((c.import_template.columns || []).map(col => [col.key, col]));
  c.import_template.columns = (c.fields || []).map(field => ({
    key: field.key,
    header: old.get(field.key)?.header || field.label || field.key,
    kind: old.get(field.key)?.kind || (['int', 'num', 'number'].includes(field.type) ? 'num'
      : ['boolean', 'bool'].includes(field.type) ? 'bool'
        : ['choice', 'enum'].includes(field.type) ? 'code' : 'text'),
    required: old.get(field.key)?.required ?? field.required === true,
  }));
}

function syncCapabilities(c) {
  c.capabilities ||= [];
  const strategies = new Set(c.summary?.strategies || []);
  for (const key of ['summary_vote', 'recommendation', 'consensus']) c.capabilities = c.capabilities.filter(x => x !== key);
  if (strategies.has('vote')) c.capabilities.push('summary_vote');
  if (strategies.has('recommendation')) c.capabilities.push('recommendation');
  if (strategies.has('consensus')) c.capabilities.push('consensus');
  c.capabilities = [...new Set(c.capabilities)];
}

function normalizeStages(c) {
  (c.workflow?.stages || []).forEach((stage, i) => { stage.ordinal = i + 1; stage.round_no ||= 1; stage.config ||= {}; });
}

function applyScoringMode(c, mode) {
  c.scoring ||= {};
  c.scoring.response_mode = mode; c.scoring.mode = mode;
  c.scoring.indicators = defaultIndicators(mode, mode === 'qualitative' ? 0 : 100);
  c.scoring.total_score = mode === 'qualitative' ? 0 : 100;
  c.scoring.bands = mode === 'qualitative' ? [] : defaultBands(100);
  c.summary ||= {};
  if (mode === 'qualitative') {
    c.summary = { default_strategy: 'recommendation', strategies: ['recommendation', 'consensus'], missing_policy: 'exclude', overdue_policy: 'exclude',
      recommendation: { options: ['recommend', 'not_recommend'] }, consensus: { min_agree_ratio: 0.8 } };
  } else {
    c.summary = { default_strategy: 'plain_avg', strategies: ['plain_avg', 'drop_high_low'], drop_high: 0, drop_low: 0, missing_policy: 'exclude', overdue_policy: 'exclude' };
  }
  syncCapabilities(c);
}

function validateWizardConfig(c) {
  const errors = [];
  const need = (v, label) => { if (!String(v ?? '').trim()) errors.push(`${label}不能为空`); };
  const keys = (list, label) => {
    const seen = new Set();
    (list || []).forEach((x, i) => {
      need(x.key, `${label}第 ${i + 1} 项 key`);
      if (seen.has(x.key)) errors.push(`${label} key 重复：${x.key}`);
      seen.add(x.key);
    });
  };
  need(c.meta?.name, '类型名称'); need(c.meta?.object_label, '评审对象称谓');
  if (!c.fields?.length) errors.push('至少需要一个对象信息字段');
  if (!c.materials?.length) errors.push('至少需要一种材料');
  if (!c.workflow?.stages?.length) errors.push('至少需要一个阶段');
  keys(c.fields, '字段'); keys(c.materials, '材料'); keys(c.workflow.stages, '阶段');
  c.materials?.forEach((x, i) => {
    need(x.name, `材料 ${i + 1} 名称`);
    if (!x.extensions?.length) errors.push(`材料 ${i + 1} 至少需要一个扩展名`);
    if (Number(x.min) > Number(x.max)) errors.push(`材料 ${i + 1} 的最少份数不能大于最多份数`);
  });
  if (!c.workflow?.stages?.some(s => s.kind === 'review')) errors.push('至少需要一个专家评审阶段');
  if (!c.summary?.strategies?.length || !c.summary.strategies.includes(c.summary.default_strategy)) errors.push('请选择结果规则，并设置默认规则');
  if (c.scoring?.response_mode === 'indicator' && !c.scoring.indicators?.length) errors.push('分指标评分至少需要一个指标');
  if (c.scoring?.response_mode !== 'qualitative' && !c.scoring.bands?.length) errors.push('数值评分至少需要一个分档');
  return errors;
}

function configSummary(c) {
  const mode = labelOf('response_mode', c.scoring?.response_mode) || c.scoring?.response_mode;
  const strategies = (c.summary?.strategies || []).map(s => labelOf('summary_strategy', s) || s);
  return [
    h('div', {}, h('b', {}, '对象字段'), h('div', { class: 'sub' }, (c.fields || []).map(x => x.label).join('、') || '未配置')),
    h('div', {}, h('b', {}, '材料要求'), h('div', { class: 'sub' }, (c.materials || []).map(x => `${x.name}（${x.min}~${x.max} 份）`).join('、') || '未配置')),
    h('div', {}, h('b', {}, '评审流程'), h('div', { class: 'sub' }, (c.workflow?.stages || []).map(x => x.name).join(' → ') || '未配置')),
    h('div', {}, h('b', {}, '评分与结果'), h('div', { class: 'sub' }, `${mode} · ${strategies.join(' / ') || '未配置'}`)),
  ];
}

function openConfigWizard(code, version, initial, onSaved) {
  const c = JSON.parse(JSON.stringify(initial || {}));
  c.meta ||= {}; c.fields ||= []; c.materials ||= []; c.workflow ||= { mode: 'stage', stages: [] };
  c.workflow.stages ||= []; c.scoring ||= { response_mode: 'total_only', total_score: 100, indicators: [], bands: [] };
  c.scoring.indicators ||= []; c.scoring.bands ||= []; c.summary ||= { strategies: [], default_strategy: '' };
  c.summary.strategies ||= []; c.capabilities ||= []; c.import_template ||= { columns: [] };
  c.fields.forEach(field => { field.type = fieldType(field.type); });
  normalizeStages(c);
  const readonly = version.status !== 'draft';
  let configHash = version.config_hash || version.hash || '';
  const hashOptions = () => ({ headers: configHash ? { 'If-Match': configHash } : {} });
  const conflictMessage = e => e.status === 409
    ? '配置已被其他管理员修改。请刷新后载入最新版本；当前本地编辑已保留，不会自动覆盖。'
    : e.message;
  const tabs = [['basic', '基本信息'], ['fields', '对象字段'], ['materials', '材料要求'], ['stages', '评审流程'], ['scoring', '评分与结果'], ['json', '高级 JSON']];
  let active = 'basic', jsonEditor = null, saving = false, dirty = false, closed = false;
  const host = h('div'), report = h('div', { role: 'alert', 'aria-live': 'polite' });
  host.addEventListener('input', () => { dirty = true; }, true);
  host.addEventListener('change', () => { dirty = true; }, true);
  const leaveGuard = async () => {
    if (closed || !host.isConnected) { clearLeaveGuard(leaveGuard); return true; }
    if (!dirty) return true;
    return confirmBox({ title: '配置尚未保存', okText: '仍要关闭（丢弃未保存）', danger: true,
      message: '当前配置修改尚未保存，关闭后会丢失。' });
  };
  setLeaveGuard(leaveGuard);
  const closeGuarded = async () => {
    if (!await leaveGuard()) return;
    closed = true; m.close();
  };
  const prev = h('button', { class: 'btn', type: 'button' }, '上一步');
  const next = h('button', { class: 'btn primary', type: 'button' }, '下一步');
  const save = h('button', { class: 'btn', type: 'button', disabled: readonly }, '保存草稿');
  const m = modal({ title: `${code} · v${version.version_no} · 配置向导`, size: 'xwide', closable: false,
    onClose: () => { closed = true; },
    body: h('div', { class: 'col', style: { gap: '12px' } }, host, report),
    footer: h('div', { class: 'row between' }, prev, h('div', { class: 'row' },
      readonly ? h('span', { class: 'sub' }, '已发布版本只读') : null,
      h('button', { class: 'btn', type: 'button', onclick: closeGuarded }, readonly ? '关闭' : '取消'), next, save)) });
  prev.onclick = () => switchTab(tabs[Math.max(0, tabs.findIndex(t => t[0] === active) - 1)][0]);
  next.onclick = () => {
    const i = tabs.findIndex(t => t[0] === active);
    if (i < tabs.length - 1) switchTab(tabs[i + 1][0]); else closeGuarded();
  };
  save.onclick = saveConfig;
  draw();

  function switchTab(key) {
    if (active === 'json' && key !== 'json') {
      try { Object.keys(c).forEach(k => delete c[k]); Object.assign(c, JSON.parse(jsonEditor.value)); normalizeStages(c); }
      catch (e) { report.textContent = `JSON 格式错误：${e.message}`; jsonEditor.focus(); return; }
    }
    active = key; draw();
  }
  function draw() {
    clear(host); clear(report);
    host.append(h('div', { class: 'row config-tabs', role: 'tablist', 'aria-label': '配置步骤' }, ...tabs.map(([key, label]) =>
      h('button', { class: `btn sm ${active === key ? 'primary' : 'ghost'}`, type: 'button', role: 'tab', 'aria-selected': active === key ? 'true' : 'false', onclick: () => switchTab(key) }, label))));
    if (active === 'basic') drawBasic();
    if (active === 'fields') drawFields();
    if (active === 'materials') drawMaterials();
    if (active === 'stages') drawStages();
    if (active === 'scoring') drawScoring();
    if (active === 'json') {
      jsonEditor = h('textarea', { class: 'code-editor', rows: 22, spellcheck: false, 'aria-label': '高级 JSON 配置' }, pretty(c));
      host.append(note('高级配置与简化向导保存同一份 JSON；未知配置段会保留。普通配置无需进入此页。', 'info'), jsonEditor);
    }
    prev.disabled = active === tabs[0][0];
    next.textContent = active === tabs.at(-1)[0] ? '完成' : '下一步';
    next.classList.toggle('primary', active !== tabs.at(-1)[0]);
    save.hidden = false;
  }
  function disabled(props = {}) { return readonly ? { ...props, disabled: true } : props; }
  function drawBasic() {
    c.meta.labels ||= {};
    const form = h('div', { class: 'form-grid' },
      configInput('类型名称', c.meta.name, v => { c.meta.name = v; }, disabled()),
      configInput('评审对象称谓', c.meta.object_label, v => { c.meta.object_label = v; c.meta.labels.object = v; c.meta.labels.project = v; }, disabled()),
      configInput('类型说明', c.meta.description, v => { c.meta.description = v; }, { ...disabled(), type: 'textarea' }),
      configInput('标签（顿号分隔）', (c.meta.tags || []).join('、'), v => { c.meta.tags = v.split(/[、,，\n]/).map(s => s.trim()).filter(Boolean); }, disabled()));
    host.append(form, note('能力开关、导入列和阶段顺序会根据下方配置自动维护，无需手工设置。', 'info'));
    if (c.meta.template_code && !readonly) host.append(h('div', { class: 'row' }, h('button', { class: 'btn sm ghost', onclick: resetRecommended }, '恢复当前模板推荐值')));
  }
  async function resetRecommended() {
    if (!await confirmBox({ title: '恢复推荐配置', okText: '恢复推荐值', danger: true, message: '将按当前模板重新生成字段、材料、阶段、评分和结果规则；已保存的版本不会被覆盖。' })) return;
    try {
      const d = await api.post('/api/review-types/templates/preview', { template: c.meta.template_code, name: c.meta.name, object_label: c.meta.object_label, description: c.meta.description, code });
      Object.keys(c).forEach(k => delete c[k]); Object.assign(c, d.config); dirty = true; draw(); toast('已恢复模板推荐值');
    } catch (e) { toastErr(e.message); }
  }
  function drawFields() {
    syncImportColumns(c);
    const list = compactList(c.fields, [
      { key: 'label', label: '字段名称' },
      { key: 'type', label: '字段类型', options: FIELD_TYPES, transform: v => fieldType(v) },
      { key: 'required', label: '必填', type: 'checkbox' },
      { key: 'options', label: '选项（每行 value|label）', type: 'textarea', optionsText: true },
      { key: 'key', label: '字段键（高级）' },
      { key: 'project_column', label: '关联系统列（高级）', options: ['', 'title', 'recommend_seq', 'first_member_name', 'members_text', 'category_code', 'practice_years', 'is_reform_outcome', 'recommend_unit', 'member_units'] },
      { key: 'max_length', label: '最大长度（高级）', type: 'number', min: 1, max: 1000, number: true },
      { key: 'min', label: '最小值（高级）', type: 'number', number: true },
      { key: 'max', label: '最大值（高级）', type: 'number', number: true },
    ], items => ({ key: autoKey('', items.length, 'field'), label: '新字段', type: 'text', required: false }),
    (item, index) => {
      if (item.key === autoKey('', index, 'field') || !item.key) item.key = autoKey(item.label, index, 'field');
      syncImportColumns(c);
    }, () => syncImportColumns(c),
    (item, index) => `${index + 1}. ${item.label || '未命名字段'} · ${fieldTypeLabel(item.type)}${item.required ? ' · 必填' : ''}`);
    if (readonly) list.querySelectorAll('[name],button').forEach(el => { el.disabled = true; });
    host.append(note('只保留业务字段；字段键、系统列映射和范围限制可在“高级”项中修改。导入列已自动生成。', 'info'), list);
  }
  function drawMaterials() {
    const list = compactList(c.materials, [
      { key: 'name', label: '材料名称' },
      { key: 'min', label: '最少份数', type: 'number', min: 0, max: 100, number: true },
      { key: 'max', label: '最多份数', type: 'number', min: 0, max: 100, number: true },
      { key: 'extensions', label: '允许格式（逗号分隔）', type: 'textarea', transform: v => String(v).split(/[,，、\s]+/).map(x => x.trim().replace(/^\./, '').toLowerCase()).filter(Boolean) },
      { key: 'key', label: '材料键（高级）' },
      { key: 'requirement_code', label: '要求代码（高级）' },
      { key: 'kind', label: '材料分类（高级）', options: materialKinds() },
    ], items => ({ key: autoKey('', items.length, 'material'), requirement_code: autoKey('', items.length, 'material'), name: '新材料', kind: 'other', min: 0, max: 10, extensions: ['pdf'] }),
    (item, index) => { if (!item.key || item.key === autoKey('', index, 'material')) item.key = autoKey(item.name, index, 'material'); item.requirement_code ||= item.key; }, null,
    item => `${item.name || '未命名材料'} · ${item.min}~${item.max} 份 · ${(item.extensions || []).join('/')}`);
    if (readonly) list.querySelectorAll('[name],button').forEach(el => { el.disabled = true; });
    host.append(note('常规配置只需填写材料名称、份数和格式；材料键与分类用于系统兼容，默认自动生成。', 'info'), list);
  }
  function drawStages() {
    const stages = c.workflow.stages;
    const list = compactList(stages, [
      { key: 'name', label: '阶段名称' },
      { key: 'kind', label: '阶段类型', options: stageKinds() },
      { key: 'review_start', label: '开始时间（可留空）', type: 'datetime-local', input: toLocalDT, transform: fromLocalDT },
      { key: 'review_end', label: '截止时间（可留空）', type: 'datetime-local', input: toLocalDT, transform: fromLocalDT },
      { key: 'key', label: '阶段键（高级）' },
      { key: 'round_no', label: '轮次（高级）', type: 'number', min: 1, number: true },
    ], items => ({ key: autoKey('', items.length, 'stage'), name: '新阶段', kind: 'review', ordinal: items.length + 1, round_no: 1, review_start: '', review_end: '', config: {} }),
    (item, index) => { if (!item.key || item.key === autoKey('', index, 'stage')) item.key = autoKey(item.name, index, 'stage'); }, () => normalizeStages(c),
    (item, index) => `${index + 1}. ${item.name || '未命名阶段'} · ${labelOf('stage_kind', item.kind) || item.kind}`);
    if (readonly) list.querySelectorAll('[name],button').forEach(el => { el.disabled = true; });
    host.append(configInput('流程模式', c.workflow.mode, v => { c.workflow.mode = v; }, { ...disabled(), options: [{ value: 'stage', label: '分阶段评审' }, { value: 'legacy', label: '旧版单阶段流程' }] }),
      note('新增、删除或调整阶段后，顺序会自动连续编号。普通评审只需填写阶段名称、类型和时间。', 'info'), list);
  }
  function drawScoring() {
    const scoring = c.scoring, summary = c.summary;
    host.append(h('div', { class: 'config-summary' }, ...configSummary(c)));
    host.append(h('h4', {}, '评分方式'), h('div', { class: 'template-grid scoring-mode-grid' }, ...responseModes().map(mode =>
      h('button', { class: `template-card ${scoring.response_mode === mode.value ? 'selected' : ''}`, type: 'button', disabled: readonly,
        onclick: async () => {
          if (scoring.response_mode === mode.value) return;
          if (!await confirmBox({ title: '切换评分方式', okText: '切换并重置评分默认值', danger: true, message: '切换后会重置评分指标、分档和结果规则；对象字段、材料和阶段不受影响。' })) return;
          applyScoringMode(c, mode.value); dirty = true; draw();
        } }, h('b', {}, mode.label), h('span', { class: 'sub' }, mode.description)))));
    if (scoring.response_mode !== 'qualitative') host.append(configInput('满分', scoring.total_score, v => {
      scoring.total_score = v === '' ? null : Number(v);
      scoring.bands = defaultBands(Number(scoring.total_score) || 100);
      scoring.indicators.forEach(ind => { if (Number(ind.max_score) > 0) ind.max_score = Number(scoring.total_score) || 100; });
    }, { ...disabled(), type: 'number', min: 1 }));
    host.append(h('h4', {}, scoring.response_mode === 'qualitative' ? '定性量规' : '评分指标'));
    const indicators = compactList(scoring.indicators, [
      { key: 'name', label: '指标名称' },
      { key: 'value_type', label: '填写类型', options: [{ value: 'number', label: '数值' }, { value: 'choice', label: '选项' }, { value: 'text', label: '文本' }, { value: 'boolean', label: '是否' }] },
      { key: 'weight', label: '权重', type: 'number', min: 0, max: 1, step: '0.01', number: true },
      { key: 'min_score', label: '最小分', type: 'number', number: true },
      { key: 'max_score', label: '最大分', type: 'number', number: true },
      { key: 'options', label: '选项（value|label）', type: 'textarea', optionsText: true },
      { key: 'guide', label: '填写说明' },
      { key: 'key', label: '指标键（高级）' }, { key: 'code', label: '指标代码（高级）' },
    ], items => ({ key: autoKey('', items.length, 'indicator'), code: `I${items.length + 1}`, name: '新指标', value_type: scoring.response_mode === 'qualitative' ? 'text' : 'number', required: true,
      weight: scoring.response_mode === 'qualitative' ? 0 : 0, min_score: 0, max_score: scoring.response_mode === 'qualitative' ? 0 : scoring.total_score || 100 }),
    (item, index) => { if (!item.key || item.key === autoKey('', index, 'indicator')) item.key = autoKey(item.name, index, 'indicator'); item.code ||= `I${index + 1}`; }, null,
    item => `${item.name || '未命名指标'} · ${item.value_type} · 权重 ${item.weight ?? 0}`);
    if (readonly) indicators.querySelectorAll('[name],button').forEach(el => { el.disabled = true; });
    host.append(indicators);
    if (scoring.response_mode !== 'qualitative') {
      host.append(h('h4', {}, '数值分档'), compactList(scoring.bands, [
        { key: 'name', label: '档位名称' }, { key: 'min', label: '最低分', type: 'number', number: true }, { key: 'max', label: '最高分', type: 'number', number: true },
        { key: 'key', label: '档位键（高级）' },
      ], () => ({ key: '', name: '', min: 0, max: scoring.total_score || 100 }), null, null, item => `${item.name || '未命名档位'} · ${item.min}~${item.max}`));
    }
    host.append(h('h4', {}, '结果规则'), h('div', { class: 'template-grid summary-mode-grid' }, ...summaryStrategies().map(strategy => {
      const checked = summary.strategies.includes(strategy.value);
      return h('button', { class: `template-card ${checked ? 'selected' : ''}`, type: 'button', disabled: readonly, 'aria-pressed': checked ? 'true' : 'false',
        onclick: () => {
          summary.strategies = checked ? summary.strategies.filter(x => x !== strategy.value) : [...summary.strategies, strategy.value];
          if (!summary.strategies.includes(summary.default_strategy)) summary.default_strategy = summary.strategies[0] || '';
          syncCapabilities(c); draw();
        } }, h('b', {}, strategy.label), h('span', { class: 'sub' }, strategy.description));
    })));
    host.append(h('div', { class: 'form-grid' },
      configInput('默认结果规则', summary.default_strategy, v => { summary.default_strategy = v; }, { ...disabled(), options: summary.strategies.map(s => ({ value: s, label: labelOf('summary_strategy', s) || s })) }),
      configInput('缺失分处理', summary.missing_policy || 'exclude', v => { summary.missing_policy = v; }, { ...disabled(), options: [{ value: 'exclude', label: '不计入' }, { value: 'zero', label: '按 0 分' }, { value: 'abort', label: '中止并报错' }] }),
      configInput('逾期分处理', summary.overdue_policy || 'exclude', v => { summary.overdue_policy = v; }, { ...disabled(), options: [{ value: 'exclude', label: '不计入' }, { value: 'include', label: '计入' }, { value: 'abort', label: '中止并报错' }] })));
    const advanced = h('details', { class: 'config-advanced' }, h('summary', {}, '高级结果设置'));
    summary.vote ||= { threshold: 0.5, quorum: 1 }; summary.consensus ||= { min_agree_ratio: 0.8 }; summary.recommendation ||= { options: ['recommend', 'not_recommend'] };
    advanced.append(h('div', { class: 'form-grid' },
      configInput('去掉最高分个数', summary.drop_high ?? 0, v => { summary.drop_high = v === '' ? 0 : Number(v); }, { ...disabled(), type: 'number', min: 0 }),
      configInput('去掉最低分个数', summary.drop_low ?? 0, v => { summary.drop_low = v === '' ? 0 : Number(v); }, { ...disabled(), type: 'number', min: 0 }),
      configInput('投票通过阈值', summary.vote.threshold, v => { summary.vote.threshold = v === '' ? null : Number(v); }, { ...disabled(), type: 'number', min: 0.01, max: 1, step: '0.01' }),
      configInput('投票法定人数', summary.vote.quorum, v => { summary.vote.quorum = v === '' ? null : Number(v); }, { ...disabled(), type: 'number', min: 1 }),
      configInput('最低一致比例', summary.consensus.min_agree_ratio, v => { summary.consensus.min_agree_ratio = v === '' ? null : Number(v); }, { ...disabled(), type: 'number', min: 0.01, max: 1, step: '0.01' }),
      configInput('推荐意见选项（逗号分隔）', (summary.recommendation.options || []).join(','), v => { summary.recommendation.options = v.split(/[,，、\n]/).map(s => s.trim()).filter(Boolean); }, disabled())));
    host.append(advanced);
    if (readonly) host.querySelectorAll('.config-compact-list [name],.config-compact-list button').forEach(el => { el.disabled = true; });
  }
  async function saveConfig() {
    if (saving || readonly) return;
    if (active === 'json') {
      try { Object.assign(c, JSON.parse(jsonEditor.value)); normalizeStages(c); }
      catch (e) { report.textContent = `JSON 格式错误：${e.message}`; jsonEditor.focus(); return; }
    }
    normalizeStages(c); syncImportColumns(c); syncCapabilities(c);
    const errors = validateWizardConfig(c);
    if (errors.length) { report.replaceChildren(note(h('ul', {}, ...errors.map(x => h('li', {}, x))), 'danger')); report.scrollIntoView({ block: 'nearest' }); return; }
    saving = true; save.disabled = true; report.textContent = '';
    try {
      const check = await api.post(`/api/review-types/${encodeURIComponent(code)}/versions/${version.version_no}/validate`, { config: c });
      const v = check.validation || check;
      if (!v.ok) throw new Error((v.errors || []).map(x => x.reason || x.message || JSON.stringify(x)).join('；') || '配置校验未通过');
      const saved = await api.put(`/api/review-types/${encodeURIComponent(code)}/versions/${version.version_no}`, { config: c }, hashOptions());
      configHash = saved.version?.config_hash || saved.config_hash || configHash;
      dirty = false; closed = true;
      toast('草稿已保存'); m.close(); await onSaved?.();
    } catch (e) { report.replaceChildren(note(conflictMessage(e), e.status === 409 ? 'warn' : 'danger')); toastErr(conflictMessage(e)); }
    finally { saving = false; save.disabled = false; }
  }
}

export async function render(ctx) {
  const denial = adminOnlyDenial(ctx.store.user, 'review-types');
  if (denial) return h('div', { class: 'permission-page' }, h('div', { class: 'card' },
    h('div', { class: 'card-bd' }, h('h3', {}, '无权限访问评审类型'), h('p', { class: 'sub' }, denial),
      h('button', { class: 'btn', onclick: () => ctx.go('dashboard') }, '返回看板'))));
  const wrap = h('div');
  const listHost = h('div');
  const detailHost = h('div');
  wrap.append(listHost, detailHost);
  refreshList();
  return wrap;

  async function refreshList(selectCode = '') {
    listHost.replaceChildren(card('评审类型', h('div', { class: 'skel' })));
    try {
      const data = await api.get('/api/review-types');
      const rows = data.types || [];
      listHost.replaceChildren(card('评审类型', h('div', { class: 'col', style: { gap: '10px' } },
        h('div', { class: 'row between' },
          h('div', { class: 'sub' }, '用业务模板快速创建；发布后的版本不可变，届次创建时冻结有效配置。'),
          h('button', { class: 'btn primary sm', onclick: createType }, '新建评审类型')),
        table({
          rows, rowKey: 'code', compact: true,
          columns: [
            { title: '类型编码', render: r => h('code', {}, r.code) },
            { title: '名称', render: r => r.name },
            { title: '评审对象称谓', render: r => r.object_label || '—' },
            { title: '最新发布版', render: r => r.latest_version_no ? tag(`v${r.latest_version_no}`, 'blue') : tag('尚未发布', 'grey') },
            { title: '状态', render: r => r.status === 'active' ? tag('启用', 'ok') : tag('停用', 'grey') },
            { title: '操作', render: r => h('button', { class: 'btn sm ghost', onclick: () => openType(r.code) }, '配置版本') },
          ],
        }))));
      if (selectCode) await openType(selectCode);
    } catch (e) {
      toastErr(e.message);
      listHost.replaceChildren(card('评审类型', note(e.message, 'warn')));
    }
  }

  function createType() {
    const code = h('input', { name: 'code', placeholder: '如 teaching_reform', required: true });
    const name = h('input', { name: 'name', placeholder: '如 教学改革项目', required: true });
    const objectLabel = h('input', { name: 'object_label', placeholder: '如 项目', value: '项目', required: true });
    const desc = h('textarea', { name: 'description', rows: 2, placeholder: '类型说明（可选）' });
    let step = 1, selectedTemplate = 'simple_overall', templates = [], preview = null, createdCode = '', busy = false;
    const host = h('div', { class: 'type-create-wizard' });
    const report = h('div', { role: 'alert', 'aria-live': 'polite' });
    const back = h('button', { class: 'btn', type: 'button' }, '上一步');
    const next = h('button', { class: 'btn primary', type: 'button' }, '下一步');
    const create = h('button', { class: 'btn primary', type: 'button' }, '创建并配置');
    const m = modal({ title: '新建评审类型', size: 'wide', closable: false, body: h('div', { class: 'col', style: { gap: '12px' } }, host, report),
      footer: h('div', { class: 'row between' }, back, h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => m.close() }, '取消'), next, create)) });
    back.onclick = () => { if (step > 1) { step -= 1; draw(); } };
    next.onclick = async () => {
      if (step === 1) {
        code.value = code.value.trim().toLowerCase();
        if (!code.value.trim() || !name.value.trim() || !objectLabel.value.trim()) { report.replaceChildren(note('请填写类型编码、名称和评审对象称谓', 'danger')); return; }
        if (!/^[a-z][a-z0-9_]{1,63}$/.test(code.value)) { report.replaceChildren(note('类型编码需为小写字母开头，仅含小写字母、数字和下划线，长度 2~64', 'danger')); return; }
        step = 2; report.textContent = ''; draw(); return;
      }
      if (step === 2) { await loadPreview(); }
    };
    create.onclick = submit;
    loadTemplates(); draw();

    async function loadTemplates() {
      try { templates = (await api.get('/api/review-types/templates')).templates || []; draw(); }
      catch (e) { report.replaceChildren(note(e.message, 'danger')); }
    }
    async function loadPreview() {
      if (busy) return; busy = true; next.disabled = true; report.textContent = '';
      try {
        preview = await api.post('/api/review-types/templates/preview', { template: selectedTemplate, code: code.value.trim(), name: name.value.trim(), object_label: objectLabel.value.trim(), description: desc.value.trim() });
        if (preview.validation && !preview.validation.ok) throw new Error((preview.validation.errors || []).join('；') || '模板校验未通过');
        step = 3; draw();
      } catch (e) { report.replaceChildren(note(e.message, 'danger')); }
      finally { busy = false; next.disabled = false; }
    }
    async function submit() {
      if (busy) return; busy = true; create.disabled = true; report.textContent = '';
      try {
        if (!preview) preview = await api.post('/api/review-types/templates/preview', { template: selectedTemplate, code: code.value.trim(), name: name.value.trim(), object_label: objectLabel.value.trim(), description: desc.value.trim() });
        if (!createdCode) {
          const d = await api.idem('/api/review-types', { code: code.value.trim(), name: name.value.trim(), description: desc.value.trim() });
          createdCode = d.type?.code || code.value.trim();
        }
        const config = { ...preview.config, meta: { ...preview.config.meta, template_code: selectedTemplate } };
        const v = await api.idem(`/api/review-types/${encodeURIComponent(createdCode)}/versions`, { config });
        toast('评审类型已创建'); m.close(); await refreshList(createdCode);
        const version = v.version || v; editVersionStep(createdCode, version);
      } catch (e) { report.replaceChildren(note(e.message, 'danger')); toastErr(e.message); }
      finally { busy = false; create.disabled = false; }
    }
    function draw() {
      clear(host); clear(report);
      host.append(h('div', { class: 'wizard-steps' }, ['基本信息', '选择模板', '确认配置'].map((label, i) => h('span', { class: `wizard-step ${step === i + 1 ? 'active' : ''}` }, `${i + 1} ${label}`))));
      if (step === 1) host.append(h('div', { class: 'form-grid' },
        configInput('类型编码', code.value, v => { code.value = v; }, { hint: '小写字母开头，仅含字母、数字和下划线' }),
        configInput('类型名称', name.value, v => { name.value = v; }),
        configInput('评审对象称谓', objectLabel.value, v => { objectLabel.value = v; }, { hint: '如 评审对象、项目、案例' }),
        configInput('类型说明', desc.value, v => { desc.value = v; }, { type: 'textarea' })));
      if (step === 2) host.append(h('div', { class: 'template-grid' }, ...templates.map(item => h('button', { class: `template-card ${selectedTemplate === item.code ? 'selected' : ''}`, type: 'button',
        onclick: () => { selectedTemplate = item.code; preview = null; draw(); } },
        h('b', {}, item.name), h('span', { class: 'sub' }, item.description),
        h('span', { class: 'template-meta' }, `${item.scoring_label} · ${item.stage_label} · ${item.result_label}`),
        ...(item.recommended ? [tag('推荐', 'blue')] : [])))));
      if (step === 3 && preview) host.append(note('以下配置将由模板生成，创建后仍可在简化向导中调整。', 'info'), h('div', { class: 'config-summary' }, ...configSummary(preview.config)),
        ...(preview.validation?.warnings?.length ? [note(preview.validation.warnings.join('；'), 'warn')] : []));
      back.disabled = step === 1 || busy;
      next.hidden = step === 3; create.hidden = step !== 3;
      if (step === 3 && createdCode) create.textContent = '继续创建版本'; else create.textContent = '创建并配置';
    }
  }

  async function openType(code) {
    detailHost.replaceChildren(card(`评审类型 · ${code}`, h('div', { class: 'skel' })));
    try {
      const data = await api.get(`/api/review-types/${encodeURIComponent(code)}`);
      const type = data.type || {};
      const versions = data.versions || [];
      const rows = versions.map(v => ({ ...v, version: v.version_no }));
      detailHost.replaceChildren(card(`${type.name || code} · 版本`, h('div', { class: 'col', style: { gap: '10px' } },
        h('div', { class: 'row between' },
          h('div', {}, h('b', {}, type.description || '暂无说明'), h('div', { class: 'sub' }, `编码 ${code} · 状态 ${type.status}`)),
          h('button', { class: 'btn primary sm', onclick: () => createVersion(code) }, '新建草稿版本')),
        table({
          rows, rowKey: 'id', compact: true,
          columns: [
            { title: '版本', render: r => tag(`v${r.version_no}`, r.status === 'published' ? 'ok' : 'grey') },
            { title: '状态', render: r => r.status === 'published' ? '已发布' : r.status === 'archived' ? '已归档' : '草稿' },
            { title: '配置哈希', render: r => h('code', { title: r.config_hash || '' }, (r.config_hash || '—').slice(0, 12)) },
            { title: '发布时间', render: r => r.published_at || '—' },
            { title: '操作', render: r => h('div', { class: 'row' },
              h('button', { class: 'btn sm', onclick: () => editVersionStep(code, r) }, '简化配置'),
              h('button', { class: 'btn sm ghost', onclick: () => editVersion(code, r) }, '高级 JSON'),
              r.status === 'draft' ? h('button', { class: 'btn sm primary', onclick: e => publishVersion(code, r, e.currentTarget) }, '校验并发布') : null) },
          ],
        }))));
    } catch (e) {
      toastErr(e.message);
      detailHost.replaceChildren(card(`评审类型 · ${code}`, note(e.message, 'warn')));
    }
  }

  function versionConfig(version) {
    let config = version.config || version.config_json || {};
    if (typeof config === 'string') { try { config = JSON.parse(config); } catch { config = {}; } }
    return config;
  }

  async function createVersion(code) {
    try {
      const d = await api.idem(`/api/review-types/${encodeURIComponent(code)}/versions`, {});
      toast('草稿版本已创建');
      const version = d.version || d;
      await openType(code);
      editVersionStep(code, version);
    } catch (e) { toastErr(e.message); }
  }

  function editVersionStep(code, version) {
    openConfigWizard(code, version, versionConfig(version), () => openType(code));
  }

  async function editVersion(code, version) {
    const config = versionConfig(version);
    let configHash = version.config_hash || version.hash || '';
    let busy = false;
    const hashOptions = () => ({ headers: configHash ? { 'If-Match': configHash } : {} });
    const conflictMessage = e => e.status === 409
      ? '配置已被其他管理员修改。请刷新后载入最新版本；当前本地编辑已保留，不会自动覆盖。'
      : e.message;
    const editor = h('textarea', { class: 'code-editor', rows: 22, spellcheck: false }, pretty(config));
    const report = h('div');
    const body = h('div', { class: 'col', style: { gap: '10px' } },
      note('高级配置编辑器。字段、材料、导入、流程、评分和汇总均在同一版本快照中；发布后不可修改。', 'info'),
      editor, report);
    const validateBtn = h('button', { class: 'btn', onclick: validate }, '校验配置');
    const saveBtn = h('button', { class: 'btn', onclick: save }, '保存草稿');
    const publishBtn = h('button', { class: 'btn primary', onclick: publish }, '发布版本');
    const m = modal({
      title: `${code} · v${version.version_no}`, size: '860px', body,
      footer: h('div', { class: 'row between' }, validateBtn, h('div', { class: 'row' },
        version.status === 'draft' ? saveBtn : null,
        version.status === 'draft' ? publishBtn : null)),
    });
    function gate() {
      validateBtn.disabled = busy;
      saveBtn.disabled = busy || version.status !== 'draft';
      publishBtn.disabled = busy || version.status !== 'draft';
    }
    gate();

    function parsed() {
      try { return JSON.parse(editor.value); }
      catch (e) { toastErr(`JSON 格式错误：${e.message}`); throw e; }
    }
    async function validate() {
      if (busy) return;
      busy = true; gate();
      try {
        const d = await api.post(`/api/review-types/${encodeURIComponent(code)}/versions/${version.version_no}/validate`, { config: parsed() });
        paintReport(d.validation || d);
      } catch (e) { paintReport({ ok: false, errors: [{ reason: conflictMessage(e) }] }); }
      finally { busy = false; gate(); }
    }
    function paintReport(v) {
      clear(report);
      if (v.ok) report.append(note('配置校验通过', 'ok'));
      else report.append(note('配置校验未通过', 'warn'), h('ul', {}, ...(v.errors || []).map(x => h('li', {}, x.reason || x.message || JSON.stringify(x)))));
      if (v.warnings?.length) report.append(note(v.warnings.map(x => x.reason || x.message || JSON.stringify(x)).join('；'), 'warn'));
    }
    async function save() {
      if (busy) return;
      busy = true; gate();
      try {
        const saved = await api.put(`/api/review-types/${encodeURIComponent(code)}/versions/${version.version_no}`, { config: parsed() }, hashOptions());
        configHash = saved.version?.config_hash || saved.config_hash || configHash;
        toast('草稿已保存'); m.close(); await openType(code);
      } catch (e) { paintReport({ ok: false, errors: [{ reason: conflictMessage(e) }] }); toastErr(conflictMessage(e)); }
      finally { busy = false; gate(); }
    }
    async function publish() {
      if (busy) return;
      busy = true; gate();
      try {
        const d = await api.idem(`/api/review-types/${encodeURIComponent(code)}/versions/${version.version_no}/publish`, { config: parsed() }, hashOptions());
        if (d.validation && !d.validation.ok) { paintReport(d.validation); return; }
        configHash = d.version?.config_hash || d.config_hash || configHash;
        toast(`v${version.version_no} 已发布`); m.close(); await openType(code);
      } catch (e) { paintReport({ ok: false, errors: [{ reason: conflictMessage(e) }] }); }
      finally { busy = false; gate(); }
    }
  }

  async function publishVersion(code, version, button) {
    if (button?.disabled) return;
    if (button) button.disabled = true;
    try {
      await api.idem(`/api/review-types/${encodeURIComponent(code)}/versions/${version.version_no}/publish`, {},
        { headers: version.config_hash ? { 'If-Match': version.config_hash } : {} });
      toast(`v${version.version_no} 已发布`); await openType(code);
    } catch (e) {
      toastErr(e.status === 409
        ? '配置已被其他管理员修改，请刷新列表后重试；未发布的本地版本不会被覆盖。'
        : e.message);
    } finally { if (button) button.disabled = false; }
  }
}
