import { Router } from 'express';
import { db } from '../db/index.mjs';
import { h, ok, idempotent } from '../lib/http.mjs';
import { requireManagement } from '../lib/auth.mjs';
import { requireBatchField, requireResourceField, assertResourceAccess, requestAdminScope, isSuperAdmin } from '../lib/access.mjs';
import { clean } from '../lib/util.mjs';
import { assert, badRequest, notFound, forbidden } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { assignOne, assignMany, replaceTask, getGroupPanel, setGroupPanel, syncGroupTasks, syncAllGroups, groupOverview, listGaps, acceptGap, listCandidateExperts } from '../services/assign.mjs';
import { recallTasks, offPanelTasks, RECALLABLE_STATES } from '../services/grouping.mjs';
import { filterCandidates } from '../services/avoidance.mjs';
import { getParams } from '../lib/params.mjs';
import { TASK_STATUS, ASSIGN_METHOD } from '../services/states.mjs';
import { activeLinkCondition } from '../services/workflow.mjs';

const r = Router();
const admin = requireManagement();
const batchQueryAccess = requireBatchField('query');
const batchBodyAccess = requireBatchField('body');
const groupAccess = requireResourceField('review_group', 'groupId');
const gapAccess = requireResourceField('assign_gap');

/** 请求体里的 project_id 也走真实父链，不能仅相信自报的 batch_id。 */
async function assertProjectBatch(req, projectId, batchId = null) {
  const actual = await assertResourceAccess(req.account, 'project', projectId);
  if (batchId && actual !== batchId) throw badRequest('评审对象与届次不匹配');
  return actual;
}

/** 部门管理员的候选范围＝其管辖届次已关联的启用专家；超级管理员不设此限制。 */
async function assertCandidateExperts(req, batchId, expertIds, retainedIds = []) {
  if (isSuperAdmin(req.account)) return;
  const scope = await requestAdminScope(req);
  const allowed = new Set([...(await listCandidateExperts(batchId, scope)).map(x => x.id), ...retainedIds]);
  const outside = expertIds.filter(id => !allowed.has(id));
  if (outside.length) throw forbidden('只能选择管辖届次已关联的启用专家');
}

/** 本届次候选专家；矩阵与新增接口共用同一查询口径。 */
r.get('/experts', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  ok(res, { experts: await listCandidateExperts(batchId, await requestAdminScope(req)) });
}));

/** 任务列表（管理员按管辖届次查询） */
r.get('/tasks', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const where = ['t.batch_id = ?', 't.active_key IS NOT NULL'];
  const args = [batchId];
  if (req.query.group_id) { where.push('t.group_id = ?'); args.push(clean(req.query.group_id, 32)); }
  if (req.query.status) { where.push('t.status = ?'); args.push(String(req.query.status)); }
  if (req.query.expert_id) { where.push('t.expert_id = ?'); args.push(clean(req.query.expert_id, 32)); }
  if (req.query.project_id) { where.push('t.project_id = ?'); args.push(clean(req.query.project_id, 32)); }
  const rows = await db.all(
    `SELECT t.*, a.name AS expert_name, a.login_name, ep.org_name, ep.discipline,
            p.title, p.recommend_seq, g.name AS group_name,
            s.cur_sub_id, cs.total_score, cs.ver_no, cs.submitted_at
     FROM assign_task t
     JOIN account a ON a.id = t.expert_id
     JOIN project p ON p.id = t.project_id
     LEFT JOIN expert_profile ep ON ep.account_id = t.expert_id
     LEFT JOIN review_group g ON g.id = t.group_id
     LEFT JOIN review_sheet s ON s.task_id = t.id
     LEFT JOIN review_submission cs ON cs.id = s.cur_sub_id
     WHERE ${where.join(' AND ')} ORDER BY p.recommend_seq, a.name, p.id`, args);
  ok(res, { tasks: rows, statuses: TASK_STATUS, methods: ASSIGN_METHOD });
}));

/** 历史任务（含被替换的原任务，需求：支持中途替换并保留原任务记录） */
r.get('/tasks/history', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  ok(res, { tasks: await db.all(
    `SELECT t.id, t.project_id, t.expert_id, t.status, t.assign_method, t.assigned_at, t.replaced_at, t.replace_reason,
            a.name AS expert_name, p.title, rt.name AS replaced_by_name
     FROM assign_task t JOIN account a ON a.id = t.expert_id JOIN project p ON p.id = t.project_id
     LEFT JOIN account rt ON rt.id = t.replaced_by
     WHERE t.batch_id = ? AND t.active_key IS NULL ORDER BY t.replaced_at DESC`, [batchId]) });
}));

/** 分配矩阵：项目 × 专家 */
r.get('/matrix', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const params = await getParams(batchId);
  const projects = await db.all(
    `SELECT p.id, p.recommend_seq, p.title, p.category_code, p.status, l.group_id, g.name AS group_name,
            (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL) AS expert_count
     FROM project p LEFT JOIN project_group_link l ON l.project_id = p.id AND ${activeLinkCondition('p', 'l')} LEFT JOIN review_group g ON g.id = l.group_id
     WHERE p.batch_id = ? ORDER BY p.recommend_seq, p.id`, [batchId]);
  const experts = await listCandidateExperts(batchId, await requestAdminScope(req));
  const cells = await db.all(
    `SELECT project_id, expert_id, status FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL`, [batchId]);
  const matrix = {};
  for (const c of cells) (matrix[c.project_id] ||= {})[c.expert_id] = c.status;
  /* 届次已取消"每位专家最多评审数""每个评审对象最少评委数"两项参数：
     矩阵只如实标出尚未配到评委的评审对象，不再做数量下限与工作量越界判断 */
  const insufficient = projects.filter(p => !Number(p.expert_count));
  ok(res, { projects, experts, matrix, insufficient });
}));

/** 分配前预检（回避 + 负载），供前端在提交前展示冲突 */
r.post('/precheck', admin, h(async (req, res) => {
  const projectId = clean(req.body?.project_id, 32);
  const expertIds = (req.body?.expert_ids || []).map(x => clean(x, 32)).filter(Boolean);
  assert(projectId && expertIds.length, '请指定评审对象与专家');
  const batchId = await assertProjectBatch(req, projectId);
  await assertCandidateExperts(req, batchId, expertIds);
  ok(res, await filterCandidates(projectId, expertIds));
}));

/**
 * 回避校验留痕。库里 avoid_check_log.passed 存的是"1=命中回避"（历史命名与取值相反，
 * 改列需要一次数据翻转，风险大于收益），因此在接口边界上换成语义正确的 `conflict` 字段对外暴露，
 * 前端与任何下游统计都不会再按 passed 字面意思误读。
 */
r.get('/avoid-log', admin, h(async (req, res) => {
  const projectId = clean(req.query.project_id, 32);
  assert(projectId, '请指定评审对象');
  await assertProjectBatch(req, projectId);
  const rows = await db.all('SELECT * FROM avoid_check_log WHERE project_id = ? ORDER BY checked_at DESC LIMIT 100', [projectId]);
  ok(res, {
    logs: rows.map(x => ({
      id: x.id, batch_id: x.batch_id, project_id: x.project_id, expert_id: x.expert_id,
      conflict: Number(x.passed) === 1 ? 1 : 0, reasons: x.reasons, checked_at: x.checked_at,
    })),
  });
}));

/** 手动指定分配（支持一次多项目 × 多专家；支持评审过程中追加） */
r.post('/manual', admin, batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  const projectIds = (req.body?.project_ids || []).map(x => clean(x, 32)).filter(Boolean);
  const expertIds = (req.body?.expert_ids || []).map(x => clean(x, 32)).filter(Boolean);
  assert(batchId && projectIds.length && expertIds.length, '请指定届次、评审对象与专家');
  for (const projectId of projectIds) await assertProjectBatch(req, projectId, batchId);
  await assertCandidateExperts(req, batchId, expertIds);
  const out = await idempotent(req, async () => {
    if (projectIds.length * expertIds.length > 400) throw badRequest('单次分配不超过 400 条任务，请分批操作');
    const res2 = await assignMany({ batchId, projectIds, expertIds, method: req.body.method === 'auto' ? 'auto' : 'manual', actorId: req.account.id, groupId: clean(req.body.group_id, 32) || null });
    await audit(req, { action: 'assign.manual', objectType: 'assign_task', batchId, detail: { project_ids: projectIds, expert_ids: expertIds, done: res2.counts.done, failed: res2.counts.failed } });
    return res2;
  });
  ok(res, out);
}));

/** 单条分配 */
r.post('/one', admin, batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  const projectId = clean(req.body?.project_id, 32);
  const expertId = clean(req.body?.expert_id, 32);
  assert(batchId && projectId && expertId, '参数不完整');
  await assertProjectBatch(req, projectId, batchId);
  await assertCandidateExperts(req, batchId, [expertId]);
  const out = await idempotent(req, async () => {
    const r2 = await assignOne({ batchId, projectId, expertId, method: 'manual', actorId: req.account.id });
    await audit(req, { action: 'assign.one', objectType: 'assign_task', objectId: r2.task_id, batchId, detail: r2 });
    return r2;
  });
  ok(res, out);
}));

/** 中途替换评委（原任务与历史分数全部保留） */
r.post('/replace', admin, h(async (req, res) => {
  const taskId = clean(req.body?.task_id, 32);
  const newExpertId = clean(req.body?.new_expert_id, 32);
  await assertResourceAccess(req.account, 'assign_task', taskId);
  const task = await db.get('SELECT batch_id FROM assign_task WHERE id = ?', [taskId]);
  if (!task) throw notFound('评审任务不存在');
  await assertCandidateExperts(req, task.batch_id, [newExpertId]);
  const out = await idempotent(req, async () => {
    const r2 = await replaceTask({
      taskId, newExpertId,
      reason: clean(req.body?.reason, 500), actorId: req.account.id,
    });
    if (!r2) throw notFound('评审任务不存在');
    await audit(req, { action: 'assign.replace', objectType: 'assign_task', objectId: taskId, detail: r2 });
    return r2;
  });
  ok(res, out);
}));

/**
 * 收回未评分任务（下发后纠错调整的第一步）。
 * 只动 pending/in_progress；带分数的任务一律保留并在 scored 里点名，
 * 想让某位已提交评分的评委退出，请走上面的「替换评委」。
 */
r.post('/recall', admin, h(async (req, res) => {
  const projectId = clean(req.body?.project_id, 32) || null;
  const taskIds = (req.body?.task_ids || []).map(x => clean(x, 32)).filter(Boolean);
  assert(projectId || taskIds.length, '请指定要收回的评审对象或任务');
  if (projectId) await assertProjectBatch(req, projectId);
  for (const taskId of taskIds) await assertResourceAccess(req.account, 'assign_task', taskId);
  const out = await idempotent(req, async () => {
    const r2 = await recallTasks({
      projectId, taskIds,
      reason: clean(req.body?.reason, 500), actorId: req.account.id,
    });
    if (!r2.recalled.length && !r2.scored.length) throw notFound('没有可收回的生效任务，请刷新后重试');
    await audit(req, {
      action: 'assign.recall', objectType: 'assign_task', batchId: r2.batch_id || null,
      detail: {
        reason: r2.reason,
        recalled: r2.recalled.map(x => x.task_id),
        kept_scored: r2.scored.map(x => ({ task_id: x.id, expert_id: x.expert_id, status: x.status })),
        status_demoted: r2.status_demoted || [],
      },
    });
    return r2;
  });
  ok(res, out);
}));

/** 名单外仍挂着生效任务的评委（改过名单后"已提交的分数保留不动"的那批，界面要点名到人） */
r.get('/groups/:groupId/off-panel', admin, groupAccess, h(async (req, res) => {
  const groupId = clean(req.params.groupId, 32);
  assert(groupId, '请指定评审组');
  const rows = await offPanelTasks(groupId);
  ok(res, {
    tasks: rows,
    unscored: rows.filter(x => RECALLABLE_STATES.includes(x.status)).length,
    scored: rows.filter(x => !RECALLABLE_STATES.includes(x.status)).length,
  });
}));

/* -------- 按组分配：组内固定评委名单 → 系统自动派发全部评审对象 -------- */
r.get('/groups-overview', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  ok(res, { groups: await groupOverview(batchId) });
}));

/** 设定某组的固定评委名单 */
r.put('/groups/:groupId/experts', admin, groupAccess, h(async (req, res) => {
  const groupId = clean(req.params.groupId, 32);
  const expertIds = (req.body?.expert_ids || []).map(x => clean(x, 32)).filter(Boolean);
  assert(expertIds.length, '请至少选择一位专家');
  const group = await db.get('SELECT batch_id FROM review_group WHERE id = ?', [groupId]);
  if (!group) throw notFound('评审组不存在');
  /* 已停用的历史名单成员可原样保留，但不能借保存名单重新引入不在候选范围内的专家。 */
  const retainedIds = (await getGroupPanel(groupId)).map(x => x.expert_id);
  await assertCandidateExperts(req, group.batch_id, expertIds, retainedIds);
  const out = await idempotent(req, async () => {
    const r2 = await setGroupPanel({ groupId, expertIds, actorId: req.account.id });
    await audit(req, { action: 'assign.panel_set', objectType: 'review_group', objectId: groupId, detail: { added: r2.added, removed: r2.removed, rejected: r2.rejected } });
    return r2;
  });
  ok(res, { ...out, note: '名单已保存。点"派发本组任务"即可把组内全部评审对象自动分配给这几位专家。' });
}));

r.get('/groups/:groupId/experts', admin, groupAccess, h(async (req, res) => {
  ok(res, { panel: await getGroupPanel(clean(req.params.groupId, 32)) });
}));

/** 派发本组任务（幂等：已存在的任务不重复创建） */
r.post('/groups/:groupId/sync', admin, groupAccess, h(async (req, res) => {
  const groupId = clean(req.params.groupId, 32);
  assert(groupId, '请指定评审组');
  const out = await idempotent(req, async () => {
    const r2 = await syncGroupTasks({ groupId, actorId: req.account.id });
    await audit(req, { action: 'assign.group_sync', objectType: 'review_group', objectId: groupId,
      detail: { assigned: r2.assigned.length, skipped: r2.skipped.length, recalled: r2.recalled.length } });
    return r2;
  });
  ok(res, out);
}));

/** 一键为全部组派发 */
r.post('/by-group', admin, batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  const out = await idempotent(req, async () => {
    const r2 = await syncAllGroups({ batchId, actorId: req.account.id });
    await audit(req, { action: 'assign.by_group', objectType: 'batch', objectId: batchId, batchId, detail: { assigned: r2.assigned, skipped: r2.skipped } });
    return r2;
  });
  ok(res, out);
}));

/* ---------------- 派发缺口（回避跳过的闭环） ---------------- */
/** 缺口清单：status=pending（默认，看板待办）| accepted | resolved | all */
r.get('/gaps', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const out = await listGaps(batchId, clean(req.query.status, 16) || 'pending');
  ok(res, out);
}));

/** 接受"就不补派"：必须写原因，写进留痕；评审对象仍以少于本组评委数完成评审，汇总表会标注 */
r.post('/gaps/:id/accept', admin, gapAccess, h(async (req, res) => {
  const note = String(req.body?.note || '').trim();
  const gap = await db.get('SELECT * FROM assign_gap WHERE id = ?', [clean(req.params.id, 32)]);
  if (!gap) throw notFound('该缺口记录不存在');
  const out = await acceptGap(gap.id, note, req.account.id);
  await audit(req, { action: 'assign.gap_accept', objectType: 'assign_gap', objectId: gap.id, objectLabel: `${gap.expert_id}×${gap.project_id}`,
    batchId: gap.batch_id, detail: { reason: out.note, accepted: true } });
  ok(res, out);
}));

export default r;
