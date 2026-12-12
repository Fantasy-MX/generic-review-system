import { api } from './api.js';
import { h, clear, tag, fmtDT } from './ui.js';

export async function loadReviewSchema(batchId) {
  const res = await api.get('/api/meta/schema', batchId ? { batch_id: batchId } : undefined);
  return res.schema || res;
}

/* 服务端（lib/review-config.mjs 的 FIELD_TYPES、project-schema.mjs 的归一化）同时接受
   bool/boolean 与 num/number 两种写法，出厂 award 模板用的是 boolean/number。
   界面原先只认 bool/int/num/…，于是 boolean 字段渲染成文本框、number 没有步进与校验，
   与服务端口径分叉。类型先归一成一份，下面只判归一后的值。 */
function normType(type) {
  const t = String(type || 'text');
  if (t === 'boolean') return 'bool';
  if (t === 'number') return 'num';
  if (t === 'date') return 'date';
  if (t === 'textarea') return 'textarea';
  if (t === 'enum' || t === 'choice') return 'choice';
  if (t === 'list') return 'list';
  return ['int', 'num'].includes(t) ? t : 'text';
}

function inputNode(field, value, onChange) {
  const type = normType(field.type);
  const common = {
    name: field.key,
    oninput: e => onChange(e.target.type === 'checkbox' ? e.target.checked : e.target.value),
  };
  if (type === 'textarea') return h('textarea', { ...common, rows: 4, maxlength: field.max_length || 2000 }, value ?? '');
  if (type === 'bool') return h('label', { class: 'check' }, h('input', { ...common, type: 'checkbox', checked: !!value }), field.label || field.key);
  if (type === 'choice') {                                  // 'enum' 已在 normType 归一为 'choice'
    const options = Array.isArray(field.options) ? field.options : [];
    return h('select', common, h('option', { value: '' }, '请选择'), ...options.map(opt => {
      const val = typeof opt === 'string' ? opt : opt?.value;
      const label = typeof opt === 'string' ? opt : opt?.label || val;
      return h('option', { value: val, selected: String(value ?? '') === String(val) }, label);
    }));
  }
  if (type === 'list') return h('textarea', { ...common, rows: 2, placeholder: '多项用逗号、顿号或换行分隔' }, Array.isArray(value) ? value.join('、') : value ?? '');
  const inputType = type === 'int' || type === 'num' ? 'number' : type === 'date' ? 'date' : 'text';
  return h('input', { ...common, type: inputType, value: value ?? '', step: type === 'num' ? 'any' : undefined,
    min: field.min ?? undefined, max: field.max ?? undefined, maxlength: field.max_length || undefined });
}

export function renderSchemaForm(fields, values = {}, onChange = () => {}, opts = {}) {
  const host = h('div', { class: 'schema-form grid' });
  for (const field of fields || []) {
    const wrap = h('div', { class: `field ${opts.compact ? 'compact' : ''}` },
      h('label', { for: `schema-${field.key}` }, field.label || field.key, field.required ? h('span', { class: 'req' }, ' *') : null),
      inputNode(field, values[field.key], v => onChange(field.key, v)),
      field.hint ? h('div', { class: 'sub' }, field.hint) : null,
      field.error ? h('div', { class: 'err-text' }, field.error) : null);
    wrap.querySelector('input,select,textarea')?.setAttribute('id', `schema-${field.key}`);
    host.append(wrap);
  }
  return host;
}

export function renderMaterialChecklist(requirements, status = null) {
  const host = h('div', { class: 'material-checklist' });
  for (const req of requirements || []) {
    const item = status?.items?.find(x => x.code === req.code);
    const count = item?.count ?? 0;
    const min = Number(req.min ?? (req.required ? 1 : 0));
    const max = req.max === null || req.max === undefined ? '不限' : req.max;
    host.append(h('div', { class: `material-check ${item?.ok ? 'ok' : ''}` },
      h('div', {}, h('b', {}, req.name), req.required ? tag('必需', 'blue') : tag('可选', 'grey')),
      h('div', { class: 'sub' }, `已上传 ${count} 份 · 要求 ${min}~${max} 份 · ${(req.extensions || []).join('/')}`),
      /* 版号来自当前生效版本：明细页的材料行只有 current_ver_no（清单接口才带 ver_no），
         两个键都要认，否则这里会渲染成"vundefined"。 */
      item?.files?.length ? h('div', { class: 'sub' }, item.files.map(f => `${f.file_name || f.name || req.name} v${f.ver_no ?? f.current_ver_no ?? '—'}`).join('；')) : null));
  }
  return host;
}

export function renderStageTimeline(stages, currentStageId = null) {
  const host = h('div', { class: 'stage-timeline' });
  for (const stage of stages || []) {
    const active = stage.id === currentStageId || stage.status === 'active';
    host.append(h('div', { class: `stage-item ${active ? 'active' : ''} ${stage.status || ''}` },
      h('div', { class: 'stage-order' }, stage.ordinal ?? '—'),
      h('div', {}, h('b', {}, stage.name), h('div', { class: 'sub' }, stage.kind === 'review' ? `第 ${stage.round_no || 1} 轮评审` : stage.kind),
        stage.review_end ? h('div', { class: 'sub' }, `截止 ${fmtDT(stage.review_end)}`) : null),
      active ? tag('当前阶段', 'blue') : stage.status === 'completed' ? tag('已完成', 'ok') : null));
  }
  return host;
}

export function formValues(host) {
  const out = {};
  for (const el of host.querySelectorAll('[name]')) {
    if (!el.name) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.type === 'number') out[el.name] = el.value === '' ? null : Number(el.value);
    else out[el.name] = el.value;
  }
  return out;
}

/**
 * 动态类型字段的前端校验。renderSchemaForm 只画了必填星号，此前保存前不做任何检查，
 * 必填项与数值范围要等服务端 400 才以一句 toast 暴露，且不知道是哪一栏。
 * 这里按 fields 定义逐项校验并把错误写到对应 .field 下，返回首个出错的控件（无错返回 null）。
 * 注意：布尔字段 false 是合法值，不能按"空"处理；list 按数组/文本长度判空。
 */
export function validateSchemaForm(host, fields) {
  let firstBad = null;
  for (const field of fields || []) {
    const el = host.querySelector(`[name="${CSS.escape(field.key)}"]`);
    const fieldBox = el?.closest('.field');
    fieldBox?.querySelector('.err-text')?.remove();
    if (!el) continue;
    const type = normType(field.type);
    const raw = el.type === 'checkbox' ? el.checked : el.value;
    const empty = type === 'bool' ? false : (raw == null || String(raw).trim() === '');
    let msg = '';
    if (field.required && empty) msg = `请填写${field.label || field.key}`;
    if (!msg && !empty && (type === 'num' || type === 'int')) {
      const n = Number(raw);
      if (!Number.isFinite(n)) msg = `${field.label || field.key}必须是数字`;
      else if (field.min != null && n < Number(field.min)) msg = `${field.label || field.key}不能小于 ${field.min}`;
      else if (field.max != null && n > Number(field.max)) msg = `${field.label || field.key}不能大于 ${field.max}`;
      else if (type === 'int' && !Number.isInteger(n)) msg = `${field.label || field.key}必须是整数`;
    }
    if (!msg && !empty && field.max_length && String(raw).length > Number(field.max_length)) {
      msg = `${field.label || field.key}不能超过 ${field.max_length} 字`;
    }
    el.classList.toggle('invalid', !!msg);
    el.setAttribute('aria-invalid', msg ? 'true' : 'false');
    if (msg && fieldBox) {
      fieldBox.append(h('div', { class: 'err-text' }, msg));
      firstBad ||= el;
    }
  }
  if (firstBad) { firstBad.focus(); firstBad.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  return firstBad;
}

export function clearSchemaForm(host) { clear(host); }
