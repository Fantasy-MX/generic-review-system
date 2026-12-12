import { db } from '../db/index.mjs';
import { batchScopeSql } from '../lib/access.mjs';
import config from '../config.mjs';
import { newId, nowStr, clean, sha256, j, js } from '../lib/util.mjs';
import { badRequest, notFound, conflict, isUniqueClash } from '../lib/errors.mjs';
import { checkAvoidance, evaluateAvoidance } from './avoidance.mjs';
import { assertTaskMove, assertProjectMove } from './states.mjs';
import { SCORED_STATES, SCORED_SQL, demoteIfNoActiveTasks } from './grouping.mjs';
/* 组顺序的排序串只有一个出处（services/group-order.mjs）：待派发顺序、看板分组行、
   专家端分组先后都拼这一串，谁再自己写 created_at 就会与「建组并归组」里拖出来的顺序分叉 */
import { groupOrderSql } from './group-order.mjs';
import { assertDispatchReady } from './readiness.mjs';
import { invalidate as invalidateAuthz } from '../lib/authz-cache.mjs';
import { getCurrentStage } from './workflow.mjs';
import { activeLinkCondition } from './workflow.mjs';
import { templateSnapshot } from './review-response.mjs';

/**
 * 材料查看权缓存失效：预览侧把"某专家能否看某项目"缓存了极短 TTL（默认 4 秒），
 * 分配关系一变（派发、替换、名单调整）必须立刻作废，否则刚被收回任务的专家
 * 在 TTL 内还能继续看材料——权限收紧不允许有时间窗口。
 */
const dropViewCache = () => invalidateAuthz('view:');

/**
 * 分配候选专家（纯查询，不写库）。
 * 超级管理员的 scope.all=true 时保留全局启用专家口径；部门管理员只能看到
 * 管辖届次内已经进入固定评委名单或出现过评审任务（含历史任务）的启用专家。
 * load 始终按正在操作的 batchId 统计，便于在多个管辖届次之间复用专家。
 */
export async function listCandidateExperts(batchId, scope, runner = db) {
  const taskScope = batchScopeSql('t', scope, 'batch_id');
  const groupScope = batchScopeSql('g', scope, 'batch_id');
  const related = scope?.all ? '' : `AND (EXISTS (SELECT 1 FROM assign_task t WHERE t.expert_id = a.id AND ${taskScope.sql})
                                         OR EXISTS (SELECT 1 FROM group_expert ge JOIN review_group g ON g.id = ge.group_id
                                                    WHERE ge.expert_id = a.id AND ${groupScope.sql}))`;
  return runner.all(
    `SELECT a.id, a.name, ep.org_name, ep.discipline,
            (SELECT COUNT(*) FROM assign_task t WHERE t.expert_id = a.id AND t.batch_id = ? AND t.active_key IS NOT NULL) AS load
     FROM account a LEFT JOIN expert_profile ep ON ep.account_id = a.id
     WHERE a.role = 'expert' AND a.status = 'active' ${related}
     ORDER BY a.name, a.id`, [batchId, ...taskScope.args, ...groupScope.args]);
}

/* ================= 派发缺口（回避跳过之后的闭环） ================= */
/**
 * 派发缺口 = 命中回避而没能派出去的「专家 × 评审对象」。
 *
 * 为什么必须单独成表、而不是停在返回值的一条 skipped 里：
 * 需求口径是"组内每位固定评委评完本组全部评审对象"，一旦某对因回避被跳过，那项评审对象的评委数
 * 就比同组其他评审对象少一位；而默认汇总口径是"全部取平均"，两项不同评委数的评审对象会直接进同一张
 * 排名表。落选方追问"凭什么他只被两个人评"时，系统必须能答——所以这个缺口要**看得见、能被处理完、
 * 处理过要留痕**。原来它只出现在派发结果与回避留痕里，界面上没有任何出口，等于没有闭环。
 */
export async function registerGap({ batchId, groupId, projectId, expertId, reason }) {
  /* N-02（2026-11-27 交叉审查）：判重与写入必须在同一个事务里。
     原先"先查后插"之间隔着两次 await，两位管理员同时派发（单组 × 整届、或两个组同时一键派发）
     会给同一对 (评审对象, 专家) 插两条 pending 缺口，台账与看板待办都被污染。
     SQLite 单连接是 FIFO 串行事务，包进 db.tx 后"查到没有"与"插入"之间不会再有别人插进来。 */
  const why = clean(reason, 500);
  return db.tx(async t => {
    const exist = await t.get('SELECT id, status FROM assign_gap WHERE batch_id = ? AND project_id = ? AND expert_id = ?',
      [batchId, projectId, expertId]);
    if (!exist) {
      await t.run(`INSERT INTO assign_gap (id, batch_id, group_id, project_id, expert_id, reason, status, created_at)
        VALUES (?,?,?,?,?,?, 'pending', ?)`, [newId(), batchId, groupId, projectId, expertId, why, nowStr()]);
      return 'pending';
    }
    /* 已经"接受不补派"的保持表态：管理员就这件事决定过一次，反复点派发不该把它冲回待办；
       补派过又再次被跳过的重新打开——缺口确实又回来了。 */
    if (exist.status === 'resolved') {
      await t.run("UPDATE assign_gap SET status='pending', resolved_at=NULL, group_id=?, reason=? WHERE id=?",
        [groupId, why, exist.id]);
      return 'pending';
    }
    await t.run('UPDATE assign_gap SET group_id = ?, reason = ? WHERE id = ?', [groupId, why, exist.id]);
    return exist.status;
  });
}

/** 补派成功 → 缺口关闭。留行不删，"这里曾经缺过、什么时候补上的"要能回看 */
export async function resolveGap(batchId, projectId, expertId) {
  const r = await db.run(
    "UPDATE assign_gap SET status='resolved', resolved_at=? WHERE batch_id=? AND project_id=? AND expert_id=? AND status IN ('pending','accepted')",
    [nowStr(), batchId, projectId, expertId]);
  return Number(r?.changes || 0);
}

/** 缺口清单（看板待办、派发结果弹层、派发前校验都用这一份） */
export async function listGaps(batchId, status = 'pending') {
  const where = ['g.batch_id = ?'], args = [batchId];
  if (status && status !== 'all') { where.push('g.status = ?'); args.push(status); }
  const rows = await db.all(
    `SELECT g.*, p.recommend_seq, p.title AS project_title, a.name AS expert_name, gr.name AS group_name
     FROM assign_gap g JOIN project p ON p.id = g.project_id JOIN account a ON a.id = g.expert_id
     LEFT JOIN review_group gr ON gr.id = g.group_id
     WHERE ${where.join(' AND ')} ORDER BY p.recommend_seq, a.name, p.id`, args);
  const gaps = rows.map(x => ({
    id: x.id, project_id: x.project_id, recommend_seq: x.recommend_seq, project_title: x.project_title,
    expert_id: x.expert_id, expert_name: x.expert_name, group_id: x.group_id, group_name: x.group_name || '未分组',
    reason: x.reason, status: x.status, created_at: x.created_at,
    accepted_at: x.accepted_at, accepted_by: x.accepted_by, accept_note: x.accept_note, resolved_at: x.resolved_at,
  }));
  /* 计数一律按"整个届次"算，不跟着 status 过滤走：看板要的是"待处理 3 / 已接受 5 / 已补派 2"，
     跟着过滤算就变成"待处理 3，其余 0"——那是筛选结果的数量，不是这一届次的缺口台账。 */
  const counts = { pending: 0, accepted: 0, resolved: 0 };
  for (const x of await db.all(
    `SELECT status, COUNT(*) AS c FROM assign_gap WHERE batch_id = ? GROUP BY status`, [batchId])) {
    counts[x.status] = Number(x.c);
  }
  return { gaps, counts };
}

/** 接受"就不补派了"：必须写原因，与撤回任务、解锁重算同一口径——不做这件事得留下一句话在账上 */
export async function acceptGap(id, note, actorId) {
  const why = String(note || '').trim();
  if (!why) throw badRequest('请写明"不补派评委"的原因（该评审对象将以少于本组评委数完成评审）');
  const g = await db.get('SELECT * FROM assign_gap WHERE id = ?', [id]);
  if (!g) throw notFound('该缺口记录不存在');
  if (g.status !== 'pending') throw conflict(`这条缺口已经是「${g.status === 'resolved' ? '已补派' : '已接受不补派'}」状态，无需重复处理`);
  await db.run("UPDATE assign_gap SET status='accepted', accepted_at=?, accepted_by=?, accept_note=? WHERE id=?",
    [nowStr(), actorId, why.slice(0, 500), id]);
  return { id, status: 'accepted', note: why };
}

/** 评委数不齐的评审对象（汇总口径要用）：有效评委数 < 本组应评委数 */
export async function shortPanelProjects(batchId) {
  return await db.all(
    `SELECT p.id AS project_id, p.recommend_seq, p.title,
            (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL AND t.status <> 'replaced' AND COALESCE(t.stage_id,'') = COALESCE((SELECT id FROM batch_stage WHERE batch_id=p.batch_id AND status='active'),'')) AS actual,
            (SELECT COUNT(*) FROM group_expert ge JOIN project_group_link l ON l.group_id = ge.group_id AND ${activeLinkCondition('p', 'l')} WHERE l.project_id = p.id) AS expected
     FROM project p WHERE p.batch_id = ?`, [batchId]);
}

/* 评委人数不设上下限（需求 §5.2 / §7：组内每位评委必须完成分配给本组的全部评审对象）：
   按组派发的口径是"组内每位固定评委评完本组全部评审对象"，因此这里只做回避与去重校验，
   不做席位配额拦截——既不再拦"第 N+1 位评委"，也不再因名单人数低于下限而拒绝。
   每位专家的工作量同样不设上限（届次已取消 expert_max_projects 参数）。 */

const ASSIGN_IN_CHUNK = 400;
const ASSIGN_WRITE_CHUNK = 200;
const chunks = (rows, size = ASSIGN_IN_CHUNK) => {
  const out = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
};
const marks = n => Array(n).fill('?').join(',');
const byKey = (rows, key) => {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row[key])) map.set(row[key], []);
    map.get(row[key]).push(row);
  }
  return map;
};

/* 列名全是本文件内的固定字面量；按 200 行一片，避免 SQLite 的参数上限。
   多值 INSERT 保持输入顺序，task_id 与评分表仍可逐对追溯。 */
async function insertRows(t, table, columns, rows) {
  for (const part of chunks(rows, ASSIGN_WRITE_CHUNK)) {
    const args = part.flatMap(row => columns.map(column => row[column]));
    await t.run(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${part.map(() => `(${marks(columns.length)})`).join(',')}`, args);
  }
}

/**
 * 一次派发的全部只读上下文。必须传事务句柄：预载发生在临界区内，
 * 阶段、模板、项目状态、专家状态、归组、资格结论、回避档案和生效任务都是当次事务的新鲜值。
 * SQL 只按「项目数 / 专家数 / 写入行数」分片，不按「评审对象 × 专家」对数放大。
 */
async function loadAssignContext(t, batchId, projectIds, expertIds) {
  const pids = [...new Set(projectIds.filter(Boolean))];
  const eids = [...new Set(expertIds.filter(Boolean))];
  const stage = await getCurrentStage(batchId, t);
  const stageKey = stage?.id || '';
  const tpl = await t.get("SELECT id FROM score_template WHERE batch_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", [batchId]);
  let template = null;
  if (tpl) {
    const row = await t.get('SELECT * FROM score_template WHERE id = ?', [tpl.id]);
    const indicators = await t.all('SELECT * FROM score_indicator WHERE template_id = ? ORDER BY sort, code', [tpl.id]);
    const bands = await t.all('SELECT * FROM grade_band WHERE template_id = ? ORDER BY sort', [tpl.id]);
    template = {
      tpl: row,
      indicators: indicators.map(x => ({ ...x, options_json: j(x.options_json, []) })),
      bands: bands.map(x => ({ ...x, min_total: Number(x.min_total), max_total: Number(x.max_total) })),
    };
  }
  const ctx = {
    stage, tpl, template, projects: new Map(), experts: new Map(), profiles: new Map(), links: new Map(),
    rejected: new Set(), avoidanceProjects: new Map(), members: new Map(), units: new Map(), live: new Set(),
  };
  for (const part of chunks(pids)) {
    const ph = marks(part.length), args = [...part];
    for (const p of await t.all(`SELECT * FROM project WHERE id IN (${ph})`, args)) ctx.projects.set(p.id, p);
    for (const l of await t.all(`SELECT project_id, group_id FROM project_group_link WHERE project_id IN (${ph}) AND COALESCE(stage_id,'') = ?`, [...args, stageKey])) ctx.links.set(l.project_id, l.group_id);
    for (const d of await t.all(`SELECT DISTINCT d.project_id FROM stage_decision d JOIN batch_stage s ON s.id=d.stage_id
      WHERE d.project_id IN (${ph}) AND s.kind='qualification' AND d.outcome='reject'
        AND d.id = (SELECT latest.id FROM stage_decision latest JOIN batch_stage ls ON ls.id=latest.stage_id
          WHERE latest.project_id=d.project_id AND ls.kind='qualification' ORDER BY latest.updated_at DESC LIMIT 1)`, args)) ctx.rejected.add(d.project_id);
    for (const p of await t.all(`SELECT id, recommend_unit, member_units FROM project WHERE id IN (${ph})`, args)) ctx.avoidanceProjects.set(p.id, p);
    const memberMap = byKey(await t.all(`SELECT project_id, name, staff_no, work_unit FROM project_member WHERE project_id IN (${ph}) ORDER BY project_id, ordinal`, args), 'project_id');
    const unitMap = byKey(await t.all(`SELECT project_id, name FROM project_unit WHERE project_id IN (${ph}) ORDER BY project_id, ordinal`, args), 'project_id');
    for (const id of part) {
      const p = ctx.avoidanceProjects.get(id);
      const names = new Set();
      if (p?.recommend_unit) names.add(p.recommend_unit);
      for (const u of unitMap.get(id) || []) if (u.name) names.add(u.name);
      for (const raw of String(p?.member_units || '').split(/、|,|，|;|；|\n/)) if (raw.trim()) names.add(raw.trim());
      ctx.members.set(id, (memberMap.get(id) || []).map(m => ({ name: m.name, staffNo: m.staff_no, unit: m.work_unit })));
      ctx.units.set(id, [...names]);
    }
    for (const row of await t.all(`SELECT task_key FROM assign_task WHERE project_id IN (${ph}) AND active_key IS NOT NULL`, args)) {
      if (row.task_key) ctx.live.add(row.task_key);
    }
  }
  for (const part of chunks(eids)) {
    const ph = marks(part.length);
    for (const e of await t.all(`SELECT id, name, login_name, role, status FROM account WHERE id IN (${ph})`, part)) ctx.experts.set(e.id, e);
    for (const p of await t.all(`SELECT account_id, org_name, avoid_orgs, avoid_projects FROM expert_profile WHERE account_id IN (${ph})`, part)) ctx.profiles.set(p.account_id, p);
  }
  return ctx;
}

/** 单个事务内校验整批配对，再批量落任务、评分表、回避留痕并收口缺口。 */
async function assignPairsInTx(t, { batchId, projectIds, expertIds, method = 'manual', actorId, groupId = null, avoidanceBeforeDuplicate = false }) {
  const ctx = await loadAssignContext(t, batchId, projectIds, expertIds);
  const stageId = ctx.stage?.id || null;
  const roundNo = Number(ctx.stage?.round_no) || 1;
  const stageKey = ctx.stage?.id || 'legacy';
  const accepted = [], failed = [], checks = [], live = new Set(ctx.live);
  const fail = (projectId, expertId, error) => failed.push({ project_id: projectId, expert_id: expertId, error });
  for (const projectId of projectIds) {
    for (const expertId of expertIds) {
      try {
        const proj = ctx.projects.get(projectId);
        if (!proj) throw notFound('评审对象不存在');
        if (proj.batch_id !== batchId) throw badRequest('评审对象与届次不匹配');
        if (ctx.rejected.has(projectId)) throw conflict('该评审对象资格审核未通过，不能进入后续评审阶段');
        if (['summarized', 'locked'].includes(proj.status)) throw conflict('该评审对象已汇总锁定，不能再调整评委');
        if (proj.status === 'imported') throw badRequest('评审对象尚未分组，请先完成分组再分配评委');
        const expert = ctx.experts.get(expertId);
        if (!expert || expert.role !== 'expert' || expert.status !== 'active') throw badRequest('专家账号不存在或已停用');
        const taskKey = `${projectId}:${expertId}:${stageKey}:${roundNo}`;
        /* assignOne/assignMany 历史上先判重再写回避留痕；替换走 createTaskInTx，仍先回避后判重。 */
        if (!avoidanceBeforeDuplicate && live.has(taskKey)) throw conflict(`${expert.name} 已被分配到该评审对象，无需重复分配`);
        const gid = ctx.links.get(projectId) || null;
        if (!gid) throw badRequest('评审对象尚未分组，请先完成分组再分配评委');
        if (groupId && String(groupId) !== String(gid)) throw badRequest('评审组与评审对象当前分组不一致，请刷新后重试');
        const avoid = evaluateAvoidance({ units: ctx.units.get(projectId) || [], members: ctx.members.get(projectId) || [] },
          { expert, ep: ctx.profiles.get(expertId) }, projectId);
        checks.push({ id: newId(), batch_id: batchId, project_id: projectId, expert_id: expertId,
          passed: avoid.passed ? 0 : 1, reasons: js(avoid.reasons), checked_at: nowStr() });
        if (!avoid.passed) throw conflict(`回避校验未通过：${avoid.reasons.map(r => r.reason).join('；')}`, { avoidance: avoid.reasons });
        if (live.has(taskKey)) throw conflict(`${expert.name} 已被分配到该评审对象，无需重复分配`);
        if (!ctx.tpl) throw badRequest('本届次尚未启用评分表模板，无法生成本人评分表');
        live.add(taskKey); // 同一批输入里重复出现的配对也不能插入两次。
        accepted.push({ projectId, expertId, expertName: expert.name, project: proj, gid, taskKey });
      } catch (error) { fail(projectId, expertId, error); }
    }
  }
  if (!accepted.length) {
    if (checks.length) await insertRows(t, 'avoid_check_log',
      ['id', 'batch_id', 'project_id', 'expert_id', 'passed', 'reasons', 'checked_at'], checks);
    return { done: [], failed };
  }
  const at = nowStr();
  const snapJson = JSON.stringify(templateSnapshot(ctx.template));
  const snapHash = sha256(snapJson);
  const tasks = accepted.map(x => ({
    id: newId(), batch_id: batchId, project_id: x.projectId, group_id: x.gid, expert_id: x.expertId,
    status: 'pending', assign_method: method, assigned_by: actorId, assigned_at: at,
    active_key: stageId ? x.taskKey : `${x.projectId}:${x.expertId}`, stage_id: stageId, round_no: roundNo, task_key: x.taskKey,
  }));
  const sheets = tasks.map(task => ({
    id: newId(), task_id: task.id, batch_id: batchId, project_id: task.project_id, expert_id: task.expert_id,
    template_id: ctx.tpl.id, draft_json: '{}', submit_count: 0, updated_at: at, stage_id: stageId,
    template_snapshot_json: snapJson, template_hash: snapHash,
  }));
  await insertRows(t, 'assign_task',
    ['id', 'batch_id', 'project_id', 'group_id', 'expert_id', 'status', 'assign_method', 'assigned_by', 'assigned_at', 'active_key', 'stage_id', 'round_no', 'task_key'], tasks);
  await insertRows(t, 'review_sheet',
    ['id', 'task_id', 'batch_id', 'project_id', 'expert_id', 'template_id', 'draft_json', 'submit_count', 'updated_at', 'stage_id', 'template_snapshot_json', 'template_hash'], sheets);
  await insertRows(t, 'avoid_check_log', ['id', 'batch_id', 'project_id', 'expert_id', 'passed', 'reasons', 'checked_at'], checks);

  /* 项目状态按事务内读到的旧值做 CAS；若已被并发汇总/锁定，changes=0 让整批回滚，
     不能拿旧的 grouped/done 盲写 reviewing。每个项目只推进一次，不随评委数重复更新。 */
  const moved = new Set();
  for (const x of accepted) {
    if (moved.has(x.projectId)) continue;
    moved.add(x.projectId);
    if (x.project.status === 'reviewing') continue;
    assertProjectMove(x.project.status, 'reviewing', `评审对象「${x.project.title || x.projectId}」`);
    const changed = await t.run('UPDATE project SET status = ?, updated_at = ? WHERE id = ? AND status = ?',
      ['reviewing', at, x.projectId, x.project.status]);
    if (!Number(changed?.changes || 0)) throw conflict('评审对象状态刚被其他操作处理，请刷新后重试');
  }
  for (const part of chunks(accepted, ASSIGN_WRITE_CHUNK)) {
    const args = [at, batchId];
    const where = part.map(x => { args.push(x.projectId, x.expertId); return '(project_id = ? AND expert_id = ?)'; }).join(' OR ');
    await t.run(`UPDATE assign_gap SET status='resolved', resolved_at=? WHERE batch_id=? AND status IN ('pending','accepted') AND (${where})`, args);
  }
  return {
    done: accepted.map((x, i) => ({ task_id: tasks[i].id, project_id: x.projectId, expert_id: x.expertId, expert_name: x.expertName, method })),
    failed,
  };
}

/** 替换任务沿用同一事务内重读与批量写入内核，旧任务的关闭 CAS 仍由 replaceTask 负责。 */
async function createTaskInTx(t, { batchId, projectId, expertId, method = 'manual', actorId, groupId = null }) {
  const out = await assignPairsInTx(t, { batchId, projectIds: [projectId], expertIds: [expertId], method, actorId, groupId, avoidanceBeforeDuplicate: true });
  if (out.failed.length) throw out.failed[0].error;
  return out.done[0];
}

/**
 * 分配（含强制回避校验）。需求：同一专家对同一项目只允许一条生效任务。
 * 支持评审过程中追加（如从 5 项加到 6 项）—— 同一批可多次调用。
 */
export async function assignOne({ batchId, projectId, expertId, method = 'manual', actorId, groupId = null }) {
  const expert = await db.get("SELECT id, name FROM account WHERE id = ? AND role = 'expert' AND status = 'active'", [expertId]);
  try {
    const out = await db.tx(t => assignPairsInTx(t, { batchId, projectIds: [projectId], expertIds: [expertId], method, actorId, groupId }));
    if (out.failed.length) throw out.failed[0].error;
    dropViewCache();
    return out.done[0];
  } catch (e) {
    if (isUniqueClash(e, 'active_key') || isUniqueClash(e, 'task_key')) throw conflict(`${expert?.name || '该专家'} 已被分配到该评审对象，无需重复分配`);
    throw e;
  }
}

/** 批量：整组分配（自动匹配或指定），逐对校验、失败项汇总返回而不中断；整批一个临界区。 */
export async function assignMany({ batchId, projectIds, expertIds, method = 'manual', actorId, groupId = null }) {
  if (!projectIds?.length || !expertIds?.length) return { done: [], failed: [], counts: { done: 0, failed: 0 } };
  const out = await db.tx(t => assignPairsInTx(t, { batchId, projectIds, expertIds, method, actorId, groupId }));
  if (out.done.length) dropViewCache();
  const failed = out.failed.map(x => ({ project_id: x.project_id, expert_id: x.expert_id, error: x.error.message || String(x.error) }));
  return { done: out.done, failed, counts: { done: out.done.length, failed: failed.length } };
}

/** 中途替换：原任务永久保留（status=replaced，active_key 置空），新建一条生效任务 */
export async function replaceTask({ taskId, newExpertId, reason, actorId }) {
  const old = await db.get('SELECT * FROM assign_task WHERE id = ?', [taskId]);
  if (!old) throw notFound('评审任务不存在');
  if (!old.active_key) throw conflict('该任务已是历史记录，不能替换');
  if (!reason) throw badRequest('替换必须填写原因');
  if (String(newExpertId) === String(old.expert_id)) throw badRequest('新评委不能与原评委相同');
  assertTaskMove(old.status, 'replaced', '被替换的任务');
  const expert = await db.get("SELECT id, name FROM account WHERE id = ? AND role = 'expert' AND status = 'active'", [newExpertId]);
  if (!expert) throw badRequest('专家账号不存在或已停用');
  const avoid = await checkAvoidance(old.project_id, newExpertId);
  if (!avoid.passed) throw conflict(`回避校验未通过：${avoid.reasons.map(r => r.reason).join('；')}`, { avoidance: avoid.reasons });

  /* H-09：关旧、建新、评分表、项目状态、缺口关闭在同一事务；任一步失败整体回滚，
     不会留下双活任务，也不再依赖事务外“恢复旧任务”这种容易失败的补偿。 */
  const newTask = await db.tx(async t => {
    const live = await t.get('SELECT status, active_key FROM assign_task WHERE id = ?', [taskId]);
    if (!live || live.active_key !== old.active_key || live.status !== old.status) {
      throw conflict('该任务刚被其他操作处理，请刷新后重试');
    }
    const closed = await t.run(
      'UPDATE assign_task SET status = ?, active_key = NULL, task_key = NULL, replaced_at = ?, replaced_by = ?, replace_reason = ? WHERE id = ? AND active_key = ? AND status = ?',
      ['replaced', nowStr(), actorId, reason, taskId, old.active_key, old.status]);
    if (!Number(closed?.changes || 0)) throw conflict('该任务刚被其他操作处理，请刷新后重试');
    return createTaskInTx(t, { batchId: old.batch_id, projectId: old.project_id, expertId: newExpertId,
      method: 'manual', actorId, groupId: old.group_id });
  });
  dropViewCache();
  return { old_task_id: taskId, new_task_id: newTask.task_id, retained: true };
}

/* ------------------------------------------------------------------
 * 按组分配：评审组的固定评委名单决定谁评哪批评审对象。
 * 管理员只需为每个组指定"同几位专家"，系统即把组内全部评审对象自动派发给这几位专家；
 * 专家不自行认领评审对象。名单变动时自动补发新任务、收回已移出专家的任务。
 * ------------------------------------------------------------------ */

/**
 * 一次取多个组的固定评委名单。
 *
 * 为什么要成批：groupOverview 原先"每组一条 getGroupPanel"，而 getGroupPanel 自己又带两枚
 * 相关子查询（本组已派任务数、其中已交分数量）——按组内每一行评委各跑一次。
 * 20 个组 × 15 位评委就是 600 次计数扫描 + 20 条语句，全跑在同步单连接上。
 * 而 groups-overview 是看板、分组与评委、专家三个页面都要拉的接口，等于每次切页都付一遍。
 *
 * 改成：一次 JOIN 上按 (group_id, expert_id) 分组的计数结果。返回的字段与逐条版**一字不差**
 * （group_id 只用于分组，返回前删掉），排序仍是 ordinal 优先、同序号按姓名。
 */
export async function getGroupPanels(groupIds) {
  const ids = (groupIds || []).filter(Boolean);
  const out = new Map(ids.map(id => [id, []]));
  if (!ids.length) return out;
  const ph = ids.map(() => '?').join(',');
  const rows = await db.all(
    `SELECT ge.group_id, ge.id, ge.expert_id, ge.ordinal, ge.added_at, a.name, a.login_name, a.status AS account_status,
            ep.org_name, ep.discipline,
            COALESCE(tc.task_count, 0) AS task_count, COALESCE(tc.scored_count, 0) AS scored_count
     FROM group_expert ge
     JOIN account a ON a.id = ge.expert_id
     LEFT JOIN expert_profile ep ON ep.account_id = ge.expert_id
     LEFT JOIN (
       SELECT t.group_id, t.expert_id, COUNT(*) AS task_count,
              SUM(CASE WHEN t.status IN (${SCORED_SQL}) THEN 1 ELSE 0 END) AS scored_count
       FROM assign_task t WHERE t.active_key IS NOT NULL AND t.group_id IN (${ph})
       GROUP BY t.group_id, t.expert_id
     ) tc ON tc.group_id = ge.group_id AND tc.expert_id = ge.expert_id
     WHERE ge.group_id IN (${ph})
     ORDER BY ge.group_id, ge.ordinal, a.name`, [...ids, ...ids]);
  for (const r of rows) {
    const gid = r.group_id;                  // 先取分组键，再从返回行里删掉
    const list = out.get(gid);
    if (list) { delete r.group_id; list.push(r); }
  }
  return out;
}

export async function getGroupPanel(groupId) {
  const map = await getGroupPanels([groupId]);
  return map.get(groupId) || [];
}

/** 设定某组的固定评委名单（整体替换，做差异比对） */
export async function setGroupPanel({ groupId, expertIds, actorId }) {
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [groupId]);
  if (!g) throw notFound('评审组不存在');
  const want = [...new Set((expertIds || []).map(x => clean(x, 32)).filter(Boolean))];
  if (!want.length) throw badRequest('请至少为该组指定一位评审专家');

  /* 整段名单变更放进一个临界区（RSI 第 2 轮）。原先"查有没有 → 没有就 INSERT"和
     "读现有名单 → 删掉不在 want 里的"都是事务外的读后再写，两种真实踩法：
       ① 管理员双击保存 / 前端重试：两条请求都读到"这个人还不在名单里"，第二条撞
          `UNIQUE(group_id, expert_id)` → 界面显示"系统处理出错"（数据没坏，但人看不出为什么）；
       ② 批量导入评委正在按组写名单，管理员同时在界面上改同一组：
          B 刚加进来的那位会被 A 那句"不在 want 里就删"抹掉，评委名单悄悄少一个人，
          下一次派发还会把他的任务当"名单外"收回。
     与提交评分那条链同一个口径：读—改—写在同一个 SQLite 写事务里。 */
  const out = await db.tx(async t => {
    const added = [], removed = [], rejected = [];
    for (const eid of want) {
      const acc = await t.get("SELECT id, name, role, status FROM account WHERE id = ? AND role = 'expert'", [eid]);
      if (!acc || acc.status !== 'active') { rejected.push({ expert_id: eid, reason: '专家账号不存在或已停用' }); continue; }
      const dup = await t.get('SELECT id FROM group_expert WHERE group_id = ? AND expert_id = ?', [groupId, eid]);
      if (!dup) {
        await t.run('INSERT INTO group_expert (id, group_id, expert_id, ordinal, added_by, added_at) VALUES (?,?,?,?,?,?)',
          [newId(), groupId, eid, want.indexOf(eid), actorId, nowStr()]);
        added.push({ expert_id: eid, name: acc.name });
      }
    }
    const current = await t.all(
      `SELECT ge.expert_id, a.name,
              (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = ge.group_id AND t.expert_id = ge.expert_id AND t.active_key IS NOT NULL) AS active,
              (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = ge.group_id AND t.expert_id = ge.expert_id AND t.active_key IS NOT NULL
                AND t.status IN (${SCORED_SQL})) AS scored
       FROM group_expert ge JOIN account a ON a.id = ge.expert_id WHERE ge.group_id = ?`, [groupId]);
    for (const row of current) {
      if (want.includes(row.expert_id)) continue;
      await t.run('DELETE FROM group_expert WHERE group_id = ? AND expert_id = ?', [groupId, row.expert_id]);
      /* 把"移出的代价"如实报出去：未评分的下次派发会被收回；已提交评分的任务会留在原地不动。
         界面据此提示，管理员在点保存的那一刻就知道会发生什么，而不是事后从汇总里发现少了一个人的分。 */
      removed.push({ expert_id: row.expert_id, name: row.name, active: Number(row.active) || 0, scored: Number(row.scored) || 0 });
    }
    return { panel: want, added, removed, rejected };
  });
  dropViewCache();
  return out;
}

/**
 * 按组同步派发任务：组内每个评审对象 × 组内每位固定评委 = 一条评审任务。
 * 回避冲突的评审对象不派发并如实返回原因。
 * 名单外专家留下的任务一律收回转历史（需求 §7 第 6 条）：其中已提交评分的分数不删，
 * 按"不计入"在评分明细与实时评分表里留痕可查，recalled[].had_submitted 与 recalled_scored 负责把它报给界面。
 * 与之相对，"改分组"（撤回未分组 / 跨组调剂 / 批量导入换组）遇到已交分的评审对象是硬闸，
 * 由 services/grouping.mjs 判定——两条路的差别与理由写进需求 §5.2，不在这里另立一套。
 * gate=true 时先过"派发前完整性校验"（需求：只有校验通过才能发送给专家）；
 * 种子数据等内部一次性构造可传 gate=false 跳过。
 */
export async function syncGroupTasks({ groupId, actorId, reason = '按组自动分配', gate = true }) {
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [groupId]);
  if (!g) throw notFound('评审组不存在');
  if (gate) await assertDispatchReady(g.batch_id, { groupId });
  const panel = await getGroupPanel(groupId);
  if (!panel.length) throw badRequest(`评审组「${g.name}」尚未指定评委，请先设置本组固定评委名单`);
  const projects = await db.all('SELECT p.* FROM project p JOIN project_group_link l ON l.project_id = p.id WHERE l.group_id = ? ORDER BY p.recommend_seq, p.id', [groupId]);
  if (!projects.length) throw badRequest(`评审组「${g.name}」内还没有评审对象，请先归组再分配`);
  if (projects.length < g.min_projects) throw conflict(`组内评审对象 ${projects.length} 项低于下限 ${g.min_projects}，请先补足再派发任务`);

  const assigned = [], skipped = [], recalled = [];
  const panelIds = panel.map(p => p.expert_id);
  /* 先处理名单外专家留下的任务，再补派。
     口径见需求 §7 第 6 条：改名单就是"这些人不再评本组"，其任务一律收回转历史；
     已提交评分的分数不删，按"不计入"在明细与实时评分表里留痕可查（summary 的 off_panel 格）。
     注意这与"改分组"不同——已交分的评审对象禁止撤回或换组，那是 services/grouping.mjs 的硬闸。 */
  /* 收回名单外任务 + 收口放同一个事务：逐条 db.run 的写法一旦中途失败，
     会留下"任务收回一半、项目状态没动"的半截状态；也保证"全部收回后 reviewing→grouped"
     与手工收回路径同一判据（F-06 补齐 B 类路径）。 */
  const recalledRows = [];
  const demoted = await db.tx(async t => {
    for (const p of projects) {
      const stale = await t.all(
        `SELECT t.id, t.expert_id, t.status, t.group_id, a.name
         FROM assign_task t JOIN account a ON a.id = t.expert_id
         WHERE t.project_id = ? AND t.active_key IS NOT NULL AND COALESCE(t.stage_id,'') = ?`, [p.id, g.stage_id || '']);
      for (const row of stale) {
        if (panelIds.includes(row.expert_id)) continue;
        await t.run('UPDATE assign_task SET status = ?, active_key = NULL, task_key = NULL, replaced_at = ?, replaced_by = ?, replace_reason = ? WHERE id = ?',
          ['replaced', nowStr(), actorId, `${reason}：该专家不在本组评委名单内`, row.id]);
        recalledRows.push({ project_id: p.id, title: p.title, task_id: row.id, expert_id: row.expert_id, expert: row.name, status_was: row.status, had_submitted: SCORED_STATES.includes(row.status) });
      }
    }
    return demoteIfNoActiveTasks(t, projects.map(p => p.id), `${reason}：名单外专家任务已收回`);
  });
  recalled.push(...recalledRows);
  const locked = new Set(projects.filter(p => ['summarized', 'locked'].includes(p.status)).map(p => p.id));
  for (const p of projects) {
    if (locked.has(p.id)) skipped.push({ project_id: p.id, title: p.title, reason: '评审对象已汇总锁定' });
  }
  const openProjects = projects.filter(p => !locked.has(p.id));
  const projectMap = new Map(projects.map(p => [p.id, p]));
  const panelMap = new Map(panel.map(e => [e.expert_id, e]));
  if (openProjects.length) {
    /* 与 assignMany 共用一次批量预载/写入，不再让按组派发退回逐对事务。
       已存在的配对仍按旧口径静默跳过；其余失败逐对回报，回避项继续登记缺口。 */
    const result = await assignMany({ batchId: g.batch_id, projectIds: openProjects.map(p => p.id),
      expertIds: panelIds, method: 'auto', actorId, groupId });
    for (const x of result.done) {
      assigned.push({ project_id: x.project_id, title: projectMap.get(x.project_id).title, expert: panelMap.get(x.expert_id).name });
    }
    for (const x of result.failed) {
      if (/已被分配/.test(x.error)) continue;
      const hit = { project_id: x.project_id, title: projectMap.get(x.project_id).title,
        expert: panelMap.get(x.expert_id)?.name, expert_id: x.expert_id, reason: x.error };
      if (/回避校验未通过/.test(x.error)) {
        hit.gap_status = await registerGap({ batchId: g.batch_id, groupId, projectId: x.project_id, expertId: x.expert_id, reason: x.error });
        hit.need_action = true;
      }
      skipped.push(hit);
    }
  }
  dropViewCache();
  return { group_id: groupId, group: g.name, projects: projects.length, panel: panel.length, assigned, skipped, recalled,
    recalled_scored: recalled.filter(x => x.had_submitted).length, status_demoted: demoted };
}

/** 一键为届次内所有已配名单的组派发任务（整批做一次派发前完整性校验） */
export async function syncAllGroups({ batchId, actorId, gate = true }) {
  const groups = await db.all(`SELECT id, name FROM review_group g WHERE g.batch_id = ? AND ${activeLinkCondition('g', 'g')} ORDER BY ${groupOrderSql()}`, [batchId]);
  if (!groups.length) throw badRequest('本届次还没有评审组');
  const marks = groups.map(() => '?').join(',');
  const estimate = await db.get(`SELECT COALESCE(SUM(
    (SELECT COUNT(*) FROM project_group_link l WHERE l.group_id=g.id) *
    (SELECT COUNT(*) FROM group_expert ge WHERE ge.group_id=g.id)),0) AS c
    FROM review_group g WHERE g.id IN (${marks})`, groups.map(g => g.id));
  if (Number(estimate?.c || 0) > config.upload.assignSyncMaxTasks) throw conflict(`本次预计派发 ${estimate.c} 条任务，超过单次上限 ${config.upload.assignSyncMaxTasks}；请按评审组分批派发`);
  if (gate) await assertDispatchReady(batchId);
  const results = [];
  for (const g of groups) {
    try { results.push(await syncGroupTasks({ groupId: g.id, actorId, gate: false })); }
    catch (e) { results.push({ group_id: g.id, group: g.name, error: e.message }); }
  }
  const total = results.reduce((a, r) => a + (r.assigned?.length || 0), 0);
  const blocked = results.reduce((a, r) => a + (r.skipped?.length || 0), 0);
  const recall = results.reduce((a, r) => a + (r.recalled?.length || 0), 0);
  const withScore = results.reduce((a, r) => a + (r.recalled || []).filter(x => x.had_submitted).length, 0);
  return { results, assigned: total, skipped: blocked, recalled: recall, recalled_with_scores: withScore, groups: groups.length };
}

/** 组内评委配置概览（供矩阵页展示"每组固定几位、覆盖哪些评审对象"） */
export async function groupOverview(batchId) {
  const groups = await db.all(
    `SELECT g.*,
            (SELECT COUNT(*) FROM project_group_link l WHERE l.group_id = g.id) AS project_count,
            (SELECT COUNT(*) FROM group_expert ge WHERE ge.group_id = g.id) AS panel_count,
            (SELECT COUNT(DISTINCT t.expert_id) FROM assign_task t WHERE t.group_id = g.id AND t.active_key IS NOT NULL) AS task_expert_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = g.id AND t.active_key IS NOT NULL) AS task_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = g.id AND t.active_key IS NOT NULL
              AND t.status IN (${SCORED_SQL})) AS task_scored,
            (SELECT COUNT(*) FROM assign_task t WHERE t.group_id = g.id AND t.active_key IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM group_expert ge WHERE ge.group_id = t.group_id AND ge.expert_id = t.expert_id)) AS off_panel
     FROM review_group g WHERE g.batch_id = ? ORDER BY ${groupOrderSql('g')}`, [batchId]);
  /* 全部组的名单一次取回（见 getGroupPanels 的注释：原先是每组一条、每条再带两枚相关子查询） */
  const panels = await getGroupPanels(groups.map(g => g.id));
  for (const g of groups) {
    g.panel = panels.get(g.id) || [];
    g.panel_names = g.panel.map(p => p.name).join('、');
    /* 评委数不设上下限，"就绪"只看有没有配上评委 */
    g.ready = g.panel_count > 0;
    g.tasks_expected = g.project_count * g.panel_count;
    /* 差额只按当前名单内已派任务算；task_count 仍保留"全部生效任务"语义，
       供"改动受限/名单外任务"提示使用，两者不能混成一个完成度。
       名单内数直接用 task_count - off_panel，不再为热点概览多加一条相关子查询。 */
    g.panel_task_count = Math.max(0, Number(g.task_count || 0) - Number(g.off_panel || 0));
    g.gap = Math.max(0, g.tasks_expected - g.panel_task_count);
    /**
     * 「下发后改分组受限」的判定就这一处：只要本组有生效任务，改动就要先收回；
     * 已有分数则是硬闸。界面按这两个布尔渲染提示与禁用态，不再自己数任务。
     */
    g.dispatched = Number(g.task_count) > 0;
    g.has_scores = Number(g.task_scored) > 0;
  }
  return groups;
}
