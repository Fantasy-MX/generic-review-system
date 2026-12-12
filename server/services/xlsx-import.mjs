import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { newId, nowStr, clean, toInt, toNum } from '../lib/util.mjs';
import { badRequest } from '../lib/errors.mjs';
import { getParams, checkProjectLimitsWithParams } from '../lib/params.mjs';
import { CATEGORY_14, moveProject } from './states.mjs';
import { ensureMaterial } from './material.mjs';
import { raiseGroupCaps as raiseCapsShared, IMPORT_GROUP_MIN_PROJECTS } from './group-cap.mjs';
import { ISSUE_CODE, titleKey } from './import-contract.mjs';
import { nextOrdinal, nextGroupOrdinal } from './group-order.mjs';
import { parseWorkbookInWorker } from './xlsx-parse.mjs';

/**
 * 「成果信息汇总表」导入。
 * 模板与兄弟系统导出的《成果信息汇总表》**前 41 列逐列同序同名**（sheet「表格视图」），
 * 末尾另加一列本系统可选列「评审组」，共 42 列；官方那 41 列一个字都不动，
 * 为的是"把那边导出的文件直接传上来"这条路径永远不断。
 * 表头是中文且带括号说明，因此列定位采用三段式：
 *   1) 别名精确匹配（规范化去空白与全半角标点后比对）
 *   2) 包含式匹配（取最长命中，避免「推荐单位」误吞「推荐单位:补充填空」）
 *   3) 顺序兜底：正则从「第N完成人姓名/工号」提取序号 N
 * 其中标为 `ignore` 的列（提交时间/填写ID/答题时长/提交者/各完成人工号与手机号/推荐单位补充填空/
 * 是否多单位联合申报/依托教改项目数量与 1-5 项）只用于"认出来并安静忽略"，一律不入库、也不报"未识别"。
 * 解析与校验（parseSummaryWorkbook）完全不写库；写库只发生在 importProjects 且 dryRun=false。
 */

const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const cnOf = i => CN_NUM[i - 1] || String(i);

/** 表头规范化：去空白、全角括号/冒号统一，便于包含式匹配 */
const norm = s => String(s ?? '')
  .replace(/\s+/g, '')
  .replace(/[（]/g, '(')
  .replace(/[）]/g, ')')
  .replace(/[：]/g, ':')
  .replace(/[，]/g, ',')
  .replace(/[、]/g, ',');

/* 与上传件逐字同形（全角括号、顿号），列匹配走 norm 所以半角也能识别 */
const REFORM_NOTE = '（立项年份、等级、项目类型及项目名称）';

const col = (key, header, kind, note, extra = {}) => ({ key, header, kind, note, ...extra });
/** 表里存在但系统不入库的列：登记为 ignore，只为让它们不再出现在"未识别列"提醒里 */
const ign = (key, header, note) => col(key, header, 'ignore', note);

/**
 * 导入列清单：与兄弟系统导出的《成果信息汇总表》**前 41 列逐列同序同名**（sheet 名「表格视图」），加末列共 42 列。
 * 「成果的基本信息」只落七个字段：成果名称、单位推荐序号、第一完成人姓名、成果完成人（拼接）、
 * 类别代码、实践检验期（年）、是否为教改项目转化成果。
 * 推荐单位与成果参与单位不属于基本信息，但要入库——材料包按「推荐单位-第一完成人」挂接、
 * 回避校验按这两列比对专家所在单位，去掉它们这两件事就都退回人工。
 * 工号/手机号/补充填空/是否联合申报/教改项目清单/提交时间/填写ID/答题时长/提交者一律不入库。
 * 「评审组」是这套系统独有的可选列（官方表没有）：填了就直接建组归组，放在最后不影响前 41 列对齐。
 */
export const IMPORT_COLUMNS = [
  ign('submit_time', '提交时间', '原系统导出列，不入库（成果的申请时间已从系统移除）'),
  ign('answer_id', '填写ID', '原系统导出列，不入库'),
  ign('answer_seconds', '答题时间(秒)', '原系统导出列，不入库'),
  ign('submitter', '提交者', '原系统导出列，不入库'),
  col('recommend_seq', '单位推荐序号', 'int', '成果完成人在本单位的推荐排序，正整数，可留空；这是单位内部的相对排序，不同成果之间允许重复'),
  col('title', '推荐成果名称', 'text', '成果名称。必填，含符号不超过届次参数「成果名称字数上限」', { required: true, aliases: ['成果名称', '评审对象名称', '推荐评审对象名称'] }),
  col('member_total', '成果完成人总人数', 'int', '决定拼接「成果完成人」时取前几位完成人；留空则按实际填了姓名的条数'),
  col('member1_name', '第一完成人姓名', 'text', '写入 project.first_member_name，也是「成果完成人」的第一位'),
  ign('member1_no', '第一完成人工号', '不入库'),
  ign('member1_mobile', '第一完成人手机号', '不入库'),
  ...Array.from({ length: 9 }, (_, i) => {
    const n = i + 2;
    return [
      col(`member${n}_name`, `第${cnOf(n)}完成人姓名`, 'text', `第${n}完成人，按序拼进 project.members_text 并写入 project_member.name`),
      ign(`member${n}_no`, `第${cnOf(n)}完成人工号`, '不入库'),
    ];
  }).flat(),
  col('recommend_unit', '推荐单位（一般为成果第一完成人所在单位）', 'text', '一般为成果第一完成人所在单位；材料包挂接与回避校验都按这一列', {
    aliases: ['推荐单位', '成果推荐单位'],
  }),
  ign('recommend_unit_fill', '推荐单位（一般为成果第一完成人所在单位）:补充填空', '不入库（挂接与回避只用推荐单位列）', {
    aliases: ['推荐单位:补充填空', '推荐单位补充填空'],
  }),
  ign('is_joint', '是否多单位联合申报', '不入库（参与单位清单照常入库）'),
  col('member_units', '成果参与单位', 'text', '顿号或逗号分隔原文；既是回避校验依据，也拆成 project_unit 若干行', { aliases: ['评审对象参与单位', '参与单位'] }),
  col('category_code', '类别代码', 'code', '01..14，名称按系统内置的 14 类字典现算（不再单独存分类名称）；填类别名称也可识别', {
    aliases: ['成果分类', '成果类别代码'],
  }),
  col('practice_years', '实践检验期（年）', 'num', '数字，可带「年」字，按届次参数下限校验'),
  col('is_reform_outcome', '是否为教改项目转化成果', 'bool', '是/否，落库 1/0'),
  ign('reform_count', '依托的教改项目数量（最多填5项）', '不入库'),
  ...Array.from({ length: 5 }, (_, i) => ign(`reform${i + 1}`, `相关教改项目${i + 1}${REFORM_NOTE}`, '不入库（正文与项目清单以申报书 PDF 为准）')),
  /* ---- 可选扩展列：官方表没有，留空不影响导入 ---- */
  col('group_name', '评审组', 'text', '填组名即自动建组并归组；留空则保持未分组，由管理员自由选择', {
    group: 'ext', aliases: ['分组', '所属评审组', '所属组', '评审小组'],
  }),
];

const COL_BY_KEY = new Map(IMPORT_COLUMNS.map(c => [c.key, c]));

/**
 * 评审材料固定两份 PDF：申报书、申报书附件（附件内含成果总结报告与应用效果支撑材料）。
 * 成果信息汇总表不作为待评审材料——它的字段以结构化数据落在 project 表并在项目页/汇总页展示。
 * 导入即建逻辑记录，版本链仍由材料上传接口维护。
 */
const IMPORT_MATERIALS = [
  { kind: 'application', name: '教学成果奖申报书', sort: 1 },
  { kind: 'annex', name: '教学成果奖申报书附件', sort: 2 },
];

const CAT_BY_CODE = new Map(CATEGORY_14.map(([code, name]) => [code, name]));
const CAT_BY_NAME = new Map(CATEGORY_14.map(([code, name]) => [norm(name), code]));

const isBlank = v => v === null || v === undefined || String(v).trim() === '';

function parseBool(v) {
  const s = norm(v).toLowerCase();
  if (!s || s === '否' || s === 'no' || s === 'n' || s === '0' || s === 'false' || s === '×') return 0;
  if (s === '是' || s === 'y' || s === 'yes' || s === '1' || s === 'true' || s === '√') return 1;
  return 0;
}

/** 顿号/逗号/分号/换行分隔的列表字段 */
function parseList(v, max = 20) {
  if (isBlank(v)) return [];
  return String(v)
    .split(/[,，、;；\n\r]+/)
    .map(s => clean(s, 300))
    .filter(Boolean)
    .slice(0, max);
}

function parseCategory(v) {
  const raw = clean(v, 60);
  if (!raw) return { code: null, name: null };
  const digits = raw.replace(/\D/g, '');
  if (digits && digits === raw.trim()) {
    const code = digits.length === 1 ? `0${digits}` : digits.slice(0, 2);
    return { code, name: CAT_BY_CODE.get(code) || null };
  }
  const key = norm(raw);
  let code = CAT_BY_NAME.get(key) || null;
  if (!code) code = [...CAT_BY_NAME.entries()].find(([name]) => name === key || key.includes(name) || name.includes(key))?.[1] || null;
  return { code, name: code ? CAT_BY_CODE.get(code) : raw };
}

/** 在 sheet 前若干行中定位表头行：命中已知表头关键字最多的那一行 */
function locateHeaderRow(matrix) {
  /* 探测行用三列表里必然存在的表头（不用"前六列"那种写法：表头顺序一换、
     或对方导出时把「提交时间」之类的列挪走，定位就会整表失败） */
  const probes = ['单位推荐序号', '推荐成果名称', '第一完成人姓名', '类别代码'].map(norm);
  let best = -1, bestHits = 0;
  const limit = Math.min(matrix.length, 12);
  for (let r = 0; r < limit; r++) {
    const hits = (matrix[r] || []).filter(cell => {
      const t = norm(cell);
      return t && probes.some(p => t === p || t.includes(p));
    }).length;
    if (hits > bestHits) { bestHits = hits; best = r; }
  }
  return bestHits >= 2 ? best : -1;
}

const MEMBER_RE = /^第([一二三四五六七八九十1-9]|10)完成人(姓名|工号|性别|手机号|移动电话|工作单位|单位|主要贡献|职称|专业技术职称)$/;
const MEMBER_FIELD = {
  姓名: 'name', 工号: 'no', 性别: 'gender', 手机号: 'mobile', 移动电话: 'mobile',
  工作单位: 'work_unit', 单位: 'work_unit', 主要贡献: 'contribution', 职称: 'prof_title', 专业技术职称: 'prof_title',
};
const REFORM_RE = /^相关教改项目(\d)/;

/** 列位 → IMPORT_COLUMNS.key 映射（三段式匹配） */
function mapHeaders(headerCells) {
  const map = {};            // 列下标 -> key
  const usedKeys = new Set();
  const exact = (h, c) => norm(h) === norm(c.header) || (c.aliases || []).some(a => norm(h) === norm(a));
  const contains = (h, c) => {
    const t = norm(h), p = norm(c.header);
    return p.length >= 4 && (t.includes(p) || (c.aliases || []).some(a => t.includes(norm(a))));
  };

  headerCells.forEach((h, idx) => {
    if (isBlank(h)) return;
    const hit = IMPORT_COLUMNS
      .filter(c => !usedKeys.has(c.key) && exact(h, c))
      .sort((a, b) => norm(b.header).length - norm(a.header).length)[0];
    if (hit) { map[idx] = hit.key; usedKeys.add(hit.key); }
  });

  headerCells.forEach((h, idx) => {
    if (isBlank(h) || map[idx]) return;
    const hit = IMPORT_COLUMNS
      .filter(c => !usedKeys.has(c.key) && contains(h, c))
      .sort((a, b) => norm(b.header).length - norm(a.header).length)[0];
    if (hit) { map[idx] = hit.key; usedKeys.add(hit.key); }
  });

  headerCells.forEach((h, idx) => {
    if (isBlank(h) || map[idx]) return;
    const t = norm(h);
    const m = MEMBER_RE.exec(t);
    if (m) {
      const n = CN_NUM.indexOf(m[1]) >= 0 ? CN_NUM.indexOf(m[1]) + 1 : toInt(m[1], 0);
      const f = MEMBER_FIELD[m[2]];
      if (n >= 1 && n <= 10 && f) {
        const key = `member${n}_${f === 'no' ? 'no' : f}`;
        if (!usedKeys.has(key)) { map[idx] = key; usedKeys.add(key); return; }
      }
    }
    const r = REFORM_RE.exec(t);
    if (r) {
      const n = toInt(r[1], 0);
      const key = `reform${n}`;
      if (n >= 1 && n <= 5 && !usedKeys.has(key)) { map[idx] = key; usedKeys.add(key); }
    }
  });

  const unknown = headerCells
    .map((h, idx) => ({ h: clean(h, 60), idx }))
    .filter(x => !isBlank(x.h) && !map[x.idx])
    .map(x => x.h);
  return { map, unknown };
}

/**
 * 完成人姓名按序号取前 N 位：N 取表内「成果完成人总人数」，留空或小于实际填写条数时按填写条数。
 * 工号/手机号等个人信息表里虽有列，但系统不再入库（回避校验用姓名与单位，不用工号），
 * 所以这里只留 name；`existing` 供"重导保留手工补充"的调用方传入。
 */
function buildMembers(get, existing = []) {
  const names = [];
  for (let n = 1; n <= 10; n++) {
    const name = clean(get(`member${n}_name`), 60);
    if (name) names.push(name);
  }
  const declared = toInt(get('member_total'), null);
  const wanted = Number.isFinite(declared) && declared > 0 ? Math.min(declared, 10) : names.length;
  const picked = names.slice(0, wanted);
  return picked.map((name, i) => ({
    ordinal: i + 1, name, work_unit: '', contribution: '',
    ...(existing[i] || {}),
  }));
}

/** 单行原始单元格 → project 字段对象 + _members/_units（基本信息只落七个字段 + 两个功能性列） */
function buildRowData(get) {
  const cat = parseCategory(get('category_code'));
  const categoryCode = cat.code || null;

  const members = buildMembers(get);
  const unitNames = parseList(get('member_units'), 10);

  const seqRaw = isBlank(get('recommend_seq')) ? null : toInt(get('recommend_seq'), null);
  const yearsRaw = isBlank(get('practice_years')) ? null : toNum(String(get('practice_years')).replace(/[年月\s]/g, ''), null);
  const declaredTotal = toInt(get('member_total'), null);
  /* 标题先保留原始长度：project.title 有 CHECK(length<=120)，若先截断再校验，
     150 字的标题会被悄悄改成 120 字并通过所有检查——导入件与原件从此对不上。 */
  const titleRaw = String(get('title') ?? '').trim();
  const titleChars = [...titleRaw].length;

  const data = {
    recommend_seq: Number.isFinite(seqRaw) ? seqRaw : null,
    /* 不在这里按 120 截断：clean() 按 UTF-16 码元切，emoji 等字符会被拦腰切断；
       超长行由 validateRows 判无效，合法长度原样入库。 */
    title: clean(titleRaw, 2000),
    category_code: categoryCode,
    members_text: members.map(m => m.name).join('、'),
    first_member_name: members[0]?.name || '',
    recommend_unit: clean(get('recommend_unit'), 200),
    member_units: unitNames.join('、'),
    practice_years: yearsRaw,
    is_reform_outcome: parseBool(get('is_reform_outcome')),
    group_name: clean(get('group_name'), 100),
  };
  const memberNames = members.length;

  return {
    data,
    _title_chars: titleChars,
    _members: members,
    _units: unitNames.map((name, i) => ({ ordinal: i + 1, name, contribution: '' })),
    /* 表内写了总人数却只填到更少的姓名：不算错，但必须在预览里说出来，
       否则"完成人 5 人"的成果实际只挂得上 3 个人，回避校验与公示名单都会少人。 */
    _member_gap: Number.isFinite(declaredTotal) && declaredTotal > memberNames ? { declared: declaredTotal, found: memberNames } : null,
    _counts: { members: memberNames, units: unitNames.length },
  };
}

/**
 * 组名同名判定用的键：只去空白，别的都不动。
 * 「建组归组」（resolveGroupId）与「组名近似拦下」（findNearGroup）必须用同一个键，
 * 否则会出现校验放行、写库时又新建一个组的分裂结果。
 */
const groupKey = s => String(s ?? '').replace(/\s+/g, '');

/**
 * 组名里"用来编号的那一段"：一二三 / 123 / AB / 甲乙丙。
 * 两个组只差这么一段，那是管理员有意并列的两个组（A组一、A组二），不是笔误。
 */
const SERIAL_PART = /^[0-9A-Za-z零一二三四五六七八九十百廿卅甲乙丙丁戊己庚辛壬癸]+$/;

/** 去掉两串的公共前后缀，返回各自剩下的中段——剩下的东西才是"差别"本身 */
function diffParts(a, b) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  return [a.slice(s, a.length - e), b.slice(s, b.length - e)];
}

/**
 * 在一组已知组名里找与 name「高度相似但不完全相同」的那个，找不到返回 null。
 * 先排"有意并列"：两串去掉公共前后缀后，差别只剩一段编号（一↔二、1↔2、A↔B，
 * 或多出来的那一段本身就是编号）——「A组一」和「A组二」是两个组，不能拦。
 * 剩下的按三条判近似：① 互为包含（「信息类」↔「信息类组」）；② 换一个字符（「机械类」↔「机核类」）；
 * ③ 多一个或少一个字符（「电子信息类」↔「电子信类」）——②③合起来就是编辑距离 ≤ 1。
 * 「机械类」与「机电类」这类两个都成立的学科名也会被挑出来：默认整体拦下，
 * 但界面上给一条"我确认这些是不同的评审组"的显式勾选（与缺材料、覆盖同名文件同一套 ack 口径），
 * 勾选后照各自写法分别建组。漏判的代价是一个组被拆成两半且很难并回去，所以默认从严。
 * @returns {string|null} 命中的已有组名原文
 */
export function findNearGroup(name, known) {
  const key = groupKey(name);
  if (!key) return null;
  for (const raw of known || []) {
    const other = groupKey(raw);
    if (!other || other === key) continue;
    const [pa, pb] = diffParts(key, other);
    if (pa && pb ? SERIAL_PART.test(pa) && SERIAL_PART.test(pb) : SERIAL_PART.test(pa || pb)) continue;
    const [short, long] = key.length <= other.length ? [key, other] : [other, key];
    if (short.length >= 2 && long.includes(short)) return raw;
    if (pa.length <= 1 && pb.length <= 1) return raw;
  }
  return null;
}

/** 逐行校验：必填项 + 同一成果重复导入（序号+名称；序号为空时按名称）+ 届次参数超限 + 评审组名近似。推荐序号是单位内部相对排序，不同成果之间允许重复、也可以留空；数据库不可用时降级为 warning，不抛错 */
async function validateRows(rows, batchId, warnings, opt = {}) {
  const groupAck = opt.groupAck === true;
  let dbUsable = true;
  /* 重复导入的判据不能只看序号：序号是单位内部相对排序，不同成果可以相同。
     同一「序号 + 成果名称」才视为同一成果（重复导入），据此保持再次导入的幂等。 */
  const seenKey = new Map();
  /* 本届次项目与届次参数都只预载一次：判重和超限校验转到内存执行，
     避免 500 行文件退化成约 1000 次串行 SQL（空序号尤其不能再每行扫全届次）。 */
  let existingProjects = Array.isArray(opt.projects) ? opt.projects : null;
  if (!existingProjects) {
    try { existingProjects = await db.all('SELECT id, title, recommend_seq FROM project WHERE batch_id = ?', [batchId]); }
    catch (e) {
      dbUsable = false;
      existingProjects = [];
      warnings.push(`数据库不可用，已跳过重复导入校验：${e.message}`);
    }
  }
  const existingBySeq = new Map();
  for (const p of existingProjects) {
    const key = p.recommend_seq === null || p.recommend_seq === undefined ? '\u0000' : String(p.recommend_seq);
    if (!existingBySeq.has(key)) existingBySeq.set(key, []);
    existingBySeq.get(key).push({ title: p.title, key: titleKey(p.title) });
  }
  let loadedParams = opt.params || null, paramsError = null;
  if (!loadedParams) {
    try { loadedParams = await getParams(batchId); }
    catch (e) { paramsError = e; }
  }
  /* 已有评审组 + 本文件里已经认下的组名，一起作为近似判定的候选集；带来源，报错才说得出改哪儿 */
  let groupsUsable = true;
  const knownGroups = [];
  try {
    for (const g of await db.all('SELECT name FROM review_group WHERE batch_id = ?', [batchId])) {
      if (g?.name) knownGroups.push({ name: String(g.name), where: '本届次已有评审组' });
    }
  } catch (e) {
    groupsUsable = false;
    warnings.push(`数据库不可用，已跳过评审组名近似校验：${e.message}`);
  }
  const nearGroups = [];
  /* 组名键 → 已判过的对照：同一个近似写法在本表里出现多次，每一行都要一起标出来 */
  const nearKeys = new Map();

  for (const row of rows) {
    const fatal = [];   // 数据本身不完整 → invalid
    const issues = [];  // 可导入但被拦下 → skipped
    const d = row.data;

    if (!d.title) fatal.push({ field: 'title', reason: '成果名称必填', value: '' });
    else if (row._title_chars > 120) {
      /* 与 project.title 的 CHECK 上限一致：超长必须在行级别说清，不能截成 120 字后当成合格行入库。 */
      fatal.push({ field: 'title', reason: `成果名称超过 120 字（当前 ${row._title_chars} 字），请精简后重新导入`, value: d.title });
    }
    if (d.category_code && !CAT_BY_CODE.has(d.category_code)) {
      issues.push({ field: 'category_code', reason: `类别代码「${d.category_code}」不在 01..14 字典内`, value: d.category_code });
    }

    /* 推荐序号可以留空：空号成果照常入库，只是不参与按序号排序与挂接。
       重复导入仍要拦住：有号时按「序号 + 名称」，无号时退回按名称。 */
    {
      const blankSeq = d.recommend_seq === null || d.recommend_seq === undefined;
      /* 判重键统一走 titleKey()：全半角、标点、空格、大小写不参与区分，
         与材料包/面板导入共用同一份口径（services/import-contract.mjs）。
         归一化后为空串（名称只有标点/符号）时不参与判重：否则两条互不相同的名称会撞成同一项。 */
      const tKey = titleKey(d.title);
      const key = tKey ? (blankSeq ? `\u0000${tKey}` : `${d.recommend_seq}\u0000${tKey}`) : '';
      if (key && seenKey.has(key)) {
        /* code 是给下游通道看的稳定标记：材料包导入据此判断"这条重复说的正是本次要覆盖的那一项"，
           不按 field 名或中文文案匹配（序号留空时 field 是 title，按名字匹配会漏掉）。 */
        issues.push({ code: ISSUE_CODE.SAME_PROJECT, field: blankSeq ? 'title' : 'recommend_seq',
          reason: blankSeq
            ? `成果「${d.title}」与本表第 ${seenKey.get(key)} 行同名且都未填推荐序号，同一成果不能重复导入`
            : `推荐序号 ${d.recommend_seq} + 成果「${d.title}」与本表第 ${seenKey.get(key)} 行相同，同一成果不能重复导入`,
          value: blankSeq ? d.title : d.recommend_seq });
      } else {
        if (key) seenKey.set(key, row.row_no);
        if (tKey && dbUsable) {
          /* 只拦"同一成果"：序号相同但名称不同的，属于不同成果，允许共存。
             名称比对同样走 titleKey()；现有名称的归一化键已在预载时算好，
             空序号也只查内存中的空号集合，不再每行扫描本届次。 */
          const candidates = existingBySeq.get(blankSeq ? '\u0000' : String(d.recommend_seq)) || [];
          const dup = candidates.find(x => x.key === tKey);
          if (dup) issues.push({ code: ISSUE_CODE.SAME_PROJECT, field: blankSeq ? 'title' : 'recommend_seq',
            reason: blankSeq
              ? `同一成果（名称「${d.title}」、未填推荐序号）在本届次已存在，按重复导入跳过`
              : `同一成果（推荐序号 ${d.recommend_seq}、名称「${d.title}」）在本届次已存在，按重复导入跳过`,
            value: blankSeq ? d.title : d.recommend_seq });
        }
      }
    }

    try {
      if (paramsError) throw paramsError;
      const probe = {
        title: d.title,
        member_count: row._counts.members,
        unit_count: row._counts.units,
        practice_years: d.practice_years,
      };
      const limit = checkProjectLimitsWithParams(probe, loadedParams);
      for (const it of limit.issues) issues.push(it);
    } catch (e) {
      warnings.push(`届次参数不完整，已跳过超限校验：${e.message}`);
    }
    if (row._member_gap) {
      warnings.push(`第 ${row.row_no} 行「${d.title || '未命名成果'}」写完成人 ${row._member_gap.declared} 人，表内只填到 ${row._member_gap.found} 位姓名，完成人名单按 ${row._member_gap.found} 人入库`);
    }

    /* 组名近似：填了组名就自动建组，所以"信息类"和"信息类组"会被建成两个组，
       一个组被笔误拆成两半之后，评委名单与成果清单各归各，派发时才发现对不上。
       默认判为需修正、整份文件拦下（见 parseSummaryWorkbook 的 blocked）；
       管理员显式勾了"确实是两个组"（groupAck）才放行，放行时照各自写法分别建组。 */
    const gname = String(d.group_name || '').trim();
    /** 记一笔对照：行级问题 + 文件级清单（同一对组名只列一次，行号累加） */
    const markClash = hit => {
      const pairKey = `${groupKey(hit.name)}→${groupKey(gname)}`;
      if (!nearGroups.some(x => x.pairKey === pairKey)) {
        nearGroups.push({ pairKey, group_name: gname, similar_to: hit.name, where: hit.where, rows: [] });
      }
      const bucket = nearGroups.find(x => x.pairKey === pairKey);
      if (!bucket.rows.includes(row.row_no)) bucket.rows.push(row.row_no);
      nearKeys.set(groupKey(gname), { hit });
      if (!groupAck) {
        fatal.push({ field: 'group_name', value: gname, reason: `评审组名「${gname}」与${hit.where}「${hit.name}」高度相似但不完全相同，`
          + `系统会把它当成两个组，一个组就被拆散了。请改成与「${hit.name}」逐字一致；确实是想新建一个组，就换一个差别明显的名字` });
      }
    };
    if (gname && groupsUsable) {
      /* 先认"逐字同名"：那本来就是归进已有组，不是拆组，不该再拿近似去问一遍。
         已经被点过名的近似写法再出现在下一行也要一起标出来，否则同一列两种写法只标一行，
         管理员会以为只有那一行有问题、改完还是被拦。 */
      const seen = nearKeys.get(groupKey(gname));
      const exact = seen ? false : knownGroups.some(g => groupKey(g.name) === groupKey(gname));
      const hitIdx = seen || exact ? -1 : knownGroups.findIndex(g => findNearGroup(gname, [g.name]) !== null);
      if (seen) markClash(seen.hit);
      else if (hitIdx >= 0) markClash(knownGroups[hitIdx]);
      else knownGroups.push({ name: gname, where: `本表第 ${row.row_no} 行` });
    }

    row.issues = [...fatal, ...issues];
    row.status = fatal.length ? 'invalid' : row.issues.length ? 'skipped' : 'ok';
    row.fatal = fatal;
  }
  return { rows, nearGroups };
}

/** 解析 + 逐行校验，不写库 */
export async function parseSummaryWorkbook(buffer, { batchId = null, groupAck = false } = {}) {
  if (!buffer || !buffer.length) throw badRequest('上传内容为空，未读到工作簿');
  const maxRows = Math.max(100, Number(config.upload.xlsxMaxRows) || 20000);
  const maxCols = Math.max(32, Number(config.upload.xlsxMaxCols) || 512);
  const maxCells = Math.max(1000, Number(config.upload.xlsxMaxCells) || 1000000);
  let wb;
  try { wb = await parseWorkbookInWorker(buffer, { maxRows, maxCols, maxCells }); }
  catch (e) {
    if (/工作簿规模超限|工作簿中没有可读取的 sheet/.test(String(e?.message || e))) throw badRequest(e.message);
    throw e;
  }
  const { sheetName, matrix, dimensions } = wb;
  const warnings = [];
  if ((wb.sheetNames || []).length > 1) warnings.push(`工作簿含 ${wb.sheetNames.length} 个 sheet，仅解析第一个「${sheetName}」`);
  if (dimensions && (dimensions.rowCount > maxRows || dimensions.colCount > maxCols || dimensions.rowCount * dimensions.colCount > maxCells)) {
    throw badRequest(`工作簿规模超限：${dimensions.rowCount} 行 × ${dimensions.colCount} 列；最多允许 ${maxRows} 行 × ${maxCols} 列 / ${maxCells} 个单元格，请拆分后导入`);
  }
  const headerRow = locateHeaderRow(matrix);
  if (headerRow < 0) throw badRequest('未从表格中读到数据行，请检查表头是否与导入模板一致');

  const headerCells = (matrix[headerRow] || []).map(c => (c === null || c === undefined ? '' : String(c)));
  const { map, unknown } = mapHeaders(headerCells);
  if (unknown.length) warnings.push(`以下列未被识别，导入时忽略：${unknown.slice(0, 12).join('、')}${unknown.length > 12 ? ' 等' : ''}`);
  const missing = IMPORT_COLUMNS.filter(c => !Object.values(map).includes(c.key) && c.required).map(c => c.header);
  if (missing.length) warnings.push(`表头缺少必填列：${missing.join('、')}`);

  const header_map = {};
  Object.entries(map).forEach(([idx, key]) => { header_map[key] = { col: Number(idx), header: headerCells[Number(idx)] }; });

  const startAbsRow = headerRow + 1;
  const rows = [];
  for (let i = startAbsRow; i < matrix.length; i++) {
    const cells = matrix[i] || [];
    if (!cells.some(c => !isBlank(c))) continue;
    const get = key => {
      const hit = Object.entries(map).find(([, k]) => k === key);
      return hit ? cells[Number(hit[0])] : null;
    };
    const raw = {};
    Object.entries(map).forEach(([idx, key]) => { raw[key] = cells[Number(idx)]; });
    const built = buildRowData(get);
    rows.push({ row_no: i + 1, raw, ...built, issues: [] });
  }

  const { nearGroups } = await validateRows(rows, batchId, warnings, { groupAck });
  /* 组名近似是"整份文件拦下"级别的问题：只把有问题的那行跳过，剩下的行照样入库，
     结果就是同一个组被拆成两半各自成型，比全都不导更难收拾。
     管理员显式确认"确实是两个不同的组"之后才放行——确认是一次请求一次的，不做默认。 */
  const ack = groupAck === true;
  const blocked = nearGroups.length > 0 && !ack;
  const block_reason = blocked
    ? `表内有 ${nearGroups.length} 处评审组名与已有组高度相似但不完全相同：`
      + nearGroups.map(x => `第 ${x.rows.join('、')} 行「${x.group_name}」≈ ${x.where}「${x.similar_to}」`).join('；')
      + '。为避免一个评审组被笔误拆成两个，本次整体拦下：请按上面的对照修正组名后重新校验；'
      + '确认这些确实是不同的组，可勾选「我确认这些是不同的评审组」再导入'
    : null;
  return { rows, header_map, warnings: [...new Set(warnings)], blocked, block_reason,
    needs_group_ack: nearGroups.length > 0, group_ack: ack, near_groups: nearGroups };
}

async function insertProjectGraph(t, batchId, row, params, opt = {}) {
  const id = newId();
  const ts = nowStr();
  const d = row.data;
  await t.run(
    `INSERT INTO project (id, batch_id, recommend_seq, title, category_code, members_text, first_member_name,
        recommend_unit, member_units, practice_years, is_reform_outcome, status, source, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, batchId, d.recommend_seq, d.title, d.category_code, d.members_text, d.first_member_name,
      d.recommend_unit, d.member_units, d.practice_years, d.is_reform_outcome, 'imported', 'import', ts, ts],
  );

  /* project_member 只留序号与姓名：工号、手机号一类的个人信息不再从汇总表带入，
     但这一张表必须继续写——回避校验要看"这位专家是不是该成果的完成人"。 */
  for (const m of row._members) {
    await t.run('INSERT INTO project_member (id, project_id, ordinal, name) VALUES (?,?,?,?)',
      [newId(), id, m.ordinal, m.name]);
  }

  for (const u of row._units) {
    await t.run('INSERT INTO project_unit (id, project_id, ordinal, name, contribution) VALUES (?,?,?,?,?)',
      [newId(), id, u.ordinal, u.name, u.contribution || '']);
  }

  // 推荐单位意见（project_note）不再入库：这一节在申报书 PDF 里读，系统存一份只会多一处要同步的空字段

  // 评审组：填了组名就按名归组（不存在则自动建组），分组与成果分类代码不再绑定；留空则保持未分组由管理员自由选择
  const gname = clean(d.group_name, 100);
  if (gname) {
    const gid = await resolveGroupId(t, batchId, gname, params, opt);
    /* 组内序号：追加到本组末尾；后续管理员可在「分组与评委」里改顺序 */
    const ordinal = await nextOrdinal(t, gid);
    await t.run('INSERT INTO project_group_link (id, project_id, group_id, ordinal, created_at, stage_id, scope_key) VALUES (?,?,?,?,?,NULL,?)', [newId(), id, gid, ordinal, ts, `${id}:legacy`]);
    await moveProject(t, { id, status: 'imported' }, 'grouped');
    row._group_name = gname;
    row._group_id = gid;          // 导入收尾要用它把本组成果数上限抬到实际数量（见 raiseGroupCaps）
  }
  return id;
}

/**
 * 导入落库后把「本次动过的评审组」的成果数上限抬到实际条数。
 *
 * 需求方 2026-10-20 定的口径：**汇总表导入自动建组/归组不受本组上限限制**，超过就按导入
 * 实际情况把上限改过来。理由：上限本来是给"人工往组里挑成果"设的护栏（分组与评委页的移动、
 * 建组·评委·派发的批量导入都按它拦下并要管理员表态），而汇总表是"表里写了几项就是几项"，
 * 按名建组时根本没有可问的人——硬卡住只会让一批本来完全合法的导入退化成几十条"需要修正"。
 *
 * 三条边界：**只抬不降**（降到实际数会把管理员设过的更宽口径改窄）、**不动下限**
 * （`min_projects` 是"这组至少评几项"的意图，导入无权替他决定）、**同一个事务里重算 COUNT(\*)**
 * （链接刚写完，读排在事务外就会拿到旧值——与幂等、取号那条通则同族）。
 * 上限是每组自己的字段（届次参数只是新建组时的默认值），所以这里改组、不改参数。
 *
 * 判据与 SQL 只在 `services/group-cap.mjs` 写了一份：页面手工归组超上限时走的是同一个函数
 * （只是多一道"表态"），两条路不会各算各的。本处保留同名导出，包导入等调用点不必改。
 */
export async function raiseGroupCaps(groupIds) {
  return raiseCapsShared(groupIds);
}

/** 按组名取组，取不到就在该届次下新建；组名前后空白差异视为同名 */
async function resolveGroupId(t, batchId, gname, params, opt = {}) {
  const key = groupKey(gname);
  const groups = await t.all('SELECT id, name FROM review_group WHERE batch_id = ?', [batchId]);
  const exist = groups.find(g => groupKey(g.name) === key);
  if (exist) return exist.id;
  /* 到这一步就是要新建组：名字与已有组"像但不是同一个"的一律拒绝，除非这次导入带了管理员的显式确认。
     预览已经拦过一道，这里是最后一道——绕过界面直调接口也不能把组拆成两半。 */
  if (opt.allowNear !== true) {
    const near = findNearGroup(gname, groups.map(g => g.name));
    if (near) {
      throw badRequest(`评审组名「${gname}」与本届次已有评审组「${near}」高度相似但不完全相同，系统不会自动新建这种组：`
        + `请改成与「${near}」逐字一致，或在导入预览里勾选「我确认这些是不同的评审组」后重新提交`);
    }
  }
  const id = newId();
  /* 新建组的两个默认值各有各的出处（需求方 2026-10-20 定）：
     上限取届次参数（随后由 raiseGroupCaps 按实际条数抬，届次参数只是初值）；
     下限不取届次参数，固定 1——届次下限表达的是"人工建组时希望这组至少评几项"，
     导入不能替管理员做这个决定，否则表里只写 1 项的组会被"低于下限"拦在派发门外。 */
  /* 表里建组与界面建组同一口径：默认继承届次当时的评审窗口 */
  const bw = await t.get('SELECT review_start, review_end FROM batch WHERE id = ?', [batchId]);
  /* 组顺序：导入建组追加到本届次组末（与界面建组同一取号处，写在同一事务里） */
  await t.run(`INSERT INTO review_group (id, batch_id, name, discipline, category_codes, min_projects, max_projects,
      min_experts, max_experts, review_start, review_end, status, ordinal, created_at, stage_id, scope_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)`,
    [id, batchId, gname, null, '[]', IMPORT_GROUP_MIN_PROJECTS, params?.group_max_projects ?? 999,
      1, 99, bw?.review_start || null, bw?.review_end || null, 'open', await nextGroupOrdinal(t, batchId), nowStr(), `${batchId}:legacy:${gname}`]);
  return id;
}

/**
 * 导入写库。dryRun=true 时只返回逐行结果与统计，绝不写库。
 * 项目图（project/member/unit）与材料逻辑记录、组链接在**同一个每行写事务**里完成；
 * 材料版本链本身由 material 服务独立管理（同一事务内的 ensureMaterial 只是取/建逻辑记录）。
 * 分成两段写曾出现过"项目落库、材料没落库"的半行，之后同名行永远被判重跳过。
 */
export async function importProjects(buffer, { batchId, actorId = null, dryRun = false, filename = null, groupAck = false } = {}) {
  if (!batchId) throw badRequest('缺少届次，无法导入成果汇总表');
  const parsed = await parseSummaryWorkbook(buffer, { batchId, groupAck });
  if (!parsed.rows.length) throw badRequest('未从表格中读到数据行，请检查表头是否与导入模板一致');
  /* 组名近似＝整份文件不执行（与「建组-评委-派发」导入同一口径：预览拦下就是零残数据）；
     带了管理员的显式确认（groupAck）才继续，确认之下近似名各自建组。 */
  if (!dryRun && parsed.blocked) {
    throw badRequest(parsed.block_reason || '导入未执行：评审组名存在需要修正的问题',
      { blocked: true, needs_group_ack: true, near_groups: parsed.near_groups });
  }

  let params = null;
  try { params = await getParams(batchId); } catch { params = null; }

  const outRows = [];
  let imported = 0, skipped = 0, failed = 0, pendingCount = 0;
  const touchedGroups = new Set();                 // 实际落库动过的组 id，收尾用来抬本组成果数上限
  /* 试运行给预告（不碰库），正式导入在写完后按实际条数真的改 */
  const groupCaps = dryRun ? await predictGroupCapsForRows(batchId, parsed.rows) : [];

  for (const row of parsed.rows) {
    /* 结果行要能独立成表：界面在"正式导入"之后展示的也是这张表，缺了 recommend_seq
       序号列就会整片空掉（试运行时有、导完就没有），管理员对不上到底是哪几行进去了。 */
    const base = { row_no: row.row_no, recommend_seq: row.data.recommend_seq, title: row.data.title, group_name: row.data.group_name || '', issues: row.issues, project_id: null };

    if (row.status !== 'ok') {
      if (row.status === 'invalid') { failed += 1; outRows.push({ ...base, status: 'invalid' }); continue; }
      skipped += 1;
      outRows.push({ ...base, status: 'skipped' });
      continue;
    }

    if (dryRun) {
      imported += 1;
      const pending = IMPORT_MATERIALS.map(m => ({ ...m }));
      pendingCount += pending.length;
      outRows.push({
        ...base, status: 'ok', project_id: null, material_plans: pending,
        member_count: row._counts.members, unit_count: row._counts.units,
      });
      continue;
    }

    let projectId = null;
    try {
      /* 项目图与材料条目同一事务：材料创建失败时项目/成员/单位/归组/新建组一起回滚，
         不会留下"有成果、没材料"的半成品被后续判重永久跳过。 */
      const materials = [];
      const result = await db.tx(async t => {
        /* 预览判重只用于减少无效写入，不能作为并发写的依据。
           每行在写事务内重查同序号候选，BEGIN IMMEDIATE 已把并发写入串行化。 */
        const candidates = row.data.recommend_seq == null
          ? await t.all('SELECT id, title FROM project WHERE batch_id = ? AND recommend_seq IS NULL', [batchId])
          : await t.all('SELECT id, title FROM project WHERE batch_id = ? AND recommend_seq = ?', [batchId, row.data.recommend_seq]);
        const wantedKey = titleKey(row.data.title);
        const duplicate = candidates.find(p => titleKey(p.title) === wantedKey);
        if (duplicate) return { duplicate: true, projectId: duplicate.id };
        const id = await insertProjectGraph(t, batchId, row, params, { allowNear: parsed.group_ack });
        for (const m of IMPORT_MATERIALS) {
          materials.push(await ensureMaterial({ projectId: id, batchId, kind: m.kind, name: m.name, sort: m.sort, dbo: t }));
        }
        return { duplicate: false, projectId: id };
      });
      projectId = result.projectId;
      if (result.duplicate) {
        skipped += 1;
        outRows.push({ ...base, project_id: null, status: 'skipped', issues: [...row.issues, {
          code: ISSUE_CODE.SAME_PROJECT, field: row.data.recommend_seq == null ? 'title' : 'recommend_seq',
          reason: `同一成果（推荐序号 ${row.data.recommend_seq ?? '空'}、名称「${row.data.title}」）在本届次已存在，按重复导入跳过`,
          value: row.data.recommend_seq ?? row.data.title,
        }] });
        continue;
      }
      if (row._group_id) touchedGroups.add(row._group_id);

      /* 需求 §3.4：成果信息汇总表不作为待评审材料，也从不登记成"申报书"版本——
         申报书正文与四章节一律只在 PDF 里看，系统不再结构化保存。 */
      const pending = [];
      for (const m of materials) {
        pending.push({ kind: m.kind, name: m.name, material_id: m.id, reason: '待上传文件以建立版本链' });
      }
      pendingCount += pending.length;
      imported += 1;
      outRows.push({ ...base, project_id: projectId, status: 'ok', pending_materials: pending });
    } catch (e) {
      /* 事务已整体回滚；不要再按 projectId 删一次——旧写法既清不掉子表，又可能误删已提交的项目。 */
      failed += 1;
      outRows.push({ ...base, project_id: null, status: 'invalid', issues: [...row.issues, { field: '_write', reason: `写入失败：${e.message}`, value: '' }] });
    }
  }

  const issueFields = {};
  for (const r of outRows) for (const it of r.issues) issueFields[it.field] = (issueFields[it.field] || 0) + 1;

  /* 导入动过的组：成果数超过本组上限就按实际条数把上限抬上去。
     两个字段各说一件事——`group_caps` 是试运行的预告（没写库），`groups_adjusted` 是正式导入后的实际调整。 */
  const groupsAdjusted = dryRun ? [] : await raiseGroupCaps(touchedGroups);

  return {
    imported, skipped, failed,
    rows: outRows,
    group_caps: dryRun ? groupCaps : [],
    groups_adjusted: groupsAdjusted,
    blocked: !!parsed.blocked,
    block_reason: parsed.block_reason || null,
    needs_group_ack: !!parsed.needs_group_ack,
    group_ack: !!parsed.group_ack,
    near_groups: parsed.near_groups,
    stats: {
      dry_run: !!dryRun,
      batch_id: batchId,
      total_rows: parsed.rows.length,
      matched_columns: Object.keys(parsed.header_map).length,
      issue_fields: issueFields,
      pending_materials: pendingCount,
      warnings: parsed.warnings,
      group_blocked: !!parsed.blocked,
      filename: filename || null,
    },
    header_map: parsed.header_map,
    warnings: parsed.warnings,
  };
}

/**
 * 预告：按"组里现有条数 + 这次要进的条数"算出哪些组的成果数上限会被抬、抬到几。
 * 组还不存在时，现状上限按届次参数 `group_max_projects` 报（那也是新建组的初值，默认 1/50 里的 50）。
 * 下限不在这份预告里：新建组的下限固定 1、不看届次参数（见 `resolveGroupId`），
 * 已有组的下限导入一律不动，所以这里没有"要改下限"可言。
 * 试运行、/import/preview 与正式导入共用这一句，界面上"将调到几"与库里"调到几"才是同一个数。
 * 与 `raiseGroupCaps` 分开写，是因为预告不许碰库，而落库后要读的是**写完之后**的真实条数。
 */
export async function predictGroupCapsForRows(batchId, rows) {
  const countByGroupName = new Map();
  for (const row of rows || []) {
    if (row.status === 'ok' && row.data?.group_name) {
      const k = clean(row.data.group_name, 100);
      countByGroupName.set(k, (countByGroupName.get(k) || 0) + 1);
    }
  }
  if (!countByGroupName.size) return [];
  let params = null;
  try { params = await getParams(batchId); } catch { params = null; }
  const groups = await db.all('SELECT id, name, max_projects FROM review_group WHERE batch_id = ?', [batchId]);
  const byKey = new Map(groups.map(g => [groupKey(g.name), g]));
  const out = [];
  for (const [gname, add] of countByGroupName) {
    const g = byKey.get(groupKey(gname));
    const mx = g ? Number(g.max_projects ?? 0) : Number(params?.group_max_projects ?? 0);
    const now = g ? Number((await db.get('SELECT COUNT(*) AS c FROM project_group_link WHERE group_id = ?', [g.id]))?.c || 0) : 0;
    const will = now + add;
    if (will > mx) out.push({ name: gname, exists: !!g, from: mx, to: will, projects: will });
  }
  return out;
}

/** insertProjectGraph / resolveGroupId 供「压缩包批量导入」复用同一套落库路径，既有导出签名不变 */
export { COL_BY_KEY, IMPORT_MATERIALS, norm as normHeader, insertProjectGraph, resolveGroupId };
