import { db } from '../db/index.mjs';
import { newId, nowStr, js, j, toStrictNum } from '../lib/util.mjs';
import { badRequest } from '../lib/errors.mjs';
import { getBatchSchema } from './review-type.mjs';

const CORE_COLUMNS = new Set([
  'title', 'recommend_seq', 'category_code', 'members_text', 'first_member_name',
  'recommend_unit', 'member_units', 'practice_years', 'is_reform_outcome',
]);

const ph = n => Array.from({ length: n }, () => '?').join(',');

function storageOf(field) {
  const column = String(field?.project_column || '').trim();
  if (column) return { mode: 'core', column };
  const storage = String(field?.storage || '').trim();
  if (storage.startsWith('project.')) return { mode: 'core', column: storage.slice('project.'.length) };
  return { mode: 'dynamic', column: field?.key || '' };
}

function assertKnownStorage(field) {
  const target = storageOf(field);
  if (target.mode === 'core' && !CORE_COLUMNS.has(target.column)) {
    throw badRequest(`字段「${field.label || field.key}」的存储位置不受支持：${field.storage}`);
  }
  if (target.mode === 'dynamic' && !/^[a-z][a-z0-9_]{1,63}$/i.test(String(target.column || ''))) {
    throw badRequest(`字段「${field.label || field.key}」缺少合法的动态字段键`);
  }
}

const isScalar = v => ['string', 'number', 'boolean'].includes(typeof v);
const isEmpty = raw => raw === undefined || raw === null
  || (typeof raw === 'string' && !raw.trim()) || (Array.isArray(raw) && !raw.length);
const tooLong = (value, max) => Number.isInteger(max) && max > 0 && [...value].length > max;

function validateValue(field, raw) {
  const label = field.label || field.key;
  if (isEmpty(raw)) return field.required ? { error: `请填写${label}` } : { value: null };
  const type = String(field.type || 'text');
  let value = raw;
  if (type === 'int' || type === 'num' || type === 'number') {
    const n = toStrictNum(raw);
    if (n === null) return { error: `${label}必须为${type === 'int' ? '整数' : '数字'}` };
    if (type === 'int' && !Number.isInteger(n)) return { error: `${label}必须为整数` };
    if (isFiniteNumber(field.min) && n < field.min) return { error: `${label}不能小于 ${field.min}` };
    if (isFiniteNumber(field.max) && n > field.max) return { error: `${label}不能大于 ${field.max}` };
    value = n;
  } else if (type === 'bool' || type === 'boolean') {
    if (raw === true || raw === 1) value = true;
    else if (raw === false || raw === 0) value = false;
    else {
      const token = String(raw).trim().toLowerCase();
      if (['1', 'true', 'yes', '是', 'on'].includes(token)) value = true;
      else if (['0', 'false', 'no', '否', 'off', '×'].includes(token)) value = false;
      else return { error: `${label}必须为布尔值（是/否或 true/false）` };
    }
  } else if (type === 'enum' || type === 'choice') {
    if (!isScalar(raw)) return { error: `${label}必须是有效选项值` };
    const options = Array.isArray(field.options) ? field.options : [];
    if (!options.length) return { error: `${label}尚未配置允许选项` };
    value = String(raw).trim();
    if (!options.some(option => String(typeof option === 'string' ? option : option?.value).trim() === value)) {
      return { error: `${label}的值不在允许范围内` };
    }
    if (tooLong(value, field.max_length)) return { error: `${label}最多 ${field.max_length} 个字符` };
  } else if (type === 'list') {
    if (!Array.isArray(raw) && !isScalar(raw)) return { error: `${label}必须是文本或列表` };
    const list = Array.isArray(raw) ? raw : String(raw).split(/[,，、;；\n]+/);
    if (list.some(item => !isScalar(item))) return { error: `${label}列表项必须是文本、数字或布尔值` };
    value = list.map(item => String(item).trim()).filter(Boolean);
    if (field.required && !value.length) return { error: `请填写${label}` };
    if (value.some(item => tooLong(item, field.max_length))) return { error: `${label}的每一项最多 ${field.max_length} 个字符` };
  } else if (type === 'date') {
    if (!isScalar(raw)) return { error: `${label}必须是日期` };
    value = String(raw).trim();
    const parsed = new Date(`${value}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
      return { error: `${label}必须是有效的 YYYY-MM-DD 日期` };
    }
    if (tooLong(value, field.max_length)) return { error: `${label}最多 ${field.max_length} 个字符` };
  } else if (type === 'text') {
    if (!isScalar(raw)) return { error: `${label}必须是文本` };
    value = String(raw).trim();
    if (tooLong(value, field.max_length)) return { error: `${label}最多 ${field.max_length} 个字符` };
  } else {
    return { error: `${label}的字段类型不受支持：${type}` };
  }
  return { value };
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** 当前届次使用的字段定义；运行中的届次永远读冻结快照。 */
export async function listProjectFields(batchId) {
  const schema = await getBatchSchema(batchId);
  return (schema.fields || []).map(field => {
    assertKnownStorage(field);
    return { ...field, storage_mode: storageOf(field).mode };
  });
}

/** 把请求体拆成核心列与动态字段，核心字段仍由原 project 路由负责写入。 */
export async function splitProjectPayload(batchId, payload = {}, { partial = true } = {}) {
  const fields = await listProjectFields(batchId);
  const core = {}, dynamic = {};
  for (const field of fields) {
    if (!Object.prototype.hasOwnProperty.call(payload, field.key)) {
      if (!partial && field.required) throw badRequest(`请填写${field.label || field.key}`);
      continue;
    }
    const checked = validateValue(field, payload[field.key]);
    if (checked.error) throw badRequest(checked.error);
    const target = storageOf(field);
    if (target.mode === 'core') core[target.column] = checked.value;
    else dynamic[field.key] = checked.value;
  }
  return { core, dynamic, fields };
}

/** 保存动态字段；一个字段一个值，重复保存走更新，不制造历史副本。 */
export async function saveProjectFields(projectId, values = {}, { dbo = db, validate = true } = {}) {
  const project = await dbo.get('SELECT batch_id FROM project WHERE id = ?', [projectId]);
  if (!project) throw badRequest('评审对象不存在');
  const fields = validate ? (await listProjectFields(project.batch_id)).filter(f => storageOf(f).mode === 'dynamic') : [];
  const fieldMap = new Map(fields.map(f => [f.key, f]));
  const entries = Object.entries(values || {});
  for (const [key, raw] of entries) {
    const field = fieldMap.get(key);
    if (validate && !field) throw badRequest(`未知动态字段：${key}`);
    if (field) {
      const checked = validateValue(field, raw);
      if (checked.error) throw badRequest(checked.error);
    }
  }
  const run = async t => {
    for (const [key, raw] of entries) {
      const field = fieldMap.get(key);
      const checked = field ? validateValue(field, raw) : { value: raw };
      const old = await t.get('SELECT id FROM project_field_value WHERE project_id = ? AND field_key = ?', [projectId, key]);
      if (old) {
        await t.run('UPDATE project_field_value SET value_json = ?, updated_at = ? WHERE id = ?', [js(checked.value), nowStr(), old.id]);
      } else {
        await t.run('INSERT INTO project_field_value (id, project_id, field_key, value_json, created_at, updated_at) VALUES (?,?,?,?,?,?)',
          [newId(), projectId, key, js(checked.value), nowStr(), nowStr()]);
      }
    }
  };
  return typeof dbo.tx === 'function' ? dbo.tx(run) : run(dbo);
}

export async function getProjectFields(projectId) {
  const rows = await db.all('SELECT field_key, value_json FROM project_field_value WHERE project_id = ? ORDER BY field_key', [projectId]);
  return Object.fromEntries(rows.map(r => [r.field_key, j(r.value_json, null)]));
}

/** 列表页批量取动态字段，避免每一项多查一次形成 N+1。 */
export async function loadProjectFieldsForIds(ids = []) {
  const out = new Map();
  if (!ids.length) return out;
  const rows = await db.all(`SELECT project_id, field_key, value_json FROM project_field_value WHERE project_id IN (${ph(ids.length)}) ORDER BY project_id, field_key`, ids);
  for (const row of rows) {
    if (!out.has(row.project_id)) out.set(row.project_id, {});
    out.get(row.project_id)[row.field_key] = j(row.value_json, null);
  }
  return out;
}

export async function validateRequiredDynamicFields(batchId, projectId) {
  const project = await db.get('SELECT batch_id FROM project WHERE id = ?', [projectId]);
  if (!project) return [];
  const fields = (await listProjectFields(project.batch_id)).filter(f => storageOf(f).mode === 'dynamic' && f.required);
  if (!fields.length) return [];
  const have = await getProjectFields(projectId);
  return fields.filter(f => have[f.key] === undefined || have[f.key] === null || have[f.key] === '').map(f => f.key);
}
