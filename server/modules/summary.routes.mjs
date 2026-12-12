import { Router } from 'express';
import { db } from '../db/index.mjs';
import { h, ok, idempotent, toStrictInt } from '../lib/http.mjs';
import { requireManagement } from '../lib/auth.mjs';
import { requireBatchField, requireResourceField, assertBatchAccess, assertResourceAccess } from '../lib/access.mjs';
import { clean, j } from '../lib/util.mjs';
import { badRequest, notFound, conflict, assert } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { runSummary, lockSnapshot, unlockSnapshot, collectProject, liveScores, assertStrategy, preloadSummaryBundle,
  resolveSummaryStage, summaryTemplateOf,
  snapshotStaleness, snapshotStalenessForList, exportGuard, juryPlan, juryPanelItems, versionSetDrift,
  assertSingleTemplate, fewExpertsOf } from '../services/summary.mjs';
import { loadTemplate, assignRanks } from '../services/scoring.mjs';
import { getParams, paramDef, enumOptionsText } from '../lib/params.mjs';
import { categoryName } from '../services/states.mjs';
import { getBatchSchema } from '../services/review-type.mjs';
import { runGenericSummary, isGenericSummaryStrategy, calculateGenericSummary } from '../services/generic-summary.mjs';
import { activeLinkCondition } from '../services/workflow.mjs';

const r = Router();
const admin = requireManagement();
const batchParamAccess = requireBatchField('params', 'batchId');
const batchQueryAccess = requireBatchField('query');
const batchBodyAccess = requireBatchField('body');
const snapshotAccess = requireResourceField('summary_snapshot');

/** 子资源必须属于本次请求的届次；不能只凭客户端自报的 batch_id 放行。 */
async function assertGroupInBatch(batchId, groupId) {
  if (!groupId) return;
  const group = await db.get('SELECT id, batch_id FROM review_group WHERE id = ?', [groupId]);
  if (!group) return;
  assert(group.batch_id === batchId, '评审组不存在或不属于本届次');
}

async function assertStageInBatch(batchId, stageId) {
  if (!stageId) return;
  const stage = await db.get('SELECT id FROM batch_stage WHERE id = ? AND batch_id = ?', [stageId, batchId]);
  assert(stage, '阶段不存在或不属于本届次');
}

async function assertProjectsInBatch(batchId, projectIds = []) {
  const ids = [...new Set((projectIds || []).map(id => clean(id, 32)).filter(Boolean))];
  if (!ids.length) return;
  const rows = await db.all(
    `SELECT id FROM project WHERE batch_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [batchId, ...ids]);
  assert(rows.length === ids.length, '所选评审对象不存在或不属于本届次');
}

/**
 * M3：缺失分/逾期分策略的枚举校验，dry-run 与正式 run 共用同一份判据（与 services/summary.mjs 内
 * runSummary 的校验同源，都取 paramDef 的 options）。空值表示"用届次参数默认"，交给 runSummary
 * 解析后再校验；显式传了非法值则在这里就 400，不再出现"试算 200 静默按 exclude、正式生成 400"。
 */
function assertPolicies({ missing_policy, overdue_policy } = {}) {
  for (const [value, paramKey] of [[missing_policy, 'summary_missing_policy'], [overdue_policy, 'summary_overdue_policy']]) {
    if (value === undefined || value === null || value === '') continue;
    const def = paramDef(paramKey);
    if (!def?.options?.includes(String(value))) {
      throw badRequest(`${def?.label || paramKey} 只能是：${def ? enumOptionsText(def) : '—'}，收到「${value}」`);
    }
  }
}

/** 汇总前预检：评委数、已提交数、版本一致性 */
r.get('/precheck/:batchId', admin, batchParamAccess, h(async (req, res) => {
  const batchId = clean(req.params.batchId, 32);
  const params = await getParams(batchId);
  const projects = await db.all(
    `SELECT p.id, p.recommend_seq, p.title, p.status,
            (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL) AS expert_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL AND t.status IN ('submitted','resubmitted')) AS submitted_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL AND t.status = 'needs_recheck') AS recheck_count
     FROM project p WHERE p.batch_id = ? ORDER BY p.recommend_seq, p.id`, [batchId]);
  /* 完整性口径：组内每位固定评委都必须完成分配给自己的全部评审对象——
     不再用"每个评审对象最少几位评委"这类数量下限判断 */
  const problems = [];
  for (const p of projects) {
    if (p.expert_count === 0) problems.push({ project_id: p.id, title: p.title, issue: '未分配任何评委' });
    if (p.recheck_count > 0 || p.submitted_count < p.expert_count) {
      problems.push({ project_id: p.id, title: p.title,
        issue: `本评审对象共派发 ${p.expert_count} 位评委，已提交 ${p.submitted_count} 份，尚有 ${p.expert_count - p.submitted_count} 位未完成，其中 ${p.recheck_count} 位需重评` });
    }
  }
  ok(res, { projects, problems, ready: problems.length === 0,
    params: { default_strategy: params.summary_strategy },
    /* 预检也要看得见去极值的实际效果：管理员按「预检没问题」就点生成快照，
       如果那时才会剩下 1 个分决定均分，这条提示来得太晚，所以在这里就按库里真实评委数算一遍 */
    jury: juryPlan(await juryPanelItems(batchId), {
      strategy: params.summary_strategy || 'plain_avg',
      drop_high: Number(params.summary_drop_high ?? 0), drop_low: Number(params.summary_drop_low ?? 0) }) });
}));

/** 实时评分：不生成快照、不等专家评完，按当前有效提交直接出数（缺的按"未评"如实展示） */
r.get('/live', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const groupId = clean(req.query.group_id, 32) || null;
  await assertGroupInBatch(batchId, groupId);
  ok(res, await liveScores({ batchId, groupId }));
}));

/**
 * 导出前的落后提醒（服务端判定，唯一出口）。
 *
 * 需求方 2026-10-20 的决定是「允许撤回打分 + 快照与实际不一致时提醒」，所以这条闸门：
 *   · 永远 200、永远 allow:true —— 不许 409 拦死，按快照导与按实时导都是合法动作；
 *   · 数字由服务端算（界面不许自己数差异），确认框要写的"3 项已变化、1 项被撤回未重交"就在这里成文；
 *   · 选错快照（别的届次 / 别的组）如实报 scope_mismatch，不悄悄按另一段范围比对。
 * 导出中心的一键导出与三条按快照出表在真正下载之前各调一次，导完仍照常放行。
 */
r.get('/export-guard', admin, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32) || null;
  const snapshotId = clean(req.query.snapshot_id, 32) || null;
  const groupId = clean(req.query.group_id, 32) || null;
  assert(batchId || snapshotId, '请指定届次或汇总快照');
  if (batchId) await assertBatchAccess(req.account, batchId);
  let scopeBatchId = batchId;
  if (snapshotId) {
    const snapshotBatchId = await assertResourceAccess(req.account, 'summary_snapshot', snapshotId);
    scopeBatchId = batchId || snapshotBatchId;
  }
  await assertGroupInBatch(scopeBatchId, groupId);
  ok(res, await exportGuard({ batchId, snapshotId, groupId }));
}));

/**
 * 「本组 N 位评委：去掉最高 X、最低 Y，剩 Z 个算分」——按库里实际评委数现算的读数与阻断判定。
 * 数字全部来自届次参数与 assign_task，界面（届次参数页、评分表页、汇总页）只渲染这一份，
 * 谁都不许自己按"通常三位评委"猜一个数。
 */
r.get('/jury-plan', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const groupId = clean(req.query.group_id, 32) || null;
  await assertGroupInBatch(batchId, groupId);
  const params = await getParams(batchId);
  const cfg = {
    strategy: clean(req.query.strategy, 32) || params.summary_strategy || 'plain_avg',
    drop_high: toStrictInt(req.query.drop_high, params.summary_drop_high ?? 0, '去掉最高分'),
    drop_low: toStrictInt(req.query.drop_low, params.summary_drop_low ?? 0, '去掉最低分'),
  };
  assertStrategy({ strategy: cfg.strategy, dropHigh: cfg.drop_high, dropLow: cfg.drop_low });
  ok(res, { batch_id: batchId, group_id: groupId, jury: juryPlan(await juryPanelItems(batchId, groupId), cfg) });
}));

/** 单项目试算（不落快照），用于汇总前核对 */
r.post('/dry-run', admin, batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  const groupId = clean(req.body?.group_id, 32) || null;
  const requestedStageId = clean(req.body?.stage_id, 32) || null;
  const projectIds = (req.body?.project_ids || []).map(x => clean(x, 32)).filter(Boolean);
  if (projectIds.length > 2000) throw badRequest('单次试算最多 2000 项评审对象');
  await assertGroupInBatch(batchId, groupId);
  await assertStageInBatch(batchId, requestedStageId);
  await assertProjectsInBatch(batchId, projectIds);
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  assert(batch, '届次不存在');
  const schema = await getBatchSchema(batchId);
  const params = await getParams(batchId);
  const requestedStrategy = req.body.strategy || schema.summary?.default_strategy || schema.summary?.strategy;
  if (isGenericSummaryStrategy(requestedStrategy)) {
    const stage = await resolveSummaryStage(batchId, requestedStageId);
    const overduePolicy = req.body.overdue_policy || params.summary_overdue_policy || 'exclude';
    const calc = await calculateGenericSummary({ batchId, groupId,
      stageId: stage?.id || null, cfg: { strategy: requestedStrategy, overdue_policy: overduePolicy } });
    const ids = new Set(projectIds);
    const rows = ids.size ? calc.rows.filter(r => ids.has(r.project_id)) : calc.rows;
    if (!rows.length) throw badRequest('所选范围在指定阶段没有可汇总的数据');
    return ok(res, { rows, cfg: { strategy: requestedStrategy, overdue_policy: overduePolicy }, qualitative: true, note: '定性汇总试算不生成快照、不写库' });
  }
  const stage = await resolveSummaryStage(batchId, requestedStageId);
  const stageId = stage?.id || null;
  assertStrategy({ strategy: req.body.strategy, dropHigh: req.body.drop_high, dropLow: req.body.drop_low });
  await assertSingleTemplate(batchId, stageId);
  const tplId = await summaryTemplateOf(batchId, stageId);
  if (!tplId) throw badRequest('本届次尚未启用评分表模板');
  const template = await loadTemplate(tplId);
  if (!template) throw badRequest('该阶段的评分模板已不存在，请重新配置后试算');
  const cfg = { strategy: req.body.strategy || params.summary_strategy || 'plain_avg',
    drop_high: toStrictInt(req.body.drop_high, params.summary_drop_high ?? 0, '去掉最高分'), drop_low: toStrictInt(req.body.drop_low, params.summary_drop_low ?? 0, '去掉最低分'),
    missing_policy: req.body.missing_policy || params.summary_missing_policy || 'exclude',
    overdue_policy: req.body.overdue_policy || params.summary_overdue_policy || 'exclude' };
  assertPolicies(cfg);                       // M3：试算也要挡住非法策略值
  const ids = projectIds;
  const where = ['p.batch_id = ?'];
  const args = [batchId];
  if (groupId) { where.push('l.group_id = ?'); args.push(groupId); }
  if (stageId) { where.push("COALESCE(l.stage_id,'legacy') = ?"); args.push(stageId); }
  if (ids.length) { where.push(`p.id IN (${ids.map(() => '?').join(',')})`); args.push(...ids); }
  const linkCondition = stageId ? 'l.stage_id = ?' : activeLinkCondition('p', 'l');
  const projects = await db.all(
    `SELECT p.* FROM project p LEFT JOIN project_group_link l ON l.project_id = p.id AND ${linkCondition}
      WHERE ${where.join(' AND ')} ORDER BY p.recommend_seq, p.id`, stageId ? [stageId, ...args] : args);
  if (!projects.length) throw badRequest('所选范围在指定阶段没有可汇总的评审对象');
  const rows = [];
  const bundle = await preloadSummaryBundle(projects.map(p => p.id), stageId);
  for (const p of projects) {
    const row = await collectProject({ batch, project: p, template, params, cfg, bundle, stageId });
    /* collectProject 只产出 project_id；试算表格在项目数超过前端预载的 200 项时会退回显示 ID。
       把查询时已有的名称/序号一并带上，快照行不存名称也能正确展示。 */
    row.title = p.title;
    row.recommend_seq = p.recommend_seq;
    rows.push(row);
  }
  if (cfg.overdue_policy === 'abort' && rows.some(r => r.overdue_abort)) {
    const hit = rows.filter(r => r.overdue_abort).map(r => r.project_id);
    throw conflict(`存在 ${hit.length} 项评审对象含逾期提交的评分，已按“逾期分中止”策略停止试算`, { project_ids: hit });
  }
  /* 名次必须与正式快照同一出口（1224 并列跳号、single 不排名）。
     前端原先按均分自己 map 名次，试算与快照会显示两套名次。 */
  const ranked = assignRanks(rows, { few_experts: fewExpertsOf(params) });
  ok(res, { rows: ranked, cfg, note: '试算不生成快照、不写库' });
}));

/** 正式汇总：生成快照 */
r.post('/run', admin, batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  const groupId = clean(req.body?.group_id, 32) || null;
  const stageId = clean(req.body?.stage_id, 32) || null;
  await assertGroupInBatch(batchId, groupId);
  await assertStageInBatch(batchId, stageId);
  assertPolicies(req.body);                  // M3：与 dry-run 共用校验，显式非法值在落库前就 400
  const out = await idempotent(req, async () => {
    const schema = await getBatchSchema(batchId);
    const requestedStrategy = req.body.strategy || schema.summary?.default_strategy || schema.summary?.strategy;
    if (isGenericSummaryStrategy(requestedStrategy)) {
      const stage = await resolveSummaryStage(batchId, stageId);
      const r2 = await runGenericSummary({ batchId, groupId,
        stageId: stage?.id || null, cfg: { strategy: requestedStrategy, overdue_policy: req.body.overdue_policy },
        actorId: req.account.id, requestId: req.get('x-request-id') || null });
      await audit(req, { action: 'summary.run', objectType: 'summary_snapshot', objectId: r2.snapshot_id, batchId, detail: { ...r2, cfg: req.body } });
      return r2;
    }
    const r2 = await runSummary({ batchId, groupId, stageId,
      cfg: { strategy: req.body.strategy, drop_high: req.body.drop_high, drop_low: req.body.drop_low,
        missing_policy: req.body.missing_policy, overdue_policy: req.body.overdue_policy },
      /* N-7：阻断口径的"我已知悉"由服务端在建快照前复核——没带 ack 就一行数据都不写 */
      ack: req.body.jury_ack === true || req.body.jury_ack === 'true',
      actorId: req.account.id, requestId: req.get('x-request-id') || null });
    await audit(req, { action: 'summary.run', objectType: 'summary_snapshot', objectId: r2.snapshot_id, batchId, detail: { ...r2, cfg: req.body } });
    return r2;
  });
  ok(res, out);
}));

r.get('/snapshots/:batchId', admin, batchParamAccess, h(async (req, res) => {
  const rows = await db.all(
    `SELECT s.*, g.name AS group_name, st.name AS stage_name, a.name AS calc_by_name,
            (SELECT COUNT(*) FROM summary_row r WHERE r.snapshot_id = s.id) AS row_count
     FROM summary_snapshot s LEFT JOIN review_group g ON g.id = s.group_id LEFT JOIN batch_stage st ON st.id = s.stage_id LEFT JOIN account a ON a.id = s.calc_by
     WHERE s.batch_id = ? ORDER BY s.calc_at DESC`, [clean(req.params.batchId, 32)]);
  /* 每份快照都带上"还与不与实际一致"（staleness）。允许撤回打分之后，这是唯一能回答
     "我手上这份汇总还是不是最新"的地方；`staleness=0` 供只要 id 清单的调用方跳过重算。
     一份清单只跑一次批量取行 + 每个「范围 × 口径」一份重算基准，不随快照份数线性加查询。 */
  const wantStaleness = req.query.staleness !== '0';
  const map = wantStaleness ? await snapshotStalenessForList(rows) : null;
  ok(res, { snapshots: map ? rows.map(s => ({ ...s, staleness: map.get(s.id) || null })) : rows,
    staleness_computed: wantStaleness });
}));

r.get('/snapshot/:id', admin, snapshotAccess, h(async (req, res) => {
  const snap = await db.get('SELECT s.*, b.name AS batch_name, b.review_end, st.name AS stage_name FROM summary_snapshot s JOIN batch b ON b.id = s.batch_id LEFT JOIN batch_stage st ON st.id=s.stage_id WHERE s.id = ?', [req.params.id]);
  if (!snap) throw notFound('汇总快照不存在');
  const rows = await db.all(
    `SELECT r.*, p.title, p.recommend_seq, p.category_code, p.recommend_unit, p.members_text, g.name AS group_name
     FROM summary_row r JOIN project p ON p.id = r.project_id LEFT JOIN project_group_link l ON l.project_id = p.id AND ${activeLinkCondition('p', 'l')}
     LEFT JOIN review_group g ON g.id = l.group_id WHERE r.snapshot_id = ? ORDER BY r.rank_no IS NULL, r.rank_no, p.recommend_seq, p.id`, [snap.id]);
  /* avg_total 为 NULL 表示"无可用评分/缺失"，Number(null)===0 会把它显示成 0 分，
     被误读为专家打了 0 分。保留 null，由前端渲染为"无可用专家总分"。 */
  ok(res, { snapshot: snap, staleness: await snapshotStaleness(snap.id), rows: rows.map(x => {
    /* detail_json 每行只解析一次。原先四个字段各写了一遍 j(x.detail_json, {})，
       同一列同一行被 JSON.parse 四次——几百行快照就是一两千次多余的解析。 */
    const d = j(x.detail_json, {});
    return {
      ...x, detail: d, result: j(x.result_json, null),
      /* 「这一行为什么没有名次」写在 detail 里（快照表没有单独的列），这里提到行上给界面直接用 */
      rank_note: d.rank_note || null,
      /* 界面要标"评委数少于本组名单"，缺了这两个数就只能让前端自己去猜 */
      expected_experts: d.expected_experts ?? null,
      short_panel: !!d.short_panel,
      /* 类别名称按代码现算给界面（库里不存这一列），快照行本身仍只带代码 */
      category_name: categoryName(x.category_code),
      avg_total: x.avg_total === null || x.avg_total === undefined ? null : Number(x.avg_total),
    };
  }) });
}));

r.post('/snapshot/:id/lock', admin, h(async (req, res) => {
  const batchId = await assertResourceAccess(req.account, 'summary_snapshot', req.params.id);
  const out = await lockSnapshot({ snapshotId: req.params.id, actorId: req.account.id });
  await audit(req, { action: 'summary.lock', objectType: 'summary_snapshot', objectId: req.params.id, batchId, detail: out });
  ok(res, out);
}));

r.post('/snapshot/:id/unlock', admin, h(async (req, res) => {
  const batchId = await assertResourceAccess(req.account, 'summary_snapshot', req.params.id);
  const reason = clean(req.body?.reason, 500);
  assert(reason, '解锁重算必须填写原因');
  const out = await unlockSnapshot({ snapshotId: req.params.id, reason, actorId: req.account.id });
  await audit(req, { action: 'summary.unlock', objectType: 'summary_snapshot', objectId: req.params.id, batchId, detail: { reason, ...out } });
  ok(res, out);
}));

/** 材料版本 vs 有效分版本一致性（汇总页提示哪些专家需重评） */
r.get('/version-gap/:batchId', admin, batchParamAccess, h(async (req, res) => {
  const batchId = clean(req.params.batchId, 32);
  const projects = await db.all('SELECT id, title, recommend_seq FROM project WHERE batch_id = ? ORDER BY recommend_seq, id', [batchId]);
  const gaps = [];
  /* 两条 SQL 取全届次，再在内存里按评审对象分组。原先是"每个评审对象两次查询"：
     几百项评审对象就是上千条语句，而 node:sqlite 是同步单连接——串行执行、逐条阻塞事件循环，
     汇总页每刷新一次都要付一遍这个钱。
     两条 WHERE 与逐条版完全同形（is_current = 1 / status = 'current' / 同一个 account JOIN），
     所以取到的行、比对结果与输出字段一字不变。 */
  const ids = projects.map(p => p.id);
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    const vers = await db.all(
      `SELECT project_id, material_id, ver_no FROM material_version WHERE is_current = 1 AND project_id IN (${ph})`, ids);
    /* 全部版本行（含历史）：判"这份分数还算不算"要看专家提交之后出现过哪几版，
       判据与汇总、导出共用同一个 `versionSetDrift`，这张"版本差异"清单才不会跟汇总表打架 */
    const allVers = await db.all(
      `SELECT project_id, material_id, ver_no, change_type FROM material_version WHERE project_id IN (${ph})`, ids);
    const subs = await db.all(
      `SELECT s.project_id, s.id, s.expert_id, s.ver_set_json, s.ver_no, a.name AS expert_name
       FROM review_submission s JOIN account a ON a.id = s.expert_id
       WHERE s.status = 'current' AND s.project_id IN (${ph})`, ids);
    const curByProject = new Map();
    for (const v of vers) {
      if (!curByProject.has(v.project_id)) curByProject.set(v.project_id, {});
      curByProject.get(v.project_id)[v.material_id] = v.ver_no;
    }
    const listByProject = new Map();
    for (const v of allVers) {
      if (!listByProject.has(v.project_id)) listByProject.set(v.project_id, []);
      listByProject.get(v.project_id).push(v);
    }
    const subsByProject = new Map();
    for (const s of subs) {
      if (!subsByProject.has(s.project_id)) subsByProject.set(s.project_id, []);
      subsByProject.get(s.project_id).push(s);
    }
    for (const p of projects) {
      const cur = curByProject.get(p.id) || {};
      for (const s of subsByProject.get(p.id) || []) {
        const drift = versionSetDrift(j(s.ver_set_json, {}), cur, listByProject.get(p.id) || []);
        if (drift) gaps.push({ project_id: p.id, title: p.title, recommend_seq: p.recommend_seq, expert: s.expert_name, submission_ver: s.ver_no, reason: drift });
      }
    }
  }
  ok(res, { gaps, count: gaps.length });
}));

export default r;
