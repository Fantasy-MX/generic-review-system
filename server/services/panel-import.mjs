import { parseWorkbookInWorker, xlsxLimits } from './xlsx-parse.mjs';
import { db } from '../db/index.mjs';
import { badRequest, conflict } from '../lib/errors.mjs';
import { clean, newId, nowStr } from '../lib/util.mjs';
import { getParams, PARAM_PRESETS } from '../lib/params.mjs';
import { checkAvoidance } from './avoidance.mjs';
import { setGroupPanel, syncGroupTasks } from './assign.mjs';
import { dispatchLoadOf, recallTasksIn } from './grouping.mjs';
import { moveProject } from './states.mjs';
import { titleKey } from './import-contract.mjs';
import { nextOrdinal, renumberGroup, nextGroupOrdinal } from './group-order.mjs';

/**
 * 「建组 → 指定固定评委 → 派发任务」批量导入（需求 v1.5 第 29 条）。
 *
 * 一张 xlsx 三个 sheet 一次讲清三件事：
 *   评审组    组名 / 学科方向 / 成果数上下限（评委数不设上下限）
 *   组内成果  组名 / 单位推荐序号（可留空；留空时按成果名称唯一定位）
 *   组评委    组名 / 登录账号（专家姓名仅作人工核对）
 *
 * 两步式，与材料包导入一致：
 *   planPanelImport   —— 只解析与校验，绝不写库
 *   commitPanelImport —— 落库：建组/改组 → 归组（含跨组调剂）→ setGroupPanel → syncGroupTasks
 *
 * 写库全部复用页面上同一套服务函数（setGroupPanel 先收回后补派、syncGroupTasks 内含回避校验），
 * 因此「导入一次」与「在页面上手工点一遍」的结果与留痕完全一致，不存在第二套口径。
 */

const norm = s => String(s ?? '').replace(/[\s\u3000]/g, '').toLowerCase();
/* 归一化键相同（仅全半角/标点差异）时的二次细分口径：与统一前的 panel 判据一致。
   只在"归一化后命中多条"时启用，收益是历史派发表仍能唯一定位，代价是新口径的宽匹配不被放弃。 */
const legacyTitleNorm = s => String(s ?? '').replace(/[\s\u3000]/g, '').toLowerCase();
const SHEET_ALIASES = {
  groups: ['评审组', '评审组设置', '组', 'groups'],
  projects: ['组内成果', '组内评审对象', '评审对象', '成果分配', 'projects'],
  experts: ['组评委', '评委', '固定评委', '专家', 'experts'],
};
const COLS = {
  groups: { name: ['评审组名称', '组名称', '评审组', '名称'], discipline: ['学科方向', '方向'],
    min_projects: ['成果数下限', '成果下限', '评审对象数下限', '评审对象下限'], max_projects: ['成果数上限', '成果上限', '评审对象数上限', '评审对象上限'] },
  projects: { group: ['评审组名称', '所属评审组', '评审组', '组名称'], seq: ['单位推荐序号', '推荐序号', '序号'],
    title: ['成果名称', '推荐成果名称', '评审对象名称', '推荐评审对象名称'] },
  experts: { group: ['评审组名称', '所属评审组', '评审组', '组名称'], login: ['登录账号', '账号', '工号', 'login'],
    name: ['专家姓名', '姓名'] },
};

const pickRow = raw => {
  const o = {};
  for (const [k, v] of Object.entries(raw)) o[norm(k)] = v;
  return o;
};
const cellOf = (row, keys) => {
  for (const k of keys) { const v = row[norm(k)]; if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim(); }
  return '';
};

/** 按别名定位 sheet；找不到必需 sheet 时给中文错误。解析在 Worker 内完成（见 services/xlsx-parse.mjs） */
async function readSheets(buffer) {
  const parsed = await parseWorkbookInWorker(buffer, xlsxLimits(), { allSheets: true })
    .catch(() => { throw badRequest('工作簿无法读取，请确认上传的是 .xlsx 文件'); });
  const names = parsed.sheetNames || [];
  const out = {};
  for (const [key, aliases] of Object.entries(SHEET_ALIASES)) {
    const name = names.find(n => aliases.some(a => norm(n) === norm(a)))
      || names.find(n => aliases.some(a => norm(n).includes(norm(a))));
    if (!name) {
      if (key === 'groups') throw badRequest(`工作簿缺少「评审组」sheet，请按导入模板的三个 sheet 组织：评审组 / 组内成果 / 组评委`);
      out[key] = { sheet: null, rows: [] };
      continue;
    }
    const aoa = (parsed.sheets?.[name] || []).map(r => Array.isArray(r) ? r : []);
    const head = (aoa.shift() || []).map(h => String(h));
    const rows = aoa.map((r, i) => ({ __no: i + 2, __raw: pickRow(Object.fromEntries(head.map((h, c) => [h, r[c]]))) }))
      .filter(x => Object.values(x.__raw).some(v => String(v ?? '').trim() !== ''));
    out[key] = { sheet: name, rows };
  }
  return out;
}

const intOf = (s, dflt) => {
  if (s === '' || s === null || s === undefined) return dflt;
  const n = Number(s);
  return Number.isInteger(n) ? n : NaN;
};

async function buildPlan(buffer, { batchId }) {
  if (!batchId) throw badRequest('缺少届次，无法导入分组配置');
  const batch = await db.get('SELECT id, name FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw badRequest('届次不存在');
  const params = await getParams(batchId);
  /* 表里没写上下限时按本届次默认值建组；届次也没配这一键时回退到出厂预设（1 / 50，需求方 2026-10-20 定），
     数字只有一份出处（PARAM_PRESETS），这里不再自带一套私有默认值。 */
  const preset = PARAM_PRESETS['校级'];
  const defs = {
    min_projects: intOf(params.group_min_projects, preset.group_min_projects),
    max_projects: intOf(params.group_max_projects, preset.group_max_projects),
    min_experts: 1, max_experts: 99,
  };
  const sh = await readSheets(buffer);
  const warnings = [];
  const issues = [];
  const add = (row, field, reason) => issues.push({ sheet: row.__sheet, no: row.__no, field, reason });

  /* ---------- ① 评审组 ---------- */
  const existGroups = await db.all('SELECT * FROM review_group WHERE batch_id = ?', [batchId]);
  const byName = new Map(existGroups.map(g => [norm(g.name), g]));
  const groups = [];
  const groupByNorm = new Map();
  for (const r of sh.groups.rows.map(x => ({ ...x, __sheet: '评审组' }))) {
    const name = cellOf(r.__raw, COLS.groups.name);
    if (!name) { add(r, '评审组名称', '缺少评审组名称'); continue; }
    const key = norm(name);
    if (groupByNorm.has(key)) { add(r, '评审组名称', `与第 ${groupByNorm.get(key).__no} 行同名，已合并到同一组`); warnings.push(`「${name}」重复出现，按同一组处理`); continue; }
    /* 评委数不设上下限（需求 §5.2 / §7）：库里两列固定写 1~99 席位，模板与校验均不再涉及 */
    const lim = {
      min_projects: intOf(cellOf(r.__raw, COLS.groups.min_projects), defs.min_projects),
      max_projects: intOf(cellOf(r.__raw, COLS.groups.max_projects), defs.max_projects),
      min_experts: defs.min_experts, max_experts: defs.max_experts,
    };
    const bad = [];
    for (const [k, label] of [['projects', '成果数']]) {
      const mn = lim[`min_${k}`], mx = lim[`max_${k}`];
      if (!Number.isInteger(mn) || mn < 0) bad.push(`${label}下限需为不小于 0 的整数`);
      if (!Number.isInteger(mx) || mx < 1) bad.push(`${label}上限需为正整数`);
      if (Number.isInteger(mn) && Number.isInteger(mx) && mn > mx) bad.push(`${label}下限 ${mn} 不能大于上限 ${mx}`);
    }
    const exist = byName.get(key) || null;
    const g = {
      key, name, discipline: cellOf(r.__raw, COLS.groups.discipline) || exist?.discipline || '',
      ...lim, group_id: exist?.id || null, is_new: !exist, __no: r.__no,
      projects: [], experts: [],
    };
    if (exist) {
      const mx = g.max_projects;
      const have = (await db.get('SELECT COUNT(*) c FROM project_group_link WHERE group_id = ?', [exist.id])).c;
      if (Number.isInteger(mx) && have > mx) bad.push(`成果数上限 ${mx} 小于该组现有 ${have}，请先移出`);
    }
    if (bad.length) bad.forEach(m => add(r, '上下限', m));
    groups.push(g);
    groupByNorm.set(key, g);
  }
  if (!groups.length) throw badRequest('「评审组」sheet 没有有效数据行');

  /* ---------- ② 组内成果 ---------- */
  /* 推荐序号允许重复（单位内部相对排序）、也允许留空，这里按序号保存候选集合并另建名称索引：
     序号命中多项时必须再用「成果名称」唯一区分，绝不静默取一条，否则会把成果归错组；
     序号留空的成果只能靠名称定位。 */
  const allProjects = await db.all(
    'SELECT id, recommend_seq, title, status, recommend_unit FROM project WHERE batch_id = ?', [batchId],
  );
  const projBySeq = new Map();
  const projByTitle = new Map();
  for (const p of allProjects) {
    const t = titleKey(p.title);
    /* 空键（名称只有标点）不进索引：否则互不相同的名称会被当成同一项 */
    if (t) {
      if (!projByTitle.has(t)) projByTitle.set(t, []);
      projByTitle.get(t).push(p);
    }
    if (p.recommend_seq === null || p.recommend_seq === undefined) continue;
    const k = Number(p.recommend_seq);
    if (!projBySeq.has(k)) projBySeq.set(k, []);
    projBySeq.get(k).push(p);
  }
  const curLinks = await db.all(
    `SELECT l.project_id, l.group_id, g.name AS group_name FROM project_group_link l
     LEFT JOIN review_group g ON g.id = l.group_id
     WHERE l.project_id IN (SELECT id FROM project WHERE batch_id = ?)`, [batchId]);
  const linkByProject = new Map(curLinks.map(x => [x.project_id, x]));  const seenProject = new Map();
  /* 下发后改分组的代价，导入前就要摊开：一次查出全部涉及成果的派发负担，
     与页面上的「撤回未分组 / 跨组调剂」用同一个函数，判定不会有第二套口径。 */
  const loadMap = await dispatchLoadOf(allProjects.map(p => p.id));
  for (const r of sh.projects.rows.map(x => ({ ...x, __sheet: '组内成果' }))) {
    const gname = cellOf(r.__raw, COLS.projects.group);
    const seqRaw = cellOf(r.__raw, COLS.projects.seq);
    const sheetTitle = cellOf(r.__raw, COLS.projects.title);
    const g = groupByNorm.get(norm(gname));
    if (!g) { add(r, '评审组名称', `「${gname || '空'}」不在「评审组」sheet 中`); continue; }
    const blankSeq = seqRaw === '' || seqRaw === null || seqRaw === undefined;
    const seq = blankSeq ? null : Number(seqRaw);
    let p = null;
    if (blankSeq) {
      /* 序号可以留空：这时只能按成果名称定位，且必须唯一，绝不猜 */
      const byTitle = sheetTitle ? (projByTitle.get(titleKey(sheetTitle)) || []) : [];
      if (byTitle.length === 1) p = byTitle[0];
      else if (!byTitle.length) { add(r, '成果名称', `序号留空，且本届次没有名称为「${sheetTitle || '空'}」的成果`); continue; }
      else {
        /* 归一化后撞桶：先按旧口径（只去空白+小写）再分一次，仍多条才交人工 */
        const narrow = byTitle.filter(x => legacyTitleNorm(x.title) === legacyTitleNorm(sheetTitle));
        if (narrow.length === 1) { p = narrow[0]; warnings.push(`名称「${sheetTitle}」归一化后对应 ${byTitle.length} 项，已按原写法唯一定位到「${p.title}」`); }
        else { add(r, '成果名称', `序号留空，名称「${sheetTitle}」在本届次对应 ${byTitle.length} 项成果，无法唯一定位；请填写推荐序号`); continue; }
      }
    } else {
      if (!Number.isFinite(seq)) { add(r, '单位推荐序号', `「${seqRaw}」不是数字`); continue; }
      const hits = projBySeq.get(seq) || [];
      if (!hits.length) { add(r, '单位推荐序号', `本届次内不存在推荐序号 ${seqRaw} 的成果`); continue; }
      p = hits[0];
      if (hits.length > 1) {
        /* 序号在本届次不唯一：用表内成果名称再定位一次；仍不唯一就交人工，绝不按"第一条"归组 */
        let byTitle = sheetTitle ? hits.filter(x => titleKey(x.title) === titleKey(sheetTitle)) : [];
        if (byTitle.length !== 1 && sheetTitle) {
          /* 归一化撞桶时回退旧口径再分一次；仍不唯一才交人工 */
          const narrow = hits.filter(x => legacyTitleNorm(x.title) === legacyTitleNorm(sheetTitle));
          if (narrow.length === 1) byTitle = narrow;
        }
        if (byTitle.length !== 1) {
          add(r, '单位推荐序号', `本届次有 ${hits.length} 项成果都使用推荐序号 ${seqRaw}，表内成果名称无法唯一对应；请把名称写成与库中逐字一致，或先调整推荐序号`);
          continue;
        }
        p = byTitle[0];
        warnings.push(`序号 ${seqRaw} 在本届次重复，已按成果名称「${p.title}」唯一定位`);
      }
    }
    if (['summarized', 'locked'].includes(p.status)) { add(r, '成果', `「${p.title}」已汇总锁定，不能再调整分组`); continue; }
    if (seenProject.has(p.id)) { add(r, '单位推荐序号', `该成果已被第 ${seenProject.get(p.id)} 行分入其他组`); continue; }
    if (seq !== null && sheetTitle && titleKey(sheetTitle) !== titleKey(p.title)) warnings.push(`序号 ${seq} 表内名称与库中不一致（表：${sheetTitle.slice(0, 18)}…），以推荐序号为准`);
    const fromGroup = linkByProject.get(p.id)?.group_id || null;
    const isMove = !!fromGroup && fromGroup !== (g.group_id || 'new');
    const ld = loadMap.get(p.id) || { active: 0, unscored: 0, scored: 0 };
    /* 只在"真的会挪动这条成果"时才算闸门成本；原地沿用不动它 */
    if (isMove && ld.scored) {
      add(r, '成果', `「${p.title}」已有 ${ld.scored} 位评委提交评分，导入不能把它换组（分数会失去归属）。请改用页面上的「替换评委」，或先让评委撤回评分。`);
      continue;
    }
    seenProject.set(p.id, r.__no);
    g.projects.push({
      project_id: p.id, seq, title: p.title, from_group_id: fromGroup,
      from_group_name: linkByProject.get(p.id)?.group_name || '未分组',
      tasks_unscored: isMove ? ld.unscored : 0,
    });
  }

  /* ---------- ③ 组评委 ---------- */
  const seenLogin = new Map();
  for (const r of sh.experts.rows.map(x => ({ ...x, __sheet: '组评委' }))) {
    const gname = cellOf(r.__raw, COLS.experts.group);
    const login = cellOf(r.__raw, COLS.experts.login);
    const g = groupByNorm.get(norm(gname));
    if (!g) { add(r, '评审组名称', `「${gname || '空'}」不在「评审组」sheet 中`); continue; }
    if (!login) { add(r, '登录账号', '缺少登录账号'); continue; }
    const acc = await db.get(
      `SELECT a.id, a.name, a.status, e.org_name FROM account a
       LEFT JOIN expert_profile e ON e.account_id = a.id
       WHERE a.login_name = ? AND a.role = 'expert'`, [clean(login, 60)]);
    if (!acc) { add(r, '登录账号', `专家账号「${login}」不存在（请先到「专家」页建号）`); continue; }
    if (acc.status !== 'active') { add(r, '登录账号', `专家「${acc.name}」(${login}) 已停用，不能担任评委`); continue; }
    const dupKey = `${g.key}|${acc.id}`;
    if (seenLogin.has(dupKey)) { warnings.push(`「${g.name}」中 ${login} 重复出现，已合并`); continue; }
    seenLogin.set(dupKey, true);
    const nm = cellOf(r.__raw, COLS.experts.name);
    if (nm && norm(nm) !== norm(acc.name)) warnings.push(`账号 ${login} 表内姓名「${nm}」与库中「${acc.name}」不一致，以登录账号为准`);
    g.experts.push({ expert_id: acc.id, login, name: acc.name });
  }

  /* ---------- 汇总校验 + 回避预演 ---------- */
  const avoidance = [];
  for (const g of groups) {
    g.project_count_after = g.projects.length;
    g.expert_count_after = g.experts.length;
    if (!g.projects.length) add({ __sheet: '评审组', __no: g.__no }, '组内成果', '该组没有任何成果，无法派发任务');
    if (!g.experts.length) add({ __sheet: '评审组', __no: g.__no }, '组评委', '该组没有任何固定评委，无法派发任务');
    /* 上下限越界都要说清"下一步改哪儿"（与页面手工归组、汇总表导入是同一套话术）：
       这张表的上下限是管理员自己填的，所以出口是改表或把该列留空改用届次默认，而不是让系统替他改。
       默认下限已是 1，只放 1 项的组是合法分组，不再被当成"低于下限"。 */
    if (g.project_count_after > g.max_projects) add({ __sheet: '评审组', __no: g.__no }, '成果数',
      `将归入 ${g.project_count_after} 项，超过上限 ${g.max_projects}：把「成果数上限」列改成不小于 ${g.project_count_after}，或留空改用本届次默认上限 ${defs.max_projects}`);
    if (Number.isInteger(g.min_projects) && g.project_count_after && g.project_count_after < g.min_projects)
      add({ __sheet: '评审组', __no: g.__no }, '成果数',
        `将归入 ${g.project_count_after} 项，低于下限 ${g.min_projects}：把「成果数下限」列改成不大于 ${g.project_count_after}，或留空改用本届次默认下限 ${defs.min_projects}`);
    g.moved = g.projects.filter(p => p.from_group_id && p.from_group_id !== (g.group_id || 'new'));
    g.tasks_expected = g.project_count_after * g.expert_count_after;
    for (const p of g.projects) for (const e of g.experts) {
      const av = await checkAvoidance(p.project_id, e.expert_id);
      if (!av.passed) avoidance.push({ group: g.name, project_seq: p.seq, project: p.title, expert: e.name, login: e.login,
        reasons: av.reasons.map(x => x.reason).join('；') });
    }
  }
  const blocked = issues.length > 0;
  /* 调剂会带来"收回未评分任务"的代价：数量在这里算清，界面据此要求明确确认，
     commit 阶段没有收到确认就整批拒绝（与材料导入的同名覆盖确认一个套路）。 */
  const recallProjects = groups.flatMap(g => g.projects.filter(p => p.tasks_unscored > 0));
  const summary = {
    groups_total: groups.length,
    groups_new: groups.filter(g => g.is_new).length,
    projects_to_group: groups.reduce((n, g) => n + g.projects.length, 0),
    projects_moved: groups.reduce((n, g) => n + g.moved.length, 0),
    panel_members: groups.reduce((n, g) => n + g.experts.length, 0),
    tasks_expected: groups.reduce((n, g) => g.tasks_expected, 0),
    avoidance_skips: avoidance.length,
    projects_recall: recallProjects.length,
    tasks_recall: recallProjects.reduce((n, p) => n + p.tasks_unscored, 0),
    recall_required: recallProjects.length > 0,
    issues: issues.length,
    blocked,
  };
  return { summary, issues, warnings, avoidance,
    groups: groups.map(g => ({ name: g.name, group_id: g.group_id, is_new: g.is_new, discipline: g.discipline,
      min_projects: g.min_projects, max_projects: g.max_projects, min_experts: g.min_experts, max_experts: g.max_experts,
      projects: g.projects, experts: g.experts, moved: g.moved, tasks_expected: g.tasks_expected })) };
}

/** 预览：只读 */
export async function planPanelImport(buffer, { batchId } = {}) {
  const plan = await buildPlan(buffer, { batchId });
  return { ...plan, dry_run: true };
}

/**
 * 单组写入失败后的补偿：新建的组删除、归组链接恢复、项目状态回退。
 * 组内写操作复用了 setGroupPanel / syncGroupTasks 这些各自开事务的服务函数，
 * 因此按"写入前状态"逐项退回去；退不掉的写进 errors，
 * 绝不让管理员以为这一组没动过。返回未能自动恢复的说明清单。
 */
async function rollbackGroupImport(undo) {
  const left = [];
  await db.tx(async t => {
    /* H-22：一旦本组已有专家提交，补偿就不再安全——删任务会丢评分，继续拆组/还原名单又会
       让“谁评了这项成果”失去归属。此时整组保持写入后的真实现状，明确交人工核对。 */
    const gid = undo.newGroupId || undo.oldGroupId;
    if (gid) {
      const submitted = await t.all(
        `SELECT t.id FROM assign_task t WHERE t.group_id = ?
           AND EXISTS (SELECT 1 FROM review_submission s WHERE s.task_id = t.id) LIMIT 5`, [gid]);
      if (submitted.length) {
        left.push(`评审组「${undo.name || gid}」已有 ${submitted.length} 条以上任务产生评分提交，未执行自动回滚；请保留当前组、名单与归组关系并人工核对`);
        return;
      }
    }
    for (const item of [...undo.links].reverse()) {
      try {
        if (item.link) {
          await t.run('UPDATE project_group_link SET group_id = ?, ordinal = ?, moved_from = ?, moved_at = ? WHERE project_id = ?',
            [item.link.group_id, item.link.ordinal, item.link.moved_from, item.link.moved_at, item.project_id]);
        } else await t.run('DELETE FROM project_group_link WHERE project_id = ?', [item.project_id]);
      } catch (e) { left.push(`成果 ${item.project_id} 的分组关系未恢复：${e.message}`); }
    }
    for (const s of [...undo.statuses].reverse()) {
      try {
        await moveProject(t, { id: s.project_id, status: 'grouped', title: s.title }, s.status,
          { reason: '批量导入单组失败，回退归组状态' });
      } catch (e) { left.push(`成果 ${s.project_id} 的状态未回退到 ${s.status}：${e.message}`); }
    }
    /* 换组调剂收回的任务按快照原样恢复生效（recallTasksIn 改了 status/active_key/replaced_*，逐条退回去；
       只恢复任务账，不改变它们挂在原组原评委身上的事实——这正是"回到导入前"的应有状态） */
    for (const tk of [...(undo.tasks || [])].reverse()) {
      try {
        await t.run('UPDATE assign_task SET status=?, active_key=?, replaced_at=NULL, replaced_by=NULL, replace_reason=NULL WHERE id=?',
          [tk.status, tk.active_key, tk.id]);
      } catch (e) { left.push(`任务 ${tk.id} 未恢复生效：${e.message}`); }
    }
    if (undo.newGroupId) {
      try {
        /* assign_task.group_id 没有级联：先删本组任务（评分表与提交随任务级联），再删组和名单 */
        const tasks = await t.all('SELECT id FROM assign_task WHERE group_id = ?', [undo.newGroupId]);
        for (const tk of tasks) {
          /* H-22：回滚只删"这一轮刚建、还没人交过分"的任务；并发专家若已提交，保留任务与评分 */
          const cnt = await t.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [tk.id]);
          if (Number(cnt?.c || 0) > 0) { left.push(`任务 ${tk.id} 已有评分提交，回滚时保留`); continue; }
          await t.run('DELETE FROM assign_task WHERE id = ?', [tk.id]);
        }
        await t.run('DELETE FROM group_expert WHERE group_id = ?', [undo.newGroupId]);
        await t.run('DELETE FROM review_group WHERE id = ?', [undo.newGroupId]);
      } catch (e) { left.push(`新建组「${undo.name || undo.newGroupId}」删除失败：${e.message}`); }
    } else if (undo.groupBefore) {
      const b = undo.groupBefore;
      await t.run('UPDATE review_group SET min_projects=?, max_projects=?, min_experts=?, max_experts=?, discipline=? WHERE id=?',
        [b.min_projects, b.max_projects, b.min_experts, b.max_experts, b.discipline, undo.oldGroupId]);
      /* 名单与任务账只有走到 setGroupPanel 之后才可能被动过（groupTasksBefore 在那一拍前采好），
         没到那一步就什么都不还原。走到过的：删掉派发给"原名单外评委"或"已移出本组成果"的新任务
         （评分表与提交随任务级联——它们只可能是这一轮刚建的），把派发收回的原任务按快照恢复生效，
         最后把 group_expert 整表还原到写入前的名单。 */
      if (undo.groupTasksBefore) {
        try {
          const beforeIds = new Set((undo.panelBefore || []).map(x => x.expert_id));
          const beforeTasks = new Set(undo.groupTasksBefore.map(x => x.id));
          const nowActive = await t.all('SELECT id, expert_id FROM assign_task WHERE group_id = ? AND active_key IS NOT NULL', [undo.oldGroupId]);
          for (const s of nowActive) {
            if (!beforeIds.has(s.expert_id) || !beforeTasks.has(s.id)) {
              const cnt = await t.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [s.id]);
              if (Number(cnt?.c || 0) > 0) { left.push(`任务 ${s.id} 已有评分提交，回滚时保留`); continue; }
              await t.run('DELETE FROM assign_task WHERE id = ?', [s.id]);
            }
          }
          for (const tk of undo.groupTasksBefore) {
            await t.run('UPDATE assign_task SET status=?, active_key=?, replaced_at=NULL, replaced_by=NULL, replace_reason=NULL WHERE id=? AND active_key IS NULL',
              [tk.status, tk.active_key, tk.id]);
          }
          await t.run('DELETE FROM group_expert WHERE group_id = ?', [undo.oldGroupId]);
          for (const x of undo.panelBefore || []) {
            await t.run('INSERT INTO group_expert (id, group_id, expert_id, ordinal, added_by, added_at) VALUES (?,?,?,?,?,?)',
              [newId(), undo.oldGroupId, x.expert_id, x.ordinal, x.added_by, x.added_at]);
          }
        } catch (e) { left.push(`组「${undo.name || undo.oldGroupId}」的评委名单/任务未完全还原：${e.message}`); }
      }
    }
  });
  return left;
}

/** 正式导入：建组/改组 → 归组 → 评委名单 → 派发 */
export async function commitPanelImport(buffer, { batchId, actorId = null, allowRecallUnscored = false } = {}) {
  const plan = await buildPlan(buffer, { batchId });
  if (plan.summary.blocked) {
    const e = badRequest('导入未执行：存在 ' + plan.summary.issues + ' 处需要修正的问题，请查看预览明细');
    e.extra = { issues: plan.issues };
    throw e;
  }
  if (plan.summary.recall_required && !allowRecallUnscored) {
    throw conflict(
      `导入未执行：表内有 ${plan.summary.projects_recall} 项成果已经下发任务（合计 ${plan.summary.tasks_recall} 条未评分），把它们换组会先收回这些任务。`
      + '确认无误请勾选「收回未评分任务」后重新提交。',
      { code: 'NEEDS_RECALL', projects_recall: plan.summary.projects_recall, tasks_recall: plan.summary.tasks_recall });
  }
  const results = [];
  for (const g of plan.groups) {
    const one = { name: g.name, group_id: g.group_id, created: false, projects_added: 0, projects_moved: 0,
      projects_kept: 0, tasks_recalled_by_move: 0, panel_added: 0, panel_removed: 0, panel_rejected: [],
      dispatch: null, errors: [], warnings: [], compensated: false };
    /* 记下这一组写入前的状态，失败时按它补偿（不靠"猜哪些行是刚才写的"）。
       tasks 是换组调剂时被收回的任务；panelBefore/groupTasksBefore 在改名单那一拍之前采，
       覆盖 setGroupPanel 与 syncGroupTasks 对名单和任务账的全部改动。 */
    const undo = { links: [], statuses: [], tasks: [], panelBefore: null, groupTasksBefore: null,
      newGroupId: null, oldGroupId: g.group_id, groupBefore: null, name: g.name };
    try {
      if (!g.group_id) {
        const id = newId();
        /* 导入建组与界面建组同一条口径：默认继承届次当时的评审窗口（抄一份值，不是留空跟随） */
        /* 取号与插入同一事务：MAX+1 与 INSERT 之间若被别人插入，会拿到重复组顺序号，
           而 review_group.ordinal 没有唯一索引兜底（与 group.routes 建组同一条纪律）。 */
        await db.tx(async t => {
          const bw = await t.get('SELECT review_start, review_end FROM batch WHERE id = ?', [batchId]);
          await t.run(`INSERT INTO review_group (id, batch_id, name, discipline, category_codes, min_projects, max_projects,
              min_experts, max_experts, review_start, review_end, status, ordinal, created_at, stage_id, scope_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)`,
            [id, batchId, clean(g.name, 100), g.discipline ? clean(g.discipline, 100) : null, '[]',
              g.min_projects, g.max_projects, g.min_experts, g.max_experts, bw?.review_start || null, bw?.review_end || null, 'open',
              await nextGroupOrdinal(t, batchId), nowStr(), `${batchId}:legacy:${clean(g.name, 100)}`]);
        });
        g.group_id = id; one.group_id = id; one.created = true; undo.newGroupId = id;
      } else {
        undo.groupBefore = await db.get('SELECT min_projects, max_projects, min_experts, max_experts, discipline FROM review_group WHERE id = ?', [g.group_id]);
        await db.run('UPDATE review_group SET min_projects = ?, max_projects = ?, min_experts = ?, max_experts = ?, discipline = ? WHERE id = ?',
          [g.min_projects, g.max_projects, g.min_experts, g.max_experts, g.discipline || null, g.group_id]);
      }
      /* 归组：新行插入；已在其他组的按跨组调剂处理。
         调剂前先把该成果上的生效任务收回（预览已挡掉"有人交过分"的成果，到这里只剩未评分任务），
         否则任务还挂在旧组旧评委身上，新名单要等到下一轮派发才生效。 */
      for (const p of g.projects) {
        const link = await db.get('SELECT group_id, ordinal, moved_from, moved_at FROM project_group_link WHERE project_id = ?', [p.project_id]);
        if (link && link.group_id === g.group_id) { one.projects_kept++; continue; }
        undo.links.push({ project_id: p.project_id, link: link || null });
        const movedTasks = await db.tx(async t => {
          if (link) {
            const open = await t.all(
              `SELECT tk.id, tk.project_id, tk.expert_id, tk.status, tk.active_key, a.name
               FROM assign_task tk JOIN account a ON a.id = tk.expert_id
               WHERE tk.project_id = ? AND tk.active_key IS NOT NULL`, [p.project_id]);
            undo.tasks.push(...open.map(x => ({ id: x.id, status: x.status, active_key: x.active_key })));
            const list = await recallTasksIn(t, open, { reason: `批量导入：调剂至「${g.name}」`, actorId });
            if (link.group_id !== g.group_id) {
              await t.run('UPDATE project_group_link SET group_id = ?, ordinal = ?, moved_from = ?, moved_at = ? WHERE project_id = ?',
                [g.group_id, await nextOrdinal(t, g.group_id), link.group_id, nowStr(), p.project_id]);
              await renumberGroup(t, link.group_id);
            }
            one.projects_moved++;
            return list.length;
          }
          /* 未分组却仍挂生效任务：历史脏数据。与界面归组同判据，跳过并记原因，
             避免让"名单外评委"凭空多出一项成果。这类数据是"跳过继续"而非"本组失败"——
             记 warnings 不记 errors：它不该把整组拖成失败、更不该让整批导入抛 409
             （那一来已写入的其他组不会回滚，"报失败但已写一半"比跳过更难向管理员交代）。 */
          const live = await t.get('SELECT COUNT(*) AS c FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL', [p.project_id]);
          if (Number(live?.c || 0) > 0) {
            one.warnings.push(`成果「${p.title || p.project_id}」仍有 ${live.c} 条生效评审任务，已跳过；请先收回任务再归组`);
            return null;
          }
          await t.run('INSERT INTO project_group_link (id, project_id, group_id, ordinal, created_at, stage_id, scope_key) VALUES (?,?,?,?,?,NULL,?)',
            [newId(), p.project_id, g.group_id, await nextOrdinal(t, g.group_id), nowStr(), `${p.project_id}:legacy`]);
          one.projects_added++;
          return 0;
        });
        if (movedTasks === null) continue;
        one.tasks_recalled_by_move += movedTasks;
        const pr = await db.get('SELECT * FROM project WHERE id = ?', [p.project_id]);
        if (pr && pr.status !== 'grouped') undo.statuses.push({ project_id: p.project_id, status: pr.status, title: pr.title });
        await moveProject(db, pr, 'grouped', { label: `成果「${pr.title}」`, reason: '批量导入建组归组' });
      }
      /* 名单与任务账的补偿快照：改名单（group_expert）与随后的派发都会动这两处，
         回退时按"写入前"的原样恢复，而不是只回退组上的四个数量上限。 */
      undo.panelBefore = await db.all('SELECT expert_id, ordinal, added_by, added_at FROM group_expert WHERE group_id = ?', [g.group_id]);
      undo.groupTasksBefore = await db.all('SELECT id, status, active_key FROM assign_task WHERE group_id = ? AND active_key IS NOT NULL', [g.group_id]);
      const panel = await setGroupPanel({ groupId: g.group_id, expertIds: g.experts.map(x => x.expert_id), actorId });
      one.panel_added = (panel.added || []).length;
      one.panel_removed = (panel.removed || []).length;
      one.panel_rejected = panel.rejected || [];
      const dispatch = await syncGroupTasks({ groupId: g.group_id, actorId, reason: '批量导入后按组派发' });
      one.dispatch = { assigned: (dispatch.assigned || []).length, recalled: (dispatch.recalled || []).length,
        skipped: (dispatch.skipped || []).length, recalled_scored: dispatch.recalled_scored || 0 };
      if (one.panel_rejected.length) one.errors.push(...one.panel_rejected.map(x => x.reason));
    } catch (e) {
      one.errors.push(e.message || '写入失败');
      /* 单组失败不留半成品：新建组删除、归组链接恢复、项目状态回退 */
      const hadWrites = !!(undo.newGroupId || undo.groupBefore || undo.links.length || undo.statuses.length || undo.tasks.length);
      if (hadWrites) {
        try {
          const left = await rollbackGroupImport(undo);
          one.compensated = !left.length;
          if (left.length) one.errors.push(...left.map(x => `补偿未完全成功：${x}`));
          else one.errors.push('该组已写入内容已补偿回退');
        } catch (rb) {
          one.errors.push(`该组补偿回退失败，需人工核对：${rb.message}`);
        }
      }
    }
    results.push(one);
  }
  const okGroups = results.filter(x => !x.errors.length).length;
  const stats = {
    batch_id: batchId, groups_total: results.length, groups_ok: okGroups, groups_failed: results.length - okGroups,
    groups_created: results.filter(x => x.created).length,
    projects_added: results.reduce((n, x) => n + x.projects_added, 0),
    projects_moved: results.reduce((n, x) => n + x.projects_moved, 0),
    projects_kept: results.reduce((n, x) => n + x.projects_kept, 0),
    tasks_recalled_by_move: results.reduce((n, x) => n + x.tasks_recalled_by_move, 0),
    tasks_assigned: results.reduce((n, x) => n + ((x.dispatch && x.dispatch.assigned) || 0), 0),
    tasks_recalled: results.reduce((n, x) => n + ((x.dispatch && x.dispatch.recalled) || 0), 0),
    tasks_recalled_scored: results.reduce((n, x) => n + ((x.dispatch && x.dispatch.recalled_scored) || 0), 0),
    tasks_skipped: results.reduce((n, x) => n + ((x.dispatch && x.dispatch.skipped) || 0), 0),
  };
  if (stats.groups_failed) {
    /* 部分失败不能藏在 HTTP 200 里：抛冲突让路由转成非 2xx，明细随 extra 下发供人工核对 */
    throw conflict(`批量导入未全部成功：${stats.groups_failed} 组失败，已尽量补偿回退，请查看 results 中每组的 errors`,
      { code: 'PANEL_IMPORT_PARTIAL', results, stats });
  }
  return { summary: plan.summary, results, warnings: plan.warnings, avoidance: plan.avoidance, stats };
}


