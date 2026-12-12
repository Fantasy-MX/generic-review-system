import { db } from '../db/index.mjs';
import { newId, nowStr, clean, j } from '../lib/util.mjs';
import { badRequest, notFound, conflict } from '../lib/errors.mjs';

const OUTCOMES = {
  qualification: new Set(['pass', 'reject', 'pending']),
  vote: new Set(['passed', 'rejected', 'discussion', 'abstained']),
  confirmation: new Set(['confirmed', 'returned']),
  review: new Set(['confirmed', 'returned']),
};
const normalize = value => clean(value, 40).toLowerCase();
const decisionValue = s => normalize(s.overall_grade || j(s.result_json, {})?.recommendation || s.result_json?.recommendation || '');
const REJECT = new Set(['reject', 'rejected', 'not_recommend', 'not-recommend', 'no', 'false', '不通过', '否决', '退回']);
const PASS = new Set(['pass', 'passed', 'recommend', 'recommended', 'yes', 'true', 'confirm', 'confirmed', 'approve', 'approved', '通过', '推荐', '确认', '赞成']);

export async function listStageDecisions({ batchId, stageId = null, projectId = null }, runner = db) {
  const where = ['batch_id = ?'], args = [batchId];
  if (stageId) { where.push('stage_id = ?'); args.push(stageId); }
  if (projectId) { where.push('project_id = ?'); args.push(projectId); }
  return runner.all(`SELECT * FROM stage_decision WHERE ${where.join(' AND ')} ORDER BY created_at, id`, args);
}

export async function setStageDecision({ batchId, stageId, projectId, outcome, reason = '', actorId = null, snapshotId = null, source = 'manual' }, runner = db) {
  const stage = await runner.get('SELECT * FROM batch_stage WHERE id=? AND batch_id=?', [stageId, batchId]);
  if (!stage) throw notFound('阶段不存在或不属于该届次');
  const batch = await runner.get('SELECT status FROM batch WHERE id=?', [batchId]);
  if (batch?.status === 'archived') throw conflict('届次已归档，不能覆盖阶段决策');
  const project = await runner.get('SELECT id FROM project WHERE id=? AND batch_id=?', [projectId, batchId]);
  if (!project) throw notFound('评审对象不存在或不属于该届次');
  const value = normalize(outcome);
  if (!OUTCOMES[stage.kind]?.has(value)) throw badRequest(`阶段「${stage.name}」不支持决策结果「${outcome}」`);
  if (source === 'manual' && !clean(reason, 1000)) throw badRequest('阶段决策必须填写理由，便于追溯与复核');
  const old = await runner.get('SELECT * FROM stage_decision WHERE stage_id=? AND project_id=?', [stageId, projectId]);
  const at = nowStr();
  if (old) {
    await runner.run('UPDATE stage_decision SET outcome=?, reason=?, actor_id=?, source=?, snapshot_id=?, updated_at=? WHERE id=?',
      [value, clean(reason, 1000), actorId, clean(source, 32), snapshotId || null, at, old.id]);
    return { ...old, outcome: value, reason: clean(reason, 1000), actor_id: actorId, source: clean(source, 32), snapshot_id: snapshotId || null, updated_at: at };
  }
  const id = newId();
  await runner.run(`INSERT INTO stage_decision (id,batch_id,stage_id,project_id,outcome,reason,actor_id,source,snapshot_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [id, batchId, stageId, projectId, value, clean(reason, 1000), actorId, clean(source, 32), snapshotId || null, at, at]);
  return { id, batch_id: batchId, stage_id: stageId, project_id: projectId, outcome: value, reason: clean(reason, 1000), actor_id: actorId, source: clean(source, 32), snapshot_id: snapshotId || null, created_at: at, updated_at: at };
}

/** 阶段完成时从专家提交产生资格/确认决策；投票仍由汇总规则判断，不伪造人工确认。 */
export async function deriveStageDecisions(tx, { batchId, stage, actorId = null }) {
  if (!['qualification', 'confirmation'].includes(stage.kind)) return [];
  const tasks = await tx.all(`SELECT t.id, t.project_id, t.status FROM assign_task t
    JOIN group_expert ge ON ge.group_id=t.group_id AND ge.expert_id=t.expert_id
    JOIN account a ON a.id=t.expert_id AND a.status='active'
    WHERE t.batch_id=? AND t.stage_id=? AND t.status <> 'replaced' AND t.active_key IS NOT NULL
    ORDER BY t.project_id, t.id`, [batchId, stage.id]);
  const byProject = new Map();
  for (const t of tasks) {
    if (!byProject.has(t.project_id)) byProject.set(t.project_id, []);
    byProject.get(t.project_id).push(t);
  }
  if (!byProject.size) throw conflict(`阶段「${stage.name}」尚无评审任务或决策记录，不能完成`);
  const decisions = [];
  for (const [projectId, list] of byProject) {
    if (list.some(t => !['submitted', 'resubmitted'].includes(t.status))) throw conflict(`阶段「${stage.name}」还有未提交任务，全部提交后才能形成决策`);
    const subs = await tx.all(`SELECT overall_grade, result_json FROM review_submission
      WHERE task_id IN (${list.map(() => '?').join(',')}) AND status='current'`, list.map(t => t.id));
    const values = subs.map(decisionValue);
    let outcome;
    if (stage.kind === 'qualification') {
      if (values.some(v => REJECT.has(v))) outcome = 'reject';
      else if (values.some(v => PASS.has(v))) outcome = 'pass';
      else outcome = 'pending';
    } else outcome = values.some(v => REJECT.has(v)) ? 'returned' : (values.some(v => PASS.has(v)) ? 'confirmed' : 'returned');
    if (outcome === 'pending') throw conflict(`阶段「${stage.name}」存在未形成明确资格结论的评审对象，请补齐“通过/不通过”意见`);
    decisions.push(await setStageDecision({ batchId, stageId: stage.id, projectId, outcome,
      reason: stage.kind === 'qualification' ? '按本阶段专家资格意见自动形成' : '按本阶段确认意见自动形成',
      actorId, source: 'workflow' }, tx));
  }
  return decisions;
}

export async function projectQualificationRejected(projectId, runner = db) {
  const row = await runner.get(`SELECT d.outcome FROM stage_decision d JOIN batch_stage s ON s.id=d.stage_id
    WHERE d.project_id=? AND s.kind='qualification' AND d.outcome='reject' ORDER BY d.updated_at DESC LIMIT 1`, [projectId]);
  return !!row;
}
