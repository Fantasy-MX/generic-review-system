import { db } from '../db/index.mjs';
import { newId, nowStr, normTime, j, js, toStrictNum, deadlinePassed, sha256 } from '../lib/util.mjs';
import { windowOf } from '../lib/review-time.mjs';
import { badRequest, notFound, conflict } from '../lib/errors.mjs';
import { loadTemplate } from './scoring.mjs';
import { bandOf, checkDiscrimination, assignedCount } from './discrimination.mjs';
import { getParams } from '../lib/params.mjs';
import { currentVersionSet, stalenessForProject } from './summary.mjs';
import { assertTaskMove, moveProject, SUBMITTED_STATES, OPEN_STATES } from './states.mjs';
import { getBatchSchema } from './review-type.mjs';
import { activeLinkCondition, activeStageTaskCondition, getCurrentStage } from './workflow.mjs';
import { normalizeReviewResponse, templateSnapshot } from './review-response.mjs';
import { checkAvoidance } from './avoidance.mjs';

/**
 * 待评列表的排序口径，只写一次：需重评 → 待评审 → 进行中 → 已提交，同档内按组内序号，
 * 序号并列时再按评审对象 id 收口。组内序号（project_group_link.ordinal）只在组内有意义，
 * 因此先按组聚拢再按组内序号排；未分组的任务（历史脏数据）落在最后。
 * 组的先后用 `review_group.ordinal`（管理员在「建组并归组」里拖出来的组顺序，需求 §9.4），
 * 没编号的组退化为组名；这条常量是三处查询唯一的排序口径，前端只许照它下发的字段排。
 * 列表页与工作台"第 N / 共 M 项"必须读同一份排序，否则界面会说错自己排在第几个、
 * 上一条/下一条也会跳反——这类"两处各写一个 ORDER BY"正是分叉的开始。
 * 用这一条常量的查询必须把任务自己的组以别名 `g` 连上（`LEFT JOIN review_group g ON g.id = t.group_id`）。
 */
export const TASK_ORDER_BY = `ORDER BY CASE t.status WHEN 'needs_recheck' THEN 0 WHEN 'pending' THEN 1 WHEN 'in_progress' THEN 2 ELSE 3 END, CASE WHEN g.ordinal IS NULL THEN 1 ELSE 0 END, g.ordinal, g.name, CASE WHEN lg.ordinal IS NULL THEN 1 ELSE 0 END, lg.ordinal, p.id`;

/**
 * 本条任务在"本人本届次全部待评列表"里的位置（工作台的第 N / 共 M、上一条/下一条、跳到下一个未评）。
 * 只查本人任务，评分隔离与列表一致；被替换掉的任务与列表一样排除。
 */
export async function taskPosition({ expertId, batchId, taskId }) {
  const rows = await db.all(
    `SELECT t.id AS task_id, t.status, p.title, p.recommend_seq, lg.ordinal AS group_seq, g.ordinal AS group_order
       FROM assign_task t JOIN project p ON p.id = t.project_id
       LEFT JOIN project_group_link lg ON lg.project_id = p.id AND ${activeLinkCondition('p', 'lg')}
       LEFT JOIN review_group g ON g.id = t.group_id
      WHERE t.expert_id = ? AND t.batch_id = ? AND t.active_key IS NOT NULL AND t.status <> 'replaced' AND ${activeStageTaskCondition('t')}
      ${TASK_ORDER_BY}`, [expertId, batchId]);
  const idx = rows.findIndex(r => r.task_id === taskId);
  if (idx < 0) return null;
  const before = rows.slice(0, idx);
  const after = rows.slice(idx + 1);
  const openElsewhere = rows.filter((r, i) => i !== idx && OPEN_STATES.has(r.status));
  /* "下一个没评完的"优先取本条之后的，取不到就回头找——专家评到一半想补评前面漏的那项 */
  const nextOpen = after.find(r => OPEN_STATES.has(r.status)) || openElsewhere[0] || null;
  return {
    index: idx + 1, total: rows.length,
    prev: before.length ? { task_id: before[before.length - 1].task_id, title: before[before.length - 1].title } : null,
    next: after.length ? { task_id: after[0].task_id, title: after[0].title } : null,
    next_open: nextOpen ? { task_id: nextOpen.task_id, title: nextOpen.title } : null,
    open_left: openElsewhere.length,
    submitted_count: rows.filter(r => !OPEN_STATES.has(r.status)).length,
  };
}

/** 载入本人评分表（评分隔离：只按 expert_id 过滤，任何越权访问直接 403） */
/** 单任务与汇总表共用的推荐意见选项：阶段配置优先，其次类型配置，最后按阶段给默认值。 */
function recommendationOptionsOf(stage, schema, template) {
  const stageKind = stage?.kind || 'review';
  const defaultOptions = stageKind === 'vote' ? ['approve', 'reject', 'abstain']
    : stageKind === 'confirmation' ? ['confirm', 'return'] : ['recommend', 'not_recommend'];
  const stageConfig = j(stage?.config_json, {});
  const configured = Array.isArray(stageConfig.options) && stageConfig.options.length
    ? stageConfig.options
    : (stageKind === 'review' ? (schema.summary?.recommendation?.options || defaultOptions) : defaultOptions);
  return configured.map(v => typeof v === 'string' ? v : v?.value).filter(Boolean);
}

export async function loadSheet(taskId, expertId, runner = db) {
  const task = await runner.get('SELECT * FROM assign_task WHERE id = ? AND expert_id = ?', [taskId, expertId]);
  if (!task) throw notFound('评审任务不存在或不属于你');
  if (task.status === 'replaced') throw conflict('该任务已被替换，无需继续评审');
  const sheet = await runner.get('SELECT * FROM review_sheet WHERE task_id = ?', [taskId]);
  if (!sheet) throw notFound('评分表尚未生成，请联系管理员');
  const tpl = await loadTemplate(sheet.template_id);
  const project = await runner.get('SELECT * FROM project WHERE id = ?', [task.project_id]);
  if (!project) throw notFound('评分表对应的评审对象已删除，请刷新后重试');
  const batch = await runner.get('SELECT * FROM batch WHERE id = ?', [task.batch_id]);
  if (!batch) throw conflict('评分表对应的届次已删除，请刷新后重试');
  if (!tpl) throw conflict('评分表使用的模板已删除，请联系管理员');
  /* 本组评审窗口：分组可以比届次更早或更晚收口（邀请时间不同），专家端的闸门必须按组判。
     组上没填就沿用届次——读取口径只走 windowOf 这一处。 */
  const group = task.group_id
    ? await runner.get('SELECT id, name, review_start, review_end FROM review_group WHERE id = ?', [task.group_id])
    : null;
  const stage = task.stage_id ? await runner.get('SELECT * FROM batch_stage WHERE id=?', [task.stage_id]) : null;
  const win = windowOf(group, batch, stage);
  const draft = j(sheet.draft_json, {});

  // 本人历史提交（含被替换版本）—— 不返回任何其他专家的分数或意见
  const mine = await runner.all(
    `SELECT s.*, (SELECT COUNT(*) FROM review_item i WHERE i.submission_id = s.id) AS item_count
     FROM review_submission s WHERE s.sheet_id = ? ORDER BY s.ver_no DESC`, [sheet.id]);

  const materials = await runner.all(
    "SELECT m.id, m.kind, m.name, m.sort, v.id AS version_id, v.ver_no, v.ext, v.file_name, v.size_bytes, v.change_type, v.change_note, v.created_at AS version_at FROM material m LEFT JOIN material_version v ON v.material_id = m.id AND v.is_current = 1 WHERE m.project_id = ? AND m.status = 'active' ORDER BY m.sort, m.name",
    [task.project_id]);

  const cur = mine.find(m => m.status === 'current') || null;
  const schema = await getBatchSchema(batch.id);
  /* 满分未配置时不再兜底 100：validateTotal 会拒绝这样的表，
     这里把原始值原样下发并置 valid:false，由界面提示去「评分表」把满分填好。 */
  const rawMax = tpl?.tpl?.total_score;
  const maxNum = Number(rawMax);
  const scaleValid = Number.isFinite(maxNum) && maxNum > 0;
  const stageKind = stage?.kind || 'review';
  const recommendationOptions = recommendationOptionsOf(stage, schema, tpl);

  return {
    task, sheet_id: sheet.id, template: tpl, project, batch, schema, stage,
    response_mode: ['qualification', 'vote', 'confirmation'].includes(stageKind) ? 'qualitative' : (tpl?.tpl?.response_mode || 'total_only'),
    recommendation_options: recommendationOptions,
    draft, materials,
    current: cur,
    // 指标项不再分项打分，仅作为评分参考维度回传给前端展示
    reference_indicators: tpl.indicators.map(i => ({
      code: i.code, name: i.name, weight: Number(i.weight ?? 0), max_score: Number(i.max_score ?? 0), guide: i.guide || '',
    })),
    score_scale: { min: 0, max: scaleValid ? maxNum : rawMax, unit: '分', valid: scaleValid },
    history: mine.map(m => ({ id: m.id, ver_no: m.ver_no, status: m.status, total_score: m.total_score,
      overall_grade: m.overall_grade, submitted_at: m.submitted_at, origin: m.origin, note: m.note })),
    bands: tpl.bands, deadline: win.end, deadline_start: win.start, deadline_from_group: win.from_group,
    group: group ? { id: group.id, name: group.name } : null,
    expired: deadlinePassed(win.end),
  };
}

/**
 * 单条任务的实际截止（按组，组空则回落到届次）。写入口统一走这里，避免各写一遍 SQL。
 * `runner` 传事务句柄时读的是事务内的那份窗口——提交落库要钉住"那一刻的截止"，见 submitMany。
 */
async function taskWindow(task, runner = db) {
  const [batch, group, stage] = await Promise.all([
    runner.get('SELECT status, review_start, review_end FROM batch WHERE id = ?', [task.batch_id]),
    task.group_id ? runner.get('SELECT status, review_start, review_end FROM review_group WHERE id = ?', [task.group_id]) : null,
    task.stage_id ? runner.get('SELECT review_start, review_end FROM batch_stage WHERE id = ?', [task.stage_id]) : null,
  ]);
  return { ...windowOf(group, batch, stage), batch_status: batch?.status || '', group_status: group?.status || '' };
}

/** 写入口统一闸门：当前阶段、生效任务、组状态与评审窗口必须在同一事务内复核。 */
async function assertTaskWritable(task, runner = db) {
  const live = await runner.get('SELECT * FROM assign_task WHERE id = ? AND expert_id = ?', [task.id, task.expert_id]);
  if (!live || !live.active_key || live.status === 'replaced') throw conflict('该任务已失效或被替换，不能继续修改');
  const avoidance = await checkAvoidance(live.project_id, live.expert_id);
  if (!avoidance.passed) throw conflict(`回避关系已变化，不能继续评分：${avoidance.reasons.map(r => r.reason).join('；')}`, { avoidance: avoidance.reasons });
  const win = await taskWindow(live, runner);
  if (win.batch_status === 'archived') throw conflict('届次已归档，不能继续修改评分');
  if (win.group_status === 'closed') throw conflict('本评审组已关闭，不能继续修改评分');
  const stage = await getCurrentStage(live.batch_id, runner);
  if (String(live.stage_id || '') !== String(stage?.id || '')) throw conflict('该任务所属评审阶段已结束，不能再提交或修改');
  /* 只有届次已正式进入评审中才启用开始时间闸；未开评的 legacy 夹具仍可按原契约构造/提交任务。
     阶段闸与组关闭闸不受此兼容分支影响。 */
  if (win.batch_status === 'reviewing' && win.start && normTime(nowStr()) < normTime(win.start)) throw conflict(`评审尚未开始（开始时间 ${win.start}）`);
  if (deadlinePassed(win.end)) throw conflict(`${win.from_group ? '本组' : ''}评审已于 ${win.end} 截止，不能再修改`);
  return win;
}

/**
 * 百分制整体打分：专家只给一个总分（0~模板满分）。
 * 指标项（科学性/创新性/实效性/推广性）不再分项打分，仅作为评分参考提示展示。
 */
function validateTotal({ raw, totalScore }) {
  /* 只接受真正的数值：Number('')=0、Number(true)=1、Number([88])=88，
     用 toNum 会让"界面漏传/串类型"的分数静默变成 0 分或 1 分并作为有效分进入汇总。 */
  const v = toStrictNum(raw);
  if (v === null) {
    const empty = raw === null || raw === undefined || raw === '' || (typeof raw === 'string' && !raw.trim());
    if (empty) return { error: '请填写总分' };
    if (typeof raw === 'number') return { error: '总分不是有效数字，请重新填写' };
    return { error: `总分必须是数字，当前「${String(raw).slice(0, 20)}」不是` };
  }
  /* 上限只认模板自己配的满分，**不再"读不出来就当 100"**：原先 `Number(totalScore) || 100`
     在满分被配成 0/空时会静默按 100 校验，专家填 120 被拒、而这张表其实允许 120——
     分数上限这种事一旦猜错就是"合法评分被挡在门外"或"越界分混进汇总"，必须指名让人去改配置
     （与届次参数「尚未配置就 400 并告诉你去哪填」同一条口径）。 */
  const max = Number(totalScore);
  if (!Number.isFinite(max) || max <= 0) {
    return { error: '本评审表的满分未配置或不是大于 0 的数值，无法校验总分；请到「届次与参数 → ② 评分表」把满分填好再提交' };
  }
  if (v < 0 || v > max) return { error: `总分需在 0~${max} 之间，当前 ${v}` };
  return { value: Math.round(v * 100) / 100 };
}

/**
 * "专家已确认过提示"这一个事实的**唯一判据**：布尔 true 与字符串 'true' 都算（界面上送的是
 * 复选框的布尔值，而表单序列化、脚本重放与某些网关改写都可能把它变成字符串）。
 * 单条提交与整屏批量提交必须用同一个判据——两处各写一遍 `=== true` / `=== true || === 'true'`
 * 就会有一条通道把专家的"我确认无误"静默吞掉，让他对着同一个提示反复点。
 */
export const isAck = v => v === true || v === 'true' || v === 1 || v === '1';

/**
 * 草稿里"只属于专家自己"的那一页便利贴。
 * 口径：note 存在 draft_json.note 里，随草稿自动暂存，**只有本人看得到**——
 *   · 不写进 review_submission，所以汇总、快照、任何管理端接口与任何导出都不含它；
 *   · 提交与撤回都不清空它（评完还想回头看看自己当时怎么想的，正是这条最有用）；
 *   · 其它调用方（比如汇总表页的批量暂存）不带 note 字段时，保留原值而不是抹掉。
 */
const NOTE_MAX = 2000;
const pickNote = (incoming, existing) => (incoming === undefined ? String(existing ?? '') : String(incoming ?? '')).slice(0, NOTE_MAX);

/** 暂存草稿：与正式提交严格分离，草稿不进入汇总 */
export async function saveDraft({ taskId, expertId, draft }) {
  const task = await db.get('SELECT * FROM assign_task WHERE id = ? AND expert_id = ?', [taskId, expertId]);
  if (!task) throw notFound('评审任务不存在或不属于你');
  if (SUBMITTED_STATES.has(task.status)) throw conflict('已提交，若需修改请先撤回');
  /* 截止约束必须落在服务端：前端虽已禁用"暂存草稿"，但直接调接口若不放行，
     截止时间就只是界面装饰（需求 §5.5 与 §八 要求时限一到即关闭全部改动入口）。 */
  await assertTaskWritable(task);
  const sheet = await db.get('SELECT * FROM review_sheet WHERE task_id = ?', [taskId]);
  if (!sheet) throw notFound('评分表尚未生成');
  const tpl = await loadTemplate(sheet.template_id);
  const mode = String(tpl?.tpl?.response_mode || 'total_only');
  let total = draft?.total_score;
  if (total === undefined) total = draft?.items?.__total?.score;      // 兼容旧草稿结构
  if (mode === 'total_only' && total !== null && total !== undefined && total !== '') {
    const chk = validateTotal({ raw: total, totalScore: tpl.tpl.total_score });
    if (chk.error) throw badRequest(chk.error);
    total = chk.value;
  } else total = total === null || total === undefined || total === '' ? null : total;
  const payloadBase = { total_score: total, overall_opinion: String(draft?.overall_opinion ?? '').slice(0, 5000),
    overall_grade: draft?.overall_grade ?? null,
    items: Array.isArray(draft?.items) ? draft.items.slice(0, 200) : [],
    result: draft?.result && typeof draft.result === 'object' ? draft.result : {},
    recommendation: draft?.recommendation ?? null };
  /* **读—改—写必须在一个临界区里**（RSI 第 2 轮）。界面有两条各自独立节流的写通道打在同一个
     draft_json 上：分数/意见每 2 秒自动暂存、便签 1.2 秒无输入就存。原先"先 SELECT 再 UPDATE"
     是两条排队语句，中间夹着一个 await，另一条通道的写正好能插进来：
       便签请求读到 {total:80} → 草稿请求写 {total:81} → 便签写 {total:80, note:新} 
     结果是**专家刚改的 81 分被便签抹回 80**，界面上看不出任何异常，提交时才以那份草稿为准。
     同一个道理适用于 `pending → in_progress`：它原先按**事务外读到的旧状态**盲写，
     专家在另一个标签页提交完之后，这条 UPDATE 会把任务从「已提交」打回「进行中」，
     而分数版本还是 current——看板、撤回按钮与汇总数字立刻互相对不上。
     现在整段进 tx，并且把状态推进写成"只在仍是 pending 时才改"的条件更新（单条原子语句）。 */
  return await db.tx(async t => {
    /* 事务内重读任务状态：事务外那次检查到真正写入之间，专家可能在另一个标签页提交了。
       已提交的任务草稿禁改（要先撤回），这里按库里的最新状态再挡一次，
       与 submitMany / withdraw 的临界区口径一致。 */
    const liveStatus = await t.get('SELECT status FROM assign_task WHERE id = ?', [taskId]);
    if (SUBMITTED_STATES.has(liveStatus?.status)) throw conflict('已提交，若需修改请先撤回');
    /* 事务内用最新窗口复检：事务外那次判定到真正写入之间，管理员可能刚把截止改早 */
    await assertTaskWritable(task, t);
    const row = await t.get('SELECT draft_json FROM review_sheet WHERE id = ?', [sheet.id]);
    const latest = j(row?.draft_json, {});
    const payload = { ...payloadBase, note: pickNote(draft?.note, latest?.note) };
    const now = nowStr();
    await t.run('UPDATE review_sheet SET draft_json = ?, last_saved_at = ?, updated_at = ? WHERE id = ?',
      [js(payload), now, now, sheet.id]);
    await t.run("UPDATE assign_task SET status = 'in_progress' WHERE id = ? AND status = 'pending'", [taskId]);
    const after = await t.get('SELECT status FROM assign_task WHERE id = ?', [taskId]);
    return { saved_at: now, task_status: after?.status || task.status };
  });
}

/**
 * 单独保存"自己的便签"：走独立入口，而不是夹在草稿保存里。
 * 理由有两条，都跟这条功能的本意有关：
 *   ① 已提交的任务草稿是禁改的（要先撤回），但评完之后随手记一笔"回头再看第几页"恰恰最常用，
 *      分开之后这条不受"已提交只读"的限制，也绝不可能借它改到分数与意见；
 *   ② 分数草稿每 2 秒自动暂存一次，便签跟着一起写会白白多打接口。
 * 只覆盖 note 一个键，其余草稿内容原样留着；截止之后与其他写入口一样关闭。
 */
export async function saveNote({ taskId, expertId, note }) {
  const task = await db.get('SELECT * FROM assign_task WHERE id = ? AND expert_id = ?', [taskId, expertId]);
  if (!task) throw notFound('评审任务不存在或不属于你');
  await assertTaskWritable(task);
  const sheet = await db.get('SELECT * FROM review_sheet WHERE task_id = ?', [taskId]);
  if (!sheet) throw notFound('评分表尚未生成');
  /* 与 saveDraft 同一个临界区理由（见那一段的注释）：便签只覆盖 note 一个键，
     但"读整份草稿 → 换掉 note → 写回"这三步如果在事务外做，就会把同期落库的分数/意见一起抹掉。
     读最新草稿必须放进事务里，写的才是"别人刚写的那一份 + 我的 note"。 */
  return await db.tx(async t => {
    await assertTaskWritable(task, t);
    const row = await t.get('SELECT draft_json FROM review_sheet WHERE id = ?', [sheet.id]);
    const payload = { ...j(row?.draft_json, {}), note: String(note ?? '').slice(0, NOTE_MAX) };
    const now = nowStr();
    await t.run('UPDATE review_sheet SET draft_json = ?, updated_at = ? WHERE id = ?', [js(payload), now, sheet.id]);
    return { saved_at: now, note_chars: payload.note.length };
  });
}

/**
 * 正式提交（支持单条与整屏批量）。
 * 关键约束：
 *   1) 唯一有效分：本任务旧的 current 版本降级为 history，新版本占位 current_key
 *   2) 绑定材料版本集：写入 ver_set_json，汇总时据此判断"最新确认版本"
 *   3) 区分度：命中 block 拒绝、命中 warn 需 acknowledged=true 才能提交
 *   4) 截止时间内可撤回再修改，修订进入 review_revision
 */
export async function submitMany({ taskId, expertId, totalScore, overallOpinion, overallGrade, recommendation = null, acknowledged = false, items = [], result = null, payload = null, requestId = null }) {
  const ctx = await loadSheet(taskId, expertId);
  const { sheet_id, template, task, batch } = ctx;
  await assertTaskWritable(task);

  const mode = String(ctx.response_mode || 'total_only');
  const decisionStage = ['qualification', 'vote', 'confirmation'].includes(ctx.stage?.kind);
  const responseTemplate = decisionStage ? { ...ctx.template, tpl: { ...ctx.template.tpl, response_mode: 'qualitative', total_score: 0 }, indicators: [], bands: [] } : ctx.template;
  let total, grade, responseItems = [], responseResult = null;
  let extra = [], disc = { level: 'ok', hits: [], advice: '', stats: {} }, discParams = null;
  if (mode === 'total_only') {
    const chk = validateTotal({ raw: totalScore, totalScore: template.tpl.total_score });
    if (chk.error) throw badRequest(chk.error);
    total = chk.value;
    const autoBand = await bandOf(template.tpl.id, total);
    grade = autoBand ? autoBand.name : (overallGrade || null);
    const bandIssue = autoBand || grade === null ? null
      : { key: 'band_range', action: 'warn', message: `总分 ${total} 不落在任何已配置分档区间内，档位暂记为「${grade}」，请确认分档配置是否连续` };
    if (bandIssue) extra.push(bandIssue);
    discParams = await getParams(batch.id);
    disc = await checkDiscrimination({
      templateId: template.tpl.id, expertId, batchId: batch.id,
      excludeTaskId: taskId, candidateTotals: [total], candidateGrade: grade,
      assignedCount: await assignedCount(expertId, batch.id),
      minSamples: discParams.disc_min_samples, params: discParams,
    });
  } else {
    const normalized = normalizeReviewResponse({ template: responseTemplate, recommendationOptions: ctx.recommendation_options || ctx.schema?.summary?.recommendation?.options || [], payload: payload || {
      total_score: totalScore, totalScore, overall_opinion: overallOpinion, overall_grade: overallGrade,
      recommendation: recommendation || overallGrade, items, result,
    } });
    total = normalized.total;
    grade = normalized.grade;
    responseItems = normalized.items;
    responseResult = normalized.result;
  }

  const blocking = [...extra.filter(x => x.action === 'block'), ...(disc.level === 'block' ? disc.hits : [])];
  /* block 是硬闸：无论前端是否带 acknowledged 都不放行。acknowledged 只用于确认 warn 提示。 */
  if (blocking.length) throw conflict('评分未通过校验，请按提示调整后重新提交',
    { violations: blocking, advice: disc.advice, stats: disc.stats, need_ack: false });
  let warnings = [...extra.filter(x => x.action === 'warn'), ...(disc.level === 'warn' ? disc.hits : [])];
  if (warnings.length && !acknowledged) throw conflict('区分度或档位提示：确认无误后可再次提交',
    { violations: warnings, advice: disc.advice, stats: disc.stats, need_ack: true });

  const subId = newId();
  const now = nowStr();
  const snap = templateSnapshot(responseTemplate);
  const snapJson = js(snap);
  const snapHash = sha256(snapJson);
  const businessRequestId = requestId ? sha256(`${expertId}|${taskId}|${String(requestId).slice(0, 300)}`) : null;

  /* **取号与写入必须在同一个事务临界区里**（外部读 submit_count 再进来写，两条并发提交会拿到同一个
     ver_no，第二条撞 `UNIQUE(sheet_id, ver_no)` 直接变 500；`current_key` 同理——它是唯一索引，
     专家快速双击或前端重试就会踩到）。数据不会重复（约束挡住了），但用户看到的是"系统处理出错"。
     现在把"读旧有效分 / 读上一版 / 取号 / 降级旧版 / 插入新版"整段放进 tx：
     SQLite 语句走 FIFO 队列、事务期间独占，整段操作是原子的。
     顺带把草稿也重读一次——并发暂存便签时不再用事务外的旧快照覆盖别人刚写的内容。 */
  const written = await db.tx(async t => {
    const sheetRow = await t.get('SELECT submit_count, draft_json FROM review_sheet WHERE id = ?', [sheet_id]);
    if (businessRequestId) {
      const replay = await t.get("SELECT ver_no, origin, total_score, overall_grade FROM review_submission WHERE sheet_id = ? AND request_id = ? ORDER BY ver_no DESC LIMIT 1", [sheet_id, businessRequestId]);
      if (replay) return { verNo: replay.ver_no, origin: replay.origin, replayed: true, total: replay.total_score, grade: replay.overall_grade };
    }
    /* 任务状态**在临界区里重读一次**：ctx 里那份是事务外 loadSheet 的快照。
       同一专家快速双击、前端重试、或另一个标签页同时提交时，两条提交会拿到同一个旧快照，
       第二条据此把 origin 写成 'initial'/'recheck'、并把修订轨迹的原因也写错——
       分数与版本都是对的（唯一约束挡住了），错的只有"这次提交属于哪一类"这条留痕。
       留痕是事后解释评审过程的唯一依据，所以它必须按库里的事实算，不按快照算。 */
    const liveTask = await t.get('SELECT status FROM assign_task WHERE id = ?', [taskId]);
    const taskStatus = liveTask?.status || task.status;
    /* 提交那一刻的生效截止随分数一起落库（2026-11-07 产品决策）：
       逾期判定若用"现在"的截止，管理员事后把届次/分组截止**改早**，就会把当时按期交上来的分
       追溯成逾期分——按 overdue_policy=exclude 时那些分直接从汇总里消失，专家没有任何申辩入口。
       分数是什么时候交的、当时窗口开到几点，是提交那一刻的事实，只能钉在那一刻。
       这里在临界区里重读组与届次（ctx 那份是事务外的快照，可能已被并发的 PATCH 改过）。 */
    const liveWin = await assertTaskWritable(task, t);
    const deadlineAtSubmit = liveWin.end;
    /* 区分度必须在提交事务内按最新历史复算：两个标签页各自基于旧分布通过，组合后可能触发 block。 */
    if (mode === 'total_only') {
      const liveDisc = await checkDiscrimination({
        templateId: template.tpl.id, expertId, batchId: batch.id, excludeTaskId: taskId,
        candidateTotals: [total], candidateGrade: grade, assignedCount: await assignedCount(expertId, batch.id, t),
        minSamples: discParams?.disc_min_samples, dbo: t, params: discParams,
      });
      if (liveDisc.level === 'block') throw conflict('评分未通过校验，请按提示调整后重新提交',
        { violations: liveDisc.hits, advice: liveDisc.advice, stats: liveDisc.stats, need_ack: false });
      warnings = [...extra.filter(x => x.action === 'warn'), ...(liveDisc.level === 'warn' ? liveDisc.hits : [])];
      if (warnings.length && !acknowledged) throw conflict('区分度或档位提示：确认无误后可再次提交',
        { violations: warnings, advice: liveDisc.advice, stats: liveDisc.stats, need_ack: true });
      disc = liveDisc;
    }
    /* H-16：版本集必须和写入在同一事务里读。事务外读的话，读完之后材料实质更新，
       这份分数会绑定旧版本集，随即被汇总判为失效，任务却仍是"已提交"。 */
    const verSet = await currentVersionSet(task.project_id, t);
    const oldCurrent = await t.get("SELECT * FROM review_submission WHERE sheet_id = ? AND status = 'current'", [sheet_id]);
    // 上一份提交按版本号取（撤回后的版本已不是 current），只要存在就要留下修订轨迹
    const prev = await t.get('SELECT * FROM review_submission WHERE sheet_id = ? ORDER BY ver_no DESC LIMIT 1', [sheet_id]);
    const origin = taskStatus === 'needs_recheck' ? 'recheck' : (prev ? 'revise' : 'initial');
    const verNo = (sheetRow?.submit_count || 0) + 1;
    if (oldCurrent) {
      await t.run("UPDATE review_submission SET status = 'history', current_key = NULL, invalidated_at = ? WHERE id = ?", [now, oldCurrent.id]);
    }
    if (prev) {
      await t.run('INSERT INTO review_revision (id, sheet_id, from_ver, to_ver, old_total, new_total, reason, acted_by, acted_at) VALUES (?,?,?,?,?,?,?,?,?)',
        [newId(), sheet_id, prev.ver_no, verNo, prev.total_score, total,
          origin === 'recheck' ? '材料实质更新后重新提交' : (prev.status === 'withdrawn' ? '撤回修改后重新提交' : '提交后修订'), expertId, now]);
    }
    await t.run(`INSERT INTO review_submission (id, sheet_id, task_id, project_id, expert_id, batch_id, ver_no,
        total_score, overall_opinion, overall_grade, ver_set_json, status, current_key, origin, submitted_at, deadline_at_submit,
        stage_id, template_version_no, template_snapshot_json, template_hash, result_json, config_hash, request_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [subId, sheet_id, taskId, task.project_id, expertId, batch.id, verNo, total,
        String(overallOpinion ?? responseResult?.overall_opinion ?? '').slice(0, 5000), grade, js(verSet), 'current', sheet_id, origin, now, deadlineAtSubmit || null,
        task.stage_id || null, Number(template.tpl.version_no) || 1, snapJson, snapHash, js(responseResult || { total_score: total, overall_grade: grade }), ctx.schema?.config_hash || ctx.schema?.hash || null, businessRequestId]);
    for (const [i, item] of responseItems.entries()) {
      await t.run(`INSERT INTO review_item (id, submission_id, indicator_id, indicator_code, indicator_name, score, max_score, comment, sort, value_json)
        VALUES (?,?,?,?,?,?,?,?,?,?)`, [newId(), subId, item.indicator_id, item.indicator_code, item.indicator_name,
        item.score, item.max_score, item.comment, item.sort ?? i, js(item.value)]);
    }
    /* 提交后草稿清空，但**便利贴留着**：它不在任何导出与管理端读取路径里，
       评完回头看看自己当时记了什么，正是这条最常被用到的场景。 */
    const draftNow = j(sheetRow?.draft_json, {});
    await t.run('UPDATE review_sheet SET cur_sub_id = ?, submit_count = ?, submitted_at = ?, withdrawn_at = NULL, draft_json = ?, template_snapshot_json = ?, template_hash = ?, updated_at = ? WHERE id = ?',
      [subId, verNo, now, js({ note: pickNote(undefined, draftNow?.note) }), snapJson, snapHash, now, sheet_id]);
    /* 已重提状态下再次修订仍记为 resubmitted：与 submitted 的自环修订一致，
       不能因为“目标状态=submitted”没有合法边而被拒。 */
    const to = origin === 'recheck' || taskStatus === 'resubmitted' ? 'resubmitted' : 'submitted';
    assertTaskMove(taskStatus, to, '本次提交');
    await t.run('UPDATE assign_task SET status = ? WHERE id = ?', [to, taskId]);
    await markProjectDoneIfAllSubmitted(t, task.project_id, task.stage_id);
    return { verNo, origin };
  });

  /* 回传落库后的档位：档位由服务端按分档区间判定，界面直接用这个值显示，避免前端二次推算与库内不一致 */
  return { submission_id: written.replayed ? null : subId, ver_no: written.verNo, total: written.total ?? total,
    grade: written.grade ?? grade, origin: written.origin, ...(written.replayed ? { replayed: true } : {}),
    batch_id: batch.id, warnings, advice: disc.advice, stats: disc.stats };
}

async function markProjectDoneIfAllSubmitted(t, projectId, stageId = null) {
  const open = await t.get("SELECT COUNT(*) AS c FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL AND COALESCE(stage_id,'') = ? AND status NOT IN ('submitted','resubmitted','replaced')", [projectId, String(stageId || '')]);
  if ((open?.c || 0) > 0) return false;
  const p = await t.get('SELECT id, status, title FROM project WHERE id = ?', [projectId]);
  if (p?.status === 'reviewing') {
    await moveProject(t, p, 'done', { label: '该评审对象' });
    return true;
  }
  return false;
}

/**
 * 撤回之后，这条评审对象的状态该怎么走 —— 判据只写这一处（原先散在 withdraw 里的一句 `if (status==='done')`）。
 *
 * 与「允许专家在截止前撤回打分」这条 2026-10-20 的决定自洽的写法：
 *   1) **按任务真实进度**决定要不要回退，而不是只认 status 现在的字面值。
 *      撤回之后如果还有评委没交分，这条评审对象事实上就在「评审中」，
 *      继续写着「已完成」，看板会出现"已完成却仍有未评任务"、导出会把过程数据当结果发出去。
 *   2) 只走状态机里**已声明**的边（done → reviewing 是 PROJECT_ROLLBACK 里的合法回退，必须带原因）。
 *      「已汇总」/「已锁定」没有通往「评审中」的边，这里既不新增非法边，也不绕过 moveProject 裸 UPDATE。
 *   3) 本范围已经有汇总快照时**不假装状态没变**：状态保持原样（那是"汇总结果已存在"这个事实的标记，
 *      要改它只能走解锁重算那条边），分歧由 summary.mjs 的 snapshotStaleness 如实体现 ——
 *      撤回的返回值直接带出落后判定的数字，汇总页、快照详情与导出闸门都读同一份，
 *      于是"改动了什么"看得见，而"这份汇总还是不是最新"也有人回答。
 *
 * 必须在事务里调（dbo 传事务句柄）：状态回退要与撤回本身同一条临界区，否则会出现
 * "分数已撤回、状态还是已完成"这种半截状态。
 */
export async function revertProjectOnWithdraw(dbo, projectId, stageId = null) {
  const p = await dbo.get('SELECT id, status, title, batch_id FROM project WHERE id = ?', [projectId]);
  if (!p) return { moved: false, before: null, after: null, reason: '评审对象已不在库里，无需变更状态' };
  /* 「还有没有没交分的生效任务」——与提交侧 markProjectDoneIfAllSubmitted 用的是同一个判据，
     两处各写一遍迟早分叉（一个算 replaced 不算、一个算），所以这里的 WHERE 与那条保持逐字同形。 */
  const open = await dbo.get(
    "SELECT COUNT(*) AS c FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL AND COALESCE(stage_id,'') = ? AND status NOT IN ('submitted','resubmitted','replaced')",
    [projectId, String(stageId || '')]);
  const unfinished = (open?.c || 0) > 0;
  /* 覆盖这条评审对象的快照：整届次那份、或它所在组的那份（两种范围都算，谁在前看库里实际有什么） */
  const cov = await dbo.get(
    `SELECT COUNT(*) AS c FROM summary_snapshot s
      WHERE s.batch_id = ? AND (s.group_id IS NULL OR s.group_id = (SELECT group_id FROM project_group_link WHERE project_id = ?))`,
    [p.batch_id, projectId]);
  const hasSummary = Number(cov?.c || 0) > 0;
  const base = { before: p.status, has_summary: hasSummary, snapshot_count: Number(cov?.c || 0) };

  if (!unfinished) return { ...base, moved: false, after: p.status, reason: '其余评委均已提交，这条评审对象仍是「已完成」' };
  if (p.status === 'done') {
    const why = '专家撤回评分，待修改后重新提交';
    await moveProject(dbo, p, 'reviewing', { reason: why });
    /* rollback_reason 与写进留痕的那句原因是同一条：界面与验收脚本都要能证明"这条回退是带原因的"，
       而不是只由 moveProject 内部断言保证（断言失败时人看不到任何痕迹）。 */
    return { ...base, moved: true, after: 'reviewing', rollback_reason: why, reason: `已按状态机回退为「评审中」：${why}` };
  }
  /* summarized / locked / 未派发完的中间态：没有合法的"撤回"回退边，一律不动状态。
     这不是"当作没发生"，而是把这件事交给落后判定去说 —— 见返回里的 summary_stale。 */
  return { ...base, moved: false, after: p.status,
    reason: hasSummary
      ? '本范围已有汇总快照，状态保持不动（状态机没有「已汇总」到「评审中」的边）；汇总与实际的分歧由快照落后判定提醒'
      : '当前状态本就不要求回退' };
}

/** 撤回：仅截止前、仅本人 */
export async function withdraw({ taskId, expertId, reason }) {
  const ctx = await loadSheet(taskId, expertId);
  const { sheet_id, task, batch } = ctx;
  await assertTaskWritable(task);
  if (!SUBMITTED_STATES.has(task.status)) throw conflict('当前不是已提交状态，无需撤回');
  assertTaskMove(task.status, 'in_progress', '本任务');
  const cur = await db.get("SELECT * FROM review_submission WHERE sheet_id = ? AND status = 'current'", [sheet_id]);
  const now = nowStr();
  const projectStatus = await db.tx(async t => {
    /* 事务内重读任务与"当前有效提交"：撤回与"重提"交错时，事务外看到的 cur 可能已经被新提交替换。
       只撤回事务内仍是当前版的那一份；对不上就交回界面刷新，绝不用旧快照覆盖新状态。 */
    const liveTask = await t.get('SELECT status FROM assign_task WHERE id = ?', [taskId]);
    if (!SUBMITTED_STATES.has(liveTask?.status)) throw conflict('评分状态已变化，请刷新后重试');
    await assertTaskWritable(task, t);
    const liveCur = await t.get("SELECT id FROM review_submission WHERE sheet_id = ? AND status = 'current'", [sheet_id]);
    if ((liveCur?.id || null) !== (cur?.id || null)) throw conflict('评分已被更新，请刷新后重试');
    if (cur) await t.run("UPDATE review_submission SET status = 'withdrawn', current_key = NULL, invalidated_at = ?, note = ? WHERE id = ?",
      [now, reason || '专家撤回修改', cur.id]);
    /* 撤回后把已提交的内容回填成草稿，好让专家接着改；便签同样保留。
       注意便签要**在事务里重读**：ctx.draft 是事务外 loadSheet 的快照，
       专家在点撤回前 1 秒刚改过便签的话，用旧快照回填会把他刚写的那几个字抹掉。 */
    const sheetRow = await t.get('SELECT draft_json FROM review_sheet WHERE id = ?', [sheet_id]);
    const liveNote = j(sheetRow?.draft_json, {})?.note;
    const curItems = cur ? await t.all('SELECT indicator_id, indicator_code, value_json, comment FROM review_item WHERE submission_id = ? ORDER BY sort', [cur.id]) : [];
    const curResult = cur ? j(cur.result_json, {}) : {};
    await t.run('UPDATE review_sheet SET cur_sub_id = NULL, withdrawn_at = ?, draft_json = ?, updated_at = ? WHERE id = ?',
      [now, js({ total_score: cur?.total_score ?? null, overall_opinion: cur?.overall_opinion ?? '',
        overall_grade: cur?.overall_grade ?? null, items: curItems.map(x => ({ indicator_id: x.indicator_id, code: x.indicator_code, value: j(x.value_json, null), comment: x.comment })),
        result: curResult, recommendation: curResult?.recommendation || cur?.overall_grade || null, note: pickNote(undefined, liveNote) }), now, sheet_id]);
    await t.run("UPDATE assign_task SET status = 'in_progress' WHERE id = ?", [taskId]);
    return await revertProjectOnWithdraw(t, task.project_id, task.stage_id);
  });
  /* 落后判定放在事务**提交之后**才算：它要把整段范围的有效分重算一遍，
     塞进 SQLite 的 FIFO 临界区里会把所有在线请求一起卡住（撤回这件事本身不常见，
     但它绝不能变成"全系统停一下"）。 */
  let staleness = null, stalenessError = null;
  try { staleness = await stalenessForProject(task.project_id); }
  catch (e) { stalenessError = String(e?.message || e).slice(0, 300); }
  return { withdrawn: true, ver_no: cur?.ver_no ?? null,
    project_status: projectStatus,
    /* 界面（专家侧与管理员侧）只读这一份，不自己判断"要不要提示汇总已不是最新" */
    summary_stale: !!staleness?.stale,
    summary_staleness: staleness,
    summary_staleness_error: stalenessError,
    note: projectStatus?.has_summary && staleness?.stale
      ? `撤回已生效。${staleness.message}` : '' };
}

/** 汇总表打分的批量读：本人本届次全部任务 + 指标结构 */
export async function myGrid(expertId, batchId) {
  const tasks = await db.all(
    `SELECT t.id AS task_id, t.status, t.project_id, t.assigned_at, p.title, p.recommend_seq, lg.ordinal AS group_seq, g.ordinal AS group_order, p.category_code,
            s.id AS sheet_id, s.template_id, s.cur_sub_id, s.draft_json, s.submit_count,
            cs.total_score AS cur_total, cs.overall_grade AS cur_grade, cs.ver_no AS cur_ver,
            b.review_end AS batch_end, g.review_end AS group_review_end, st.review_end AS stage_review_end, st.kind AS stage_kind, st.config_json AS stage_config_json, g.name AS group_name
     FROM assign_task t
     JOIN project p ON p.id = t.project_id
     JOIN batch b ON b.id = t.batch_id
     LEFT JOIN project_group_link lg ON lg.project_id = p.id AND ${activeLinkCondition('p', 'lg')}
     LEFT JOIN review_group g ON g.id = t.group_id
     LEFT JOIN batch_stage st ON st.id = t.stage_id
     JOIN review_sheet s ON s.task_id = t.id
     LEFT JOIN review_submission cs ON cs.id = s.cur_sub_id
     WHERE t.expert_id = ? AND t.batch_id = ? AND t.active_key IS NOT NULL AND t.status <> 'replaced' AND ${activeStageTaskCondition('t')}
     ${TASK_ORDER_BY}`, [expertId, batchId]);
  if (!tasks.length) return { tasks: [], indicators: [], recommendation_options: [] };
  const tpl = await loadTemplate(tasks[0].template_id);
  const schema = await getBatchSchema(batchId);
  const decisionStage = ['qualification', 'vote', 'confirmation'].includes(tasks[0]?.stage_kind);
  const recommendationOptions = recommendationOptionsOf({ kind: tasks[0]?.stage_kind || 'review', config_json: tasks[0]?.stage_config_json }, schema, tpl);
  return { tasks, indicators: tpl.indicators.map(i => ({ id: i.id, code: i.code, name: i.name, max_score: Number(i.max_score), weight: Number(i.weight) })), bands: tpl.bands, template: tpl.tpl,
    response_mode: decisionStage ? 'qualitative' : (tpl.tpl.response_mode || 'total_only'),
    recommendation_options: recommendationOptions };
}

export { bandOf };
