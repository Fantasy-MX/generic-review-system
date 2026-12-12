/**
 * 届次阶段自动推进与登录待办。
 *
 * 目标：把"资料导入完没有、专家配齐没有、任务派完没有、评审时间到没到"这类可由事实判定的事
 * 交给系统，管理员只在系统确实判不了的地方动手（选模板、设截止、生成快照、归档）。
 *
 * 自动规则（只向前，不覆盖人工暂停）：
 *   ① 草稿 + 已有评审对象            → 导入中
 *   ② 导入中 + 评审条件齐备       → 评审中
 *   ③ 评审中 + 评审截止已过       → 已汇总（阶段由时间决定；快照只是过程中查看/定案工具）
 * 条件齐备 = 启用中的评分表 + 已设截止 + 全部评审对象已归组 + 每组至少 1 位在岗评委
 *          + 每项评审对象至少 1 条生效任务 + 已到评审开始时间（没填开始时间则不等）。
 *
 * `batch.auto_hold=1` 表示管理员人工回退/解锁过，暂停自动推进；
 * 人工向前推进或重新锁定快照即清除。
 */
import { db } from '../db/index.mjs';
import { nowStr, deadlinePassed } from '../lib/util.mjs';
import { auditSystem } from '../lib/audit.mjs';

const ACTIVE_STATUSES = new Set(['draft', 'importing', 'reviewing']);

/** 一次取齐判定所需事实；事务内复检时传事务句柄，避免用事务外旧事实放行 */
export async function batchFacts(batchId, runner = db) {
  const b = await runner.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!b) return null;
  /* 阶段届次只看当前活动阶段；已全部结束的届次取最后阶段。
     legacy 没有阶段时 stageKey=''，继续读 stage_id=NULL 的旧组、旧链接与旧任务。 */
  const stage = await runner.get(
    "SELECT id FROM batch_stage WHERE batch_id = ? AND status = 'active' ORDER BY ordinal LIMIT 1", [batchId])
    || await runner.get('SELECT id FROM batch_stage WHERE batch_id = ? ORDER BY ordinal DESC, round_no DESC LIMIT 1', [batchId]);
  const stageKey = String(stage?.id || '');
  const p = await runner.get(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN l.id IS NULL THEN 1 ELSE 0 END) AS ungrouped
       FROM project p LEFT JOIN project_group_link l
         ON l.project_id = p.id AND COALESCE(l.stage_id,'') = ?
      WHERE p.batch_id = ?`, [stageKey, batchId]);
  const g = await runner.get(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN (SELECT COUNT(*) FROM group_expert ge
                             JOIN account a ON a.id = ge.expert_id AND a.status = 'active' AND a.role = 'expert'
                            WHERE ge.group_id = g.id) = 0 THEN 1 ELSE 0 END) AS no_panel
       FROM review_group g WHERE g.batch_id = ? AND COALESCE(g.stage_id,'') = ?`, [batchId, stageKey]);
  const noTask = await runner.get(
    `SELECT COUNT(*) AS c FROM project p
      WHERE p.batch_id = ? AND NOT EXISTS (
        SELECT 1 FROM assign_task t WHERE t.project_id = p.id AND COALESCE(t.stage_id,'') = ? AND t.active_key IS NOT NULL)`, [batchId, stageKey]);
  const tpl = await runner.get("SELECT id FROM score_template WHERE batch_id = ? AND status = 'active' LIMIT 1", [batchId]);
  const tasks = await runner.get(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN status IN ('submitted','resubmitted') THEN 1 ELSE 0 END) AS submitted
       FROM assign_task t WHERE t.batch_id = ? AND COALESCE(t.stage_id,'') = ? AND t.status <> 'replaced'
         AND (t.active_key IS NOT NULL OR NOT EXISTS (SELECT 1 FROM batch_stage s WHERE s.id=t.stage_id AND s.status='active'))`, [batchId, stageKey]);
  /* 只有覆盖整届次、且属于当前（无活动阶段时为最后）阶段的锁定快照，才能把整届次推进为已汇总。
     组级快照只覆盖部分评审对象，不能替代整届正式结果。 */
  const snap = await runner.get(
    "SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id = ? AND locked = 1 AND group_id IS NULL AND COALESCE(stage_id,'') = ?", [batchId, stageKey]);
  return {
    batch: b,
    projects: Number(p?.total || 0),
    ungrouped: Number(p?.ungrouped || 0),
    groups: Number(g?.total || 0),
    groupsNoPanel: Number(g?.no_panel || 0),
    projectsNoTask: Number(noTask?.c || 0),
    hasTemplate: !!tpl,
    tasks: Number(tasks?.total || 0),
    submitted: Number(tasks?.submitted || 0),
    hasLockedSnapshot: Number(snap?.c || 0) > 0,
    startReached: !b.review_start || nowStr() >= b.review_start,
    ready: Number(p?.total || 0) > 0
      && Number(p?.ungrouped || 0) === 0
      && Number(g?.total || 0) > 0
      && Number(g?.no_panel || 0) === 0
      && Number(noTask?.c || 0) === 0
      && !!tpl && !!b.review_end,
  };
}

/** 当前事实下唯一允许的下一阶段；没有则 null */
function nextStage(f) {
  if (f.batch.status === 'draft' && f.projects > 0) return 'importing';
  if (f.batch.status === 'importing' && f.ready && f.startReached) return 'reviewing';
  if (f.batch.status === 'reviewing' && f.batch.review_end && deadlinePassed(f.batch.review_end)
    && f.hasLockedSnapshot && f.tasks > 0 && f.submitted >= f.tasks) return 'summarized';
  return null;
}

/**
 * 按当前事实推进一个届次；最多连推三步（草稿→导入中→评审中→已汇总）。
 * 事实读取、状态 CAS、写入全在同一事务里：事务外读到的模板/分组/任务可能已经变了。
 */
export async function autoAdvanceBatch(batchId) {
  const transitions = [];
  for (let i = 0; i < 3; i += 1) {
    const moved = await db.tx(async t => {
      const f = await batchFacts(batchId, t);
      if (!f || !ACTIVE_STATUSES.has(f.batch.status)) return null;
      if (Number(f.batch.auto_hold || 0) === 1) return null;       // 人工回退/解锁后暂停
      const to = nextStage(f);
      if (!to) return null;
      const from = f.batch.status;
      await t.run('UPDATE batch SET status = ?, updated_at = ? WHERE id = ?', [to, nowStr(), batchId]);
      return { from, to, facts: f, batch: f.batch };
    });
    if (!moved) break;
    /* 系统留痕走统一审计出口：与人工操作同一张表、同一套中文标签 */
    await auditSystem({
      action: 'batch.auto_status', objectType: 'batch', objectId: batchId, objectLabel: moved.batch.name, batchId,
      detail: { from: moved.from, to: moved.to, projects: moved.facts.projects, groups: moved.facts.groups, tasks: moved.facts.tasks },
    });
    transitions.push({ from: moved.from, to: moved.to });
  }
  return { changed: transitions.length > 0, transitions };
}

/** 所有未归档届次跑一遍；登录、届次列表、看板读取时调用，成本与届次数成正比 */
export async function autoAdvanceAll(batchIds = null) {
  const rows = batchIds === null
    ? await db.all("SELECT id FROM batch WHERE status IN ('draft','importing','reviewing') ORDER BY created_at")
    : batchIds.length
      ? await db.all("SELECT id FROM batch WHERE status IN ('draft','importing','reviewing') AND id IN (" + batchIds.map(() => '?').join(',') + ") ORDER BY created_at", batchIds)
      : [];
  const out = [];
  for (const r of rows) {
    const one = await autoAdvanceBatch(r.id);
    if (one.changed) out.push({ batch_id: r.id, transitions: one.transitions });
  }
  return out;
}

/**
 * 管理员登录待办：只列“系统判不了、必须人来做”的事项。
 * 自动推进能解决的不列；等待时间到点的也不列（到点会自动变）。
 */
export async function adminMaintenance(batchIds = null) {
  const batches = batchIds === null
    ? await db.all("SELECT * FROM batch WHERE status <> 'archived' ORDER BY year DESC, created_at DESC")
    : batchIds.length
      ? await db.all("SELECT * FROM batch WHERE status <> 'archived' AND id IN (" + batchIds.map(() => '?').join(',') + ") ORDER BY year DESC, created_at DESC", batchIds)
      : [];
  const out = [];
  for (const b of batches) {
    const f = await batchFacts(b.id);
    if (!f) continue;
    const base = { batch_id: b.id, batch_name: b.name, batch_year: b.year, status: b.status };
    if (Number(b.auto_hold || 0) === 1) {
      out.push({ ...base, code: 'auto_paused', label: '自动推进已暂停', detail: '你人工回退或解锁过本届次；手动推进到下一阶段后自动推进恢复' });
    }
    if (b.status === 'draft' || b.status === 'importing') {
      if (!f.projects) {
        out.push({ ...base, code: 'no_projects', label: '尚未导入评审对象', detail: '导入成果信息汇总表后，系统会自动进入「导入中」' });
        continue;
      }
      if (!f.hasTemplate) out.push({ ...base, code: 'no_template', label: '未启用评分表', detail: '没有启用中的评分表，无法进入评审' });
      if (!b.review_end) out.push({ ...base, code: 'no_end', label: '未设置评审截止时间', detail: '没有截止时间，评审无法开始' });
      if (f.ungrouped > 0) out.push({ ...base, code: 'ungrouped', label: `${f.ungrouped} 项评审对象未分组`, detail: '全部评审对象归组后才会自动进入评审' });
      if (f.groupsNoPanel > 0) out.push({ ...base, code: 'no_panel', label: `${f.groupsNoPanel} 个评审组未配评委`, detail: '每组至少配置 1 位在岗评委' });
      if (f.projectsNoTask > 0) out.push({ ...base, code: 'no_task', label: `${f.projectsNoTask} 项评审对象未派发任务`, detail: '全部评审对象派发后才会自动进入评审' });
    } else if (b.status === 'reviewing') {
      if (!b.review_end) {
        out.push({ ...base, code: 'no_end_reviewing', label: '评审中但未设截止时间', detail: '补齐截止时间，系统才能在截止后自动进入「已汇总」' });
      } else if (deadlinePassed(b.review_end)) {
        if (!f.hasLockedSnapshot) out.push({ ...base, code: 'need_snapshot', label: '评审已截止，待生成并锁定汇总快照', detail: '截止不会自动把未锁定结果当正式汇总；请先处理未完成任务，再生成并锁定有效快照' });
        if (f.tasks > 0 && f.submitted < f.tasks) out.push({ ...base, code: 'need_finish_tasks', label: `仍有 ${f.tasks - f.submitted} 条任务未完成`, detail: '请补齐评分或按正式流程替换/收回任务后再锁定结果' });
      } else if (f.tasks > 0 && f.submitted >= f.tasks) {
        out.push({ ...base, code: 'all_submitted', label: '全部评分已提交，可提前生成汇总', detail: '不锁定只查看；锁定后进入「已汇总」，截止时间到也会自动进入' });
      }
    } else if (b.status === 'summarized') {
      if (!f.hasLockedSnapshot) {
        out.push({ ...base, code: 'need_snapshot', label: '评审已截止，待生成汇总快照', detail: '届次已按截止时间进入「已汇总」；请生成并锁定快照作为结果依据' });
      } else {
        out.push({ ...base, code: 'can_archive', label: '已汇总锁定，可归档', detail: '确认结果无误后归档，归档后不可回退' });
      }
    }
  }
  return out;
}
