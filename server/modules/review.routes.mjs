import { Router } from 'express';
import { db } from '../db/index.mjs';
import { h, ok, idempotent } from '../lib/http.mjs';
import { requireRole } from '../lib/auth.mjs';
import { clean, j, deadlinePassed } from '../lib/util.mjs';
import { effectiveEnd } from '../lib/review-time.mjs';
import { badRequest, assert } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { loadSheet, saveDraft, saveNote, submitMany, withdraw, myGrid, taskPosition, TASK_ORDER_BY, isAck } from '../services/review.mjs';
import { currentVersionSet, versionSetDrift } from '../services/summary.mjs';
import { TASK_STATUS, categoryName } from '../services/states.mjs';
import { activeLinkCondition, activeStageTaskCondition } from '../services/workflow.mjs';
import { getProjectFields } from '../services/project-schema.mjs';


 

const r = Router();
const expert = requireRole('expert');

/** 我的待评列表：仅本人任务（评分隔离） */
r.get('/tasks', expert, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32) || null;
  const where = ['t.expert_id = ?', 't.active_key IS NOT NULL', "t.status <> 'replaced'", activeStageTaskCondition('t')];
  const args = [req.account.id];
  if (batchId) { where.push('t.batch_id = ?'); args.push(batchId); }
  if (req.query.status === 'open') where.push("t.status IN ('pending','in_progress','needs_recheck')");
  else if (req.query.status && TASK_STATUS[req.query.status]) { where.push('t.status = ?'); args.push(String(req.query.status)); }
  const rows = await db.all(
    `SELECT t.id AS task_id, t.status, t.assigned_at, t.project_id, t.batch_id,
            p.title, p.recommend_seq, lg.ordinal AS group_seq, g.ordinal AS group_order, p.category_code, p.recommend_unit, p.members_text, p.first_member_name,
            b.name AS batch_name, b.review_end, g.name AS group_name,
            g.review_start AS group_review_start, g.review_end AS group_review_end,
            st.review_end AS stage_review_end,
            cs.total_score AS cur_total, cs.ver_no AS cur_ver, cs.submitted_at AS cur_submitted_at,
            (SELECT COUNT(*) FROM material m WHERE m.project_id = p.id AND m.status = 'active') AS material_count
     FROM assign_task t
     JOIN project p ON p.id = t.project_id
     JOIN batch b ON b.id = t.batch_id
     LEFT JOIN project_group_link lg ON lg.project_id = p.id AND ${activeLinkCondition('p', 'lg')}
     LEFT JOIN review_group g ON g.id = t.group_id
     LEFT JOIN batch_stage st ON st.id = t.stage_id
     LEFT JOIN review_sheet s ON s.task_id = t.id
     LEFT JOIN review_submission cs ON cs.id = s.cur_sub_id
     WHERE ${where.join(' AND ')}
     ${TASK_ORDER_BY}`, args);
  const counts = await db.all(
    `SELECT t.status, COUNT(*) AS c FROM assign_task t WHERE t.expert_id = ? AND t.active_key IS NOT NULL AND ${activeStageTaskCondition('t')} ${batchId ? 'AND t.batch_id = ?' : ''} GROUP BY t.status`,
    batchId ? [req.account.id, batchId] : [req.account.id]);
  /* 逾期判定必须与全系统一致：本地时间串（nowStr 生成 review_end 与 submitted_at），
     且"只写到日的截止"按当天 23:59:59 算——两条都是 `deadlinePassed()` 里那一份判据。
     这里原先自己写了一次字符串比较（先是 toISOString()（UTC）晚 8 小时，后是 REPLACE 那一版），
     于是截止当天 0 点之后待评列表就把还开着的任务报成逾期，而提交闸明明还没关。
     现在先问一次届次的截止时刻、由 JS 判"过没过"，没过就直接是 0：SQL 里不再留第二个时间口径。 */
  /* 逾期按"这条任务自己所属分组"的截止算：组可以比届次早收口（邀请时间不同），
     只拿届次判会把"本组已经截止、届次还没到"的人漏报，反过来也会误报。
     逐条用 effectiveEnd 判，判据仍是全系统唯一那份 deadlinePassed。 */
  const openWhere = ["t.expert_id = ?", "t.active_key IS NOT NULL", "t.status IN ('pending','in_progress','needs_recheck')", activeStageTaskCondition('t')];
  const openArgs = [req.account.id];
  if (batchId) { openWhere.push('t.batch_id = ?'); openArgs.push(batchId); }
  const openRows = await db.all(
    `SELECT t.status, b.review_end, g.review_end AS group_review_end, st.review_end AS stage_review_end
       FROM assign_task t JOIN batch b ON b.id = t.batch_id
       LEFT JOIN review_group g ON g.id = t.group_id
       LEFT JOIN batch_stage st ON st.id = t.stage_id
      WHERE ${openWhere.join(' AND ')}`, openArgs);
  const overdue = openRows.filter(r => deadlinePassed(effectiveEnd(r.group_review_end, r.review_end, r.stage_review_end))).length;
  ok(res, {
    /* 列表要显示"05 重塑课程体系和教学内容"，名称按代码现算后随任务一起给出 */
    tasks: rows.map(x => {
      const end = effectiveEnd(x.group_review_end, x.review_end, x.stage_review_end);
      return { ...x, deadline: end, deadline_from_group: !!(x.group_review_end && end === x.group_review_end),
        deadline_from_stage: !!(x.stage_review_end && end === x.stage_review_end),
        expired: deadlinePassed(end), category_name: categoryName(x.category_code) };
    }),
    counts: Object.fromEntries(counts.map(x => [x.status, x.c])), statuses: TASK_STATUS, overdue,
  });
}));

/** 评分表（含本人历史提交；不含他人任何信息） */
r.get('/task/:taskId', expert, h(async (req, res) => {
  const ctx = await loadSheet(clean(req.params.taskId, 32), req.account.id);
  const verSet = await currentVersionSet(ctx.task.project_id);
  /* 位置感（第 N / 共 M、上一条/下一条、跳到下一个未评）：与待评列表同一份排序算出来，
     排序口径见 services/review.mjs 的 TASK_ORDER_BY，两处共用一条常量 */
  const position = await taskPosition({ expertId: req.account.id, batchId: ctx.task.batch_id, taskId: ctx.task.id });
  /* "你的评分对应的材料变了没有"必须与汇总用同一个判据（`versionSetDrift`）：
     先前这里自己比版本集，于是管理员补挂一份附件之后，专家端被提示"材料已更新"、
     而汇总与催办都不认为需要重评——两边说的不是一件事，专家不知道该听谁的。
     现在补挂/补充不报更新，只有实质修改或材料被移出才报，并附上那一句原因。 */
  const versions = await db.all(
    'SELECT material_id, ver_no, change_type FROM material_version WHERE project_id = ?', [ctx.task.project_id]);
  const drift = ctx.current ? versionSetDrift(j(ctx.current.ver_set_json, {}), verSet, versions) : null;
  ok(res, { ...ctx, position, current_version_set: verSet, stale: !!drift, stale_reason: drift || '' });
}));

/** 评审所需的基本信息（七项）与完成人/完成单位，只读；主材料正文只在 PDF 里读，不是系统字段 */
r.get('/task/:taskId/project', expert, h(async (req, res) => {
  const taskId = clean(req.params.taskId, 32);
  const ctx = await loadSheet(taskId, req.account.id);
  const pid = ctx.task.project_id;
  const [members, units, proj] = await Promise.all([
    db.all('SELECT ordinal, name, work_unit, prof_title, contribution FROM project_member WHERE project_id = ? ORDER BY ordinal', [pid]),
    db.all('SELECT ordinal, name, competent_dept, contribution FROM project_unit WHERE project_id = ? ORDER BY ordinal', [pid]),
    db.get(`SELECT p.recommend_unit, p.member_units, p.practice_years, p.is_reform_outcome, p.category_code, p.members_text,
            p.recommend_seq, p.title, p.first_member_name, lg.ordinal AS group_seq
           FROM project p LEFT JOIN project_group_link lg ON lg.project_id = p.id AND ${activeLinkCondition('p', 'lg')} WHERE p.id = ?`, [pid]),
  ]);
  ok(res, {
    /* 「评审对象信息（参考）」只给评审真正用得上的结构化信息：基本信息七项 + 参与单位。
       关键词、曾获奖励、起止与申请时间、四章节正文都不再是系统字段——那些内容在主材料 PDF 里。 */
    project: { ...ctx.project, ...proj, fields: await getProjectFields(pid), category_name: categoryName(proj?.category_code) },
    schema: ctx.schema,
    members, units,
    review_requirement: {
      response_mode: ctx.response_mode,
      recommendation_options: ctx.recommendation_options || [],
      bands: ctx.bands.map(b => ({ name: b.name, min: Number(b.min_total), max: Number(b.max_total) })),
      total_score: Number(ctx.template.tpl.total_score),
      indicators: ctx.template.indicators.map(i => ({ name: i.name, max_score: Number(i.max_score), weight: Number(i.weight), guide: i.guide })),
      deadline: ctx.deadline,
    },
  });
}));

r.put('/task/:taskId/draft', expert, h(async (req, res) => {
  const out = await saveDraft({ taskId: clean(req.params.taskId, 32), expertId: req.account.id, draft: req.body?.draft || req.body || {} });
  ok(res, out);
}));

/**
 * 便签单独保存（只有本人看得到：不写提交表、不进汇总、不在任何导出与管理端读取路径里）。
 * 已提交的任务也能写——评完随手记一笔"回头再看哪一页"正是它最有用的时候。
 */
r.put('/task/:taskId/note', expert, h(async (req, res) => {
  const out = await saveNote({ taskId: clean(req.params.taskId, 32), expertId: req.account.id, note: req.body?.note });
  ok(res, out);
}));

/**
 * 正式提交：百分制整体总分。
 * acknowledged=true 表示专家已确认区分度/档位的 warn 提示（需求：出现区分度低时提交要提示并建议修改）。
 */
r.post('/task/:taskId/submit', expert, h(async (req, res) => {
  const taskId = clean(req.params.taskId, 32);
  const out = await idempotent(req, async () => {
    const r2 = await submitMany({
      taskId, expertId: req.account.id,
      totalScore: req.body?.total_score ?? req.body?.total,
      overallOpinion: req.body?.overall_opinion, overallGrade: req.body?.overall_grade,
      recommendation: req.body?.recommendation,
      items: req.body?.items, result: req.body?.result, payload: req.body,
      acknowledged: isAck(req.body?.acknowledged),
      requestId: req.get('x-request-id') || req.body?.request_id || null,
    });
    await audit(req, { action: 'review.submit', objectType: 'assign_task', objectId: taskId, batchId: r2.batch_id || null,
      detail: { total: r2.total, ver_no: r2.ver_no, origin: r2.origin, warnings: (r2.warnings || []).map(w => w.key) } });
    return r2;
  });
  ok(res, out);
}));

r.post('/task/:taskId/withdraw', expert, h(async (req, res) => {
  const taskId = clean(req.params.taskId, 32);
  /* 与两条提交路径同一口径：界面这三处走的都是 `api.idem`（每次点击带一个 `X-Request-Id`），
     后端不消费这个号，"超时后再点一次"就会拿到第二次的 409"当前不是已提交状态"——
     数据没坏（撤回本身有状态机挡着），但界面上看起来像"我刚才那次没成"。
     包上幂等之后，同一请求号 + 同一个理由重放会原样回放第一次的结果。 */
  const out = await idempotent(req, async () => {
    const r2 = await withdraw({ taskId, expertId: req.account.id, reason: clean(req.body?.reason, 300) });
    await audit(req, { action: 'review.withdraw', objectType: 'assign_task', objectId: taskId, detail: { ver_no: r2.ver_no, reason: req.body?.reason } });
    return r2;
  });
  ok(res, out);
}));

/** 直接在汇总表打分：批量读 */
r.get('/grid', expert, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const grid = await myGrid(req.account.id, batchId);
  const out = grid.tasks.map(t => {
    const draft = j(t.draft_json, {});
    /* 与 loadSheet 的 windowOf 同一口径：本组与届次取**较早**的那个，组上没填沿用届次。
       写成"组优先"会漏掉一种错位：组建组时抄了届次的晚时间，之后管理员把届次截止提前，
       提交闸（effectiveEnd）已按届次关了，这里却还显示没到期——专家看着能交、点了就 409。 */
    const end = effectiveEnd(t.group_review_end, t.batch_end, t.stage_review_end);
    return { task_id: t.task_id, project_id: t.project_id, title: t.title, recommend_seq: t.recommend_seq, group_seq: t.group_seq, group_name: t.group_name, status: t.status,
      deadline: end, deadline_from_group: !!(t.group_review_end && end === t.group_review_end), deadline_from_stage: !!(t.stage_review_end && end === t.stage_review_end), expired: deadlinePassed(end),
      cur_total: t.cur_total, cur_ver: t.cur_ver, cur_grade: t.cur_grade,
      recommendation: draft.recommendation || t.cur_grade || '',
      total_score: draft.total_score ?? null, overall_opinion: draft.overall_opinion || '', overall_grade: draft.overall_grade || '' };
  });
  ok(res, { rows: out, reference_indicators: grid.indicators, bands: grid.bands, template: grid.template, response_mode: grid.response_mode,
    recommendation_options: grid.recommendation_options || [] });
}));

/**
 * 批量提交（整屏保存并送审）：**逐条各一个事务，通过几条算几条，失败项点名给原因**。
 * 这里刻意不做"整体回滚"：界面上这个弹层就是按"成功 N 项 / 失败 M 项 + 未通过原因表"呈现的，
 * 一屏 50 项里有一项分值越界时，把已经通过的 49 项一起退回只会让专家再交一遍。
 * 真正的原子性要求落在**单条**上（读旧有效分→降级→插新版→改任务状态→推进评审对象状态在一个临界区内，
 * 见 services/review.mjs 的 submitMany），条目之间互不牵连。
 * 返回的三个量要读准：`submitted` 是已落库条数、`errors` 是未通过明细、`partial` 是"有成功也有失败"。
 *
 * **整批也要过幂等**（2026-10-22 第四轮审查 T1）：前端这三处走的都是 `api.idem`，每次点击都带一个
 * `X-Request-Id`，而单条提交那条路早就包了 `idempotent()`。当时这里没包，于是"提交后网关超时、
 * 专家再点一次"会把同一批分数**再落一版**（v2、v3 与对应的修订记录都凭空多出来，`submit_count` 虚高），
 * 而弹层上显示的版本号与专家心里那次提交不是同一个。现在整批结果按原样记账：
 * 同一请求号 + 同一批内容 → 回放第一次的结果；**改了任何一个分数再交 → 请求体指纹变了，按新一次意图执行**，
 * 所以"撤回改分重交"不会被这条幂等挡掉（scope 里含请求体正是这个用途，见需求 §8.6）。
 */
r.post('/grid/submit', expert, h(async (req, res) => {
  const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
  assert(entries.length, '未收到评分数据');
  if (entries.length > 50) throw badRequest('单次批量提交不超过 50 项');
  const out = await idempotent(req, async () => {
    const ack = isAck(req.body?.acknowledged);
    const results = [], errors = [];
    for (const e of entries) {
      try {
        const one = await submitMany({
          taskId: clean(e.task_id, 32), expertId: req.account.id,
          totalScore: e.total_score ?? e.total, overallOpinion: e.overall_opinion, overallGrade: e.overall_grade,
          items: e.items, result: e.result, payload: e,
          acknowledged: ack,
          requestId: (req.get('x-request-id') || req.body?.request_id) ? `${req.get('x-request-id') || req.body?.request_id}:${e.task_id}` : null,
        });
        results.push({ task_id: e.task_id, total: one.total, ver_no: one.ver_no, warnings: one.warnings });
        await audit(req, { action: 'review.grid_submit', objectType: 'assign_task', objectId: e.task_id, batchId: one.batch_id, detail: { total: one.total } });
      } catch (err) { errors.push({ task_id: e.task_id, error: err.message, violations: err.extra?.violations, need_ack: err.extra?.need_ack }); }
    }
    return { submitted: results.length, results, errors,
      all_ok: errors.length === 0, partial: results.length > 0 && errors.length > 0,
      nothing_written: results.length === 0 };
  });
  ok(res, out);
}));

/** 本人评分修订轨迹（仅本人可见） */
r.get('/task/:taskId/revisions', expert, h(async (req, res) => {
  const ctx = await loadSheet(clean(req.params.taskId, 32), req.account.id);
  const rows = await db.all('SELECT * FROM review_revision WHERE sheet_id = ? ORDER BY to_ver', [ctx.sheet_id]);
  ok(res, { revisions: rows, submissions: ctx.history });
}));

export default r;
