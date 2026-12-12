import * as XLSX from 'xlsx';
import { db } from '../db/index.mjs';
import { j, nowStr } from '../lib/util.mjs';
import { notFound, conflict } from '../lib/errors.mjs';
import { getBatchSchema } from './review-type.mjs';
import { loadProjectFieldsForIds } from './project-schema.mjs';
import { activeLinkCondition } from './stage-context.mjs';

const valueText = value => {
  if (value === null || value === undefined || value === '') return '';
  if (Array.isArray(value)) return value.join('、');
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  return String(value);
};

function workbookBuffer(sheetName, rows) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), sheetName.slice(0, 31));
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}

export async function buildGenericProjects(batchId) {
  const schema = await getBatchSchema(batchId);
  const projects = await db.all('SELECT * FROM project WHERE batch_id = ? ORDER BY recommend_seq, id', [batchId]);
  const dyn = await loadProjectFieldsForIds(projects.map(p => p.id));
  const fields = schema.fields || [];
  const headers = ['序号', ...fields.map(f => f.label || f.key), '状态', '评审组', '材料数'];
  const rows = [headers];
  const groupByProject = new Map(), materialCountByProject = new Map();
  const ids = projects.map(p => p.id);
  for (let offset = 0; offset < ids.length; offset += 400) {
    const chunk = ids.slice(offset, offset + 400);
    const marks = chunk.map(() => '?').join(',');
    /* 只取当前阶段的链接：多阶段会把同一评审对象复制到每个阶段，
       不加阶段条件时「评审组」可能取到上一阶段的组名。 */
    const groups = await db.all(`SELECT l.project_id, g.name FROM project_group_link l
      JOIN project p ON p.id = l.project_id
      JOIN review_group g ON g.id = l.group_id
      WHERE l.project_id IN (${marks}) AND ${activeLinkCondition('p', 'l')}
      ORDER BY l.created_at DESC, l.id DESC`, chunk);
    for (const row of groups) if (!groupByProject.has(row.project_id)) groupByProject.set(row.project_id, row.name);
    const counts = await db.all(`SELECT m.project_id, COUNT(*) AS c FROM material m
      JOIN material_version v ON v.material_id = m.id WHERE m.project_id IN (${marks}) AND m.status = 'active' AND v.is_current = 1 GROUP BY m.project_id`, chunk);
    for (const row of counts) materialCountByProject.set(row.project_id, Number(row.c || 0));
  }
  for (const [i, p] of projects.entries()) {
    const values = dyn.get(p.id) || {};
    rows.push([i + 1, ...fields.map(f => {
      const storage = String(f.storage || '');
      const column = storage.startsWith('project.') ? storage.slice('project.'.length) : f.project_column;
      return valueText(column ? p[column] : values[f.key]);
    }), p.status, groupByProject.get(p.id) || '', materialCountByProject.get(p.id) || 0]);
  }
  return { buffer: workbookBuffer(schema.meta?.name || '评审对象', rows), filename: `${schema.meta?.name || '评审对象'}-清单.xlsx`, rows: rows.length - 1 };
}

export async function buildGenericResult(batchId, snapshotId) {
  const schema = await getBatchSchema(batchId);
  const snap = await db.get('SELECT * FROM summary_snapshot WHERE id = ? AND batch_id = ?', [snapshotId, batchId]);
  if (!snap) throw notFound('汇总快照不存在');
  const rows = await db.all('SELECT * FROM summary_row WHERE snapshot_id = ? ORDER BY rank_no IS NULL, rank_no, project_id', [snapshotId]);
  if (rows.some(r => j(r.result_json, {})?.needs_discussion === true)) throw conflict('结果仍需讨论或未达到法定人数，不能作为正式结果导出');
  const out = [['名次', '评审对象', '汇总结果', '计入评委数', '说明']];
  const projectIds = [...new Set(rows.map(r => r.project_id))];
  const projectMap = new Map();
  for (let i = 0; i < projectIds.length; i += 400) {
    const chunk = projectIds.slice(i, i + 400);
    const found = await db.all(`SELECT id, title, recommend_seq FROM project WHERE id IN (${chunk.map(() => '?').join(',')})`, chunk);
    for (const p of found) projectMap.set(p.id, p);
  }
  for (const r of rows) {
    const p = projectMap.get(r.project_id);
    const result = j(r.result_json, {});
    const decision = result.passed === true ? '通过' : result.passed === false ? '未通过' : '';
    const required = result.required_quorum ?? result.quorum;
    const quorum = required ? `法定人数 ${result.submitted}/${required}` : '';
    const text = result.consensus ? `共识：${result.consensus}`
      : result.leading ? `${result.leading.value} ${result.leading.count} 票${decision ? `（${decision}）` : ''}${quorum ? ` · ${quorum}` : ''}`
        : (result.counts || []).map(x => `${x.value} ${x.count} 票`).join('；');
    out.push([r.rank_no ?? '', p ? `${p.recommend_seq ?? ''} ${p.title}` : r.project_id, text || r.band || '', r.expert_count,
      result.needs_discussion ? '意见不一致，需讨论或确认' : '']);
  }
  out.push([]);
  out.push(['生成时间', nowStr(), '策略', snap.strategy, '快照号', snap.id]);
  return { buffer: workbookBuffer(`${schema.meta?.name || '评审'}-结果`, out), filename: `${schema.meta?.name || '评审'}-结果-${snap.seq_no}.xlsx`, rows: rows.length };
}
