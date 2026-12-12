import * as XLSX from 'xlsx';
import { db } from '../db/index.mjs';
import { clean, j, toNum, toInt, deadlinePassed } from '../lib/util.mjs';
import { effectiveEnd } from '../lib/review-time.mjs';
import { badRequest, notFound } from '../lib/errors.mjs';
import { PROJECT_STATUS, TASK_STATUS, CATEGORY_14 } from './states.mjs';
import { loadTemplate, assignRanks } from './scoring.mjs';
import { liveScores } from './summary.mjs';
import { TASK_ORDER_BY } from './review.mjs';
import { IMPORT_COLUMNS } from './xlsx-import.mjs';
import { getParams } from '../lib/params.mjs';
import { auditSummary } from '../lib/audit.mjs';
import { batchScopeSql } from '../lib/access.mjs';
import { like } from '../lib/http.mjs';
import { activeLinkCondition, activeStageTaskCondition, effectiveStageTaskCondition } from './stage-context.mjs';

/**
 * 导出中心：全部为管理端功能（需求「权限矩阵」中导出仅管理员可用），因此允许跨专家全量取数，
 * 评分隔离由调用层的管理角色与届次范围校验保证，不在 SQL 里做专家可见性过滤。
 * 约定：所有查询在函数内部发起（模块顶层不碰数据库）；表头中文；数值列保持 number；
 * 空值输出空字符串；时间按库中原样字符串输出。
 */

const EMPTY = '';
const str = v => (v === null || v === undefined ? EMPTY : clean(v, 2000));
/**
 * 「总体意见」专用（第 17 项）。**不能复用 `str()`**：那条走的是 `clean(v, 2000)`，
 * 会把服务端允许到 5000 字的意见悄悄截掉 3000 字，而明细表这一列存在的意义恰恰是
 * 让人在结果件里直接读到原文（落选方追问"凭什么给这个分"时，导出件要答得上来）。
 * 换行一律归一成 LF：Excel 单元格内的换行就是 `\n`，`\r\n` 里那个 CR 在部分阅读器里
 * 会多出一个空行或一个方框；上限按 Excel 的 32767 字符留出余量。
 * 不另造单元格样式：本模块所有 sheet 都由 `toSheet()` 统一出宽度，这里只保证文本形态正确。
 */
const opinionText = v => (v === null || v === undefined
  ? EMPTY : String(v).replace(/\r\n?/g, '\n').trim().slice(0, 30000));
const num = v => {
  if (v === null || v === undefined || v === '') return EMPTY;
  const n = Number(v);
  return Number.isFinite(n) ? n : EMPTY;
};

/** 二维数组 → sheet，附带自适应列宽 */
function toSheet(headers, rows, widths = null) {
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  ws['!cols'] = (widths || headers).map((w, i) => {
    const size = typeof w === 'number' ? w
      : Math.max(String(w ?? '').length, ...rows.map(r => String(r[i] ?? '').length));
    return { wch: Math.min(48, Math.max(10, size * 1.9 + 2)) };
  });
  return ws;
}

function toBuffer(sheets) {
  const wb = XLSX.utils.book_new();
  for (const [name, ws] of sheets) XLSX.utils.book_append_sheet(wb, ws, name);
  return XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });
}

const catNames = new Map(CATEGORY_14);
/** 类别一律"代码 名称"或按代码现算——库里不再存 category_name 列 */
const catLabel = code => (code ? `${code} ${catNames.get(code) || ''}`.trim() : '');

/** 项目范围内的 project 行（含所在组与已配评委数）。stageId 省略=当前阶段；显式传 null=无阶段旧流程。 */
async function loadProjects(batchId, groupId, stageId) {
  const where = ['p.batch_id = ?'];
  const whereArgs = [batchId];
  if (groupId) { where.push('l.group_id = ?'); whereArgs.push(groupId); }
  /* 行序与评审对象列表页一致：列表页带 group_id 时默认 `l.ordinal ASC, p.recommend_seq ASC`，
     不分组的清单按原始序号（两处都再按 p.id 收口，见 project.routes.mjs 的 defSort——
     原始序号可能重复，没有 id 兜底时导出与列表页在同一序号上的行序可能不同）。
     组内序号可能为空（历史脏数据）：SQLite 的 ASC 是 NULL 排最前，
     界面列表页的 `l.ordinal ASC` 同样如此，因此行序仍能对上。 */
  const order = groupId ? 'l.ordinal, p.recommend_seq, p.id' : 'p.recommend_seq, p.id';
  /* 只连接"当前阶段"的项目-组链接：多阶段评审会把同一对象复制到每个阶段（stage_id 不同），
     不加阶段条件时一个对象会在清单里出现多行、评委数/组名互相串。条件必须放在 ON 里，
     否则未分组（无链接）的对象会被 WHERE 过滤掉。
     快照导出要按快照所属阶段取链接（历史阶段/无阶段旧流程），否则组名与组内序号会串到当前阶段。 */
  const scopedStage = stageId !== undefined;
  const linkCond = scopedStage
    ? (stageId ? 'l.stage_id = ?' : 'l.stage_id IS NULL')
    : activeLinkCondition('p', 'l');
  const linkArgs = scopedStage && stageId ? [stageId] : [];
  /* 生效任务判据只有一份（stage-context.mjs）。原先这里在 taskCond 之外又硬叠一条
     `t.active_key IS NOT NULL`：阶段完成时 workflow 会把该阶段任务的 active_key 清空，
     于是**导出历史阶段快照**时"已配评委数"整列变 0，与汇总侧同一阶段算出的评委数互相打脸。
     同时补上 `status <> 'replaced'`：收回/替换掉的历史任务不算"配了这位评委"。 */
  const taskCond = `${scopedStage ? (stageId ? 't.stage_id = ?' : 't.stage_id IS NULL') : activeStageTaskCondition('t')}
    AND ${effectiveStageTaskCondition('t')} AND t.status <> 'replaced'`;
  const taskArgs = scopedStage && stageId ? [stageId] : [];
  return db.all(
    `SELECT p.*, g.name AS group_name, l.group_id, l.ordinal AS group_seq,
        (SELECT COUNT(DISTINCT t.expert_id) FROM assign_task t WHERE t.project_id = p.id AND ${taskCond}) AS expert_count
     FROM project p
     LEFT JOIN project_group_link l ON l.project_id = p.id AND ${linkCond}
     LEFT JOIN review_group g ON g.id = l.group_id
     WHERE ${where.join(' AND ')}
     ORDER BY ${order}`, [...taskArgs, ...linkArgs, ...whereArgs]);
}

/* N-13：快照出口的范围一致性。把别的届次/别的组的 snapshotId 传进来时不再静默导出近似空表——
   管理员会以为"这届就是没人评"，实际是选错了快照。直接说清差在哪。 */
async function snapshotScopeOf(snapshotId) {
  if (!snapshotId) return null;
  const snap = await db.get('SELECT batch_id, group_id, stage_id FROM summary_snapshot WHERE id = ?', [snapshotId]);
  if (!snap) throw notFound('所选汇总快照不存在，可能已被保留策略清理');
  return snap;
}
const assertSnapshotScope = (snap, batchId, groupId = null) => {
  if (!snap) return;
  if (snap.batch_id !== batchId) throw badRequest('所选快照不属于该届次，请重新选择快照');
  if ((snap.group_id || null) !== (groupId || null)) throw badRequest('所选快照与所选分组不一致，请重新选择快照');
};

/* "旧分还算不算"的判据不在本文件里写第二遍：它与汇总同源，见 services/summary.mjs 的 versionSetDrift。
   （原先这里有一份 `sameVerSet`：只比"版本号一不一样"，于是管理员补一份附件就把专家已交的分从导出里抹掉，
   而汇总表还留着那个分——两张表对不上，事后谁也说不清哪个是真的。） */

/* ==================== 1. 评审对象清单 ==================== */
/**
 * 列集合与「评审对象的基本信息」一致：类别名称按代码现算成一列方便阅读，
 * 完成人给姓名串（原来另存一份总人数，两处不一致时没人说得清哪个是真的）。
 */
export async function exportProjectList({ batchId, groupId = null }) {
  if (!batchId) throw badRequest('导出项目清单需要指定届次');
  const rows = await loadProjects(batchId, groupId);
  const headers = ['行号', '原始序号', '组内序号', '评审对象名称', '类别代码', '类别名称', '完成人', '完成人数',
    '第一完成人姓名', '推荐单位', '参与单位', '实践检验期（年）', '教改转化', '状态', '所在组', '已配评委数'];
  const data = rows.map((p, i) => [
    i + 1, num(p.recommend_seq), num(p.group_seq), str(p.title), str(p.category_code),
    str(catNames.get(p.category_code) || ''), str(p.members_text),
    num(String(p.members_text || '').split('、').filter(Boolean).length),
    str(p.first_member_name), str(p.recommend_unit), str(p.member_units), num(p.practice_years),
    p.is_reform_outcome ? '是' : '否',
    PROJECT_STATUS[p.status] || str(p.status), str(p.group_name), num(p.expert_count),
  ]);
  return toBuffer([['评审对象清单', toSheet(headers, data)]]);
}

/* ==================== 2. 项目×专家得分表 ==================== */
/**
 * 行=项目，列=评委（列标题「姓名(单位)」），单元格=该评委的有效分。
 * 优先取快照明细（汇总时的可用性判定已包含版本集一致性与逾期策略）；
 * 未给 snapshotId 时退回当前提交，并按「版本集与项目当前版本集一致」现算有效分。
 */
export async function exportScoreMatrix({ batchId, snapshotId = null, groupId = null }) {
  if (!batchId) throw badRequest('导出得分表需要指定届次');
  const snap = await snapshotScopeOf(snapshotId);
  assertSnapshotScope(snap, batchId, groupId);
  /* 快照导出按快照所属阶段取组名/组内序号；没有快照才按当前阶段。 */
  const projects = await loadProjects(batchId, groupId, snap ? (snap.stage_id ?? null) : undefined);

  const cellByProject = new Map();   // project_id -> Map(expert_id -> {score, used})
  const summaryByProject = new Map(); // project_id -> {avg, rank, band, used, count}
  const expertKey = (name, org) => `${clean(name, 60)}(${clean(org, 60)})`;
  let experts;                       // [{expert_id, expert_name, org_name}]，与表头列序一致

  if (snapshotId) {
    /* 按组导出时评委列也要收进本组：列集合与本组实时页一致，
       否则一组评委被整届次的名单带进表里，空列只会让人误以为"漏评了"。 */
    /* 列集合必须按快照所属阶段取：阶段完成时 workflow 会清空该阶段任务的 active_key，
       仍按 `active_key IS NOT NULL` 取会把历史快照的专家列整列丢光（分数无处落列）。
       链接也按任务自己的阶段匹配，避免同一评审对象在别的阶段的组把人带进来。 */
    const eWhere = ['t.batch_id = ?'];
    const eArgs = [batchId];
    if (snap.stage_id) { eWhere.push('t.stage_id = ?'); eArgs.push(snap.stage_id); }
    else eWhere.push('t.stage_id IS NULL');
    eWhere.push("t.status <> 'replaced'");
    eWhere.push(`(${effectiveStageTaskCondition('t')})`);
    if (groupId) { eWhere.push('l.group_id = ?'); eArgs.push(groupId); }
    experts = await db.all(
      `SELECT DISTINCT t.expert_id, a.name AS expert_name, ap.org_name AS org_name
       FROM assign_task t
       JOIN account a ON a.id = t.expert_id
       LEFT JOIN expert_profile ap ON ap.account_id = t.expert_id
       LEFT JOIN project_group_link l ON l.project_id = t.project_id AND COALESCE(l.stage_id,'') = COALESCE(t.stage_id,'')
       WHERE ${eWhere.join(' AND ')}
       ORDER BY a.name`, eArgs);
    const srows = await db.all('SELECT * FROM summary_row WHERE snapshot_id = ?', [snapshotId]);
    /* 任务后来被替换/收回时，快照里仍冻着那位专家当时的分数；列集合必须包含快照 detail 里
       出现过的 expert_id，否则这份历史结果会少列、分数无处可放。任务表只负责补上"当前名单里
       还没交过分的空列"。 */
    const expertById = new Map(experts.map(e => [e.expert_id, e]));
    for (const r of srows) {
      for (const d of (j(r.detail_json, {}).experts || [])) {
        if (d.expert_id && !expertById.has(d.expert_id)) {
          expertById.set(d.expert_id, { expert_id: d.expert_id, expert_name: d.expert || '（未知账号）', org_name: d.org || '' });
        }
      }
    }
    experts = [...expertById.values()].sort((a, b) => String(a.expert_name || '').localeCompare(String(b.expert_name || ''), 'zh'));
    const byId = new Map(srows.map(r => [r.project_id, r]));
    for (const p of projects) {
      const r = byId.get(p.id);
      const cells = new Map();
      if (r) {
        const detail = j(r.detail_json, {}) || {};
        for (const d of detail.experts || []) {
          /* 列标题仍用「姓名(单位)」，但归列必须用快照自带的 expert_id：
             专家改名、同名同单位都不该让整列分数凭空消失。 */
          const id = d.expert_id;
          if (!id) continue;        // 老快照没记 expert_id 的留痕行无法归列，跳过
          const v = toNum(d.used ? d.stored_total : null, null);
          cells.set(id, { score: Number.isFinite(v) ? v : null, used: !!d.used, note: d.note || '' });
        }
        summaryByProject.set(p.id, {
          avg: toNum(r.avg_total, null), rank: toInt(r.rank_no, null), band: r.band,
          used: toInt(r.used_count, 0), count: toInt(r.expert_count, 0),
        });
      }
      cellByProject.set(p.id, cells);
    }
  } else {
    /* 实时分支不再自写"简单平均 + i+1 名次"：直接取实时评分页同一份 liveScores 结果，
       逾期策略、0~模板满分越界、版本漂移、去极值与并列名次全在汇总侧算好，两个出口不会再各说一套。 */
    const live = await liveScores({ batchId, groupId });
    experts = live.experts.map(e => ({ expert_id: e.id, expert_name: e.name, org_name: e.org_name }));
    for (const r of live.rows) {
      const cells = new Map();
      for (const c of r.cells) {
        cells.set(c.expert_id, {
          /* N-12：与快照分支同一口径——不计入的分数留空（原因仍在备注里）。
             原先实时导出把不计入的分也写进格子，同一格两份表一个空白一个有数，
             读者会以为快照把分弄丢了。 */
          score: c.state === 'ok' && Number.isFinite(c.total) ? c.total : null,
          used: c.state === 'ok',
          note: c.reason || '',
        });
      }
      cellByProject.set(r.project_id, cells);
      summaryByProject.set(r.project_id, {
        avg: Number.isFinite(r.live_avg) ? r.live_avg : null,
        rank: null, band: r.band,
        used: r.used_count,
        /* expert_count 与快照口径一致＝有提交的评委数（不含只挂在任务上的未评格） */
        count: r.cells.filter(x => x.total !== null).length,
      });
    }
    if (projects.length) {
      /* 名次也走 assignRanks（1224 制、并列同名次、评委不足按策略标注），绝不按行序现编 */
      const fewPolicy = String((await getParams(batchId).catch(() => ({})))?.few_experts_policy || 'mark');
      const asRow = r => ({
        project_id: r.project_id, recommend_seq: r.recommend_seq, title: r.title, group_name: r.group_name,
        avg_total: r.live_avg, band: r.band, used_count: r.used_count, submitted: r.submitted,
        assigned_count: r.assigned, expected_experts: r.expected_experts, short_panel: r.short_panel,
      });
      for (const x of assignRanks(live.rows.map(asRow), { few_experts: fewPolicy })) {
        const s = summaryByProject.get(x.project_id);
        if (s) s.rank = x.rank_no === null || x.rank_no === undefined ? null : x.rank_no;
      }
    }
  }

  const headers = ['行号', '原始序号', '组内序号', '评审对象名称', '类别', ...experts.map(e => expertKey(e.expert_name, e.org_name)),
    '均分', '名次', '档位', '有效分个数', '专家总数'];
  const data = projects.map((p, i) => {
    const cells = cellByProject.get(p.id) || new Map();
    const s = summaryByProject.get(p.id) || {};
    return [
      i + 1, num(p.recommend_seq), num(p.group_seq), str(p.title), catLabel(p.category_code),
      ...experts.map(e => {
        const c = cells.get(e.expert_id);
        return c && Number.isFinite(c.score) ? c.score : EMPTY;
      }),
      num(s.avg), num(s.rank), str(s.band), num(s.used), num(s.count),
    ];
  });
  const widths = [6, 10, 10, 40, 20, ...experts.map(() => 14), 10, 8, 10, 12, 12];
  return toBuffer([['项目×专家得分表', toSheet(headers, data, widths)]]);
}

/**
 * 每位评委当前有效分的「总体意见」，按 `评审对象|专家` 建索引（第 17 项）。
 *
 * 为什么单独查一次：`liveScores` 的格子只带总分、档位、提交时间与不计入原因，意见正文原先
 * 只在独立通道 `/api/export/detail`（`exportExpertDetail`）里有，于是一键导出的结果件
 * 名为「评分明细与意见」却读不到意见。这里取的是**同一份来源**（status='current' 的提交），
 * 与格子上的分数不会两张皮。
 * 一次取回范围内全部评审对象，绝不在行循环里逐条查（几百项评审对象就是几百条语句，
 * 与本模块其他地方踩过的同一个坑）。
 * 排序上先给带 `current_key` 的那一份（唯一有效分），历史遗留的多行同键时取版本号最大的，
 * 保证同一批数据每次导出取到的是同一条。
 */
async function loadCurrentOpinions(projectIds) {
  if (!projectIds.length) return new Map();
  const ph = projectIds.map(() => '?').join(',');
  const rows = await db.all(
    `SELECT project_id, expert_id, overall_opinion FROM review_submission
     WHERE status = 'current' AND project_id IN (${ph})
     ORDER BY (current_key IS NULL), ver_no DESC`, projectIds);
  const out = new Map();
  for (const x of rows) {
    const k = `${x.project_id}|${x.expert_id}`;
    if (!out.has(k)) out.set(k, x.overall_opinion || '');
  }
  return out;
}

/**
 * 实时评分导出（过程稿 / 一键结果）。
 * 数据与页面「实时评分」同一份（liveScores），界面看到什么，表里就是什么：
 *  - 未评完也照样出数，缺的格写「未评」，被口径排除的写「分数（不计）」；
 *  - 「实时评分」放在第一张（打开文件就落在这一张），末张「说明」写明这是过程稿还是结果、
 *    完成进度与均分口径，避免未评完的数据被当成最终结果转发出去。
 * 结构口径（v1.8 起）：一张表装下全部结果信息。原先评完后会另出一张「排名与等级」，
 * 它的列与「实时评分」几乎全重（只差"名次"），读表的人得在两张表之间来回对照才知道
 * 第 3 名是哪一项；现在把「所在分组」「组内排名」「总排名」并进「实时评分」，那张 sheet 撤掉。
 * 行序口径：先按所在分组聚段、组内按实时均分从高到低（页面仍按推荐序号，导出按这份顺序，
 * 打开就是评审时看的顺序，不需要再点一次排序）。
 * 排名只在**评完**时给：未评完的均分排出来的名次看起来就像结果，正是要防的那件事。
 */
export async function exportLiveScores({ batchId, groupId = null, final = false, live: liveIn = null }) {
  /* 路由层做"是否评完"的核对时已经算过一遍，允许把结果传进来，避免一次导出跑两遍全量取数 */
  const live = liveIn || await liveScores({ batchId, groupId });
  const s = live.stats;
  const avgText = live.strategy === 'drop_high_low'
    ? `去掉 ${live.drop_high} 个最高分、${live.drop_low} 个最低分后取平均`
    : '全部有效提交取平均';
  const notice = final
    ? '全部评委已完成提交，本表为评审结果（实时口径计算，未另生成汇总快照）。'
    : `本表为评审过程中的实时数据，尚未评完：已提交 ${s.tasks_submitted}/${s.tasks_expected} 条，${s.unfinished_projects} 项评审对象仍有评委未提交。分数以专家后续提交与正式汇总快照为准，本表仅供过程参考。`;
  /* R-04：名单被清空、任务还在时，分数其实来自名单外遗留专家；说明页必须把这件事写出来，
     否则"专家数"看起来正常，读表的人不知道名单口径已经不一致。 */
  const panelEmptyCount = (live.rows || []).filter(r => r.panel_empty).length;
  const noticeWithPanel = panelEmptyCount
    ? `${notice} 另有 ${panelEmptyCount} 项评审对象的本组评委名单为空，评分来自名单外遗留任务。`
    : notice;

  /* 排名两列。口径与快照侧必须一致——同一届次"实时导出"与"生成快照"给出不同名次，
     比标注缺失更糟，管理员会不知道信哪一个；所以这里同样读届次参数、同样走 assignRanks。
     「总排名」的分母永远是**整届全部评审对象**：按组过滤导出时 live.rows 只装本组，
     拿它排出来的"总"名是把别组评审对象排除掉的假总数，所以那种情形多算一次整届实时分
     （同一次调用、同一套口径，不另立算法）。「组内排名」按所在分组分桶各排各的。 */
  let totalRankOf = null, groupRankOf = null;
  if (final) {
    const fewPolicy = String((await getParams(batchId).catch(() => ({})))?.few_experts_policy || 'mark');
    const asRow = r => ({
      project_id: r.project_id, recommend_seq: r.recommend_seq, title: r.title, group_name: r.group_name,
      avg_total: r.live_avg, band: r.band, used_count: r.used_count, submitted: r.submitted,
      assigned_count: r.assigned, expected_experts: r.expected_experts, short_panel: r.short_panel,
    });
    /* 没名次的那一行不能留空：空一格读表的人会以为"漏算了"。
       评委不足与压根没有可用分是两件事，各自写自己那一句。 */
    const rankMap = rows => new Map(assignRanks(rows.map(asRow), { few_experts: fewPolicy })
      .map(x => [x.project_id, x.rank_no === null || x.rank_no === undefined
        ? (x.short_panel ? '评委不足' : '无可用分') : num(x.rank_no)]));
    const wholeBatch = groupId ? await liveScores({ batchId }) : live;
    totalRankOf = rankMap(wholeBatch.rows);
    const buckets = new Map();
    for (const r of live.rows) {
      const k = r.group_id === null || r.group_id === undefined ? '' : String(r.group_id);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(r);
    }
    groupRankOf = new Map([...buckets.values()].flatMap(rs => [...rankMap(rs)]));
  }

  /* 行序＝打开文件就看到的那份顺序（不是让读表的人再点一次排序）：
     先按所在分组聚成一段，组内按实时均分从高到低，尚无可用分的沉到本组表尾，
     仍然并列的按推荐序号收口；序号也可能重复（单位内部相对排序），最后按入库先后收口，
     保证同一批数据每次导出的行序一模一样。
     整个工作簿三张表都用这一份顺序——两张表两种行序等于逼人在表间来回找同一项评审对象。 */
  const sortedRows = [...live.rows].sort((a, b) =>
    String(a.group_name || '').localeCompare(String(b.group_name || ''), 'zh')
    || ((Number.isFinite(b.live_avg) ? b.live_avg : -1) - (Number.isFinite(a.live_avg) ? a.live_avg : -1))
    || (Number(a.recommend_seq) || 0) - (Number(b.recommend_seq) || 0)
    || String(a.project_id || '').localeCompare(String(b.project_id || '')));

  /* 按组导出时说明页的"评审截止"要按本组算：组可以比届次提前收口，
     照抄届次截止会让人以为这组还能继续改分（与闸门、汇总同一条 effectiveEnd 口径）。 */
  const stageRow = await db.get("SELECT review_end FROM batch_stage WHERE batch_id = ? AND status = 'active' ORDER BY ordinal LIMIT 1", [live.batch.id])
    || await db.get('SELECT review_end FROM batch_stage WHERE batch_id = ? ORDER BY ordinal DESC, round_no DESC LIMIT 1', [live.batch.id]);
  const groupRow = groupId ? await db.get(`SELECT g.review_end, st.review_end AS stage_end FROM review_group g
    LEFT JOIN batch_stage st ON st.id = g.stage_id WHERE g.id = ?`, [groupId]) : null;
  const reviewEndText = effectiveEnd(groupRow?.review_end, live.batch.review_end, groupId ? groupRow?.stage_end : stageRow?.review_end) || '未设置';
  const infoRows = [
    ['届次', `${live.batch.name}（${live.batch.code}）`],
    ['数据性质', final ? '评审结果（已全部评完）' : '过程稿（未评完，仅供参考）'],
    ['导出时间', live.calc_at],
    ['评审截止', reviewEndText],
    ['完成进度', `${s.tasks_submitted}/${s.tasks_expected} 条已有有效分 · 评审对象 ${s.projects} 项 · 评委 ${s.experts} 位`],
    ['未评完的评审对象', final ? '无' : `${s.unfinished_projects} 项`],
    ['实时均分口径', avgText],
    ['所在分组', '「所在分组」＝该评审对象评审时归属的评审组（跨组调剂后随之更新）；尚未归组的结果写「未分组」。'],
    ['行序', '先按所在分组聚段，组内按实时均分从高到低排；尚无可用分的排在所属组表尾，均分相同的按原始序号先后排，序号也相同的按入库先后收口。三张表同这一份顺序。'],
    ['排名口径', final
      ? '「组内排名」在本评审对象所在分组内按实时均分从高到低排定，「总排名」在整届全部评审对象里排定；均分相同并列，评委不足而不参加排名的写「评委不足」，尚无可用分的写「无可用分」。按组过滤导出时总排名仍按整届计算。'
      : '过程稿不出排名：未评完的均分排出来就像结果，所以「组内排名」「总排名」两列只在评完后的评审结果里出现。'],
    ['分值满分', `${live.template.total_score} 分${live.template.id ? '' : '（本届次未启用评分模板，按 100 分兜底，档位不判定）'}`],
    ['格子标注', '「未评」＝尚未提交；「分数（需重评）」＝打过分但材料随后实质修改，须重评后才计入；「分数（不计）」＝已提交但按口径排除（逾期或超出分值区间）；「分数（不计·已移出）」＝该专家已不在本组评委名单'],
    ['明细表意见列', final
      ? '「评分明细与意见」最后一列「总体意见」＝该位评委这份有效分提交里的意见原文（单元格内换行按 Excel 的换行保存）。不计入的行（已移出名单／材料已更新／逾期排除）照样带着自己的意见，但同一行「是否计入」列一定写明不计入——看得见意见不等于进了均分。'
      : '过程稿不出明细表：评完后的「一键导出评审结果」里那张「评分明细与意见」才带每位评委的总体意见原文。'],
    ['进度口径', '「有效分/应交」只数当前可用的分数，与看板的"已提交任务数"同一口径；材料更新后转为需重评的旧分留痕仍在，但不算评完。'],
    ['说明', noticeWithPanel],
  ];

  const headers = ['原始序号', '评审对象名称', '所在分组', '有效分/应交', '评委数',
    ...live.experts.map(e => e.name), '实时均分', ...(final ? ['组内排名', '总排名'] : []), '档位', '未评评委', '不计入的提交'];
  const data = sortedRows.map(r => {
    const byId = new Map(r.cells.map(c => [c.expert_id, c]));
    return [
      num(r.recommend_seq), str(r.title), str(r.group_name), `${r.submitted}/${r.assigned}`,
      /* 评委数不齐（回避跳过没补上）必须在这一列上看得见，否则两位评委与三位评委的
         均分会并排出现在同一张表里，落选方追问时导出件答不上来 */
      r.short_panel ? `${r.assigned}/${r.expected_experts}（缺 ${r.expected_experts - r.assigned} 位）` : `${r.assigned}/${r.expected_experts}`,
      ...live.experts.map(e => {
        const c = byId.get(e.id);
        if (!c) return EMPTY;
        if (c.total === null) return '未评';
        if (c.state === 'recheck') return `${c.total}（需重评）`;
        if (c.state === 'off_panel') return `${c.total}（不计·已移出）`;
        return (c.state === 'excluded') ? `${c.total}（不计）` : num(c.total);
      }),
      r.live_avg === null ? '无可用分' : num(Math.round(r.live_avg * 100) / 100),
      ...(final ? [groupRankOf.get(r.project_id), totalRankOf.get(r.project_id)] : []),
      str(r.band || '—'), str(r.pending_experts.join('、')), str(r.excluded_experts.join('、')),
    ];
  });
  /* 第一张 = 打开文件时看到的那一张 */
  const sheets = [['实时评分', toSheet(headers, data,
    [10, 40, 18, 14, 16, ...live.experts.map(() => 12), 12, ...(final ? [10, 10] : []), 10, 20, 20])]];

  if (final) {
    /* 「总体意见」放在最后一列：明细表前九列的列序已经有读表脚本按下标取数
       （如「是否计入」固定在第 7 列），追加在表尾不动任何既有列位。 */
    const opinions = await loadCurrentOpinions(sortedRows.map(r => r.project_id));
    const detailRows = [];
    for (const r of sortedRows) {
      for (const c of r.cells) {
        detailRows.push([num(r.recommend_seq), str(r.title), str(c.expert), str(c.org),
          c.total === null ? '未评' : num(c.total), str(c.grade || '—'),
          c.total === null ? (c.state === 'recheck' ? '需重评' : '未提交')
            : (c.state === 'ok' ? '计入' : (c.state === 'recheck' ? '不计入（材料已更新，需重评）'
              : (c.state === 'off_panel' ? '不计入（已移出名单）' : '不计入'))),
          str(c.reason || ''), str(c.submitted_at || ''),
          /* 不计入的行（已移出名单 / 版本已更新 / 逾期被排除）照样带意见：那份意见是评委
             真实给过的话，按口径不进均分不等于不该看得见。「是否计入」列仍按原判定写不计入，
             两列各说各的事，谁也不会误以为它进了均分。 */
          opinionText(opinions.get(`${r.project_id}|${c.expert_id}`))]);
      }
    }
    sheets.push(['评分明细与意见', toSheet(['原始序号', '评审对象名称', '专家', '专家单位', '总分', '档位', '是否计入', '说明', '提交时间', '总体意见'],
      detailRows, [10, 40, 12, 24, 10, 10, 12, 34, 20, 60])]);
  } else {
    const unfinished = sortedRows.filter(r => r.submitted < r.assigned)
      .map(r => [num(r.recommend_seq), str(r.title), str(r.group_name), `${r.submitted}/${r.assigned}`,
        str(r.pending_experts.join('、')), r.live_avg === null ? '尚无可用分' : num(Math.round(r.live_avg * 100) / 100)]);
    sheets.push(['未评完清单', toSheet(['原始序号', '评审对象名称', '所在分组', '有效分/应交', '未评或需重评评委', '当前实时均分'],
      unfinished, [10, 40, 18, 14, 28, 14])]);
  }
  sheets.push(['说明', toSheet(['项目', '内容'], infoRows)]);
  return { buffer: toBuffer(sheets), live, notice: noticeWithPanel };
}

/* ==================== 3. 排名表 ==================== */
export async function exportRanking({ batchId, snapshotId }) {
  if (!snapshotId) throw badRequest('导出排名表需要指定汇总快照');
  const snap = await db.get('SELECT * FROM summary_snapshot WHERE id = ?', [snapshotId]);
  if (snap && batchId && snap.batch_id !== batchId) throw badRequest('快照与届次不匹配');
  const rows = await db.all(
    `SELECT r.*, p.recommend_seq, p.title, p.category_code, p.recommend_unit, b.name AS batch_name
     FROM summary_row r
     JOIN project p ON p.id = r.project_id
     LEFT JOIN batch b ON b.id = p.batch_id
     WHERE r.snapshot_id = ?${batchId ? ' AND p.batch_id = ?' : ''}
     /* 评委不足而不参加排名的行（rank_no 为空）沉到表尾：名次列写的是说明文字，
        排在最前面会让读表的人以为那是第 1 名 */
     ORDER BY (r.rank_no IS NULL), r.rank_no, p.recommend_seq, p.id`, batchId ? [snapshotId, batchId] : [snapshotId]);

  /* 「专家数」写成"2（缺 1 位）"：这一列少一位，是因为派发时命中回避被跳过，
     与"有人没评完"是两件不同的事，读表的人必须能一眼分开 */
  const headers = ['名次', '原始序号', '评审对象名称', '类别', '推荐单位', '均分', '档位', '专家数', '有效分',
    '参与评审专家名单', '各专家评分', '剔除的极值个数', '汇总策略'];
  const data = rows.map(r => {
    const detail = j(r.detail_json, {}) || {};
    const experts = detail.experts || [];
    const shortPanel = !!detail.short_panel || Number(detail.expected_experts || 0) > Number(r.expert_count || 0);
    const lack = Number(detail.expected_experts || 0) - Number(r.expert_count || 0);
    /* R3-02：快照行也要能看出"本组名单已清空、评分来自名单外遗留任务"。
       只在实时表补提示不够——归档后读报表的人往往只看锁定快照。 */
    const panelEmpty = !!detail.panel_empty;
    const roster = experts.map(x => x.expert).filter(Boolean).join('、');
    const each = experts.map(x => {
      const sc = Number.isFinite(Number(x.stored_total)) ? Number(x.stored_total) : null;
      const flag = x.used ? '' : `（未计入${x.note ? '：' + String(x.note).slice(0, 30) : ''}）`;
      return `${x.expert} ${sc === null ? '—' : sc}${flag}`;
    }).join('；');
    return [
      r.rank_no === null || r.rank_no === undefined
        /* 名次列写的是服务端算好的那句说明（本组几位、本项几位、为什么不排），
           导出与界面、快照里存的是同一句话，不各写一版 */
        ? (detail.rank_note || (shortPanel ? '评委不足·不参加排名' : '未排名')) : num(r.rank_no),
      num(r.recommend_seq), str(r.title), catLabel(r.category_code),
      str(r.recommend_unit),
      num(r.avg_total), str(r.band),
      panelEmpty ? `${r.expert_count}（名单已空）` : shortPanel && lack > 0 ? `${r.expert_count}（缺 ${lack} 位）` : num(r.expert_count), num(r.used_count),
      str(roster), str(each),
      num((detail.dropped_extremes || []).length), str(detail.strategy || snap?.strategy),
    ];
  });
  return toBuffer([['排名表', toSheet(headers, data)]]);
}

/* ==================== 4. 评分明细与意见 ==================== */
export async function exportExpertDetail({ batchId, snapshotId = null, expertId = null }) {
  if (!batchId && !expertId) throw badRequest('导出评分明细需要指定届次或专家');
  if (batchId) assertSnapshotScope(await snapshotScopeOf(snapshotId), batchId);
  const where = [];
  const args = [];
  if (batchId) { where.push('s.batch_id = ?'); args.push(batchId); }
  if (expertId) { where.push('s.expert_id = ?'); args.push(expertId); }
  if (snapshotId) {
    where.push('s.project_id IN (SELECT project_id FROM summary_row WHERE snapshot_id = ?)');
    args.push(snapshotId);
  }
  const subs = await db.all(
    `SELECT s.*, a.name AS expert_name, ap.org_name AS expert_org, p.recommend_seq, p.title,
        rs.task_id
     FROM review_submission s
     JOIN account a ON a.id = s.expert_id
     LEFT JOIN expert_profile ap ON ap.account_id = s.expert_id
     JOIN project p ON p.id = s.project_id
     LEFT JOIN review_sheet rs ON rs.id = s.sheet_id
     WHERE ${where.join(' AND ')}
     ORDER BY a.name, p.recommend_seq, s.ver_no, p.id`, args);

  /* 分项明细：评分已简化为"整体一个总分"，review_item 不再写入。
     明细表因此以 review_submission 为主驱动（每行 = 一位专家对一个评审对象的一次提交），
     只有真存在分项数据时才追加"分项明细"附表——否则又会导出一张只有表头的空表。 */
  const items = [];
  if (subs.length) {
    /* 一次取全部分项明细。原先每份提交一条 SELECT——几百份提交就是几百条同步语句，
       而评分简化为整体总分后 review_item 已经不再写入，绝大多数时候它们一行都取不到。
       仍然要查（老库里可能留着历史分项数据，导出必须照原样带上），只是合并成一次。 */
    const iph = subs.map(() => '?').join(',');
    const itemRows = await db.all(
      `SELECT * FROM review_item WHERE submission_id IN (${iph}) ORDER BY sort, indicator_code`, subs.map(s => s.id));
    const bySub = new Map();
    for (const r of itemRows) {
      if (!bySub.has(r.submission_id)) bySub.set(r.submission_id, []);
      bySub.get(r.submission_id).push(r);
    }
    /* 顺序与逐条版一致：外层按 subs 次序，组内按 sort / indicator_code（由 SQL 的 ORDER BY 保证） */
    for (const s of subs) for (const it of bySub.get(s.id) || []) items.push({ s, it });
  }

  const scoreHeader = snapshotId ? '当前提交分（快照仅限定范围）' : '总分';
  const headers = ['专家', '专家单位', '原始序号', '评审对象名称', scoreHeader, '档位', '总体意见', '提交版本号',
    '是否为当前有效分', '来源', '绑定材料版本集', '提交时间', '失效时间', '备注'];
  const detailRows = subs.map(s => [
    str(s.expert_name), str(s.expert_org), num(s.recommend_seq), str(s.title),
    num(s.total_score), str(s.overall_grade), opinionText(s.overall_opinion), num(s.ver_no),
    (s.status === 'current' && s.current_key) ? '是' : '否',
    s.origin === 'initial' ? '首次提交' : s.origin === 'revise' ? '截止前修改' : '材料更新后重评',
    str(s.ver_set_json), str(s.submitted_at), str(s.invalidated_at), str(s.note),
  ]);

  const sumHeaders = ['专家', '专家单位', '原始序号', '评审对象名称', scoreHeader, '档位', '提交次数', '是否为当前有效分', '提交时间', '总体意见'];
  /* 先把「同一专家 × 同一评审对象」的当前有效分与提交次数各算一遍。
     原先在循环里对整份 subs 做 find() 与 filter()：900 行提交就是约 160 万次比较×2，
     导出一个工作簿的 CPU 大半花在这两处扫描上。取"第一个满足条件的行"的语义与 find 一致。 */
  const curByKey = new Map();
  const countByKey = new Map();
  for (const x of subs) {
    const kk = `${x.expert_id}|${x.project_id}`;
    countByKey.set(kk, (countByKey.get(kk) || 0) + 1);
    if (x.status === 'current' && x.current_key && !curByKey.has(kk)) curByKey.set(kk, x);
  }
  const seen = new Set();
  const sumRows = [];
  for (const s of subs) {
    const k = `${s.expert_id}|${s.project_id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const cur = (s.status === 'current' && s.current_key) ? s : curByKey.get(k);
    sumRows.push([
      str(s.expert_name), str(s.expert_org), num(s.recommend_seq), str(s.title),
      num(cur?.total_score ?? null), str(cur?.overall_grade ?? null),
      num(countByKey.get(k) || 0),
      cur ? '是' : '否', str(cur?.submitted_at ?? null), opinionText(cur?.overall_opinion ?? null),
    ]);
  }
  sumRows.sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'zh') || toInt(a[2], 0) - toInt(b[2], 0));

  const sheets = [['评分明细与意见', toSheet(headers, detailRows)], ['汇总（每专家×每评审对象取有效分）', toSheet(sumHeaders, sumRows)]];
  if (items.length) {
    sheets.push(['分项明细', toSheet(
      ['专家', '评审对象名称', '指标代码', '指标名称', '指标满分', '单项得分', '单项意见', '提交版本号'],
      items.map(({ s, it }) => [str(s.expert_name), str(s.title), str(it.indicator_code), str(it.indicator_name),
        num(it.max_score), num(it.score), str(it.comment), num(s.ver_no)]))]);
  }
  return toBuffer(sheets);
}

/* ==================== 5. 进度与催办 ==================== */
export async function exportProgress({ batchId }) {
  if (!batchId) throw badRequest('导出进度需要指定届次');
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  const tasks = await db.all(
    `SELECT t.expert_id, a.name AS expert_name, a.login_name, a.status AS account_status,
        ap.org_name, ap.discipline,
        COUNT(*) AS assigned,
        SUM(CASE WHEN t.status IN ('submitted','resubmitted') THEN 1 ELSE 0 END) AS submitted,
        SUM(CASE WHEN t.status IN ('pending','in_progress') THEN 1 ELSE 0 END) AS in_progress,
        SUM(CASE WHEN t.status = 'needs_recheck' THEN 1 ELSE 0 END) AS needs_recheck,
        SUM(CASE WHEN t.status = 'replaced' THEN 1 ELSE 0 END) AS replaced,
        SUM(CASE WHEN t.status = 'in_progress' THEN 1 ELSE 0 END) AS drafting,
        MAX(COALESCE(s.submitted_at, '')) AS last_submitted_at
     FROM assign_task t
     JOIN account a ON a.id = t.expert_id
     LEFT JOIN expert_profile ap ON ap.account_id = t.expert_id
     LEFT JOIN review_sheet rs ON rs.task_id = t.id
     LEFT JOIN review_submission s ON s.id = rs.cur_sub_id
     WHERE t.batch_id = ? AND t.active_key IS NOT NULL
     GROUP BY t.expert_id, a.name, a.login_name, a.status, ap.org_name, ap.discipline
     ORDER BY submitted ASC, a.name ASC`, [batchId]);

  /* 被替换的任务 active_key 已置空，不在上面那批行里，SUM(status='replaced') 恒为 0。
     单独按专家统计，否则「已替换」这一列永远显示 0，管理员看不出中途换过评委。 */
  const replacedByExpert = new Map((await db.all(
    "SELECT expert_id, COUNT(*) AS c FROM assign_task WHERE batch_id = ? AND status = 'replaced' GROUP BY expert_id",
    [batchId])).map(x => [x.expert_id, Number(x.c) || 0]));

  /* 逾期分数：边界取"有效终值"（只写到日的截止按当天 23:59:59），与闸门与汇总同一条判据。
     直接拿 `2026-10-19` 当上界会把截止当天 00:00 之后交的全算成逾期分。 */
  const overdueMap = new Map();
  if (batch?.review_end) {
    /* 逾期分按"每项评审对象所属分组"的截止算（组可早于或晚于届次收口）：
       原先一条 SQL 拿届次截止统一比，会让提前收口的组里逾期交的分仍算按期、延期组里的按期分被误算逾期。
       逐条判（判据仍是全系统唯一那份 deadlinePassed），条数等于当前提交数，规模可忽略。 */
    const groupEndMap = new Map((await db.all(
      `SELECT l.project_id, g.review_end AS group_end, b.review_end AS batch_end, st.review_end AS stage_end
         FROM project_group_link l JOIN project p2 ON p2.id = l.project_id
         JOIN review_group g ON g.id = l.group_id JOIN batch b ON b.id = g.batch_id
         LEFT JOIN batch_stage st ON st.id = l.stage_id
        WHERE b.id = ? AND ${activeLinkCondition('p2', 'l')}`, [batchId])).map(x => [x.project_id, effectiveEnd(x.group_end, x.batch_end, x.stage_end)]));
    const od = await db.all(
      `SELECT t.expert_id, t.project_id, s.submitted_at, s.deadline_at_submit
         FROM assign_task t
         JOIN review_sheet rs ON rs.task_id = t.id
         JOIN review_submission s ON s.id = rs.cur_sub_id
        WHERE t.batch_id = ? AND t.active_key IS NOT NULL`, [batchId]);
    for (const r of od) {
      /* 先认提交那一刻落库的截止（老数据为 NULL 时回落现算），与汇总同一口径：
         事后把窗口改早不能把当时按期交的分追溯成逾期分 */
      const end = r.deadline_at_submit || groupEndMap.get(r.project_id) || batch.review_end;
      if (deadlinePassed(end, r.submitted_at)) overdueMap.set(r.expert_id, (overdueMap.get(r.expert_id) || 0) + 1);
    }
  }

  const headers = ['专家', '登录账号', '工作单位', '学科方向', '分配数', '已提交', '进行中', '需重评', '已替换',
    '逾期分', '完成率(%)', '最近提交时间', '账号状态'];
  const rows = tasks.map(t => {
    const done = toInt(t.submitted, 0), all = toInt(t.assigned, 0);
    return [
      str(t.expert_name), str(t.login_name), str(t.org_name), str(t.discipline),
      num(all), num(done), num(t.in_progress), num(t.needs_recheck), num(replacedByExpert.get(t.expert_id) || 0),
      num(overdueMap.get(t.expert_id) || 0),
      all ? Math.round((done / all) * 1000) / 10 : 0,
      str(t.last_submitted_at), t.account_status === 'active' ? '正常' : '已停用',
    ];
  });
  if (rows.length) {
    const total = tasks.reduce((a, t) => ({
      assigned: a.assigned + toInt(t.assigned, 0), submitted: a.submitted + toInt(t.submitted, 0),
      in_progress: a.in_progress + toInt(t.in_progress, 0), needs_recheck: a.needs_recheck + toInt(t.needs_recheck, 0),
      replaced: a.replaced + (replacedByExpert.get(t.expert_id) || 0),
    }), { assigned: 0, submitted: 0, in_progress: 0, needs_recheck: 0, replaced: 0 });
    const overdue = [...overdueMap.values()].reduce((a, b) => a + b, 0);
    rows.push(['合计', EMPTY, EMPTY, EMPTY, total.assigned, total.submitted, total.in_progress,
      total.needs_recheck, total.replaced, overdue,
      total.assigned ? Math.round((total.submitted / total.assigned) * 1000) / 10 : 0, EMPTY, EMPTY]);
  }

  /* 序号可能重复（单位内部相对排序），只列序号会让"5、5"分不清是哪两项，因此带评审对象名称 */
  const urgeHeaders = ['专家', '工作单位', '未完成评审对象（原始序号·名称）', '未完成数', '任务状态', '截止时间', '建议动作'];
  const urge = await db.all(
    `SELECT a.name AS expert_name, ap.org_name, p.recommend_seq, p.title, t.status, g.review_end AS group_end, st.review_end AS stage_end
     FROM assign_task t
     JOIN account a ON a.id = t.expert_id
     LEFT JOIN expert_profile ap ON ap.account_id = t.expert_id
     JOIN project p ON p.id = t.project_id
     LEFT JOIN project_group_link lg ON lg.project_id = p.id AND COALESCE(lg.stage_id,'') = COALESCE(t.stage_id,'')
     LEFT JOIN review_group g ON g.id = lg.group_id
     LEFT JOIN batch_stage st ON st.id = t.stage_id
     WHERE t.batch_id = ? AND t.active_key IS NOT NULL AND t.status NOT IN ('submitted','resubmitted','replaced')
     ORDER BY a.name, p.recommend_seq, p.id`, [batchId]);
  const grouped = new Map();
  for (const u of urge) {
    const k = `${u.expert_name}(${u.org_name || ''})`;
    const g = grouped.get(k) || { expert: u.expert_name, org: u.org_name, items: [], statuses: new Set(), ends: new Set() };
    g.items.push(`${u.recommend_seq ?? '—'}·${u.title || ''}`);
    g.statuses.add(TASK_STATUS[u.status] || u.status);
    /* 组可提前收口：催办表按每项评审对象所在组的有效截止算，取最早的那个提醒才不会给晚于截止的假承诺 */
    g.ends.add(effectiveEnd(u.group_end, batch?.review_end, u.stage_end));
    grouped.set(k, g);
  }
  const urgeRows = [...grouped.values()].map(g => [
    str(g.expert), str(g.org), g.items.join('、'), g.items.length, [...g.statuses].join('、'),
    str([...g.ends].filter(Boolean).sort()[0] || ''), g.statuses.has('需重评') ? '催办重评（材料已实质更新）' : '催办提交',
  ]);

  return toBuffer([['评审进度', toSheet(headers, rows)], ['催办名单', toSheet(urgeHeaders, urgeRows)]]);
}

/* ==================== 6. 操作审计日志 ==================== */
export async function exportAudit({ batchId = null, actorId = null, objectType = null, objectId = null, action = null, from = null, to = null, scope = null, kw = null } = {}) {
  const where = [];
  const args = [];
  if (scope) {
    const access = batchScopeSql('l', scope, 'batch_id');
    where.push(access.sql); args.push(...access.args);
  }
  /* 关键字与审计页搜索同源：对象标签 / 详情 / 动作 / 操作人 / 项目名（经 object_id 反查）。 */
  if (kw) {
    const k = like(kw);
    where.push(`(l.object_label LIKE ? ESCAPE '!' OR l.detail_json LIKE ? ESCAPE '!'
      OR l.action LIKE ? ESCAPE '!' OR a.name LIKE ? ESCAPE '!'
      OR EXISTS (SELECT 1 FROM project p WHERE p.id = l.object_id AND p.title LIKE ? ESCAPE '!')
      OR EXISTS (SELECT 1 FROM assign_task t JOIN project p2 ON p2.id = t.project_id
                 WHERE t.id = l.object_id AND p2.title LIKE ? ESCAPE '!'))`);
    args.push(k, k, k, k, k, k);
  }
  for (const [cond, val] of [['batch_id', batchId], ['actor_id', actorId], ['object_type', objectType], ['object_id', objectId]]) {
    if (val !== null && val !== undefined && val !== '') { where.push(`l.${cond} = ?`); args.push(val); }
  }
  if (action) { where.push("l.action LIKE ? ESCAPE '!'"); args.push(like(action)); }
  if (from) { where.push('l.created_at >= ?'); args.push(from); }
  if (to) { where.push('l.created_at <= ?'); args.push(to); }
  const rows = [];
  let cursor = null;
  for (;;) {
    const pageWhere = [...where], pageArgs = [...args];
    if (cursor) {
      pageWhere.push('(l.created_at < ? OR (l.created_at = ? AND l.id < ?))');
      pageArgs.push(cursor.created_at, cursor.created_at, cursor.id);
    }
    const page = await db.all(
      `SELECT l.*, a.name AS actor_name
       FROM audit_log l
       LEFT JOIN account a ON a.id = l.actor_id
       ${pageWhere.length ? `WHERE ${pageWhere.join(' AND ')}` : ''}
       ORDER BY l.created_at DESC, l.id DESC LIMIT ?`, [...pageArgs, 5000]);
    rows.push(...page);
    if (page.length < 5000) break;
    cursor = page[page.length - 1];
  }

  /* 导出的日志与界面上读的必须是同一句话：摘要走服务端同一个 auditSummary。
     「动作」原始 key 与「详情JSON」都保留，事后核对与程序处理仍要有依据。 */
  const headers = ['时间', '操作人', '角色', '做了什么', '动作', '对象类型', '对象标签', '对象ID', '届次', '详情JSON', '请求IP'];
  const data = rows.map(r => [
    str(r.created_at), str(r.actor_name || r.actor_id), str(r.actor_role), str(auditSummary(r)), str(r.action),
    str(r.object_type), str(r.object_label), str(r.object_id), str(r.batch_id),
    str(r.detail_json), str(r.ip),
  ]);
  return toBuffer([['操作日志', toSheet(headers, data)]]);
}

/* ==================== 7. 导入模板 ==================== */
/**
 * 模板 = 兄弟系统导出的《成果信息汇总表》的 41 列**原样**（单 sheet「表格视图」，同名同序，不放示例行），
 * 末尾再追加本系统独有的第 42 列「评审组」——填了组名就在导入的同时建组并归组，留空则保持未分组。
 * 前 41 列必须逐字对齐，为的是管理员把那边导出的文件直接传上来就能解析；
 * 多加一个说明 sheet、多插一行示例、把列名换成"更友好"的说法，都会让"直接传原文件"这条路径断掉。
 * 追加的可选列放在**最后**且不参与前 41 列的对齐校验：官方表没有这一列时解析器按空值处理，
 * 老文件与新文件因此都能导入。
 * 因此填写口径不写在工作簿里：14 个类别代码随域字典下发、在导入对话框与「评审对象」页提示里给，
 * 各列的入库与否也写在 docs/01-业务与规则.md 的导入一节。
 */
export const TEMPLATE_SHEET_NAME = '表格视图';
/** 模板列 = 官方 41 列 + 系统独有的可选列（评审组），顺序即 IMPORT_COLUMNS 的顺序 */
export const TEMPLATE_HEADERS = IMPORT_COLUMNS.map(c => c.header);
/** 官方导出件的列数（比对冻结清单时只看前这么多列，第 42 列是本系统追加的） */
export const OFFICIAL_HEADER_COUNT = IMPORT_COLUMNS.filter(c => c.group !== 'ext').length;

/** 每列的填写口径（导入对话框与自检脚本共用；也是"哪些列入库、哪些只是照单全收不入库"的唯一说明） */
export const templateColumnGuide = () => IMPORT_COLUMNS.map(c => ({
  header: c.header,
  stored: c.kind !== 'ignore',
  key: c.kind !== 'ignore' ? c.key : null,
  required: !!c.required,
  kind: ({ int: '整数', num: '数字', bool: '是/否', code: '类别代码 01..14', text: '文本', ignore: '不入库' }[c.kind] || '文本'),
  note: c.note || EMPTY,
}));

export function buildImportTemplate() {
  return toBuffer([[TEMPLATE_SHEET_NAME, toSheet(TEMPLATE_HEADERS, [])]]);
}
/* ==================== 7. 专家本人待评评审对象清单（离线记录后回填） ==================== */
/**
 * 与「汇总表打分」页同源的行集，但只取本专家被派发的任务，SQL 层即按 expert_id 过滤，
 * 因此不存在跨专家数据泄露；导出供专家在本地整理总分与档位，再回到系统批量提交。
 *
 * 行序**必须与专家端「待评列表」同序**：用 `review.mjs` 的 TASK_ORDER_BY（那条口径的唯一出处，
 * 需重评置顶、再按组内序号排）。早先这里自写了一份 ORDER BY，唯独漏了任务状态优先级——
 * 专家拿着导出的清单离线记分，回到页面上一条条对照时，"第几个"两边对不上。
 * 用这个常量就得照它的要求连别名：`g` 是**任务自己的组**（排序用的组序），
 * `lg` 是评审对象的组内序号；展示用的「评审组」列仍取评审对象所在组（`pg`），与原来一致。
 */
export async function exportMyReviewList({ batchId, expertId }) {
  if (!batchId) throw badRequest('导出本人待评清单需要指定届次');
  if (!expertId) throw badRequest('缺少专家身份');
  const tasks = await db.all(
    `SELECT t.id AS task_id, t.status, t.project_id, p.recommend_seq, lg.ordinal AS group_seq, p.title, p.category_code,
            p.recommend_unit, p.members_text, pg.name AS group_name,
            s.draft_json, s.cur_sub_id, s.submit_count, s.template_id,
            cs.total_score AS cur_total, cs.overall_grade AS cur_grade, cs.overall_opinion AS cur_opinion,
            cs.ver_no AS cur_ver, cs.submitted_at AS cur_submitted_at,
            (SELECT COUNT(DISTINCT v.material_id) FROM material_version v JOIN material m ON m.id = v.material_id
              WHERE m.project_id = p.id AND m.status = 'active' AND v.is_current = 1) AS material_count
     FROM assign_task t
     JOIN project p ON p.id = t.project_id
     JOIN review_sheet s ON s.task_id = t.id
     LEFT JOIN review_submission cs ON cs.id = s.cur_sub_id
     LEFT JOIN project_group_link lg ON lg.project_id = p.id AND ${activeLinkCondition('p', 'lg')}
     LEFT JOIN review_group g ON g.id = t.group_id
     LEFT JOIN review_group pg ON pg.id = lg.group_id
     WHERE t.expert_id = ? AND t.batch_id = ? AND t.active_key IS NOT NULL AND t.status <> 'replaced' AND ${activeStageTaskCondition('t')}
     ${TASK_ORDER_BY}`, [expertId, batchId]);

  const batch = await db.get('SELECT name, review_end FROM batch WHERE id = ?', [batchId]);
  /* 满分与分档一律按本届次"启用中的评分表"取，不依赖某一行任务是否带得出 template_id：
     早先 SQL 漏选 s.template_id，导致 loadTemplate 恒为 null，「分档区间」附表永远不出、满分写死 100。 */
  const active = await db.get(
    "SELECT id FROM score_template WHERE batch_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1", [batchId]);
  const tpl = (active ? await loadTemplate(active.id) : null)
    || (tasks.length ? await loadTemplate(tasks[0].template_id ?? null) : null);
  const unit = '分';                                    /* 与 loadSheet 的 score_scale.unit 一致 */
  const rawMax = tpl ? Number(tpl.tpl.total_score) : null;
  const max = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : null;
  if (tpl && max === null) throw badRequest('评分模板满分未正确配置，无法导出专家清单');
  const maxText = max === null ? '未配置' : String(max);
  /* 档位不再由专家填写：清单里这一列按分数直接判出档位，供离线整理时对照「分档区间」附表核对 */
  const bandFor = total => {
    if (total === null || total === undefined || total === '' || !Number.isFinite(Number(total))) return EMPTY;
    const b = (tpl ? tpl.bands : []).find(x => Number(total) >= Number(x.min_total) && Number(total) <= Number(x.max_total));
    return b ? str(b.name) : '未落档';
  };

  const headers = ['组内序号', '评审对象名称', '类别', '推荐单位', '评审组', '材料份数', '任务状态',
    `当前有效分（${unit}）`, '当前档位', '我的总体意见', '已提交次数', '提交时间',
    `待填总分（0~${maxText} ${unit}）`, `自动档位（由总分判定，${unit}）`];
  const rows = tasks.map(t => {
    const draft = j(t.draft_json, {});
    const fillTotal = draft.total_score === null || draft.total_score === undefined ? null : draft.total_score;
    return [
      num(t.group_seq), str(t.title),
      catLabel(t.category_code),
      str(t.recommend_unit), str(t.group_name),
      num(t.material_count), TASK_STATUS[t.status] || str(t.status),
      num(t.cur_total), str(t.cur_grade), opinionText(t.cur_opinion || draft.overall_opinion),
      num(t.submit_count), str(t.cur_submitted_at),
      fillTotal === null ? EMPTY : num(fillTotal),
      bandFor(fillTotal === null ? t.cur_total : fillTotal),
    ];
  });

  const bandRows = (tpl ? tpl.bands : []).map(b => [str(b.name), num(b.min_total), num(b.max_total)]);
  const sheets = [['我的待评评审对象清单', toSheet(headers, rows)]];
  if (bandRows.length) sheets.push(['分档区间', toSheet(['档位', `下限（${unit}）`, `上限（${unit}）`], bandRows)]);
  if (batch && batch.name) sheets.push(['届次', toSheet(['届次名称', '评审截止'], [[str(batch.name), str(batch.review_end)]])]);
  return toBuffer(sheets);
}

/* ==================== 8. 「建组·评委·派发」批量导入模板 ==================== */
/**
 * 三个 sheet 一次表达三步配置，sheet 名与列名必须与 services/panel-import.mjs 的别名表一致。
 * 示例行用「示例」前缀，避免被误当成真实数据直接导入。
 */
export function buildPanelTemplate() {
  const gHead = ['评审组名称', '学科方向', '评审对象数下限', '评审对象数上限'];
  const gRows = [
    ['示例A组 信息科技', '新工科与信息科技', 4, 8],
    ['示例B组 综合育人', '大思政与实践育人', 4, 8],
  ];
  const pHead = ['评审组名称', '单位推荐序号', '评审对象名称'];
  const pRows = [
    ['示例A组 信息科技', 1, ''],
    ['示例A组 信息科技', 2, ''],
    ['示例B组 综合育人', 3, ''],
  ];
  const eHead = ['评审组名称', '登录账号', '专家姓名'];
  const eRows = [
    ['示例A组 信息科技', 'wgj1001', ''],
    ['示例A组 信息科技', 'lhm1002', ''],
    ['示例B组 综合育人', 'zyq1003', ''],
  ];
  const noteHead = ['列名', '所在 sheet', '是否必填', '口径'];
  const noteRows = [
    ['评审组名称', '评审组', '必填', '同名即视为同一组；库中已有同名组则更新其上下限，不存在则新建'],
    ['学科方向', '评审组', '可选', '仅作备注，不参与归组判定'],
    ['评审对象数下限 / 评审对象数上限', '评审组', '可选', '留空取本届次参数；须为整数且下限 ≤ 上限，上限不得小于该组现有评审对象数'],
    ['固定评委人数', '评审组', '—', '不设上下限：本组名单内的每位评委都会派发本组全部评审对象，因此模板中没有评委数列'],
    ['单位推荐序号', '组内评审对象', '序号或评审对象名称至少填一项', '定位主键：填了序号按序号定位（同号再按名称消歧）；序号留空时必须填与库中逐字一致的评审对象名称，且该名称在本届次唯一'],
    ['登录账号', '组评委', '必填', '定位主键，须是「专家」页中状态为启用的专家账号；姓名列仅供核对'],
    ['派发规则', '（无需填写）', '—', '导入后自动按「组内评审对象 × 本组固定评委」生成任务：名单外专家的原任务先收回再补派，命中回避关系的评审对象跳过并留痕'],
    ['一次导入的完整效果', '（无需填写）', '—', '等价于在页面上依次做完 ①建组并归组 → ②指定本组固定评委 → ③派发本组任务 三步，并写入同样的操作留痕'],
  ];
  return toBuffer([
    ['评审组', toSheet(gHead, gRows)],
    ['组内评审对象', toSheet(pHead, pRows)],
    ['组评委', toSheet(eHead, eRows)],
    ['填写说明', toSheet(noteHead, noteRows)],
  ]);
}

export { toSheet as sheetFromRows, loadProjects };
