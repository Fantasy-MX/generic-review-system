import { db } from '../db/index.mjs';
import { badRequest } from '../lib/errors.mjs';
import { getBatchSchema } from './review-type.mjs';

export async function listMaterialRequirements(batchId) {
  const schema = await getBatchSchema(batchId);
  return (schema.materials || []).map(r => ({ ...r, code: r.requirement_code || r.code || r.key }));
}

export async function requirementByCode(batchId, code) {
  const list = await listMaterialRequirements(batchId);
  return list.find(x => x.code === code) || null;
}

export async function assertMaterialRequirement(batchId, code, ext = '') {
  const req = await requirementByCode(batchId, code);
  if (!req) throw badRequest(`未知材料类型：${code || '空'}，请按本届次配置选择`);
  const exts = Array.isArray(req.extensions) ? req.extensions.map(x => String(x).toLowerCase().replace(/^\./, '')) : [];
  const extName = String(ext || '').toLowerCase().replace(/^\./, '');
  if (exts.length && !extName) throw badRequest(`材料「${req.name}」缺少文件扩展名，允许 ${exts.join('/')}`);
  if (exts.length && !exts.includes(extName)) {
    throw badRequest(`材料「${req.name}」不支持 .${extName}，允许 ${exts.join('/')}`);
  }
  const maxBytes = Number(req.max_bytes) > 0 ? Number(req.max_bytes) : null;
  return { requirement: req, maxBytes };
}

/** 某项评审对象的材料齐备情况；旧数据没有 requirement_code 时按 kind 兼容。 */
export async function materialStatusForProject(batchId, projectId, stageKey = null) {
  return (await materialStatusForProjects(batchId, [projectId], stageKey)).get(projectId);
}

/** 批量读取材料要求与当前版本：N 个对象固定 2 次 SQL，不再逐对象重复加载 schema。 */
export async function materialStatusForProjects(batchId, projectIds = [], stageKey = null) {
  const out = new Map();
  const ids = [...new Set(projectIds.filter(Boolean))];
  if (!ids.length) return out;
  const requirements = await listMaterialRequirements(batchId);
  const rows = await db.all(
    `SELECT m.id, m.project_id, m.name, m.kind, m.requirement_code, v.id AS version_id, v.ver_no, v.ext, v.size_bytes
       FROM material m LEFT JOIN material_version v ON v.material_id = m.id AND v.is_current = 1
      WHERE m.project_id IN (${ids.map(() => '?').join(',')}) AND m.status = 'active' ORDER BY m.project_id, m.sort, m.name`, ids);
  const byProject = new Map(ids.map(id => [id, []]));
  for (const row of rows) if (byProject.has(row.project_id)) byProject.get(row.project_id).push(row);
  const active = requirements.filter(r => !stageKey || !Array.isArray(r.stage_keys) || !r.stage_keys.length || r.stage_keys.includes(stageKey));
  for (const id of ids) {
    const own = byProject.get(id) || [];
    const items = active.map(req => {
      const matched = own.filter(r => (r.requirement_code && r.requirement_code === req.code) || (!r.requirement_code && r.kind === req.code));
      const count = matched.filter(r => r.version_id).length;
      const min = Number(req.min ?? (req.required ? 1 : 0));
      const max = req.max === null || req.max === undefined ? null : Number(req.max);
      return {
        code: req.code, name: req.name, required: !!req.required, min, max, count,
        ok: count >= min && (max === null || count <= max),
        files: matched.filter(r => r.version_id),
      };
    });
    out.set(id, { ok: items.every(x => x.ok), items, missing: items.filter(x => !x.ok) });
  }
  return out;
}

/** 该材料要求还剩配额吗（true = 还能挂一份占位条目）。单独成函数是为了让调用方能"改走额外材料"而不是被拒。 */
export async function materialSlotAvailable(batchId, projectId, requirementCode, excludeMaterialId = null, runner = db) {
  const req = await requirementByCode(batchId, requirementCode);
  if (!req) throw badRequest(`未知材料类型：${requirementCode || '空'}`);
  const max = req.max === null || req.max === undefined ? null : Number(req.max);
  if (max === null || max <= 0) return true;
  const args = [projectId, requirementCode, requirementCode];
  let exclude = '';
  if (excludeMaterialId) { exclude = ' AND m.id <> ?'; args.push(excludeMaterialId); }
  /* 配额按“在用材料条目”计算，空槽位同样占一份；不能等上传后才让上限失效。
     历史数据没有 requirement_code 时按 kind 兼容（与列表/齐备度判定同一口径），否则旧材料不计入上限。 */
  const row = await runner.get(
    `SELECT COUNT(*) AS c FROM material m
      WHERE m.project_id = ? AND (m.requirement_code = ? OR (m.requirement_code IS NULL AND m.kind = ?))
        AND m.status = 'active'${exclude}`, args);
  return Number(row?.c || 0) < max;
}

export async function assertMaterialSlotAvailable(batchId, projectId, requirementCode, excludeMaterialId = null, runner = db) {
  if (await materialSlotAvailable(batchId, projectId, requirementCode, excludeMaterialId, runner)) return true;
  const req = await requirementByCode(batchId, requirementCode);
  throw badRequest(`材料「${req?.name || requirementCode}」最多允许 ${req?.max} 份（含待上传条目）`);
}

export async function materialRequirementsForStage(batchId, stageKey) {
  return (await listMaterialRequirements(batchId)).filter(r => !stageKey || !Array.isArray(r.stage_keys) || !r.stage_keys.length || r.stage_keys.includes(stageKey));
}
