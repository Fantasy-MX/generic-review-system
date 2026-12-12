import { db } from '../db/index.mjs';
import { newId, nowStr } from '../lib/util.mjs';
import { badRequest, notFound, conflict } from '../lib/errors.mjs';
import { getBatchSchema } from './review-type.mjs';
import { getParams } from '../lib/params.mjs';
import { deriveStageDecisions, projectQualificationRejected } from './stage-decision.mjs';
import { activeLinkCondition, activeStageTaskCondition, listStages, getCurrentStage, requireBatch } from './stage-context.mjs';
import { invalidate as invalidateAuthz } from '../lib/authz-cache.mjs';
export { activeLinkCondition, activeStageTaskCondition, listStages, getCurrentStage } from './stage-context.mjs';

const TERMINAL = new Set(['completed', 'skipped']);

/** 下一阶段复制当前阶段的分组、评委与通过资格的项目链接，旧阶段记录原样保留。 */
async function cloneStageGroups(tx, { batchId, fromStage, toStage }) {
  const groups = await tx.all('SELECT * FROM review_group WHERE batch_id=? AND stage_id=? ORDER BY ordinal, created_at', [batchId, fromStage.id]);
  const links = await tx.all(`SELECT l.* FROM project_group_link l JOIN review_group g ON g.id=l.group_id
    WHERE g.batch_id=? AND g.stage_id=? ORDER BY l.ordinal, l.id`, [batchId, fromStage.id]);
  const cloned = new Map();
  for (const g of groups) {
    const id = newId();
    await tx.run(`INSERT INTO review_group (id,batch_id,name,discipline,category_codes,min_projects,max_projects,min_experts,max_experts,
      review_start,review_end,status,ordinal,stage_id,scope_key,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
      id, batchId, `${g.name}·${toStage.name}`, g.discipline, g.category_codes, g.min_projects, g.max_projects,
      g.min_experts, g.max_experts, toStage.review_start || g.review_start, toStage.review_end || g.review_end,
      'open', g.ordinal, toStage.id, `${batchId}:${toStage.id}:${g.id}`, nowStr(),
    ]);
    const panel = await tx.all('SELECT expert_id, ordinal, added_by, added_at FROM group_expert WHERE group_id=? ORDER BY ordinal', [g.id]);
    for (const e of panel) await tx.run('INSERT INTO group_expert (id,group_id,expert_id,ordinal,added_by,added_at) VALUES (?,?,?,?,?,?)',
      [newId(), id, e.expert_id, e.ordinal, e.added_by, e.added_at]);
    cloned.set(g.id, id);
  }
  let copied = 0;
  for (const l of links) {
    if (await projectQualificationRejected(l.project_id, tx)) continue;
    await tx.run(`INSERT INTO project_group_link (id,project_id,group_id,ordinal,moved_from,moved_at,stage_id,scope_key,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, [newId(), l.project_id, cloned.get(l.group_id), l.ordinal, l.group_id, nowStr(), toStage.id,
      `${l.project_id}:${toStage.id}`, nowStr()]);
    copied++;
  }
  return { groups: cloned.size, projects: copied };
}

async function assertVoteStage(tx, { batchId, stage, schema, overduePolicy = 'exclude' }) {
  if (stage.kind !== 'vote') return;
  const { calculateGenericSummary } = await import('./generic-summary.mjs');
  const calc = await calculateGenericSummary({ batchId, stageId: stage.id, cfg: { strategy: 'vote', overdue_policy: overduePolicy }, runner: tx, schema });
  const blocked = calc.rows.filter(r => r.result?.needs_discussion);
  if (blocked.length) throw conflict(`投票阶段仍有 ${blocked.length} 项未达到法定人数、阈值或最高票并列，请处理后再完成`);
}

/**
 * 顺序阶段迁移。start 激活 pending；complete/skip 关闭 active 并激活紧邻的下一阶段。
 * 所有状态更新都带原状态 CAS；任何一步失败整笔回滚，history 与阶段状态同事务落库。
 * batch.status 是上层业务流程的投影，本服务不修改它。
 */
export async function transitionStage(input, stageId, action, options = {}) {
  const args = typeof input === 'string'
    ? { batchId: input, stageId, action, ...options }
    : input;
  const {
    batchId, stageId: targetStageId = stageId, action: requestedAction = action || 'advance',
    actorId = null, reason = '', requestId = null, expectedStatus = null,
  } = args;
  if (!['start', 'complete', 'skip', 'advance'].includes(requestedAction)) throw badRequest(`不支持的阶段动作：${requestedAction}`);
  const schema = await getBatchSchema(batchId).catch(() => null);
  const params = await getParams(batchId);
  const out = await db.tx(async tx => {
    await requireBatch(batchId, tx);
    if (requestId) {
      const prior = await tx.get('SELECT * FROM batch_stage_history WHERE batch_id = ? AND request_id = ? ORDER BY created_at DESC LIMIT 1',
        [batchId, requestId]);
      if (prior) return { changed: false, idempotent: true, history: prior, from_stage: null, to_stage: null };
    }
    const stage = await tx.get('SELECT * FROM batch_stage WHERE id = ? AND batch_id = ?', [targetStageId, batchId]);
    if (!stage) throw notFound('阶段不存在或不属于该届次');
    const stages = await tx.all('SELECT * FROM batch_stage WHERE batch_id = ? ORDER BY ordinal, round_no, created_at', [batchId]);
    const index = stages.findIndex(s => s.id === stage.id);
    const fromStatus = expectedStatus || stage.status;
    const at = nowStr();
    let next = null, decisions = [], cloned = null;

    if (requestedAction === 'start') {
      if (stage.status !== 'pending') throw conflict(`阶段「${stage.name}」当前为 ${stage.status}，不能启动`);
      if (stages.some(s => s.status === 'active')) throw conflict('当前已有活动阶段，不能同时启动另一个阶段');
      if (index > 0 && !stages.slice(0, index).every(s => TERMINAL.has(s.status))) {
        throw conflict('只能按顺序启动阶段：之前的阶段尚未完成或跳过');
      }
      const changed = await tx.run(`UPDATE batch_stage SET status = 'active', started_at = ?
        WHERE id = ? AND batch_id = ? AND status = ?`, [at, stage.id, batchId, fromStatus]);
      if (!Number(changed?.changes || 0)) throw conflict('阶段状态已变化，请刷新后重试');
    } else {
      if (stage.status !== 'active') throw conflict(`阶段「${stage.name}」当前为 ${stage.status}，不能完成或跳过`);
      const skip = requestedAction === 'skip';
      if (skip && !String(reason || '').trim()) throw badRequest('跳过阶段必须填写原因');
      if (!skip) {
        const taskStats = await tx.get(`SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN status NOT IN ('submitted','resubmitted','replaced') THEN 1 ELSE 0 END),0) AS open
          FROM assign_task WHERE batch_id = ? AND stage_id = ? AND active_key IS NOT NULL`, [batchId, stage.id]);
        if (!Number(taskStats?.total || 0)) throw conflict(`阶段「${stage.name}」尚无评审任务，不能完成；如无需评审请填写原因跳过`);
        if (Number(taskStats?.open || 0) > 0) throw conflict(`阶段「${stage.name}」还有 ${taskStats.open} 条未提交任务，全部提交后才能完成`);
        decisions = await deriveStageDecisions(tx, { batchId, stage, actorId });
        await assertVoteStage(tx, { batchId, stage, schema, overduePolicy: params.summary_overdue_policy || 'exclude' });
      }
      next = stages[index + 1] || null;
      if (next && next.status !== 'pending') throw conflict(`下一阶段「${next.name}」不是 pending，不能推进`);
      const changed = await tx.run(`UPDATE batch_stage SET status = ?, completed_at = ?
        WHERE id = ? AND batch_id = ? AND status = ?`, [skip ? 'skipped' : 'completed', at, stage.id, batchId, fromStatus]);
      if (!Number(changed?.changes || 0)) throw conflict('阶段状态已变化，请刷新后重试');
      /* 旧阶段只保留历史提交与任务行，不再占“生效任务”名额；写入口也会复核当前阶段。 */
      await tx.run('UPDATE assign_task SET active_key = NULL WHERE batch_id = ? AND stage_id = ? AND active_key IS NOT NULL', [batchId, stage.id]);
      if (next) {
        const activated = await tx.run(`UPDATE batch_stage SET status = 'active', started_at = ?
          WHERE id = ? AND batch_id = ? AND status = 'pending'
            AND NOT EXISTS (SELECT 1 FROM batch_stage WHERE batch_id = ? AND status = 'active')`,
        [at, next.id, batchId, batchId]);
        if (!Number(activated?.changes || 0)) throw conflict('下一阶段激活失败，请刷新后重试');
        cloned = await cloneStageGroups(tx, { batchId, fromStage: stage, toStage: next });
      }
    }

    const historyId = newId();
    await tx.run(`INSERT INTO batch_stage_history
      (id, batch_id, from_stage_id, to_stage_id, action, reason, actor_id, request_id, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`,
    [historyId, batchId, stage.id, next?.id || null, requestedAction === 'advance' ? 'complete' : requestedAction,
      String(reason || ''), actorId, requestId, at]);
    const history = await tx.get('SELECT * FROM batch_stage_history WHERE id = ?', [historyId]);
    return {
      changed: true,
      idempotent: false,
      history,
      from_stage: await tx.get('SELECT * FROM batch_stage WHERE id = ?', [stage.id]),
      to_stage: next ? await tx.get('SELECT * FROM batch_stage WHERE id = ?', [next.id]) : null,
      decisions, cloned,
    };
  });
  /* 阶段完成/跳过会把本阶段任务移出"生效集"（active_key 置空），而专家看材料的授权缓存
     正是按生效任务判的（material.routes 的 canView）。不失效就等于给上一阶段的评委
     留下一个 TTL 长的取流窗口，与 assign.mjs「权限收紧不允许有时间窗口」的口径相违。 */
  if (out?.changed) invalidateAuthz('view:');
  return out;
}
