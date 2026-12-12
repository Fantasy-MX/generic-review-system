import { db } from '../db/index.mjs';
import config from '../config.mjs';
import { newId, nowStr, clean } from '../lib/util.mjs';
import { badRequest, isUniqueClash } from '../lib/errors.mjs';
import { getParams } from '../lib/params.mjs';
import { titleKey } from './import-contract.mjs';
import { splitProjectPayload, saveProjectFields } from './project-schema.mjs';
import { listMaterialRequirements } from './material-requirement.mjs';
import { ensureMaterial } from './material.mjs';
import { getCurrentStage } from './workflow.mjs';
import { isBatchFrozen } from './freeze-policy.mjs';
import { moveProject } from './states.mjs';

function projectValues(core, dynamic, fields) {
  const out = { ...core };
  for (const f of fields) if (Object.prototype.hasOwnProperty.call(dynamic, f.key)) out[f.key] = dynamic[f.key];
  return out;
}

async function ensureGroup(tx, batchId, name, actorId, stageId = null) {
  const cleanName = clean(name, 100);
  if (!cleanName) return null;
  const old = await tx.get('SELECT id FROM review_group WHERE batch_id = ? AND COALESCE(stage_id,?) = ? AND name = ?', [batchId, '', stageId || '', cleanName]);
  if (old) return old.id;
  const params = await getParams(batchId, tx);
  const id = newId();
  const maxOrdinal = Number((await tx.get('SELECT COALESCE(MAX(ordinal),0) AS m FROM review_group WHERE batch_id = ?', [batchId]))?.m || 0);
  await tx.run(`INSERT INTO review_group (id, batch_id, name, discipline, category_codes, min_projects, max_projects, min_experts, max_experts, status, ordinal, created_at, stage_id, scope_key)
    VALUES (?,?,?,?,?,?,?,?,?, 'open', ?, ?,?,?)`, [id, batchId, cleanName, '', '[]', params.group_min_projects ?? 1, params.group_max_projects ?? 50, 1, 15, maxOrdinal + 1, nowStr(),
      stageId, `${batchId}:${stageId || 'legacy'}:${cleanName}`]);
  return id;
}

/**
 * 配置驱动单表导入。rows 必须来自 parseConfiguredWorkbook 的标准化中间模型。
 * 本服务层不写审计：正式导入（含部分成功）由调用路由记录结果与逐行原因；
 * dryRun 只做预演，不落库、不记业务成功审计。
 */
export async function importConfiguredRows(batchId, rows = [], { actorId = null, dryRun = false, filename = '' } = {}) {
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw badRequest('届次不存在');
  if (await isBatchFrozen(batchId)) throw badRequest('本届次评审汇总已锁定，停止导入；确需更新请先在汇总页解锁');
  if (!Array.isArray(rows) || !rows.length) throw badRequest('没有可导入的数据行');
  if (rows.length > config.upload.configuredImportMaxRows) throw badRequest(`单次配置导入最多 ${config.upload.configuredImportMaxRows} 行，请拆分后分批导入，避免长时间阻塞数据库`);
  const schema = await import('./review-type.mjs').then(m => m.getBatchSchema(batchId));
  const requirements = await listMaterialRequirements(batchId);
  let stage = null;
  let byTitle = new Map();
  const result = [];
  const runRows = async tx => {
  for (const row of rows) {
    const issues = [...(row.issues || [])];
    /* 每行一个存档点：SQLite 里一条语句失败不会撤销本行此前已写入的行，
       若不回滚到行首，"ensureGroup 撞组名唯一键"这类失败会把半成品（project +
       动态字段 + 材料占位）留在库里随大事务提交，之后同名行永远判重跳过（交叉复核 P1）。 */
    if (tx) await tx.exec('SAVEPOINT row_import');
    try {
      const { core, dynamic, fields } = await splitProjectPayload(batchId, row.values || {}, { partial: false });
      if (!clean(core.title)) issues.push({ code: 'TITLE_REQUIRED', reason: '评审对象名称不能为空' });
      /* 表 CHECK 限 120 字：超长必须在这一行判掉，否则 INSERT 直接撞约束，整单导入报错。 */
      else if (String(core.title).trim().length > 120) issues.push({ code: 'TITLE_TOO_LONG', reason: `评审对象名称超过 120 字（当前 ${String(core.title).trim().length} 字），请在表格里精简` });
      const key = titleKey(core.title || '');
      if (key && byTitle.has(key)) issues.push({ code: 'DUPLICATE_PROJECT', reason: `同名评审对象已存在：${byTitle.get(key).title}` });
      if (issues.length) {
        result.push({ row_no: row.row_no, status: 'skipped', issues, values: row.values });
        continue;
      }
      if (dryRun) {
        /* 预演也占用标题：同一文件后续重复行必须当场标重复，不能等正式导入才暴露。 */
        byTitle.set(key, { id: null, title: core.title });
        result.push({ row_no: row.row_no, status: 'planned', issues: [], values: projectValues(core, dynamic, fields) });
        continue;
      }
      const id = newId();
      const groupName = dynamic.group_name ?? core.group_name ?? row.values?.group_name ?? null;
      await tx.run(`INSERT INTO project (id, batch_id, recommend_seq, title, category_code, members_text, first_member_name,
          recommend_unit, member_units, practice_years, is_reform_outcome, status, source, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?, 'imported', 'import', ?, ?)`, [
        id, batchId, core.recommend_seq ?? null, clean(core.title, 120), core.category_code ?? null, core.members_text ?? '',
        core.first_member_name ?? null, core.recommend_unit ?? null, core.member_units ?? null, core.practice_years ?? null,
        core.is_reform_outcome ? 1 : 0, nowStr(), nowStr(),
      ]);
      await saveProjectFields(id, dynamic, { dbo: tx, validate: false });
      for (const [sort, req] of requirements.entries()) {
        if (Number(req.min ?? (req.required ? 1 : 0)) <= 0 && !req.create_placeholder) continue;
        /* ensureMaterial 已返回带 id 的行（含“已存在/恢复”分支）；再按名称回查一次是每行每材料的重复查询 */
        const mat = await ensureMaterial({ projectId: id, batchId, kind: ['application', 'annex'].includes(req.code) ? req.code : 'other',
          name: req.name, sort, dbo: tx });
        if (mat?.id) await tx.run('UPDATE material SET requirement_code = ? WHERE id = ?', [req.code, mat.id]);
      }
      if (groupName) {
        const groupId = await ensureGroup(tx, batchId, groupName, actorId, stage?.id || null);
        const maxOrdinal = Number((await tx.get('SELECT COALESCE(MAX(ordinal),0) AS m FROM project_group_link WHERE group_id = ?', [groupId]))?.m || 0);
        const linkId = newId();
        await tx.run(`INSERT INTO project_group_link (id, project_id, group_id, ordinal, created_at, stage_id, scope_key)
          VALUES (?,?,?,?,?,?,?)`, [linkId, id, groupId, maxOrdinal + 1, nowStr(), stage?.id || null, `${id}:${stage?.id || 'legacy'}`]);
        await moveProject(tx, { id, status: 'imported' }, 'grouped');
      }
      byTitle.set(key, { id, title: core.title });
      result.push({ row_no: row.row_no, status: 'imported', project_id: id, issues: [], values: projectValues(core, dynamic, fields) });
    } catch (e) {
      /* 回滚到行首：本行已经落库的半成品必须整体作废，否则它既不会被记为 imported，
         又会在下一轮导入里以"同名评审对象已存在"永久挡掉真正的修复。 */
      if (tx) { try { await tx.exec('ROLLBACK TO row_import'); } catch { /* 存档点已丢则随大事务报错处理 */ } }
      if (isUniqueClash(e)) {
        const reason = isUniqueClash(e, 'review_group') ? '评审组名称与同阶段已有组冲突'
          : isUniqueClash(e, 'recommend_seq') ? '推荐序号已被占用'
            : '同名评审对象已存在';
        result.push({ row_no: row.row_no, status: 'skipped', issues: [{ code: reason === '同名评审对象已存在' ? 'DUPLICATE_PROJECT' : 'ROW_UNIQUE_CLASH', reason }] });
      } else throw e;
    } finally {
      if (tx) { try { await tx.exec('RELEASE row_import'); } catch { /* 上面已回滚到行首，释放失败不影响本行判定 */ } }
    }
  }
  };
  if (dryRun) {
    /* 预演也要解析当前阶段：组名判重、建组归属都要按阶段口径算。
       原先 dryRun 全程 stage=null，试运行给出的"不会新建组/不会撞组名"与提交时的结论可能相反。 */
    stage = await getCurrentStage(batchId);
    const existing = await db.all('SELECT id, title, recommend_seq FROM project WHERE batch_id = ?', [batchId]);
    byTitle = new Map(existing.map(p => [titleKey(p.title), p]));
    await runRows(null);
  } else {
    /* 正式导入在写事务内重读标题；SQLite 的 BEGIN IMMEDIATE 已把同一届次的并发写入串行化。 */
    await db.tx(async tx => {
      if (await isBatchFrozen(batchId, { runner: tx })) throw badRequest('本届次评审汇总已锁定，停止导入；确需更新请先在汇总页解锁');
      stage = await getCurrentStage(batchId, tx);
      const existing = await tx.all('SELECT id, title, recommend_seq FROM project WHERE batch_id = ?', [batchId]);
      byTitle = new Map(existing.map(p => [titleKey(p.title), p]));
      await runRows(tx);
    });
  }
  return {
    batch_id: batchId, type_code: batch.review_type_code || schema.meta?.code, config_hash: schema.config_hash,
    filename, total: result.length, imported: result.filter(x => x.status === 'imported').length,
    planned: result.filter(x => x.status === 'planned').length, skipped: result.filter(x => x.status === 'skipped').length,
    rows: result,
  };
}
