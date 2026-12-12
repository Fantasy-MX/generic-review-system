import crypto from 'node:crypto';
import * as XLSX from 'xlsx';
import config from '../config.mjs';
import { badRequest } from '../lib/errors.mjs';
import { clean, sha256 } from '../lib/util.mjs';
import { getBatchSchema } from './review-type.mjs';
import { parseWorkbookInWorker, xlsxLimits } from './xlsx-parse.mjs';

const norm = s => String(s ?? '').replace(/\s+/g, '').replace(/[（]/g, '(').replace(/[）]/g, ')').replace(/[：]/g, ':').replace(/[，]/g, ',').replace(/[、]/g, ',');

const TRANSFORMS = {
  trim: v => clean(v, 500),
  text: v => clean(v, 500),
  int: v => {
    const s = String(v ?? '').trim();
    if (!s) return null;
    if (!/^[+-]?\d+$/.test(s)) throw new Error('需为整数');
    return Number(s);
  },
  num: v => {
    const s = String(v ?? '').trim().replace(/[年元]$/, '');
    if (!s) return null;
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) throw new Error('需为数字');
    return Number(s);
  },
  bool: v => {
    const s = norm(v).toLowerCase();
    if (!s || ['否', 'no', 'n', '0', 'false', '×'].includes(s)) return false;
    if (['是', 'y', 'yes', '1', 'true', '√'].includes(s)) return true;
    throw new Error('需填写是/否');
  },
  list: v => String(v ?? '').split(/[,，、;；\n\r]+/).map(x => clean(x, 300)).filter(Boolean),
  code: v => {
    const s = String(v ?? '').trim();
    return /^\d+$/.test(s) ? s.padStart(2, '0') : s;
  },
};

function applyTransform(value, transform, field) {
  if (!transform || transform === 'none') return value;
  if (transform === 'enum') {
    const options = Array.isArray(field?.options) ? field.options.map(x => typeof x === 'string' ? x : x?.value) : [];
    const s = String(value ?? '').trim();
    if (!s) return null;
    if (options.length && !options.includes(s)) throw new Error(`可选值：${options.join('、')}`);
    return s;
  }
  const fn = TRANSFORMS[transform];
  if (!fn) throw new Error(`未知转换器：${transform}`);
  return fn(value);
}

export async function getImportTemplate(batchId) {
  const schema = await getBatchSchema(batchId);
  const tpl = schema.import_template || {};
  const columns = Array.isArray(tpl.columns) ? tpl.columns : [];
  return {
    ...tpl,
    batch_id: batchId,
    config_hash: schema.config_hash || schema.hash,
    columns: columns.map((c, i) => ({ ordinal: i + 1, aliases: [], ...c, key: c.field_key || c.key, field_key: c.field_key || c.key,
      transform: c.transform || (c.kind === 'int' ? 'int' : c.kind === 'num' ? 'num' : c.kind === 'bool' ? 'bool' : c.kind === 'code' ? 'code' : c.kind === 'ignore' ? 'none' : 'text') })),
  };
}

function mapHeaders(headers, columns) {
  const normalized = headers.map(norm);
  const used = new Set();
  const map = new Map();
  const issues = [];
  for (const col of columns) {
    const names = [col.header, ...(col.aliases || [])].map(norm).filter(Boolean);
    let found = -1;
    for (let i = 0; i < normalized.length; i++) {
      if (used.has(i)) continue;
      if (names.includes(normalized[i])) { found = i; break; }
    }
    if (found < 0 && col.required) issues.push({ code: 'COLUMN_REQUIRED', reason: `缺少必填列「${col.header}」` });
    if (found >= 0) { used.add(found); map.set(col.key || col.field_key, found); }
  }
  for (let i = 0; i < headers.length; i++) {
    if (!used.has(i)) issues.push({ code: 'COLUMN_UNKNOWN', reason: `未识别列「${headers[i]}」`, column_index: i + 1 });
  }
  return { map, issues };
}

/** 通用单表解析：只读文件，输出标准化中间模型，不写库。 */
export async function parseConfiguredWorkbook(buffer, batchId, filename = '') {
  const tpl = await getImportTemplate(batchId);
  if (!tpl.columns?.length) throw badRequest('本届次尚未配置导入模板');
  /* 与汇总表导入同一条通道：Worker 内解析 + 规模闸 + 内存限额。
     主线程裸 XLSX.read 时，一个 20MB 高压缩比工作簿能把整个单连接服务卡住几十秒。 */
  let parsed;
  try { parsed = await parseWorkbookInWorker(buffer, xlsxLimits(), { preferSheet: tpl.sheet_name || null }); }
  catch (e) {
    /* 解析通道的 429（忙）与规模闸/超时原因是可操作的信息，不能被一句"文件可能损坏"吞掉；
       其他解析异常才归为格式问题。 */
    if (e?.status) throw e;
    if (/规模超限|没有可读取的 sheet|解析超时|进程异常退出|解析通道繁忙/.test(String(e?.message || e))) {
      throw badRequest(String(e.message || e));
    }
    throw badRequest('无法读取 Excel 文件，请确认文件未损坏且为 .xlsx/.xls');
  }
  const sheetName = parsed.sheetName;
  if (!sheetName) throw badRequest('Excel 中没有工作表');
  const matrix = parsed.matrix || [];
  if (!matrix.length) throw badRequest('Excel 表头为空');
  const headers = matrix[0].map(x => String(x ?? '').trim());
  const mapped = mapHeaders(headers, tpl.columns);
  const rows = [];
  for (let r = 1; r < matrix.length; r++) {
    const rawRow = matrix[r];
    if (!rawRow.some(x => String(x ?? '').trim())) continue;
    const values = {}, issues = [];
    for (const col of tpl.columns) {
      const idx = mapped.map.get(col.key || col.field_key);
      const raw = idx === undefined ? '' : rawRow[idx];
      try {
        const value = applyTransform(raw, col.transform || col.type, col);
        if (col.required && (value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length))) {
          issues.push({ code: 'VALUE_REQUIRED', field: col.field_key || col.key, reason: `「${col.header}」不能为空` });
        }
        values[col.field_key || col.key] = value;
      } catch (e) {
        issues.push({ code: 'VALUE_INVALID', field: col.field_key || col.key, reason: `「${col.header}」${e.message}` });
      }
    }
    rows.push({ row_no: r + 1, values, issues, ok: issues.length === 0, raw: rawRow });
  }
  /* 与 importConfiguredRows 同一上限：预览说"可导入"而正式提交才报超限，等于白等一次上传。 */
  if (rows.length > config.upload.configuredImportMaxRows) {
    throw badRequest(`单次配置导入最多 ${config.upload.configuredImportMaxRows} 行（当前 ${rows.length} 行），请拆分后分批导入`);
  }
  const planId = crypto.createHash('sha256').update(sha256(buffer)).update(tpl.config_hash || '').update(filename).digest('hex').slice(0, 32);
  return {
    plan_id: planId, filename, sheet_name: sheetName, config_hash: tpl.config_hash,
    headers, mapped_columns: mapped.map.size, total_rows: rows.length,
    ok_rows: rows.filter(x => x.ok).length, issue_rows: rows.filter(x => !x.ok).length,
    column_issues: mapped.issues, rows,
  };
}

/** 按有效配置生成导入模板；模板与解析器同源于 columns。 */
export async function generateImportTemplateBuffer(batchId, { withSample = false } = {}) {
  const tpl = await getImportTemplate(batchId);
  const headers = tpl.columns.map(c => c.header);
  const rows = [headers];
  if (withSample) rows.push(tpl.columns.map(c => c.sample ?? ''));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), tpl.sheet_name || '导入表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}
