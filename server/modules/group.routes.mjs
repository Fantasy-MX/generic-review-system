import { Router } from 'express';
import multer from 'multer';
import config from '../config.mjs';
import { patchMulterNames } from '../lib/upload.mjs';
import { db } from '../db/index.mjs';
import { h, ok, idempotent } from '../lib/http.mjs';
import { requireManagement } from '../lib/auth.mjs';
import { requireBatchField, requireResourceField, assertBatchAccess, requestAdminScope, isSuperAdmin } from '../lib/access.mjs';
import { listCandidateExperts } from '../services/assign.mjs';
import { newId, nowStr, clean, js, j, formYes, normTime, deadlineMoment } from '../lib/util.mjs';
import { normReviewTime, assertReviewOrder } from '../lib/review-time.mjs';
import { notFound, conflict, badRequest, assert } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { getParams, PARAM_PRESETS } from '../lib/params.mjs';
import { moveProject, categoryName } from '../services/states.mjs';
import { moveToGroup, withdrawFromGroup } from '../services/grouping.mjs';
import { groupCapPlan, capAckConflict, raiseCapToIn } from '../services/group-cap.mjs';
import { nextOrdinal, setGroupOrder, groupOrderSql, nextGroupOrdinal, renumberBatchGroups, setBatchGroupOrder } from '../services/group-order.mjs';
import { planPanelImport, commitPanelImport } from '../services/panel-import.mjs';
import { buildPanelTemplate } from '../services/xlsx-export.mjs';
import { getCurrentStage } from '../services/workflow.mjs';
import { activeLinkCondition } from '../services/workflow.mjs';

const r = Router();
const admin = requireManagement();
const batchQueryAccess = requireBatchField('query');
const batchBodyAccess = requireBatchField('body');
const groupAccess = requireResourceField('review_group');
/** 评委数不再设届次级上下限：新组建名单上限取此宽松值，实际由组内名单决定 */
const GROUP_MAX_FALLBACK = 99;
const uploadXlsx = patchMulterNames(multer({ storage: multer.memoryStorage(), limits: { fileSize: config.upload.xlsxMaxBytes } }), { fileSize: config.upload.xlsxMaxBytes });

/** 只认 xlsx/xls 魔数或扩展名，给出中文提示 */
function assertXlsx(file) {
  assert(file, '请选择要导入的 xlsx 文件');
  const head = file.buffer?.slice(0, 2).toString('latin1');
  const ext = String(file.originalname || '').toLowerCase().split('.').pop();
  if (head !== 'PK' && !['xls'].includes(ext)) throw badRequest('文件格式不正确：请上传由模板另存得到的 .xlsx（或 .xls）文件');
}

async function assertPanelImportScope(req, batchId, buffer) {
  if (isSuperAdmin(req.account)) return;
  const plan = await planPanelImport(buffer, { batchId });
  const scope = await requestAdminScope(req);
  const allowed = new Set((await listCandidateExperts(batchId, scope)).map(x => x.id));
  const rejected = plan.groups.flatMap(g => g.experts.filter(e => !allowed.has(e.expert_id)).map(e => `${g.name}：${e.name}（${e.login}）`));
  if (rejected.length) throw badRequest(`以下专家不在本届次相关专家范围，不能由部门管理员导入：${rejected.join('、')}`);
}

async function groupLoad(groupId) {
  const row = await db.get('SELECT COUNT(*) AS c FROM project_group_link WHERE group_id = ?', [groupId]);
  const exp = await db.get("SELECT COUNT(DISTINCT expert_id) AS c FROM assign_task WHERE group_id = ? AND active_key IS NOT NULL", [groupId]);
  return { projects: row?.c || 0, experts: exp?.c || 0 };
}

/* 只校验评审对象数上下限：评委人数不设上下限（需求 §5.2 / §7），
   min_experts / max_experts 两列仅为兼容旧库保留，新建组固定写 1~99 席位，不参与任何判定。 */
const LIMIT_DEFS = [
  ['min_projects', 'max_projects', '评审对象数', 'projects'],
];

/**
 * 上下限统一校验：缺省沿用 base，填了就必须是合法整数，且下限 ≤ 上限、上限不得小于已有实际数量。
 * 之前这里完全不校验，可把下限存成负数、非数字甚至大于上限，脏数据再进②③步就会以各种奇怪方式报错。
 */
function resolveLimits(src, base, load = { projects: 0, experts: 0 }) {
  const out = {};
  for (const [kMin, kMax, label, loadKey] of LIMIT_DEFS) {
    const raw = v => (v === undefined || v === null || v === '' ? null : v);
    const min = Number(raw(src[kMin]) ?? base[kMin]);
    const max = Number(raw(src[kMax]) ?? base[kMax]);
    if (!Number.isInteger(min) || min < 0) throw badRequest(`${label}下限需为不小于 0 的整数，当前为「${src[kMin] ?? base[kMin]}」`);
    if (!Number.isInteger(max) || max < 1) throw badRequest(`${label}上限需为正整数，当前为「${src[kMax] ?? base[kMax]}」`);
    if (min > max) throw badRequest(`${label}下限 ${min} 不能大于上限 ${max}`);
    const have = load[loadKey] || 0;
    if (max < have) throw badRequest(`${label}上限不能小于该组现有数量 ${have}，请先移出后再调低`);
    if (min > have && have > 0) { /* 允许：下限高于现有人数只作为待办提示，不阻断保存 */ }
    out[kMin] = min; out[kMax] = max;
  }
  /* min_experts / max_experts 两列在 schema 里是 NOT NULL（旧库沿用），
     但业务上已取消评委数上下限，因此一律按 base 的固定席位落库，不接受外部输入，
     也不参与任何校验——少了这一段会让建组 INSERT 直接撞 NOT NULL 约束。 */
  out.min_experts = Number.isInteger(base.min_experts) ? base.min_experts : 1;
  out.max_experts = Number.isInteger(base.max_experts) ? base.max_experts : GROUP_MAX_FALLBACK;
  return out;
}

r.get('/', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  /* 组的展示顺序＝管理员在「建组并归组」里拖出来的 `ordinal`（判据与排序串只在 services/group-order.mjs 一份），
     没编过号的旧数据退化为建组先后；这里若再自己写一遍 created_at，下拉与卡片两处就会分叉 */
  const rows = await db.all(`SELECT * FROM review_group g WHERE g.batch_id = ? AND ${activeLinkCondition('g', 'g')} ORDER BY ${groupOrderSql()}`, [batchId]);
  for (const g of rows) {
    const load = await groupLoad(g.id);
    g.project_count = load.projects;
    g.expert_count = load.experts;
    g.category_codes = j(g.category_codes, []);
    g.ok = load.projects >= g.min_projects && load.projects <= g.max_projects;
  }
  /* 一并下发届次窗口：编辑弹层要把"留空=沿用届次"的当前值显示出来，
     而不是让界面再猜一次（猜出来的值一旦和库不同，保存就会把别组的时间改掉）。 */
  const batch = await db.get('SELECT review_start, review_end FROM batch WHERE id = ?', [batchId]);
  ok(res, { groups: rows, batch: batch || null });
}));

r.get('/unassigned', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  const rows = await db.all(
    `SELECT p.id, p.recommend_seq, p.title, p.category_code, p.status, p.recommend_unit, p.first_member_name
     FROM project p LEFT JOIN project_group_link l ON l.project_id = p.id AND ${activeLinkCondition('p', 'l')}
     WHERE p.batch_id = ? AND l.id IS NULL ORDER BY p.recommend_seq, p.id`, [batchId]);
  ok(res, { projects: rows.map(x => ({ ...x, category_name: categoryName(x.category_code) })) });
}));

/** 「建组·评委·派发」批量导入模板（三个 sheet + 填写说明） */
r.get('/panel-template', admin, h(async (req, res) => {
  const buf = buildPanelTemplate();
  const stamp = nowStr().replace(/[-: ]/g, '').slice(0, 14);
  const name = `建组评委派发-导入模板-${stamp}.xlsx`;
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
}));

/** 批量导入预览：只解析与校验，绝不写库 */
r.post('/import-panel/preview', admin, uploadXlsx.single('file'), batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  assertXlsx(req.file);
  await assertPanelImportScope(req, batchId, req.file.buffer);
  const plan = await planPanelImport(req.file.buffer, { batchId });
  ok(res, { ...plan, file: req.file.originalname, size_bytes: req.file.size });
}));

/** 批量导入正式执行：建组/改组 → 归组 → 评委名单 → 自动派发（换组需先确认收回未评分任务） */
r.post('/import-panel/commit', admin, uploadXlsx.single('file'), batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  assertXlsx(req.file);
  await assertPanelImportScope(req, batchId, req.file.buffer);
  const allow = req.body?.allow_recall_unscored === 'true' || req.body?.allow_recall_unscored === true;
  /* N-4：部分失败抛 409 时审计也不能丢——已成功写入的那部分组没有留痕，
     事后就说不清"那次导入到底动了几组"。失败时把冲突明细一并记下再原样抛出。 */
  let out;
  try {
    out = await idempotent(req, () => commitPanelImport(req.file.buffer, { batchId, actorId: req.account.id, allowRecallUnscored: allow }));
  } catch (e) {
    await audit(req, {
      action: 'group.import_panel', objectType: 'review_group', batchId, objectLabel: req.file.originalname,
      detail: { partial_error: e.message, ...(e.extra?.stats || {}), file: req.file.originalname, recall_confirmed: allow },
    }).catch(() => {});
    throw e;
  }
  await audit(req, {
    action: 'group.import_panel', objectType: 'review_group', batchId, objectLabel: req.file.originalname,
    detail: { ...(out.stats || {}), file: req.file.originalname, recall_confirmed: allow },
  });
  ok(res, { ...out, file: req.file.originalname });
}));

r.post('/', admin, batchBodyAccess, h(async (req, res) => {
  const b = req.body || {};
  const batchId = clean(b.batch_id, 32);
  assert(batchId, '请指定届次');
  assert(clean(b.name), '请填写评审组名称');
  const stage = await getCurrentStage(batchId);
  if (await db.get('SELECT id FROM review_group WHERE batch_id = ? AND COALESCE(stage_id,?) = ? AND name = ?', [batchId, '', stage?.id || '', clean(b.name, 100)])) throw conflict('同名评审组已存在');
  const params = await getParams(batchId);
  /* 建组默认值：届次参数没配这一键时按出厂预设补（同一出处，界面上与新建届次时看到的是一套数） */
  const preset = PARAM_PRESETS['校级'];
  const lim = resolveLimits(b, {
    min_projects: params.group_min_projects ?? preset.group_min_projects,
    max_projects: params.group_max_projects ?? preset.group_max_projects,
    min_experts: 1, max_experts: GROUP_MAX_FALLBACK,
  });
  const id = newId();
  /* 新建组默认继承所在届次的评审窗口（抄一份值，而不是"留空跟随"）：
     留空跟随的话，日后因为某个组要延期而把届次结束时间推后时，别的组会跟着一起变——
     而需求要的是"其他分组的评审时间保持不变"。空值仍代表"沿用届次"，这里只是先把当下的值落下来。 */
  const batch = await db.get('SELECT review_start, review_end FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');
  /* 取号必须写在事务里：MAX+1 读在事务外，两个管理员同时建组就会拿到同一个组顺序号，
     而顺序号没有唯一索引（有唯一索引的话就是一条英文 duplicate key 的 500）。 */
  await db.tx(async t => {
    await t.run(`INSERT INTO review_group (id, batch_id, name, discipline, category_codes, min_projects, max_projects,
        min_experts, max_experts, review_start, review_end, status, ordinal, created_at, stage_id, scope_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, batchId, clean(b.name, 100), clean(b.discipline, 100) || null, js(b.category_codes || []),
        lim.min_projects, lim.max_projects, lim.min_experts, lim.max_experts,
        batch.review_start || null, batch.review_end || null, 'open', await nextGroupOrdinal(t, batchId), nowStr(),
        stage?.id || null, `${batchId}:${stage?.id || 'legacy'}:${clean(b.name, 100)}`]);
  });
  await audit(req, { action: 'group.create', objectType: 'review_group', objectId: id, objectLabel: b.name, batchId });
  ok(res, { id });
}));

r.patch('/:id', admin, groupAccess, h(async (req, res) => {
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [req.params.id]);
  if (!g) throw notFound('评审组不存在');
  const b = req.body || {};
  /* M10：改名同样要查重并限长。新建路径已有唯一键检查，PATCH 直接 UPDATE 撞 UNIQUE 会落 500，
     与新建路径的中文 409 不一致；`clean(b.name)` 不限长又会把超长名称写进库/在别处被截断。 */
  const nextName = clean(b.name, 100) || g.name;
  if (nextName !== g.name && await db.get(
    'SELECT id FROM review_group WHERE batch_id = ? AND name = ? AND id <> ?', [g.batch_id, nextName, g.id])) {
    throw conflict('同名评审组已存在');
  }
  const lim = resolveLimits(b, g, await groupLoad(g.id));

  /* ---------------- 本组评审窗口 ----------------
     留空 = 沿用届次（新建组时已经把届次当时的值抄了一份，这里只是兜底与"显式清空"的出口）。
     只改一端时必须与"另一端按库里/届次补出来的值"比较——只拿这次传进来的两个字段自己比，
     等于"只改开始时间就绕过校验"。 */
  const has = k => Object.prototype.hasOwnProperty.call(b, k);
  const nextStart = has('review_start') ? normReviewTime(b.review_start, '本组评审开始时间') : g.review_start;
  const nextEnd = has('review_end') ? normReviewTime(b.review_end, '本组评审截止时间') : g.review_end;
  const batch = await db.get('SELECT name, review_start, review_end FROM batch WHERE id = ?', [g.batch_id]);
  const effStart = nextStart || batch?.review_start || '';
  const effEnd = nextEnd || batch?.review_end || '';
  assertReviewOrder(effStart, effEnd, '本组');

  /* 结束晚于届次：先拦下来问一句，确认（push_batch_end）后把届次结束一并推后，其他分组一行不动。
     两侧都过 deadlineMoment 再比：库里可能躺着只写到日的旧值，直接比 'YYYY-MM-DD' 与 'YYYY-MM-DD HH:MM'
     会得出相反结论（与 #112 同一族错）。 */
  const batchEnd = batch?.review_end || '';
  const beyond = !!(nextEnd && batchEnd && normTime(deadlineMoment(nextEnd)) > normTime(deadlineMoment(batchEnd)));
  if (beyond && !formYes(b.push_batch_end)) {
    throw conflict(
      `本组评审结束时间（${nextEnd}）晚于届次「${batch?.name || ''}」的结束时间（${batchEnd}）。`
      + `确认保存的话，届次的评审结束时间会一并推后到 ${nextEnd}（本组随之延长）；其他分组的评审时间保持不变。`,
      { code: 'GROUP_END_AFTER_BATCH', group_id: g.id, group_end: nextEnd, batch_end: batchEnd });
  }

  /* 组更新与"届次一并推后"必须同事务：两条独立写时若第二条失败，会留下组 end > 届次 end 的倒挂，
     而 effectiveEnd 取较早 → 承诺给该组的延长静默失效、接口却报成功。
     batchEnd 是事务外读的旧值，只能用来决定是否需要管理员表态；真正写入前必须重读并 CAS，
     否则另一个请求先把届次推得更晚，本请求可能反过来把它缩短。 */
  const windowWrite = await db.tx(async t => {
    await t.run('UPDATE review_group SET name = ?, discipline = ?, category_codes = ?, min_projects = ?, max_projects = ?, min_experts = ?, max_experts = ?, review_start = ?, review_end = ?, status = ? WHERE id = ?',
      [nextName, b.discipline !== undefined ? clean(b.discipline, 100) || null : g.discipline,
        js(b.category_codes ?? j(g.category_codes, [])),
        lim.min_projects, lim.max_projects, lim.min_experts, lim.max_experts,
        nextStart || null, nextEnd || null, b.status || g.status, g.id]);
    let batchEndAfter = batchEnd;
    let pushed = false;
    if (beyond) {
      const liveBatch = await t.get('SELECT review_end FROM batch WHERE id = ?', [g.batch_id]);
      batchEndAfter = liveBatch?.review_end || '';
      if (!batchEndAfter) throw conflict('届次结束时间刚被其他操作改变，请刷新后重试');
      /* 只推后、不退前：并发操作若已把届次推得比本组更晚，本组只保存自己的窗口，不覆盖更晚的届次值。 */
      if (normTime(deadlineMoment(nextEnd)) > normTime(deadlineMoment(batchEndAfter))) {
        /* 这里是直接写 batch 表，没有走届次 PATCH——那条路会把"从没单独调过时间"的组一起带走
           （见 batch.routes 的传导），而本条要的恰恰是**其他分组保持不变**，所以刻意绕开它。
           CAS 覆盖重读后、UPDATE 前又发生修改的窗口；打空则连组更新一起回滚。 */
        const res = await t.run(
          "UPDATE batch SET review_end = ?, updated_at = ? WHERE id = ? AND COALESCE(review_end,'') = COALESCE(?, '')",
          [nextEnd, nowStr(), g.batch_id, batchEndAfter]);
        if (Number(res?.changes ?? 1) < 1) throw conflict('届次结束时间刚被其他操作改变，请刷新后重试');
        pushed = true;
      }
    }
    return { batchEndAfter, pushed };
  });
  if (windowWrite.pushed) {
    await audit(req, { action: 'batch.update', objectType: 'batch', objectId: g.batch_id, objectLabel: batch?.name || '', batchId: g.batch_id,
      detail: { review_end: { from: windowWrite.batchEndAfter, to: nextEnd }, by_group: g.name } });
  }
  await audit(req, { action: 'group.update', objectType: 'review_group', objectId: g.id, objectLabel: g.name, batchId: g.batch_id, detail: b });
  await validateGroup(g.id, { strict: false });
  ok(res, { review_start: nextStart || batch?.review_start || '', review_end: nextEnd || windowWrite.batchEndAfter || '',
    review_from_group: !!nextEnd, batch_review_end: windowWrite.batchEndAfter });
}));

r.delete('/:id', admin, groupAccess, h(async (req, res) => {
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [req.params.id]);
  if (!g) throw notFound('评审组不存在');
  const load = await groupLoad(g.id);
  if (load.projects || load.experts) {
    throw conflict(`该组内仍有 ${load.projects} 项评审对象 / ${load.experts} 位评委挂有生效任务，请先「撤回未分组」或跨组调剂移出评审对象，并收回/替换任务后再删除`);
  }
  /* 删一组就把本届次的组顺序重收成 1..N，不留空洞（与撤回未分组收组内序号同一套做法） */
  await db.tx(async t => {
    await t.run('DELETE FROM review_group WHERE id = ?', [g.id]);
    await renumberBatchGroups(t, g.batch_id);
  });
  await audit(req, { action: 'group.delete', objectType: 'review_group', objectId: g.id, objectLabel: g.name, batchId: g.batch_id });
  ok(res);
}));

/**
 * 分组：项目 imported → grouped。
 * 超过本组评审对象数上限时不再是硬拒（需求方 2026-10-20 定）：
 *   · 没带表态参数 `group_cap_ack` → 409，响应里下发 `cap_adjust = { group, from, to }`，
 *     让界面原样问一句"是否同时把本组上限调到 N"；
 *   · 带了表态 → 与归组写入同一个事务里把上限抬到实际条数（只抬不降、不动下限，判据见 services/group-cap.mjs）。
 * 汇总表 / 材料包导入那条路不受本条限制（表里写了几项就是几项，导入自己抬上限，无需表态）。
 */
r.post('/:id/projects', admin, groupAccess, h(async (req, res) => {
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [req.params.id]);
  if (!g) throw notFound('评审组不存在');
  const ids = (req.body?.project_ids || []).map(x => clean(x, 32)).filter(Boolean);
  assert(ids.length, '请选择要分入的评审对象');
  const load = await groupLoad(g.id);
  const want = load.projects + ids.length;
  /* 是否需要表态按"请求要进去的条数"判（宁可多问一句，也不让界面点了就超）；
     真正抬到几则在事务里按落库后的实际条数算——被跳过的行不该把上限抬虚。判据见 services/group-cap.mjs */
  const capPlan = groupCapPlan(g, want);
  if (capPlan && !formYes(req.body?.group_cap_ack)) throw capAckConflict(g, want);
  const added = [], skipped = [];
  let capAdjust = null;
  await db.tx(async t => {
    for (const pid of ids) {
      const p = await t.get('SELECT * FROM project WHERE id = ? AND batch_id = ?', [pid, g.batch_id]);
      if (!p) { skipped.push({ id: pid, reason: '评审对象不存在或不属于本届次' }); continue; }
      if (['summarized', 'locked'].includes(p.status)) { skipped.push({ id: pid, reason: '评审对象已汇总锁定，不能再调整分组' }); continue; }
      const existed = await t.get('SELECT group_id FROM project_group_link WHERE project_id = ? AND COALESCE(stage_id,?) = ?', [pid, '', g.stage_id || '']);
      if (existed) { skipped.push({ id: pid, reason: existed.group_id === g.id ? '已在该组' : '已属于其他评审组，请用"跨组调剂"' }); continue; }
      /* 未分组却还挂着生效任务：只有历史脏数据（旧版删链不收任务）会走到这里。
         直接归组会让"名单外评委"凭空多出一项评审对象，先让他去收回任务。 */
      const live = await t.get('SELECT COUNT(*) AS c FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL', [pid]);
      if (Number(live?.c || 0) > 0) { skipped.push({ id: pid, reason: `该评审对象仍有 ${live.c} 条生效评审任务，请先到「分组与评委」收回任务再归组` }); continue; }
      await moveProject(t, p, 'grouped');
      await t.run('INSERT INTO project_group_link (id, project_id, group_id, ordinal, created_at, stage_id, scope_key) VALUES (?,?,?,?,?,?,?)',
        [newId(), pid, g.id, await nextOrdinal(t, g.id), nowStr(), g.stage_id || null, `${pid}:${g.stage_id || 'legacy'}`]);
      added.push(pid);
    }
    if (capPlan) {
      const now = Number((await t.get('SELECT COUNT(*) AS c FROM project_group_link WHERE group_id = ?', [g.id]))?.c || 0);
      capAdjust = await raiseCapToIn(t, g.id, now);
    }
  });
  await audit(req, {
    action: 'group.assign_projects', objectType: 'review_group', objectId: g.id, objectLabel: g.name, batchId: g.batch_id,
    /* cap_adjust 只在管理员表过态时才有值：对象型的 detail 不进一句话摘要，但完整留在详情 JSON 里可查 */
    detail: { added, skipped, cap_adjust: capAdjust },
  });
  ok(res, { added, skipped, load: await groupLoad(g.id), cap_adjust: capAdjust });
}));

/**
 * 组内排序（组内序号 1..N）：管理员手工调整某组内评审对象的展示顺序。
 * 只动 project_group_link.ordinal，与「原始序号」project.recommend_seq 无关；
 * 必须提交本组全部评审对象的完整顺序，避免出现漏排后序号错位。
 */
r.put('/:id/order', admin, groupAccess, h(async (req, res) => {
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [req.params.id]);
  if (!g) throw notFound('评审组不存在');
  const ids = [...new Set((req.body?.project_ids || []).map(x => clean(x, 32)).filter(Boolean))];
  assert(ids.length, '请提交组内评审对象的排序');
  /* 成员清单与写入同一事务：事务外先读，中间有人撤回/调剂会把"全量"校验骗过去 */
  const count = await db.tx(async t => {
    const rows = await t.all('SELECT project_id FROM project_group_link WHERE group_id = ?', [g.id]);
    const members = new Set(rows.map(x => String(x.project_id)));
    for (const pid of ids) assert(members.has(String(pid)), '排序列表包含不属于该组的评审对象，请刷新后重试');
    assert(ids.length === members.size, `请提交本组全部 ${members.size} 项评审对象的排序（当前 ${ids.length} 项）`);
    return setGroupOrder(t, g.id, ids);
  });
  await audit(req, { action: 'group.reorder', objectType: 'review_group', objectId: g.id, objectLabel: g.name, batchId: g.batch_id, detail: { project_ids: ids } });
  ok(res, { group_id: g.id, count, project_ids: ids });
}));

/**
 * 组顺序（组在本届次里排第几位 1..N）：管理员在「建组并归组」里拖动卡片调整，
 * 建错顺序不必改库。只动 review_group.ordinal，不改组名、不改归属、不动任何任务。
 * 与组内排序同一套严格口径：必须一次提交本届次全部组，漏一组就 400 说明差几组，
 * 免得"提交了子集"把没提交的那几组排到随机位置。
 * 这个顺序同时是专家端待评列表的分组先后与导出件的分组聚段先后（需求 §9.4）。
 */
r.put('/order', admin, batchBodyAccess, h(async (req, res) => {
  const batchId = clean(req.body?.batch_id, 32);
  assert(batchId, '请指定届次');
  const ids = [...new Set((req.body?.group_ids || []).map(x => clean(x, 32)).filter(Boolean))];
  assert(ids.length, '请提交评审组的排序');
  /* 成员清单与写入放在同一个事务里取：事务外先读一遍，中间有人新建/删除组就会
     把"整组覆盖"的校验骗过去（SQLite 写事务串行队列兜得住） */
  const out = await db.tx(async t => {
    /* 届次先确认存在：不确认时"本届次 0 个组"会把错误说成"请提交本届次全部 0 个评审组的排序"，
       管理员看了不知道该提交什么 */
    const bt = await t.get('SELECT name FROM batch WHERE id = ?', [batchId]);
    assert(bt, '届次不存在');
    const rows = await t.all('SELECT id FROM review_group WHERE batch_id = ?', [batchId]);
    const members = new Set(rows.map(x => String(x.id)));
    for (const id of ids) assert(members.has(String(id)), '排序列表包含不属于本届次的评审组，请刷新后重试');
    assert(ids.length === members.size, `请提交本届次全部 ${members.size} 个评审组的排序（当前 ${ids.length} 个）`);
    const count = await setBatchGroupOrder(t, batchId, ids);
    return { count, members, batchName: bt.name };
  });
  await audit(req, { action: 'group.reorder_groups', objectType: 'batch', objectId: batchId, objectLabel: out.batchName, batchId, detail: { group_ids: ids } });
  ok(res, { batch_id: batchId, count: out.count, group_ids: ids });
}));

/** 跨组调剂并记录（闸门与收回全部在 services/grouping.mjs，本路由只做参数与留痕） */
r.post('/:id/move', admin, groupAccess, h(async (req, res) => {
  const target = await db.get('SELECT batch_id FROM review_group WHERE id=?', [clean(req.body?.to_group_id, 32)]);
  if (!target) throw notFound('目标评审组不存在');
  await assertBatchAccess(req.account, target.batch_id);
  const out = await idempotent(req, async () => {
    const r2 = await moveToGroup({
      fromGroupId: clean(req.params.id, 32),
      toGroupId: clean(req.body?.to_group_id, 32),
      projectId: clean(req.body?.project_id, 32),
      reason: clean(req.body?.reason, 500),
      actorId: req.account.id,
      allowRecallUnscored: req.body?.allow_recall_unscored === true,
      /* 目标组上限的表态：与手工归组同一个参数名，界面勾选后才带（判据在 services/group-cap.mjs） */
      groupCapAck: formYes(req.body?.group_cap_ack),
    });
    await audit(req, {
      action: 'group.move_project', objectType: 'project', objectId: r2.project_id, objectLabel: r2.title,
      batchId: r2.batch_id,
      detail: { from: r2.from, to: r2.to, reason: r2.reason, tasks_recalled: r2.recalled, cap_adjust: r2.cap_adjust },
    });
    return r2;
  });
  ok(res, out);
}));

/**
 * 撤回未分组（需求 §5.2「下发后纠错调整」）：把评审对象从本组退回未分组。
 * 有生效任务时默认整批拒绝；勾选 allow_recall_unscored 才先收回未评分任务。
 * 已提交评分的评审对象无论怎么勾选都不允许撤回（409 里给出该走哪条路）。
 */
r.post('/:id/withdraw', admin, groupAccess, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const r2 = await withdrawFromGroup({
      groupId: clean(req.params.id, 32),
      projectIds: (req.body?.project_ids || []).map(x => clean(x, 32)).filter(Boolean),
      reason: clean(req.body?.reason, 500),
      actorId: req.account.id,
      allowRecallUnscored: req.body?.allow_recall_unscored === true,
    });
    await audit(req, {
      action: 'group.withdraw', objectType: 'review_group', objectId: r2.group_id, objectLabel: r2.group,
      batchId: r2.batch_id,
      detail: {
        reason: clean(req.body?.reason, 500),
        withdrawn: r2.withdrawn.map(x => x.project_id),
        tasks_recalled: r2.recalled,
        blocked: r2.blocked.map(x => ({ project_id: x.project_id, reason: x.reason })),
      },
    });
    return r2;
  });
  ok(res, out);
}));

/** 组内完整性校验（只看评审对象数上下限；评委数不设上下限） */
async function validateGroup(groupId, { strict = true } = {}) {
  const g = await db.get('SELECT * FROM review_group WHERE id = ?', [groupId]);
  if (!g) throw notFound('评审组不存在');          // 组不存在时报 404，不要让下一行读 null 抛 TypeError 变 500
  const load = await groupLoad(groupId);
  const problems = [];
  /* 空组单独说一句：默认下限已是 1（需求方 2026-10-20 定），"0 低于下限 1"这种写法
     会把"这组还没归过评审对象"说成"参数设错了"，与派发前校验里的口径不一致。 */
  if (!load.projects) problems.push('组内还没有评审对象，先归组才能派发');
  else if (load.projects < g.min_projects) problems.push(`评审对象数 ${load.projects} 低于下限 ${g.min_projects}`);
  if (load.projects > g.max_projects) problems.push(`评审对象数 ${load.projects} 超过上限 ${g.max_projects}`);
  if (!load.experts) problems.push('尚未指定固定评委');
  if (strict && problems.length) throw conflict(`评审组「${g.name}」校验未通过：${problems.join('；')}`, { problems });
  return { group_id: groupId, name: g.name, ...load, problems };
}

r.post('/:id/validate', admin, groupAccess, h(async (req, res) => ok(res, await validateGroup(req.params.id))));
r.get('/:id/check', admin, groupAccess, h(async (req, res) => ok(res, await validateGroup(req.params.id, { strict: false }))));

export default r;
