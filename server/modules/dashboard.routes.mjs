import { Router } from 'express';
import { db } from '../db/index.mjs';
import { h, ok } from '../lib/http.mjs';
import { requireManagement, requireRole } from '../lib/auth.mjs';
import { requireBatchField, requireResourceField, requestAdminScope } from '../lib/access.mjs';
import { newId, nowStr, clean, deadlinePassed } from '../lib/util.mjs';
import { assert, badRequest, notFound } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { PROJECT_STATUS, TASK_STATUS } from '../services/states.mjs';
import { groupOrderSql } from '../services/group-order.mjs';
import { autoAdvanceAll } from '../services/batch-auto.mjs';
import { listPlans, addPlan, removePlan, togglePlan, auditPlan } from '../services/reminder-plan.mjs';

const r = Router();
const admin = requireManagement();
const batchQueryAccess = requireBatchField('query');
const batchBodyAccess = requireBatchField('body');
const planAccess = requireResourceField('reminder_plan');

/** 进度看板 */
r.get('/', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const scope = await requestAdminScope(req);
  const advanced = await autoAdvanceAll(scope.batchIds);
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!batch) return ok(res, { batch: null });

  const projectRows = await db.all('SELECT status, COUNT(*) AS c FROM project WHERE batch_id = ? GROUP BY status', [batchId]);
  const taskRows = await db.all("SELECT status, COUNT(*) AS c FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL GROUP BY status", [batchId]);
  const groups = await db.all(
    `SELECT g.id, g.name, g.review_start, g.review_end, g.min_projects, g.max_projects, g.min_experts, g.max_experts,
            (SELECT COUNT(*) FROM project_group_link l WHERE l.group_id = g.id) AS project_count,
            (SELECT COUNT(DISTINCT t.expert_id) FROM assign_task t WHERE t.group_id = g.id AND t.active_key IS NOT NULL) AS expert_count
     FROM review_group g WHERE g.batch_id = ? ORDER BY ${groupOrderSql('g')}`, [batchId]);
  const experts = await db.all(
    `SELECT a.id, a.name, ep.org_name, ep.discipline,
            SUM(CASE WHEN t.status IN ('submitted','resubmitted') THEN 1 ELSE 0 END) AS submitted,
            SUM(CASE WHEN t.status = 'needs_recheck' THEN 1 ELSE 0 END) AS recheck,
            SUM(CASE WHEN t.status IN ('pending','in_progress') THEN 1 ELSE 0 END) AS open,
            COUNT(t.id) AS total,
            MAX(t.assigned_at) AS last_assigned_at
     FROM account a
     JOIN assign_task t ON t.expert_id = a.id AND t.batch_id = ? AND t.active_key IS NOT NULL
     LEFT JOIN expert_profile ep ON ep.account_id = a.id
     GROUP BY a.id, a.name, ep.org_name, ep.discipline ORDER BY open DESC, submitted ASC`, [batchId]);
  const lateTasks = batch.review_end
    ? await db.all(`SELECT a.id, a.name, ep.org_name, COUNT(*) AS c
        FROM assign_task t JOIN account a ON a.id = t.expert_id LEFT JOIN expert_profile ep ON ep.account_id = a.id
        WHERE t.batch_id = ? AND t.active_key IS NOT NULL AND t.status IN ('pending','in_progress','needs_recheck')
        GROUP BY a.id, a.name, ep.org_name`, [batchId])
    : [];
  const materialPending = await db.all(
    `SELECT p.id, p.title, p.recommend_seq FROM project p WHERE p.batch_id = ? AND NOT EXISTS
       (SELECT 1 FROM material m WHERE m.project_id = p.id AND m.status = 'active'
          AND EXISTS (SELECT 1 FROM material_version v WHERE v.material_id = m.id)) ORDER BY p.recommend_seq, p.id`, [batchId]);
  const snapshots = await db.all('SELECT id, seq_no, strategy, locked, calc_at, row_count FROM summary_snapshot WHERE batch_id = ? ORDER BY calc_at DESC LIMIT 10', [batchId]);
  /* 看板的「最近操作」也要能看出是谁干的：这里以前是裸 SELECT *，没有联账号名，
     于是管理员的每一次导入/派发在首页都显示成「系统 · …」——归因丢了，
     而首页恰恰是大家第一眼看的地方（日志页与导出都联了名，唯独这里漏了）。 */
  const recent = await db.all(
    `SELECT l.*, a.name AS actor_name FROM audit_log l
     LEFT JOIN account a ON a.id = l.actor_id
     WHERE l.batch_id = ? ORDER BY l.created_at DESC LIMIT 20`, [batchId]);


  const sum = (rows, key = 'c') => rows.reduce((a, x) => a + Number(x[key]), 0);
  const totalTasks = sum(taskRows);
  const submittedTasks = (taskRows.find(x => x.status === 'submitted')?.c || 0) + (taskRows.find(x => x.status === 'resubmitted')?.c || 0);
  ok(res, {
    batch,
    auto_advanced: advanced,
    projects: { by_status: Object.fromEntries(projectRows.map(x => [x.status, x.c])), total: sum(projectRows), labels: PROJECT_STATUS },
    tasks: { by_status: Object.fromEntries(taskRows.map(x => [x.status, x.c])), total: totalTasks, submitted: submittedTasks,
      rate: totalTasks ? Math.round(submittedTasks / totalTasks * 1000) / 10 : 0, labels: TASK_STATUS },
    groups: groups.map(g => ({ ...g, ok: g.project_count >= g.min_projects && g.project_count <= g.max_projects && g.expert_count >= g.min_experts && g.expert_count <= g.max_experts })),
    experts,
    snapshots,
    material_pending: materialPending,
    late: { expired: deadlinePassed(batch.review_end), rows: lateTasks },
    recent_audit: recent,
  });
}));

/** 催办：写入站内提醒（email/sms 渠道在 services/notify 预留） */
r.post('/remind', admin, batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');
  let expertIds = (req.body?.expert_ids || []).map(x => clean(x, 32)).filter(Boolean);
  if (!expertIds.length) {
    const rows = await db.all("SELECT DISTINCT expert_id FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL AND status IN ('pending','in_progress','needs_recheck')", [batchId]);
    expertIds = rows.map(x => x.expert_id);
  }
  if (!expertIds.length) throw badRequest('当前没有需要催办的专家');
  /* M11：自定义名单必须逐项核对"账号存在 + 角色是专家 + 本届有生效任务"。
     非法 id 以前撞外键落 500，或写出"届次与专家毫无关系"的催办记录；现在点名报 400。
     自动取出的待催办名单本身就来自本届 assign_task，同样过这道校验（恒真）。 */
  const uniq = [...new Set(expertIds)];
  const marks = uniq.map(() => '?').join(',');
  const rows = await db.all(
    `SELECT a.id, a.role,
            (SELECT 1 FROM assign_task t WHERE t.expert_id = a.id AND t.batch_id = ? AND t.active_key IS NOT NULL LIMIT 1) AS has_task
     FROM account a WHERE a.id IN (${marks})`, [batchId, ...uniq]);
  const byId = new Map(rows.map(x => [x.id, x]));
  const invalid = uniq.filter(id => {
    const a = byId.get(id);
    return !a || a.role !== 'expert' || !a.has_task;
  });
  if (invalid.length) throw badRequest(`以下不是本届次的有效专家：${invalid.join('、')}`);
  expertIds = uniq;
  const content = clean(req.body?.content, 500) || `「${batch.name}」评审将于 ${batch.review_end || '截止时间'} 截止，请尽快完成并提交。`;
  for (const id of expertIds) {
    await db.run('INSERT INTO reminder (id, batch_id, expert_id, channel, content, sent_by, sent_at) VALUES (?,?,?,?,?,?,?)',
      [newId(), batchId, id, 'site', content, req.account.id, nowStr()]);
  }
  await audit(req, { action: 'dashboard.remind', objectType: 'reminder', batchId, detail: { count: expertIds.length, content } });
  ok(res, { reminded: expertIds.length });
}));

/**
 * 催办名单：只列还没评完的人，带剩余项数与手机号。
 * 现场催办走的是微信群和电话，所以这里额外给一份 text——管理员复制粘贴就能发出去，
 * 不必为了"看一眼谁还没评完再手打一遍"去开导出中心。
 */
r.get('/remind-list', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const batch = await db.get('SELECT id, name, review_end FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');
  const rows = await db.all(
    `SELECT a.id AS expert_id, a.name, a.login_name, ep.org_name, ep.phone,
            SUM(CASE WHEN t.status IN ('pending','in_progress') THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN t.status = 'needs_recheck' THEN 1 ELSE 0 END) AS recheck,
            COUNT(*) AS assigned
     FROM assign_task t
     JOIN account a ON a.id = t.expert_id
     LEFT JOIN expert_profile ep ON ep.account_id = a.id
     WHERE t.batch_id = ? AND t.active_key IS NOT NULL
     GROUP BY a.id, a.name, a.login_name, ep.org_name, ep.phone
     HAVING pending > 0 OR recheck > 0
     ORDER BY pending DESC, recheck DESC, a.name`, [batchId]);
  const list = rows.map(x => ({
    expert_id: x.expert_id, name: x.name, login_name: x.login_name, org_name: x.org_name || '', phone: x.phone || '',
    pending: Number(x.pending) || 0, recheck: Number(x.recheck) || 0, assigned: Number(x.assigned) || 0,
  }));
  const text = list.length
    ? list.map(x => `${x.name}（${x.org_name || '未填单位'}${x.phone ? `，${x.phone}` : ''}）：还有 ${x.pending + x.recheck} 项未提交${x.recheck ? `，其中 ${x.recheck} 项需重评` : ''}`).join('\n')
    : '当前没有未评完的专家';
  ok(res, { batch: { id: batch.id, name: batch.name, review_end: batch.review_end }, rows: list, text });
}));

/* ---------------- 定时提醒计划（默认一条 + 管理员自定义多条） ---------------- */
r.get('/plans', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  ok(res, await listPlans(batchId));
}));

r.post('/plans', admin, batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  const p = await addPlan({ batchId, atTime: req.body?.at_time, label: req.body?.label, actorId: req.account.id });
  await auditPlan(req, 'reminder.plan_add', p, { label: p.label });
  ok(res, p);
}));

r.delete('/plans/:id', admin, planAccess, h(async (req, res) => {
  const id = clean(req.params.id, 64);
  const before = await db.get('SELECT * FROM reminder_plan WHERE id = ?', [id]);
  if (!before) throw notFound('提醒计划不存在');
  const out = await removePlan(id, { confirm: req.body?.confirm === true || req.query?.confirm === '1' });
  await auditPlan(req, 'reminder.plan_remove', before, { was_sent: out.was_sent });
  ok(res, out);
}));

r.put('/plans/:id/toggle', admin, planAccess, h(async (req, res) => {
  const id = clean(req.params.id, 64);
  const before = await db.get('SELECT * FROM reminder_plan WHERE id = ?', [id]);
  if (!before) throw notFound('提醒计划不存在');
  const out = await togglePlan(id, req.body?.enabled === true);
  await auditPlan(req, 'reminder.plan_toggle', before, { enabled: out.enabled });
  ok(res, out);
}));

/** 专家侧站内提醒列表 */
r.get('/reminders', requireRole(), h(async (req, res) => {
  const rows = await db.all('SELECT * FROM reminder WHERE expert_id = ? ORDER BY sent_at DESC LIMIT 20', [req.account.id]);
  if (req.account.role === 'expert') {
    const unread = rows.filter(x => !x.read_at);
    if (unread.length) await db.run('UPDATE reminder SET read_at = ? WHERE expert_id = ? AND read_at IS NULL', [nowStr(), req.account.id]);
  }
  ok(res, { reminders: rows });
}));

export default r;
