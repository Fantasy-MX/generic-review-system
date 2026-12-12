/** 汇总锁定后的材料/导入冻结策略；与具体汇总计算解耦，避免 material → summary 反向依赖。 */
import { db } from '../db/index.mjs';
import { activeLinkCondition } from './stage-context.mjs';

/** 带 projectId 时只冻结该对象所属组或整届快照；不带 projectId 时冻结整届任一锁定快照。 */
export const isBatchFrozen = async (batchId, { projectId = null, runner = db } = {}) => {
  if (projectId) {
    const active = await runner.get("SELECT id FROM batch_stage WHERE status='active' AND batch_id=(SELECT batch_id FROM project WHERE id=?)", [projectId]);
    const g = active
      ? await runner.get(`SELECT l.group_id FROM project_group_link l JOIN project p ON p.id = l.project_id
        WHERE l.project_id = ? AND ${activeLinkCondition('p', 'l')}`, [projectId])
      : await runner.get(`SELECT l.group_id FROM project_group_link l JOIN batch_stage s ON s.id=l.stage_id
        WHERE l.project_id=? ORDER BY s.ordinal DESC, s.round_no DESC LIMIT 1`, [projectId]);
    const n = await runner.get(
      'SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id = ? AND locked = 1 AND (group_id IS NULL OR group_id = ?)',
      [batchId, g?.group_id ?? null]);
    return (n?.c || 0) > 0;
  }
  const n = await runner.get('SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id = ? AND locked = 1', [batchId]);
  return (n?.c || 0) > 0;
};
