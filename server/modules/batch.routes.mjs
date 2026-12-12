import { Router } from 'express';
import { db } from '../db/index.mjs';
import { h, ok, idempotent } from '../lib/http.mjs';
import { requireManagement, requireSuperAdmin } from '../lib/auth.mjs';
import { assertBatchAccess, requestAdminScope, batchScopeSql, grantCreatorScope, isSuperAdmin } from '../lib/access.mjs';
import { newId, nowStr, toNum, clean, normTime } from '../lib/util.mjs';
import { normReviewTime, assertReviewOrder } from '../lib/review-time.mjs';
import { badRequest, notFound, conflict, assert } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { PARAM_DEFS, paramGroups, getParams, setParams, applyPreset, PARAM_PRESETS } from '../lib/params.mjs';
import { BATCH_STATUS, CATEGORY_14, assertBatchMove } from '../services/states.mjs';
import { batchImpact, deleteBatch } from '../services/batch-delete.mjs';
import { autoAdvanceAll } from '../services/batch-auto.mjs';
import { DEFAULT_INDICATORS, defaultBands, defaultRules, scoringDefaults, validateTemplateForActivation, assertRuleKeys } from '../services/template.mjs';
import { bindBatchToType, getBatchSchema } from '../services/review-type.mjs';
import { findLockedWholeBatchSnapshot } from '../services/summary.mjs';

const r = Router();
const admin = requireManagement();
const superAdmin = requireSuperAdmin();
const batchAccess = async (req, res, next) => {
  try { await assertBatchAccess(req.account, req.params.id); next(); }
  catch (e) { next(e); }
};
const BATCH_LEVELS = ['校级', '省级', '国家级'];


r.get('/categories', admin, h(async (req, res) => ok(res, { categories: CATEGORY_14.map(([code, name]) => ({ code, name })) })));
/** 参数元数据 + 建届次预设：界面用它渲染表单与"建议值"，不再自己抄一份数字 */
r.get('/param-defs', admin, h(async (req, res) => ok(res, { groups: paramGroups(), defs: PARAM_DEFS, presets: PARAM_PRESETS })));

/* ---------------- 届次 ---------------- */
r.get('/', admin, h(async (req, res) => {
  const scope = await requestAdminScope(req);
  const advanced = await autoAdvanceAll(scope.batchIds);
  const where = batchScopeSql('b', scope);
  const rows = await db.all(`SELECT b.*,
      (SELECT COUNT(*) FROM project p WHERE p.batch_id = b.id) AS project_count,
      (SELECT COUNT(*) FROM review_group g WHERE g.batch_id = b.id) AS group_count,
      (SELECT COUNT(DISTINCT t.expert_id) FROM assign_task t WHERE t.batch_id = b.id AND t.active_key IS NOT NULL) AS expert_count,
      (SELECT COUNT(*) FROM summary_snapshot s WHERE s.batch_id = b.id) AS snapshot_count,
      (SELECT COUNT(*) FROM summary_snapshot s WHERE s.batch_id = b.id AND s.locked = 1) AS locked_count
    FROM batch b WHERE ${where.sql} ORDER BY b.year DESC, b.created_at DESC`, where.args);
  ok(res, { batches: rows, auto_advanced: advanced });
}));

/** 按当前事实立即跑一遍自动推进（界面刷新、排障用；正常登录/列表也会自动跑） */
r.post('/auto-advance', admin, h(async (req, res) => {
  const scope = await requestAdminScope(req);
  ok(res, { advanced: await autoAdvanceAll(scope.batchIds) });
}));

r.post('/', admin, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const b = req.body || {};
    assert(b.year && /^\d{4}$/.test(String(b.year)), '届次年份需为 4 位数字');
    assert(clean(b.name), '请填写届次名称');
    assert(clean(b.code), '请填写届次编号');
    const dup = await db.get('SELECT id FROM batch WHERE code = ?', [clean(b.code)]);
    if (dup) throw conflict(`届次编号「${b.code}」已存在`);
    const reviewStart = normReviewTime(b.review_start, '评审开始时间');
    const reviewEnd = normReviewTime(b.review_end, '评审截止时间');
    assertReviewOrder(reviewStart, reviewEnd);
    const id = newId();
    let applied, binding;
    await db.tx(async tx => {
      const duplicate = await db.get('SELECT id FROM batch WHERE code = ?', [clean(b.code, 64)]);
      if (duplicate) throw conflict(`届次编号「${b.code}」已存在`);
      await db.run('INSERT INTO batch (id, year, code, name, level, status, review_start, review_end, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [id, Number(b.year), clean(b.code, 64), clean(b.name, 200), clean(b.level) || '校级', 'draft',
          reviewStart, reviewEnd, req.account.id, nowStr()]);
      await grantCreatorScope(tx, id, req.account);
      const presetKey = String(b.level || '校级');
      applied = await applyPreset(id, PARAM_PRESETS[presetKey] ? presetKey : '校级', b.params || {});
      binding = await bindBatchToType(id, clean(b.review_type_code, 64) || 'teaching_award', b.review_type_version_no || null, b.config_overrides || {});
      if (b.create_template !== false) {
        const schema = await getBatchSchema(id);
        await createTemplate(id, req.account.id, {
          name: schema.scoring?.name || `${schema.meta?.name || '评审'}评分表`,
          total_score: Number(schema.scoring?.total_score) || (schema.scoring?.mode === 'qualitative' ? 0 : 100),
          response_mode: schema.scoring?.response_mode || schema.scoring?.mode || 'total_only',
          indicators: schema.review_type_code === 'teaching_award' ? undefined : (schema.scoring?.indicators || []),
          bands: schema.review_type_code === 'teaching_award' ? undefined : (schema.scoring?.bands || []),
          rules: schema.review_type_code === 'teaching_award' ? undefined : (schema.scoring?.rules || []),
          config_hash: schema.config_hash || schema.hash,
        }, req.account.role);
        const summary = schema.summary || {};
        await setParams(id, {
          summary_strategy: summary.default_strategy || summary.strategy || 'plain_avg',
          summary_drop_high: Number(summary.drop_high ?? 0), summary_drop_low: Number(summary.drop_low ?? 0),
          summary_missing_policy: summary.missing_policy || 'exclude', summary_overdue_policy: summary.overdue_policy || 'exclude',
        });
      }
    });
    await audit(req, { action: 'batch.create', objectType: 'batch', objectId: id, objectLabel: b.name, batchId: id, detail: { params_applied: applied, review_type: binding } });
    return { id, params_applied: applied, review_type: binding };
  });
  ok(res, out);
}));

r.get('/:id', admin, batchAccess, h(async (req, res) => {
  const b = await db.get('SELECT * FROM batch WHERE id = ?', [req.params.id]);
  if (!b) throw notFound('届次不存在');
  ok(res, { batch: b, params: await getParams(b.id) });
}));

r.patch('/:id', admin, batchAccess, h(async (req, res) => {
  const b = await db.get('SELECT * FROM batch WHERE id = ?', [req.params.id]);
  if (!b) throw notFound('届次不存在');
  /* 届次编号 UNIQUE、名称/编号 NOT NULL：不校验就直接 UPDATE 会把数据库约束错误抛成 500 */
  if (req.body.year !== undefined) assert(/^\d{4}$/.test(String(req.body.year)), '届次年份需为 4 位数字');
  if (req.body.name !== undefined) assert(clean(req.body.name), '届次名称不能为空');
  const code = req.body.code === undefined ? null : clean(req.body.code, 64);
  if (req.body.code !== undefined) {
    assert(code, '届次编号不能为空');
    const dup = await db.get('SELECT id FROM batch WHERE code = ? AND id <> ?', [code, b.id]);
    if (dup) throw conflict(`届次编号「${code}」已存在`);
  }
  if (req.body.level !== undefined) assert(BATCH_LEVELS.includes(clean(req.body.level)), `评审级别只能是 ${BATCH_LEVELS.join('/')}`);
  /* 起止时间：格式与真实历日先过一道，再和"库里已有另一半"合并比较——只传一个新截止时，
     不能拿它跟空值比，否则能把截止时间改到开始时间之前而不被发现。 */
  const nextStart = req.body.review_start === undefined ? b.review_start : normReviewTime(req.body.review_start, '评审开始时间');
  const nextEnd = req.body.review_end === undefined ? b.review_end : normReviewTime(req.body.review_end, '评审截止时间');
  assertReviewOrder(nextStart, nextEnd);
  /* 评审已开始后清空截止 = 专家端永不关闸，自动推进也永远到不了已汇总 */
  if (req.body.review_end !== undefined && !nextEnd && ['reviewing', 'summarized'].includes(b.status)) {
    throw conflict('评审已开始，评审截止时间不能清空；如需延长请直接改期');
  }
  if (req.body.review_start !== undefined) req.body.review_start = nextStart;
  if (req.body.review_end !== undefined) req.body.review_end = nextEnd;
  const fields = ['name', 'code', 'level', 'review_start', 'review_end'];
  const sets = [], args = [];
  for (const f of fields) if (req.body[f] !== undefined) {
    sets.push(`${f} = ?`);
    args.push(f === 'code' ? code : clean(req.body[f], 200) || null);
  }
  if (req.body.year !== undefined) { sets.push('year = ?'); args.push(Number(req.body.year)); }
  if (!sets.length) return ok(res, { changed: 0 });
  sets.push('updated_at = ?'); args.push(nowStr(), b.id);
  /* N-06（交叉审查）：届次行 UPDATE 与下面逐组的窗口传导必须在同一个事务里。
     分开写时中途失败会留下"部分组已传导、部分没传导"的半截状态；与"单独调某组时间"并发时，
     判据读到的还是改前快照，可能把管理员刚单独调过的组误带走。 */
  /* 届次窗口改了，把"从没被单独调过时间"的分组一起带走。
     建组时抄了一份届次窗口落库（需求要"某个组延期时其他分组保持不变"，只有抄值才拦得住那种连带），
     代价是抄下来的值成了一颗钉：管理员在届次页把结束时间往后推（延期是这套系统一直就有的动作），
     生效截止取"两者较早" → 所有组仍按抄下来的旧值收口，延期静默失效。实测：届次从 11-20 推到 11-30，
     新建的组仍被卡在 11-20。所以这里补一段传导，判据只用"组上的值 == 届次改前的值"：
     相等 → 这个组从没被单独动过，跟着届次走；不相等 → 单独调过（含"本组延期确认后把届次推后"时
     被刻意留在原值上的其他组），一行不动。组上为空的是真·跟随届次（读取侧动态回落），不写值。 */
  const carried = [];
  const skipped = [];
  await db.tx(async t => {
    await t.run(`UPDATE batch SET ${sets.join(', ')} WHERE id = ?`, args);
    const sameTime = (x, y) => normTime(String(x ?? '')) === normTime(String(y ?? ''));
    for (const [col, newVal, oldVal] of [['review_start', nextStart, b.review_start], ['review_end', nextEnd, b.review_end]]) {
      if (req.body[col] === undefined || sameTime(newVal, oldVal)) continue;   // 这一端没改，或改成了同一个值
      for (const g of await t.all('SELECT id, name, review_start, review_end, ' + col + ' AS v FROM review_group WHERE batch_id = ? AND ' + col + ' IS NOT NULL', [b.id])) {
        if (!sameTime(g.v, oldVal)) continue;
        /* 传导后复验该组自己的先后：组可能单独设过另一端，把这一端搬过去会造成 start>=end 的倒挂。
           倒挂的组点名跳过（保持原值），不让一次届次改期把某个组的窗口弄坏。 */
        const ns = col === 'review_start' ? newVal : g.review_start;
        const ne = col === 'review_end' ? newVal : g.review_end;
        if (ns && ne && normTime(ne) <= normTime(ns)) { if (!skipped.includes(g.name)) skipped.push(g.name); continue; }
        await t.run(`UPDATE review_group SET ${col} = ? WHERE id = ?`, [newVal, g.id]);
        if (!carried.includes(g.name)) carried.push(g.name);
      }
    }
  });
  await audit(req, { action: 'batch.update', objectType: 'batch', objectId: b.id, objectLabel: b.name, batchId: b.id,
    detail: carried.length || skipped.length ? { ...req.body, carried_groups: carried, skipped_groups: skipped } : req.body });
  ok(res, { changed: sets.length - 1, carried_groups: carried, skipped_groups: skipped });
}));

/** 状态推进：draft → importing → reviewing → summarized → archived */
r.post('/:id/status', admin, batchAccess, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const to = String(req.body?.to || '');
    assert(BATCH_STATUS[to], `未知届次状态「${to}」`);
    let result;
    /* 校验、快照覆盖判定与 CAS 写入共用事务；不能先在外面看一份旧快照就放行归档。 */
    await db.tx(async t => {
      const b = await t.get('SELECT * FROM batch WHERE id = ?', [req.params.id]);
      if (!b) throw notFound('届次不存在');
      assertBatchMove(b.status, to);
      if (to === 'reviewing') {
        const tpl = await t.get("SELECT id FROM score_template WHERE batch_id = ? AND status = 'active'", [b.id]);
        assert(tpl, '开启评审前必须先启用评分表模板');
        assert(b.review_end, '开启评审前必须设置评审截止时间');
        const noGroup = await t.get('SELECT COUNT(*) AS c FROM project WHERE batch_id = ? AND status = ?', [b.id, 'imported']);
        if (Number(noGroup?.c || 0) > 0 && req.body.force !== true) {
          throw conflict(`仍有 ${noGroup.c} 个评审对象未分组，确认后可强制开启`, { code: 'NEEDS_FORCE_REVIEW', ungrouped_count: Number(noGroup.c) });
        }
      }
      if (to === 'summarized' || to === 'archived') {
        const whole = await findLockedWholeBatchSnapshot(t, b.id);
        assert(whole, '届次不能直接改为已汇总或归档；请先锁定一份覆盖整届最后阶段的快照（组快照与中间阶段快照均无效）', conflict);
      }
      if (to === 'archived') {
        const open = await t.get("SELECT COUNT(*) AS c FROM assign_task WHERE batch_id=? AND active_key IS NOT NULL AND status NOT IN ('submitted','resubmitted','replaced')", [b.id]);
        const activeStage = await t.get("SELECT COUNT(*) AS c FROM batch_stage WHERE batch_id=? AND status='active'", [b.id]);
        assert(Number(open?.c || 0) === 0, '仍有未完成评审任务，不能归档', conflict);
        assert(Number(activeStage?.c || 0) === 0, '仍有活动阶段，不能归档', conflict);
      }
      if (['draft', 'importing', 'grouped'].includes(to)) {
        const active = await t.get('SELECT COUNT(*) AS c FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL', [b.id]);
        assert(Number(active?.c || 0) === 0, `本届次仍有 ${active.c} 条生效评审任务，不能回退到「${BATCH_STATUS[to]}」；请先按阶段完成或替换任务`, conflict);
      }
      /* 人工回退视为“我要停下来纠正”，暂停自动推进；人工向前推进则恢复自动。
         否则回退到草稿会被下一次 /me 或列表读取立刻推回导入中/评审中。 */
      const backward = Object.keys(BATCH_STATUS).indexOf(to) < Object.keys(BATCH_STATUS).indexOf(b.status);
      const changed = await t.run('UPDATE batch SET status = ?, auto_hold = ?, updated_at = ? WHERE id = ? AND status = ?',
        [to, backward ? 1 : 0, nowStr(), b.id, b.status]);
      if (Number(changed?.changes || 0) !== 1) throw conflict('届次状态刚被其他操作修改，请刷新后重试');
      result = { status: to, name: b.name, from: b.status, auto_hold: backward ? 1 : 0 };
    });
    await audit(req, { action: 'batch.status', objectType: 'batch', objectId: req.params.id, objectLabel: result.name, batchId: req.params.id,
      detail: { from: result.from, to: result.status, auto_hold: result.auto_hold, force: !!req.body.force } });
    return { status: result.status };
  });
  ok(res, out);
}));

/* ---------------- 届次删除（影响面预检 + 多轮确认后执行） ---------------- */
r.get('/:id/impact', admin, batchAccess, h(async (req, res) => ok(res, await batchImpact(req.params.id))));

/**
 * 删除届次。服务端不接受"前端点过了"这种隐式约定：
 * 必须带与届次编号完全一致的 confirm_code 与 ack=true；
 * 存在已锁定快照或正处于评审中时，还需分别带 accept_locked / accept_live。
 * 不满足直接 400/409，前端据此再弹一轮确认。
 */
r.delete('/:id', superAdmin, batchAccess, h(async (req, res) => {
  const b = await db.get('SELECT * FROM batch WHERE id = ?', [req.params.id]);
  if (!b) throw notFound('届次不存在');
  const body = req.body || {};
  const r = await deleteBatch(b.id, {
    confirmCode: body.confirm_code, ack: body.ack,
    acceptLocked: body.accept_locked, acceptLive: body.accept_live,
  });
  await audit(req, { action: 'batch.delete', objectType: 'batch', objectId: b.id, objectLabel: b.name, batchId: null, detail: { code: b.code, status: b.status, deleted: r.deleted } });
  ok(res, r);
}));

/* ---------------- 届次参数 ---------------- */
r.get('/:id/params', admin, batchAccess, h(async (req, res) => ok(res, { params: await getParams(req.params.id), groups: paramGroups() })));

r.put('/:id/params', admin, batchAccess, h(async (req, res) => {
  const b = await db.get('SELECT id FROM batch WHERE id = ?', [req.params.id]);
  if (!b) throw notFound('届次不存在');
  const changed = await setParams(b.id, req.body?.params || req.body || {});
  await audit(req, { action: 'batch.params_update', objectType: 'batch', objectId: b.id, batchId: b.id, detail: { changed } });
  ok(res, { changed, params: await getParams(b.id) });
}));

/* ---------------- 评分表模板（一张模板只属于一个届次） ---------------- */
/**
 * 每个届次都有自己的一套评分设置：满分、参考维度、分档区间、区分度阈值与启用状态全部挂在
 * score_template(batch_id) 之下，改一届不动另一届；启用时也只归档同一届次的其余模板。
 * 新建即带默认骨架（连续覆盖 0~满分的四档 + 三条区分度规则，极差下限 10 分），
 * 管理员在这届自己的表上调，调完就能启用，不必每届从零配。
 */
async function createTemplate(batchId, actorId, body = {}, actorRole = 'admin') {
  const tplId = body.id || newId();
  const total = toNum(body.total_score, 100);
  const responseMode = clean(body.response_mode, 32) || 'total_only';
  const indicators = body.indicators || (responseMode === 'total_only' ? DEFAULT_INDICATORS : []);
  const bands = body.bands || (total > 0 ? defaultBands(total) : []);
  const rules = body.rules || (total > 0 ? defaultRules() : []);
  assertRuleKeys(rules);                       // 任何写入之前先校验，失败不留半成品
  await db.tx(async tx => {
    /* 新建一律是草稿；直接启用必须走 activate 的完整校验与旧模板归档。 */
    await tx.run('INSERT INTO score_template (id, batch_id, name, total_score, status, created_at, updated_at, response_mode, version_no, config_hash) VALUES (?,?,?,?,?,?,?,?,1,?)',
      [tplId, batchId, clean(body.name) || '评审评分表', total, 'draft', nowStr(), null, responseMode, body.config_hash || null]);
    for (const [i, ind] of indicators.entries()) {
      await tx.run('INSERT INTO score_indicator (id, template_id, code, name, max_score, weight, min_score, guide, sort, value_type, options_json, required) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [newId(), tplId, ind.code, ind.name, toNum(ind.max_score, 100), toNum(ind.weight, 0.25), toNum(ind.min_score, 0), ind.guide || '', i,
          ind.value_type || 'number', JSON.stringify(ind.options || []), ind.required === false ? 0 : 1]);
    }
    for (const [i, band] of bands.entries()) {
      await tx.run('INSERT INTO grade_band (id, template_id, name, min_total, max_total, sort) VALUES (?,?,?,?,?,?)',
        [newId(), tplId, band.name, toNum(band.min, 0), toNum(band.max, total), i]);
    }
    for (const rule of rules) {
      await tx.run('INSERT INTO score_rule (id, template_id, rule_key, threshold, action, message, enabled) VALUES (?,?,?,?,?,?,?)',
        [newId(), tplId, rule.key, toNum(rule.threshold, 0), rule.action || 'warn', rule.message || '', rule.enabled === false ? 0 : 1]);
    }
  });
  await audit({ account: { id: actorId, role: actorRole } }, { action: 'template.create', objectType: 'score_template', objectId: tplId, batchId, detail: { indicators: indicators.length, response_mode: responseMode } });
  return tplId;
}

r.get('/:id/templates', admin, batchAccess, h(async (req, res) => {
  const list = await db.all('SELECT * FROM score_template WHERE batch_id = ? ORDER BY created_at DESC', [req.params.id]);
  const templateIds = list.map(t => t.id);
  const byTemplate = (rows, key = 'template_id') => {
    const map = new Map();
    for (const row of rows) {
      if (!map.has(row[key])) map.set(row[key], []);
      map.get(row[key]).push(row);
    }
    return map;
  };
  const loadByTemplate = async (table, order) => {
    if (!templateIds.length) return new Map();
    const rows = await db.all(`SELECT * FROM ${table} WHERE template_id IN (${templateIds.map(() => '?').join(',')}) ORDER BY ${order}`, templateIds);
    return byTemplate(rows);
  };
  const [indicatorMap, bandMap, ruleMap] = await Promise.all([
    loadByTemplate('score_indicator', 'sort'), loadByTemplate('grade_band', 'sort'), loadByTemplate('score_rule', 'rule_key'),
  ]);
  const usedRows = templateIds.length
    ? await db.all(`SELECT template_id, COUNT(*) AS c FROM review_sheet WHERE template_id IN (${templateIds.map(() => '?').join(',')}) GROUP BY template_id`, templateIds)
    : [];
  const usedMap = new Map(usedRows.map(r => [r.template_id, Number(r.c || 0)]));
  for (const t of list) {
    t.indicators = indicatorMap.get(t.id) || [];
    t.bands = bandMap.get(t.id) || [];
    t.rules = ruleMap.get(t.id) || [];
    // 已有专家用过的评分表：指标项整体替换会被拒，界面据此把该模板的维度表锁住
    t.used_by_sheets = usedMap.get(t.id) || 0;
  }
  /* rule_defs / defaults 让界面渲染规则行与「按默认值填充」，数值只在这一处定义（见 services/template.mjs）；
     ?total=150 时默认分档按 150 分换算，界面填出来的档位一定配得上这张表的满分 */
  ok(res, { templates: list, ...scoringDefaults(toNum(req.query?.total, 0) || undefined) });
}));

r.post('/:id/templates', admin, batchAccess, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const b = await db.get('SELECT id FROM batch WHERE id = ?', [req.params.id]);
    if (!b) throw notFound('届次不存在');
    const tplId = await createTemplate(b.id, req.account.id, req.body || {}, req.account.role);
    return { id: tplId };
  });
  ok(res, out);
}));

r.put('/:id/templates/:tid', admin, batchAccess, h(async (req, res) => {
  const t = await db.get('SELECT * FROM score_template WHERE id = ? AND batch_id = ?', [req.params.tid, req.params.id]);
  if (!t) throw notFound('评分表模板不存在');
  const used = await db.get('SELECT COUNT(*) AS c FROM review_sheet WHERE template_id = ?', [t.id]);
  const body = req.body || {};
  if (body.indicators && used?.c > 0) throw conflict('已有专家使用该模板评分，指标项不可整体替换；请新建模板以便新旧分数并存');
  if ((body.bands || body.rules) && used?.c > 0) throw conflict('已有专家使用该模板评分，分档与区分度规则不可修改；请新建模板或新建届次');
  /* 满分同样决定"这条分数算不算越界"，已有提交后改它会让旧分在新刻度下被静默剔除 */
  if (body.total_score !== undefined && Number(body.total_score) !== Number(t.total_score) && used?.c > 0) {
    throw conflict('已有专家使用该模板评分，满分不可修改；请新建模板以便新旧分数并存');
  }
  const nextTotal = toNum(body.total_score, t.total_score);
  await db.tx(async txdb => {
    if (body.name !== undefined || body.total_score !== undefined) {
      await txdb.run('UPDATE score_template SET name = ?, total_score = ?, updated_at = ? WHERE id = ?',
        [clean(body.name) || t.name, nextTotal, nowStr(), t.id]);
    }
    if (body.indicators) {
      await txdb.run('DELETE FROM score_indicator WHERE template_id = ?', [t.id]);
      for (const [i, ind] of body.indicators.entries()) {
        await txdb.run('INSERT INTO score_indicator (id, template_id, code, name, max_score, weight, min_score, guide, sort, value_type, options_json, required) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          [newId(), t.id, ind.code || `IND${i + 1}`, ind.name, toNum(ind.max_score, 100), toNum(ind.weight, 0), toNum(ind.min_score, 0), ind.guide || '', i,
            ind.value_type || 'number', JSON.stringify(ind.options || []), ind.required === false ? 0 : 1]);
      }
    }
    if (body.bands) {
      await txdb.run('DELETE FROM grade_band WHERE template_id = ?', [t.id]);
      for (const [i, band] of body.bands.entries()) {
        await txdb.run('INSERT INTO grade_band (id, template_id, name, min_total, max_total, sort) VALUES (?,?,?,?,?,?)',
          [newId(), t.id, band.name, toNum(band.min, 0), toNum(band.max, nextTotal), i]);
      }
      const overlap = body.bands.filter((x, i) => body.bands.some((y, k) => k !== i
        && Number(x.min ?? 0) <= Number(y.max ?? nextTotal) && Number(x.max ?? nextTotal) >= Number(y.min ?? 0)));
      if (overlap.length) throw badRequest(`分档区间存在重叠：${overlap.map(o => o.name).join('、')}`);
    }
    if (body.rules) {
      assertRuleKeys(body.rules);                       // 规则键写错不会报错但永远不生效，必须在录入这一侧挡下
      await txdb.run('DELETE FROM score_rule WHERE template_id = ?', [t.id]);
      for (const rule of body.rules) {
        await txdb.run('INSERT INTO score_rule (id, template_id, rule_key, threshold, action, message, enabled) VALUES (?,?,?,?,?,?,?)',
          [newId(), t.id, rule.key, toNum(rule.threshold, 0), rule.action || 'warn', rule.message || '', rule.enabled === false ? 0 : 1]);
      }
    }
    /* 已启用模板的编辑必须继续满足启用条件；草稿模板允许暂存不完整配置。 */
    if (t.status === 'active') await validateTemplateForActivation(t.id, txdb);
  });
  await audit(req, { action: 'template.update', objectType: 'score_template', objectId: t.id, batchId: t.batch_id, detail: { fields: Object.keys(body) } });
  ok(res);
}));

r.post('/:id/templates/:tid/activate', admin, batchAccess, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const t = await db.get('SELECT * FROM score_template WHERE id = ? AND batch_id = ?', [req.params.tid, req.params.id]);
    if (!t) throw notFound('评分表模板不存在');
    /* 本届次已有按其他模板提交的当前评分时，切换启用模板会让汇总按新刻度读旧分：
       要么静默剔除，要么档位错判。此处直接拒绝，要求新建届次或在评审开始前完成模板切换。 */
    const foreign = await db.get(
      `SELECT COUNT(*) AS c FROM review_submission s JOIN review_sheet rs ON rs.id = s.sheet_id
        WHERE s.batch_id = ? AND s.status = 'current' AND rs.template_id <> ?`, [t.batch_id, t.id]);
    if (Number(foreign?.c || 0) > 0) throw conflict('本届次已有按其他评分模板提交的评分，不能切换启用模板；请保持当前模板，或新建届次重新评审');
    await validateTemplateForActivation(t.id);
    await db.tx(async txdb => {
      await txdb.run("UPDATE score_template SET status = 'archived' WHERE batch_id = ? AND status = 'active' AND id <> ?", [t.batch_id, t.id]);
      await txdb.run("UPDATE score_template SET status = 'active', updated_at = ? WHERE id = ?", [nowStr(), t.id]);
    });
    await audit(req, { action: 'template.activate', objectType: 'score_template', objectId: t.id, batchId: t.batch_id });
    return { active: t.id };
  });
  ok(res, out);
}));

r.get('/:id/managers', admin, batchAccess, h(async (req, res) => {
  const rows = await db.all(`SELECT a.id, a.name, a.login_name, a.department_name, m.account_id, m.relation, m.created_at
    FROM batch_manager m JOIN account a ON a.id=m.account_id WHERE m.batch_id=? ORDER BY m.relation, a.name`, [req.params.id]);
  /* 部门管理员只确认自己与创建人；登录账号属于内部信息，不随只读列表横向扩散。 */
  const managers = isSuperAdmin(req.account) ? rows : rows
    .filter(r => r.account_id === req.account.id || r.relation === 'creator')
    .map(({ login_name, ...row }) => row);
  ok(res, { managers });
}));

r.put('/:id/managers', superAdmin, batchAccess, h(async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.account_ids) ? req.body.account_ids : []).map(x => clean(x, 64)).filter(Boolean))];
  for (const id of ids) {
    const acc = await db.get("SELECT id FROM account WHERE id=? AND role='department_admin' AND status='active'", [id]);
    if (!acc) throw badRequest(`管辖管理员不存在、已停用或不是部门管理员：${id}`);
  }
  await db.tx(async tx => {
    const keep = new Set(ids);
    const existing = await tx.all('SELECT account_id, relation FROM batch_manager WHERE batch_id=?', [req.params.id]);
    for (const row of existing) {
      if (row.relation !== 'creator' && !keep.has(row.account_id)) await tx.run('DELETE FROM batch_manager WHERE batch_id=? AND account_id=?', [req.params.id, row.account_id]);
    }
    for (const id of ids) {
      const old = await tx.get('SELECT relation FROM batch_manager WHERE batch_id=? AND account_id=?', [req.params.id, id]);
      if (!old) await tx.run("INSERT INTO batch_manager (batch_id,account_id,relation,assigned_by,created_at) VALUES (?,?,'assigned',?,?)", [req.params.id, id, req.account.id, nowStr()]);
      else if (old.relation !== 'creator') await tx.run("UPDATE batch_manager SET relation='assigned', assigned_by=? WHERE batch_id=? AND account_id=?", [req.account.id, req.params.id, id]);
    }
  });
  await audit(req, { action: 'batch.managers_update', objectType: 'batch', objectId: req.params.id, batchId: req.params.id, detail: { account_ids: ids } });
  ok(res, { updated: ids.length });
}));

export default r;
