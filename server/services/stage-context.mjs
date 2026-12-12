/** 阶段上下文：只依赖 DB 与基础工具，供汇总、材料冻结、分配等共享，避免 workflow 反向耦合汇总实现。 */
import { db } from '../db/index.mjs';
import { j } from '../lib/util.mjs';
import { notFound } from '../lib/errors.mjs';

export function activeLinkCondition(projectAlias = 'p', linkAlias = 'l') {
  const stage = `(SELECT s.id FROM batch_stage s WHERE s.batch_id = ${projectAlias}.batch_id
    ORDER BY CASE WHEN s.status = 'active' THEN 0 ELSE 1 END, s.ordinal DESC, s.round_no DESC, s.created_at DESC LIMIT 1)`;
  return `(${linkAlias}.stage_id = ${stage}
    OR (${linkAlias}.stage_id IS NULL AND NOT EXISTS (SELECT 1 FROM batch_stage s WHERE s.batch_id = ${projectAlias}.batch_id)))`;
}

export function activeStageTaskCondition(taskAlias = 't') {
  return `COALESCE(${taskAlias}.stage_id,'') = COALESCE((SELECT s.id FROM batch_stage s WHERE s.batch_id = ${taskAlias}.batch_id AND s.status = 'active'),'')`;
}

/**
 * 「这一阶段的生效任务」判据（汇总侧唯一出处）。
 *
 * 阶段完成时 workflow 会把该阶段任务的 active_key 清空（它们不再占"当前生效名额"），
 * 但历史快照要重算时仍然要知道当时派给了谁：只写 `active_key IS NOT NULL` 的查询
 * 对已完成阶段会读到 0 条任务，于是 assigned=0、评委数不足判定恒假、
 * "1 个分决定均分"这类阻断闸静默放行。
 * 判据：任务仍生效（active_key 非空），或它所属的那个阶段已经不再活动。
 * 被收回的任务不在此列——收回会同时把状态写成 replaced，由各查询的 `status <> 'replaced'` 挡掉。
 */
export function effectiveStageTaskCondition(taskAlias = 't') {
  return `(${taskAlias}.active_key IS NOT NULL OR (${taskAlias}.stage_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM batch_stage s WHERE s.id = ${taskAlias}.stage_id AND s.status = 'active'))) `;
}

export async function requireBatch(batchId, dbo = db) {
  const batch = await dbo.get('SELECT id, code FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');
  return batch;
}

export async function listStages(batchId, dbo = db) {
  await requireBatch(batchId, dbo);
  const rows = await dbo.all(`SELECT s.*,
      (SELECT COUNT(*) FROM assign_task t WHERE t.batch_id=s.batch_id AND t.stage_id=s.id AND t.status <> 'replaced') AS task_total,
      (SELECT COUNT(*) FROM assign_task t WHERE t.batch_id=s.batch_id AND t.stage_id=s.id AND t.status IN ('submitted','resubmitted')) AS task_submitted,
      (SELECT COUNT(*) FROM stage_decision d WHERE d.batch_id=s.batch_id AND d.stage_id=s.id) AS decision_count
    FROM batch_stage s WHERE s.batch_id = ? ORDER BY s.ordinal, s.round_no, s.created_at`, [batchId]);
  return rows.map(row => ({ ...row, config: j(row.config_json, {}) }));
}

export async function getCurrentStage(batchId, dbo = db) {
  await requireBatch(batchId, dbo);
  const row = await dbo.get("SELECT * FROM batch_stage WHERE batch_id = ? AND status = 'active' ORDER BY ordinal LIMIT 1", [batchId]);
  return row ? { ...row, config: j(row.config_json, {}) } : null;
}
