import crypto from 'node:crypto';
import { db } from '../db/index.mjs';
import { newId, nowStr, js, j, clean, deadlinePassed } from '../lib/util.mjs';
import { effectiveEnd } from '../lib/review-time.mjs';
import { versionSetDrift } from './summary-calc.mjs';
import { badRequest, conflict } from '../lib/errors.mjs';
import { getBatchSchema } from './review-type.mjs';
import { getParams } from '../lib/params.mjs';
import { activeLinkCondition, effectiveStageTaskCondition } from './stage-context.mjs';

const GENERIC_STRATEGIES = new Set(['vote', 'recommendation', 'consensus']);
const ABSTAIN = new Set(['abstain', 'abstained', '弃权']);
const POSITIVE = new Set(['approve', 'approved', 'pass', 'passed', 'recommend', 'recommended', 'confirm', 'confirmed', '赞成', '通过', '推荐', '确认']);
const ph = n => Array.from({ length: n }, () => '?').join(',');

export const isGenericSummaryStrategy = value => GENERIC_STRATEGIES.has(String(value || ''));

function tally(values) {
  const out = {};
  for (const v of values) {
    const key = clean(v, 100) || '未填写';
    out[key] = (out[key] || 0) + 1;
  }
  return Object.entries(out).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN')).map(([value, count]) => ({ value, count }));
}

export async function calculateGenericSummary({ batchId, groupId = null, stageId = null, cfg = {}, runner = db, schema: providedSchema = null }) {
  const batch = await runner.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw badRequest('届次不存在');
  /* 归档只禁止"再生成/再锁定"，读取（快照落后判定、导出前核对、实时过程视图）仍要能算。
     写入闸门放在 runGenericSummary 与 lockSnapshot，不放在这个纯计算入口。 */
  const schema = providedSchema || await getBatchSchema(batchId);
  const strategy = String(cfg.strategy || schema.summary?.default_strategy || schema.summary?.strategy || 'recommendation');
  if (!isGenericSummaryStrategy(strategy)) throw badRequest(`不支持的定性汇总策略：${strategy}`);
  /* 能力白名单与类型声明必须同时满足：实现里有的策略不一定属于当前评审类型。
     历史配置没有 strategies 数组时维持原兼容口径；显式空数组则表示未声明任何定性策略。 */
  const declaredStrategies = schema.summary?.strategies;
  if (Array.isArray(declaredStrategies) && !declaredStrategies.includes(strategy)) {
    throw badRequest(`当前评审类型未声明定性汇总策略：${strategy}`);
  }
  const where = ['p.batch_id = ?'], args = [batchId];
  if (stageId) { where.push("COALESCE(l.stage_id,'legacy') = ?"); args.push(stageId); }
  if (groupId) { where.push('l.group_id = ?'); args.push(groupId); }
  where.push(`NOT EXISTS (SELECT 1 FROM stage_decision d JOIN batch_stage s ON s.id=d.stage_id
    WHERE d.project_id=p.id AND s.kind='qualification' AND d.outcome='reject')`);
  const linkCondition = stageId ? 'l.stage_id = ?' : activeLinkCondition('p', 'l');
  const projectArgs = stageId ? [stageId, ...args] : args;
  const projects = await runner.all(`SELECT p.*, l.group_id FROM project p LEFT JOIN project_group_link l ON l.project_id = p.id AND ${linkCondition} WHERE ${where.join(' AND ')} ORDER BY p.recommend_seq, p.id`, projectArgs);
  if (!projects.length) throw badRequest('本届次没有可汇总的评审对象');
  const ids = projects.map(p => p.id);
  const submissions = ids.length ? await runner.all(
    `SELECT s.id, s.project_id, s.expert_id, s.result_json, s.overall_grade, s.overall_opinion, s.submitted_at,
            s.ver_set_json, s.deadline_at_submit, t.group_id, t.status AS task_status,
            EXISTS (SELECT 1 FROM group_expert ge JOIN account a ON a.id=ge.expert_id AND a.status='active'
              WHERE ge.group_id = t.group_id AND ge.expert_id = t.expert_id) AS on_panel
       FROM review_submission s JOIN assign_task t ON t.id = s.task_id
      WHERE s.project_id IN (${ph(ids.length)}) AND s.status = 'current' AND t.status <> 'replaced' AND COALESCE(s.stage_id,'') = ?`, [...ids, stageId || '']) : [];
  const currentVers = ids.length ? await runner.all(`SELECT project_id, material_id, ver_no FROM material_version WHERE project_id IN (${ph(ids.length)}) AND is_current = 1`, ids) : [];
  const allVers = ids.length ? await runner.all(`SELECT project_id, material_id, ver_no, change_type FROM material_version WHERE project_id IN (${ph(ids.length)})`, ids) : [];
  /* 指定阶段时只能按该阶段的链接取窗口：再叠一层 activeLinkCondition 会在看历史阶段时
     只认当前活动阶段的链接，历史链接全部落空，逾期判定于是回落到届次截止，组/阶段提前收口失效。 */
  const windows = ids.length ? await runner.all(`SELECT l.project_id, g.review_end AS group_end, b.review_end AS batch_end, st.review_end AS stage_end
      FROM project_group_link l JOIN project p2 ON p2.id = l.project_id JOIN review_group g ON g.id = l.group_id
      JOIN batch b ON b.id = g.batch_id LEFT JOIN batch_stage st ON st.id = l.stage_id
      WHERE l.project_id IN (${ph(ids.length)}) AND ${stageId ? 'l.stage_id = ?' : activeLinkCondition('p2', 'l')}`,
      stageId ? [...ids, stageId] : ids) : [];
  const expectedRows = ids.length ? await runner.all(`SELECT t.project_id, COUNT(*) AS c FROM assign_task t
    JOIN group_expert ge ON ge.group_id=t.group_id AND ge.expert_id=t.expert_id
    JOIN account a ON a.id=t.expert_id AND a.status='active'
    WHERE t.project_id IN (${ph(ids.length)}) AND COALESCE(t.stage_id,'')=? AND t.status <> 'replaced'
      AND ${effectiveStageTaskCondition('t')}
    GROUP BY t.project_id`, [...ids, stageId || '']) : [];
  const expectedByProject = new Map(expectedRows.map(r => [r.project_id, Number(r.c || 0)]));
  const curByProject = new Map(), allByProject = new Map(), endByProject = new Map();
  for (const v of currentVers) { if (!curByProject.has(v.project_id)) curByProject.set(v.project_id, {}); curByProject.get(v.project_id)[v.material_id] = v.ver_no; }
  for (const v of allVers) { if (!allByProject.has(v.project_id)) allByProject.set(v.project_id, []); allByProject.get(v.project_id).push(v); }
  for (const w of windows) endByProject.set(w.project_id, effectiveEnd(w.group_end, w.batch_end, w.stage_end));
  const overduePolicy = String(cfg.overdue_policy || 'exclude');
  if (!['exclude', 'include', 'abort'].includes(overduePolicy)) throw badRequest(`不支持的逾期分策略：${overduePolicy}`);
  const overdueHits = [];
  /* 被口径排除的提交也要留档：过程视图要能回答"这位评委明明交了，为什么还显示未评"。
     只把可用提交放进 detail.submissions 会让 liveScores 把他算成 pending、催办名单点名到人，
     而实际上他的票只是因材料更新/逾期/名单变更不计入。 */
  const excluded = [];
  const usable = submissions.filter(s => {
    const recommendation = clean(s.overall_grade || j(s.result_json, {})?.recommendation, 100) || null;
    const end = s.deadline_at_submit || endByProject.get(s.project_id) || batch.review_end;
    const overdue = deadlinePassed(end, s.submitted_at);
    let reason = null;
    if (Number(s.on_panel) !== 1) reason = '该专家已不在本组评委名单，或账号已停用，意见不计入';
    else if (versionSetDrift(j(s.ver_set_json, {}), curByProject.get(s.project_id) || {}, allByProject.get(s.project_id) || [])) {
      reason = '材料已实质更新，该意见需重评后才计入';
    } else if (overdue) {
      if (overduePolicy === 'abort') overdueHits.push(s.project_id);
      if (overduePolicy !== 'include') reason = `逾期提交（截止 ${end}），按策略排除`;
    }
    if (reason) { excluded.push({ s, recommendation, reason }); return false; }
    return true;
  });
  if (overduePolicy === 'abort' && overdueHits.length) {
    throw conflict(`存在 ${new Set(overdueHits).size} 项评审对象含逾期提交的评分，已按“逾期分中止”策略停止定性汇总`, { project_ids: [...new Set(overdueHits)] });
  }
  const usableIds = new Set(usable.map(s => s.id));
  const byProject = new Map();
  for (const s of usable) {
    if (!byProject.has(s.project_id)) byProject.set(s.project_id, []);
    byProject.get(s.project_id).push(s);
  }
  const excludedByProject = new Map();
  for (const x of excluded) {
    if (!excludedByProject.has(x.s.project_id)) excludedByProject.set(x.s.project_id, []);
    excludedByProject.get(x.s.project_id).push({
      submission_id: x.s.id, expert_id: x.s.expert_id, recommendation: x.recommendation, reason: x.reason,
    });
  }
  const rows = projects.map(p => {
    const list = byProject.get(p.id) || [];
    const recommendations = list.map(s => clean(s.overall_grade || j(s.result_json, {})?.recommendation, 100)).filter(Boolean);
    const counts = tally(recommendations);
    const decisive = counts.filter(x => !ABSTAIN.has(String(x.value).toLowerCase()));
    const abstained = counts.filter(x => ABSTAIN.has(String(x.value).toLowerCase())).reduce((n, x) => n + x.count, 0);
    const expected = expectedByProject.get(p.id) || 0;
    const tied = !!decisive[0] && !!decisive[1] && decisive[0].count === decisive[1].count;
    let result;
    const summaryCfg = schema.summary || {};
    if (strategy === 'consensus') {
      const consensusCfg = summaryCfg.consensus || {};
      const ratio = Number(consensusCfg.min_agree_ratio ?? 1);
      const denominator = consensusCfg.denominator === 'assigned' ? expected : list.length;
      const leading = tied ? null : decisive[0] || null;
      const agreed = !!leading && POSITIVE.has(String(leading.value).toLowerCase()) && denominator > 0 && leading.count / denominator + 1e-12 >= ratio;
      result = { strategy, consensus: agreed ? leading.value : null, needs_discussion: !agreed || tied, counts,
        submitted: list.length, abstained, expected, denominator, min_agree_ratio: ratio, leading };
    } else {
      const voteCfg = summaryCfg.vote || {};
      const quorum = Number(voteCfg.quorum ?? 1);
      const quorumRatio = Number(voteCfg.quorum_ratio ?? 0);
      const required = Math.max(quorum, Math.ceil(expected * quorumRatio));
      const threshold = voteCfg.threshold === undefined ? null : Number(voteCfg.threshold);
      const leading = tied ? null : decisive[0] || null;
      const hasQuorum = list.length >= required;
      const denominator = voteCfg.denominator === 'assigned' ? expected : decisive.reduce((n, x) => n + x.count, 0);
      const ratio = leading && denominator ? leading.count / denominator : 0;
      const positive = !!leading && POSITIVE.has(String(leading.value).toLowerCase());
      const passed = threshold === null ? null : positive && !tied && hasQuorum && ratio + 1e-12 >= threshold;
      result = { strategy, counts, submitted: list.length, abstained, expected, quorum, required_quorum: required,
        denominator, leading, threshold, passed, tied,
        needs_discussion: tied || !hasQuorum || !positive || (threshold !== null && !passed) };
    }
    return { project_id: p.id, title: p.title, recommend_seq: p.recommend_seq, rank_no: null, avg_total: null, band: result.consensus || result.leading?.value || null,
      expert_count: list.length, used_count: list.length, detail: {
        submissions: list.map(s => ({ submission_id: s.id, expert_id: s.expert_id, recommendation: s.overall_grade || j(s.result_json, {})?.recommendation || null })),
        excluded_submissions: excludedByProject.get(p.id) || [],
      }, result };
  });
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
    batch: batch.id, group: groupId, stage: stageId, strategy, overdue_policy: overduePolicy,
    projects: projects.map(p => p.id).sort(), expected: expectedRows.map(r => [r.project_id, Number(r.c)]).sort(),
    materials: [
      currentVers.map(v => [v.project_id, v.material_id, v.ver_no]).sort(),
      allVers.map(v => [v.project_id, v.material_id, v.ver_no, v.change_type]).sort(),
    ],
    windows: windows.map(w => [w.project_id, effectiveEnd(w.group_end, w.batch_end, w.stage_end)]).sort(),
    submissions: submissions.map(s => [s.id, s.project_id, s.expert_id, s.result_json, s.overall_grade, s.task_status, Number(s.on_panel), usableIds.has(s.id)]).sort(),
    config: schema.config_hash || schema.hash,
  })).digest('hex');
  return { batch, schema, strategy, overdue_policy: overduePolicy, rows, fingerprint, scopeKey: `${batchId}:${stageId || 'legacy'}:${groupId || 'all'}` };
}

export async function runGenericSummary({ batchId, groupId = null, stageId = null, cfg = {}, actorId = null, requestId = null }) {
  /* 归档届次只能回看：生成快照会改动状态与结果，必须在写入口挡下（计算入口对读请求仍开放）。 */
  const batchRow = await db.get('SELECT status FROM batch WHERE id = ?', [batchId]);
  if (!batchRow) throw badRequest('届次不存在');
  if (batchRow.status === 'archived') throw badRequest('届次已归档，不能重新汇总');
  if (!stageId) {
    const active = await db.get("SELECT id FROM batch_stage WHERE batch_id=? AND status='active' ORDER BY ordinal LIMIT 1", [batchId]);
    const last = await db.get('SELECT id FROM batch_stage WHERE batch_id=? ORDER BY ordinal DESC, round_no DESC LIMIT 1', [batchId]);
    stageId = active?.id || last?.id || null;
  }
  const params = await getParams(batchId);
  const resolvedCfg = { ...cfg, overdue_policy: cfg.overdue_policy || params.summary_overdue_policy || 'exclude' };
  const calc = await calculateGenericSummary({ batchId, groupId, stageId, cfg: resolvedCfg });
  const { batch, schema, strategy, overdue_policy: overduePolicy, rows, fingerprint, scopeKey } = calc;
  const snapshotId = newId();
  let seq = 0;
  await db.tx(async t => {
    const latest = await calculateGenericSummary({ batchId, groupId, stageId, cfg: resolvedCfg, runner: t, schema });
    if (latest.fingerprint !== fingerprint) throw conflict('生成期间评审数据已变化，请重新生成快照');
    /* 序号按「同一届次 + 同一阶段 + 同一范围（组/整届）」独立编号。
       这里不能写 COALESCE(group_id, ?) 再把组号当兜底值：整届快照的 group_id 为 NULL 时
       会被折叠成当前组号，组快照的序号于是混进了整届快照的号，编号不连续。 */
    const seqRow = await t.get('SELECT COALESCE(MAX(seq_no),0) AS m FROM summary_snapshot WHERE batch_id = ? AND COALESCE(stage_id,\'\') = ? AND COALESCE(group_id,\'\') = ?',
      [batchId, stageId || '', groupId || '']);
    seq = Number(seqRow?.m || 0) + 1;
    const tpl = await t.get("SELECT id, total_score FROM score_template WHERE batch_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", [batchId]);
    await t.run(`INSERT INTO summary_snapshot (id, batch_id, group_id, seq_no, strategy, drop_high, drop_low,
      missing_policy, overdue_policy, locked, row_count, template_id, template_total, calc_by, calc_at, request_id,
      stage_id, strategy_version, config_json, input_hash, scope_key)
      VALUES (?,?,?,?,?,0,0,'exclude',?,0,?,?,?,?,?,?,?,?,?,?,?)`, [
      snapshotId, batchId, groupId, seq, strategy, overduePolicy, rows.length, tpl?.id || null, tpl ? Number(tpl.total_score) || 0 : null,
      actorId, nowStr(), requestId, stageId, 1, js({ strategy, overdue_policy: overduePolicy, source: schema.config_hash }), fingerprint, scopeKey,
    ]);
    for (const r of rows) {
      await t.run('INSERT INTO summary_row (id, snapshot_id, project_id, rank_no, avg_total, band, expert_count, used_count, detail_json, result_json) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [newId(), snapshotId, r.project_id, r.rank_no, r.avg_total, r.band, r.expert_count, r.used_count, js(r.detail), js(r.result)]);
    }
  });
  return { snapshot_id: snapshotId, seq_no: seq, rows: rows.length, strategy, overdue_policy: overduePolicy, qualitative: true, input_hash: fingerprint };
}
