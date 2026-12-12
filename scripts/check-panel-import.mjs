/**
 * 「建组·评委·派发」批量导入验收（需求 v1.5 第 29 条）
 *
 * 测的还是同一件事：批量导入必须与"在页面上手工点一遍"完全同口径，且可重复执行不重复建任务。
 *
 * 本轮改造（任务 #149）修掉两个"看着绿其实没测到"的问题。
 *
 * ① 假绿。原来这份脚本在**真实届次**上提交导入，而导入按需求 §7 第 6 条会收回名单外专家的任务
 *    ——那是真实删除。它自己的计数（老写法 `COUNT_PANEL_TASKS`）却刻意只数"名单内任务"，
 *    于是被收回的那几条从不出现在任何断言里：删除看不见，永远绿。
 *    现在一律「名单内 + 名单外都数」，并把收回条数与任务总行数一起如实报出来。
 *
 * ② 口径绑错了地方。原来"不改镜像现状"这条把断言绑在**全库计数**上，
 *    它既误伤合法收回（谁在界面上手工补派一次，全局计数就变了，看起来像缺陷——本轮真实踩过 26→25），
 *    又因为 ① 而看不见真实删除。
 *    现在脚本自己新建一个夹具届次 `PANELFIX-<随机>`，把真实届次的「组 / 组内成果 / 组评委」
 *    **整套镜像**进去（连每项成果的完成人名单与推荐单位一起镜像——材料挂接按「推荐单位-第一完成人」，
 *    回避判定读的是 `project_member` 与 `recommend_unit`/`member_units`，不镜像这两样就等于换个题目测），
 *    导入 / 派发 / 收回全部发生在夹具届次内；"不改动现状"这条也限定在它真正重放的那个集合（夹具届次）内。
 *    另外把真实届次单独当对照物钉住：本次运行前后它的每一张表行数必须一模一样——
 *    这才是演示数据该有的保护，而不是"全库计数恰好没变"这种运气。
 *
 * 夹具为什么沿用真实专家账号、不另建号：批量导入按**登录账号**认人（「组评委」表那一列），
 * 而账号是全局资产、不随届次隔离；另建一套账号会顺带引入"新账号没有回避档案、姓名与单位都是编的"
 * 这层与主题无关的噪声。收尾因此只删夹具届次及其派生行（见 `dropFixture`），
 * `account` / `expert_profile` 一行都不动——删它们等于删演示库的专家。
 *
 * 库路径、端口、材料目录、备份目录都能用环境变量覆盖（默认值就是原来的本机演示库 + 8788）：
 *   node scripts/check-panel-import.mjs
 *   PORT=8790 node scripts/check-panel-import.mjs
 *   FIXTURE_DB=.fixture/review.db PORT=8791 STORAGE_DIR=.fixture/storage BACKUP_DIR=.fixture/backups \
 *     ADMIN_PW=<副本实例口令> node scripts/check-panel-import.mjs        （影子副本，不动演示数据）
 */
import * as XLSX from 'xlsx';
import { ADMIN_PW } from './acceptance-cred.mjs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { zip } from '../server/lib/zip.mjs';

/* 夹具库：默认是开发实例那份；想完全不动演示数据，就设 FIXTURE_DB=<VACUUM INTO 出的副本> 并配同名实例的 PORT。
   为什么必须支持副本：本脚本会**写库**——建夹具届次、导汇总表、导材料、启用评分模板、两次提交导入、
   手工补派与收回任务，最后直接开库连接级联删除夹具。默认那份就是本机演示库，
   不设 FIXTURE_DB 时它写的就是演示库（下面那行警告就是为此而打）；而"派发与收回"改的是真任务的
   `active_key`，一次跑动就可能把演示库里已交分的任务状态搅乱，演示现场的数据因此不再可信。
   副本 = `VACUUM INTO` 一份库 + 拷一份 storage/，实例进程导 DB_FILE、脚本进程导 FIXTURE_DB，两边同一个 PORT。 */
const DB_FILE = process.env.FIXTURE_DB || fileURLToPath(new URL('../data/review.db', import.meta.url));
/* 本脚本自己开库连接（读现状 / 数断言 / 收尾级联删夹具）走的就是上面这一份；
   材料落哪、备份落哪由**实例进程**的 STORAGE_DIR / BACKUP_DIR 决定，副本实例要一起指到副本目录，
   否则"库在副本、材料写进真 storage"会留下一堆没人引用的文件。 */
if (!process.env.FIXTURE_DB) {
  console.warn('⚠ 未设 FIXTURE_DB，本脚本正在写真实演示库 data/review.db（影子副本跑法见 docs/05-开发与质量.md）');
  console.warn('  建议先 `node scripts/preflight.mjs --provision` 建副本并起独立端口实例，再按它给的 FIXTURE_DB / PORT / ADMIN_PW 跑本脚本。');
}

const BASE = `http://127.0.0.1:${process.env.PORT || 8788}`;
const TAG = String(Date.now()).slice(-6);
/* 夹具届次编号：带随机尾，而 `batch.code` 是全库 UNIQUE——撞上任一届次就当场失败，
   而不是悄悄把别人的届次当夹具（那才是真正灾难性的写法）。 */
const FIXTURE_CODE = `PANELFIX-${TAG}`;
const GROUP_PREFIX = '镜像组';
/* 夹具成果序号一律抬到 91 万段。推荐序号允许重复（单位内部相对排序），
   抬到高位只是为了让导出件与截图里"序号 1~9 的夹具"一眼看出是夹具，不是为了避免撞约束。 */
const SEQ_BASE = 910001;

let pass = 0, fail = 0;
const ok = (name, cond, info = '') => {
  if (cond) { pass++; console.log(`  ✔ ${name}${info ? ' — ' + info : ''}`); }
  else { fail++; console.log(`  ✘ ${name}${info ? ' — ' + info : ''}`); }
};
const head = t => console.log(`\n${t}`);

function client() {
  const jar = new Map();
  const send = async (p, opt = {}) => {
    const headers = { ...(opt.headers || {}) };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + p, { ...opt, headers });
    for (const s of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = s.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  return {
    json: async (p, opt = {}) => {
      const r = await send(p, { ...opt, headers: { ...(opt.body ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) },
        body: opt.body ? JSON.stringify(opt.body) : undefined });
      return { status: r.status, data: await r.json().catch(() => null) };
    },
    form: async (p, fd) => { const r = await send(p, { method: 'POST', body: fd }); return { status: r.status, data: await r.json().catch(() => null) }; },
    bytes: async p => { const r = await send(p); return r.ok ? Buffer.from(await r.arrayBuffer()) : null; },
  };
}

const wbOf = sheets => {
  const wb = XLSX.utils.book_new();
  for (const [name, aoa] of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
};
const asForm = (buf, batchId, name = 'panel.xlsx') => {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
  fd.append('batch_id', batchId);
  return fd;
};
const openDb = readOnly => {
  const raw = new DatabaseSync(DB_FILE, readOnly ? { readOnly: true } : {});
  raw.exec('PRAGMA foreign_keys = ON');   // 级联删除依赖这一句：不开就是留一地孤儿行
  return raw;
};
const withDb = (readOnly, fn) => { const raw = openDb(readOnly); try { return fn(raw); } finally { raw.close(); } };

/* ---------------------------------------------------------------------
 * 按届次数一遍现状。口径一律**全口径**（生效 / 名单内 / 名单外 / 总行分别数），
 * 不再沿用老写法那个"只数名单内"的计数——那个计数正是假绿的来源。
 * ------------------------------------------------------------------- */
const Q = {
  projects: 'SELECT COUNT(*) c FROM project WHERE batch_id = ?',
  groups: 'SELECT COUNT(*) c FROM review_group WHERE batch_id = ?',
  links: 'SELECT COUNT(*) c FROM project_group_link l JOIN project p ON p.id = l.project_id WHERE p.batch_id = ?',
  panel: 'SELECT COUNT(*) c FROM group_expert ge JOIN review_group g ON g.id = ge.group_id WHERE g.batch_id = ?',
  /* 任务总行数含已转历史的行：收回只是 `active_key = NULL` + `status = replaced`，不删行。
     把它与生效数一起盯着，才能区分"合法收回"与"行被人删了"。 */
  taskRows: 'SELECT COUNT(*) c FROM assign_task WHERE batch_id = ?',
  taskActive: 'SELECT COUNT(*) c FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL',
  taskIn: `SELECT COUNT(*) c FROM assign_task t WHERE t.batch_id = ? AND t.active_key IS NOT NULL
     AND EXISTS (SELECT 1 FROM group_expert ge JOIN project_group_link l ON l.group_id = ge.group_id AND ge.expert_id = t.expert_id
                 WHERE l.project_id = t.project_id)`,
  sheets: 'SELECT COUNT(*) c FROM review_sheet WHERE batch_id = ?',
  submissions: 'SELECT COUNT(*) c FROM review_submission WHERE batch_id = ?',
  materials: 'SELECT COUNT(*) c FROM material m JOIN project p ON p.id = m.project_id WHERE p.batch_id = ?',
  audit: 'SELECT COUNT(*) c FROM audit_log WHERE batch_id = ?',
};
const counts = (raw, batchId) => Object.fromEntries(Object.entries(Q).map(([k, sql]) => [k, raw.prepare(sql).get(batchId).c]));
/** 名单外生效任务 = 生效总数 − 名单内数：这一类正是老口径完全看不见、却真实发生的删除 */
const offActive = c => c.taskActive - c.taskIn;
/* 比对真实届次时把 audit 单独拿出来：留痕"只增不减"，同一台机器上另有合法来源会让它长行
   （定时备份、别人正在界面上操作、另一个脚本），把它算进"必须逐表相等"会假红。
   真实届次的**业务数据**必须逐表相等，留痕只要求不减。 */
const BIZ_KEYS = Object.keys(Q).filter(k => k !== 'audit');
const sameBiz = (a, b) => BIZ_KEYS.every(k => a[k] === b[k]);
const diffBiz = (a, b) => BIZ_KEYS.filter(k => a[k] !== b[k]).map(k => `${k} ${a[k]}→${b[k]}`).join('，') || '无';

/* 夹具级联删除的落点表：删完必须逐张数为 0，防"夹具留在库里"。
   其中 avoid_check_log / import_job / upload_session 三张的 batch_id **没有声明外键**，级联带不走，必须手删。 */
const RESIDUE = {
  project: 'SELECT COUNT(*) c FROM project WHERE batch_id = ?',
  project_member: 'SELECT COUNT(*) c FROM project_member WHERE project_id IN (SELECT id FROM project WHERE batch_id = ?)',
  project_unit: 'SELECT COUNT(*) c FROM project_unit WHERE project_id IN (SELECT id FROM project WHERE batch_id = ?)',
  material: 'SELECT COUNT(*) c FROM material WHERE project_id IN (SELECT id FROM project WHERE batch_id = ?)',
  material_version: 'SELECT COUNT(*) c FROM material_version WHERE project_id IN (SELECT id FROM project WHERE batch_id = ?)',
  review_group: 'SELECT COUNT(*) c FROM review_group WHERE batch_id = ?',
  project_group_link: 'SELECT COUNT(*) c FROM project_group_link WHERE group_id IN (SELECT id FROM review_group WHERE batch_id = ?)',
  group_expert: 'SELECT COUNT(*) c FROM group_expert WHERE group_id IN (SELECT id FROM review_group WHERE batch_id = ?)',
  assign_task: 'SELECT COUNT(*) c FROM assign_task WHERE batch_id = ?',
  review_sheet: 'SELECT COUNT(*) c FROM review_sheet WHERE batch_id = ?',
  review_submission: 'SELECT COUNT(*) c FROM review_submission WHERE batch_id = ?',
  assign_gap: 'SELECT COUNT(*) c FROM assign_gap WHERE batch_id = ?',
  avoid_check_log: 'SELECT COUNT(*) c FROM avoid_check_log WHERE batch_id = ?',
  summary_snapshot: 'SELECT COUNT(*) c FROM summary_snapshot WHERE batch_id = ?',
  summary_row: 'SELECT COUNT(*) c FROM summary_row WHERE snapshot_id IN (SELECT id FROM summary_snapshot WHERE batch_id = ?)',
  import_job: 'SELECT COUNT(*) c FROM import_job WHERE batch_id = ?',
  upload_session: 'SELECT COUNT(*) c FROM upload_session WHERE batch_id = ?',
  score_template: 'SELECT COUNT(*) c FROM score_template WHERE batch_id = ?',
};
/**
 * 按现有级联口径删掉夹具届次（与 check-package-import / check-readiness / check-cross-review 同一条路）：
 * `DELETE FROM batch` 触发建表脚本声明的 ON DELETE CASCADE，覆盖
 * batch_param / score_template(+指标·分档·规则) / project(→project_member·project_unit·
 * material→material_version·project_group_link) / review_group(→group_expert) /
 * assign_task(→review_sheet→review_submission→review_item·review_revision) / assign_gap /
 * summary_snapshot(→summary_row)；三张没声明外键的（avoid_check_log / import_job(+import_job_item) /
 * upload_session）手删，reminder 也一并（它只随 expert_id 级联，不随届次）。
 * **审计 audit_log 一行都不许动**：留痕只增不减是硬口径，夹具留下的那几条正是
 * "什么时候派了什么、收回了什么"的唯一凭证，删了就没法回答"这行数据谁写的"。
 * 夹具沿用真实专家账号，所以 account / expert_profile 不在删除清单里。
 */
const dropFixture = batchId => withDb(false, raw => {
  for (const j of raw.prepare('SELECT id FROM import_job WHERE batch_id = ?').all(batchId)) {
    raw.prepare('DELETE FROM import_job_item WHERE job_id = ?').run(j.id);
  }
  raw.prepare('DELETE FROM import_job WHERE batch_id = ?').run(batchId);
  raw.prepare('DELETE FROM upload_session WHERE batch_id = ?').run(batchId);
  raw.prepare('DELETE FROM avoid_check_log WHERE batch_id = ?').run(batchId);
  raw.prepare('DELETE FROM reminder WHERE batch_id = ?').run(batchId);
  return raw.prepare('DELETE FROM batch WHERE id = ?').run(batchId).changes;
});
const residueOf = batchId => withDb(true, raw =>
  Object.fromEntries(Object.entries(RESIDUE).map(([t, sql]) => [t, raw.prepare(sql).get(batchId).c])));
const pdf = label => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R%% ${label}>>\n%%EOF\n`, 'utf8');

/* =====================================================================
 * ① 只读一遍真实届次的现状，反向生成两份夹具工作簿：
 *    「成果信息汇总表」（夹具的成果与完成人）+「建组·评委·派发表」（组、归组、名单）
 * ===================================================================== */
head('① 读真实届次现状，反向生成夹具工作簿');
const src = withDb(true, raw => {
  const batch = raw.prepare('SELECT id, name FROM batch ORDER BY created_at LIMIT 1').get();
  const groups = raw.prepare('SELECT * FROM review_group WHERE batch_id = ? ORDER BY created_at').all(batch.id);
  const projects = raw.prepare(
    `SELECT p.id, p.recommend_seq, p.title, p.category_code, p.members_text, p.first_member_name,
            p.recommend_unit, p.member_units, p.practice_years, p.is_reform_outcome
     FROM project p WHERE p.batch_id = ? ORDER BY p.recommend_seq`).all(batch.id);
  const membersOf = raw.prepare('SELECT ordinal, name FROM project_member WHERE project_id = ? ORDER BY ordinal');
  const seqOf = raw.prepare('SELECT p.id, p.recommend_seq FROM project p JOIN project_group_link l ON l.project_id = p.id WHERE l.group_id = ? ORDER BY p.recommend_seq');
  const panelOf = raw.prepare(
    `SELECT a.id AS expert_id, a.login_name, a.name, a.status FROM group_expert ge
     JOIN account a ON a.id = ge.expert_id WHERE ge.group_id = ? ORDER BY ge.ordinal`);
  const active = raw.prepare('SELECT project_id, expert_id, assign_method FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL').all(batch.id);
  const experts = new Map(raw.prepare(`SELECT id, login_name, name, status FROM account WHERE role = 'expert'`).all()
    .map(a => [a.id, a]));
  const c = counts(raw, batch.id);
  return {
    batch,
    groups,
    /* 完成人明细与 members_text 都带上：导入时按明细行落 project_member，回避判定读的就是它 */
    projects: projects.map(p => ({ ...p, member_names: membersOf.all(p.id).map(m => m.name).filter(Boolean) })),
    groupProjects: new Map(groups.map(g => [g.id, seqOf.all(g.id).map(r => r.id)])),
    groupPanel: new Map(groups.map(g => [g.id, panelOf.all(g.id)])),
    active, experts, counts: c,
  };
});
/* 只镜像「既有成果又有评委」的组：空组本来就不可派发，不应混进镜像用例 */
const mirrorGroups = src.groups.filter(g => (src.groupProjects.get(g.id) || []).length && (src.groupPanel.get(g.id) || []).length);
/* 源成果 id → 夹具序号与镜像字段（全部成果都进夹具，镜像组只引用其中一部分） */
const bySrcId = new Map();
src.projects.forEach((p, i) => bySrcId.set(p.id, {
  seq: SEQ_BASE + i,
  title: p.title,
  unit: p.recommend_unit || '夹具单位',
  first: p.first_member_name || '夹具姓名',
  names: (p.member_names.length ? p.member_names : String(p.members_text || '').split('、').map(s => s.trim()).filter(Boolean)).slice(0, 10),
  code: p.category_code || '05',
}));

const CN = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
const HDR_SUMMARY = ['单位推荐序号', '推荐成果名称', '成果完成人总人数', '第一完成人姓名', '第一完成人工号', '第一完成人手机号',
  '推荐单位', '类别代码', ...CN.slice(1).map(n => `第${n}完成人姓名`)];
const summaryRows = src.projects.map(p => {
  const m = bySrcId.get(p.id);
  /* 第 1 位完成人就是「第一完成人姓名」那一列，第 2 位起才进「第N完成人姓名」；
     不铺满 9 位就用稀疏数组——`aoa_to_sheet` 会把空洞写成 undefined，这里一律补空串，
     让夹具工作簿的形状与官方模板一致（列数固定，只是没填）。 */
  const rest = m.names.slice(1, 10);
  const row = [m.seq, m.title, m.names.length || 1, m.first, '', '', m.unit, m.code];
  for (let i = 0; i < 9; i++) row.push(rest[i] || '');
  return row;
});
const fixtureName = new Map(mirrorGroups.map((g, i) => [g.id, `${GROUP_PREFIX}${i + 1}`]));
const mirrorSheets = [
  ['评审组', [['评审组名称', '学科方向', '成果数下限', '成果数上限', '固定评委数下限', '固定评委数上限'],
    ...mirrorGroups.map(g => [fixtureName.get(g.id), g.discipline || '', g.min_projects, g.max_projects, g.min_experts, g.max_experts])]],
  ['组内成果', [['评审组名称', '单位推荐序号', '成果名称'],
    ...mirrorGroups.flatMap(g => (src.groupProjects.get(g.id) || []).map(pid => [fixtureName.get(g.id), bySrcId.get(pid).seq, '']))]],
  ['组评委', [['评审组名称', '登录账号', '专家姓名'],
    ...mirrorGroups.flatMap(g => (src.groupPanel.get(g.id) || []).map(e => [fixtureName.get(g.id), e.login_name, e.name]))]],
];
const mirrorBuf = wbOf(mirrorSheets);
/* 期望值：夹具里镜像出来该有的组 / 归组 / 名单数量（不是"抄一遍接口输出当基线"，是独立算出来的） */
const expGroups = mirrorGroups.length;
const expLinks = new Set(mirrorGroups.flatMap(g => src.groupProjects.get(g.id) || [])).size;
const expPanel = mirrorGroups.reduce((n, g) => n + new Set((src.groupPanel.get(g.id) || []).map(e => e.expert_id)).size, 0);
/* 名单内应派配对数 = Σ_组(组内成果数 × 本组名单去重人数)。独立算出来的期望值，
   用来核对"实派 + 回避跳过 = 应派"——派发静默少派一条时这条必须红，而不是只看接口自己报的数。 */
const expPairs = mirrorGroups.reduce((s, g) => s
  + new Set(src.groupProjects.get(g.id) || []).size
  * new Set((src.groupPanel.get(g.id) || []).map(e => e.expert_id)).size, 0);
/* 名单外任务清单：源届次里"生效、但这位专家不在该成果所在组名单内"的那几条 → 夹具里用手工补派照铺一遍。
   夹具只覆盖被镜像的组，所以不在镜像组里的成果不参与。 */
const offPlan = [];
for (const t of src.active) {
  const owner = mirrorGroups.find(g => (src.groupProjects.get(g.id) || []).includes(t.project_id));
  if (!owner) continue;
  if ((src.groupPanel.get(owner.id) || []).some(e => e.expert_id === t.expert_id)) continue;   // 名单内，归派发管
  const acct = src.experts.get(t.expert_id);
  if (!acct || acct.status !== 'active') continue;   // 停用账号手工补派会被拒（`assignOne` 的硬闸），铺不出来不算镜像
  offPlan.push({ group: fixtureName.get(owner.id), seq: bySrcId.get(t.project_id).seq, expert_id: t.expert_id, login: acct.login_name });
}
console.log(`  源届次「${src.batch.name}」：成果 ${src.projects.length} 项 · 镜像组 ${expGroups}/${src.groups.length} 个 · 名单 ${expPanel} 条 · 生效任务 ${src.counts.taskActive}`);
console.log(`  其中名单外生效任务 ${offActive(src.counts)} 条（老口径数不到的一类），夹具将同样铺出 ${offPlan.length} 条`);
ok('真实届次里有可镜像的组与评委（夹具的前置条件）', expGroups > 0 && expPanel > 0,
  `组 ${expGroups} 个 · 名单 ${expPanel} 条 · 成果 ${expLinks} 项`);

/* =====================================================================
 * ② 模板下载（与镜像无关的两条原断言，原样保留）
 * ===================================================================== */
const admin = client();
const lg = await admin.json('/api/auth/login', { method: 'POST', body: { login_name: 'admin', password: ADMIN_PW } });
ok('管理员登录', lg.status === 200, String(lg.status));

const tpl = await admin.bytes('/api/groups/panel-template');
ok('下载批量导入模板', !!tpl && tpl.length > 3000, tpl ? `${tpl.length} 字节` : '未取到文件');
if (tpl) {
  const t = XLSX.read(tpl, { type: 'buffer' });
  /* 模板 sheet 名已统一成通用称谓（组内成果 → 组内评审对象）；导入侧别名同时接受新旧两种叫法，
     历史下载过的模板照常读得进来。 */
  ok('模板含三个数据 sheet + 说明', ['评审组', '组内评审对象', '组评委', '填写说明'].every(n => t.SheetNames.includes(n)), t.SheetNames.join('+'));
}

/* =====================================================================
 * ③ 建夹具届次，并把镜像所需的成果 / 材料 / 评分模板一次配齐
 *    （派发闸是"派发前完整性校验"，缺材料或模板没启用都进不去——夹具必须自己过闸）
 * ===================================================================== */
head('③ 建夹具届次并配齐派发前置条件');
let fixtureId = '';
let cleaned = false;
process.on('exit', () => { if (fixtureId && !cleaned) { try { dropFixture(fixtureId); } catch { /* 收台失败由下面的残留断言兜住 */ } } });

const created = await admin.json('/api/batches', { method: 'POST', body: {
  year: 2099, code: FIXTURE_CODE, name: `建组评委派发镜像夹具 ${TAG}`, level: '校级',
  review_start: '2099-01-05T09:00', review_end: '2099-02-05T18:00' } });
fixtureId = created.data?.id || '';
ok(`新建夹具届次 ${FIXTURE_CODE}（导入 / 派发 / 收回全部只发生在它上面）`, created.status === 200 && !!fixtureId, String(created.status));
if (!fixtureId) { console.log('无法继续：夹具届次创建失败（不往后打真实届次）'); process.exit(1); }

const impSum = await admin.form('/api/projects/import', (() => {
  const fd = new FormData();
  fd.append('file', new Blob([wbOf([['成果信息汇总表', [HDR_SUMMARY, ...summaryRows]]])],
    { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'fixture-summary.xlsx');
  fd.append('batch_id', fixtureId); fd.append('dry_run', '0');
  return fd;
})());
ok('夹具导入与真实届次同样数量的成果', impSum.status === 200 && impSum.data?.imported === src.projects.length,
  `${impSum.status} imported=${impSum.data?.imported}/${src.projects.length} ${String(impSum.data?.message || '').slice(0, 40)}`);

const zipEntries = src.projects.flatMap(p => {
  const m = bySrcId.get(p.id);
  const folder = `${m.unit}-${m.first}`;
  return [
    { name: `${folder}/${folder}-申报书.pdf`, data: pdf(`fixture-app-${m.seq}`) },
    { name: `${folder}/${folder}-附件.pdf`, data: pdf(`fixture-annex-${m.seq}`) },
  ];
});
const cmMat = await admin.form('/api/projects/import-materials/commit', (() => {
  const fd = new FormData();
  fd.append('file', new Blob([zip(zipEntries)], { type: 'application/zip' }), 'fixture-materials.zip');
  fd.append('batch_id', fixtureId);
  return fd;
})());
ok('夹具材料齐（派发闸的必需项：每项成果申报书与附件各一份）',
  cmMat.status === 200 && cmMat.data?.attached === src.projects.length && cmMat.data?.versions === src.projects.length * 2,
  `${cmMat.status} attached=${cmMat.data?.attached}/${src.projects.length} versions=${cmMat.data?.versions}/${src.projects.length * 2}`);

const tplList = await admin.json(`/api/batches/${fixtureId}/templates`);
const tid = (tplList.data?.templates || [])[0]?.id || '';
const indicators = (tplList.data?.templates?.[0]?.indicators || []).map((x, i, arr) => ({
  ...x, max_score: 100, weight: i === arr.length - 1 ? +(1 - 0.25 * (arr.length - 1)).toFixed(4) : 0.25,
}));
const conf = await admin.json(`/api/batches/${fixtureId}/templates/${tid}`, { method: 'PUT', body: {
  total_score: 100, indicators,
  bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 80, max: 89.99 }, { name: '一般', min: 70, max: 79.99 }, { name: '较差', min: 0, max: 69.99 }],
  rules: [{ key: 'min_spread', threshold: 6, action: 'warn', message: '极差不足' }],
} });
ok('夹具评分模板配好分档与权重', conf.status === 200, `${conf.status} ${JSON.stringify(conf.data?.message || '').slice(0, 40)}`);
const act = await admin.json(`/api/batches/${fixtureId}/templates/${tid}/activate`, { method: 'POST', body: {} });
ok('夹具评分模板已启用', act.status === 200, `${act.status} ${JSON.stringify(act.data?.problems || act.data?.active || '').slice(0, 60)}`);

/* =====================================================================
 * ④ 首次导入：夹具里按镜像建组、归组、配名单并自动派发
 * ===================================================================== */
head('④ 夹具首次导入（建组·归组·名单·派发）');
const c1 = await admin.form('/api/groups/import-panel/commit', asForm(mirrorBuf, fixtureId));
const s1 = c1.data?.stats || {};
ok('首次导入执行成功', c1.status === 200 && s1.groups_failed === 0,
  `${c1.status} ${JSON.stringify((c1.data?.results || []).map(x => x.errors)).slice(0, 90)}`);
const f1 = withDb(true, raw => counts(raw, fixtureId));
ok('夹具按镜像建出全部评审组', s1.groups_created === expGroups && f1.groups === expGroups,
  `groups_created=${s1.groups_created} 库中=${f1.groups} / 期望 ${expGroups}`);
ok('夹具归组关系与镜像一致', f1.links === expLinks, `links=${f1.links} / 期望 ${expLinks}`);
ok('夹具评委名单与镜像一致', f1.panel === expPanel, `panel=${f1.panel} / 期望 ${expPanel}`);
ok('首次导入即按名单自动派发（名单内任务铺出来）', f1.taskIn > 0,
  `名单内 ${f1.taskIn} 条 · 生效合计 ${f1.taskActive} · 首次派发 assigned=${s1.tasks_assigned} skipped=${s1.tasks_skipped}`);
ok('名单内应派配对数 = 实派 + 回避跳过（不静默少派一条）',
  expPairs === f1.taskIn + Number(s1.tasks_skipped || 0),
  `应派 ${expPairs} = 名单内实派 ${f1.taskIn} + 跳过 ${s1.tasks_skipped || 0}`
  + (s1.tasks_skipped ? '（回避缺口进 assign_gap，看板要数得到）' : ''));

/* 夹具自身的完整性校验必须**在首次导入之后**问：派发闸要求的"每项成果都已归组、每组都有名单"
   正是这次导入才成立的事实——导入前问它必然红在「每项成果都已归组」，那条红与产品无关。
   放在这里的意思是：**接下来的镜像重放与收回都发生在"闸门本来是过的"这个前提下**，
   收回的断言才不是被闸门挡出来的假绿。 */
const ready = await admin.json(`/api/projects/readiness?batch_id=${fixtureId}`);
ok('夹具首次导入后自身通过派发前完整性校验（后面的收回断言不是被闸门挡出来的假绿）',
  ready.status === 200 && ready.data?.ok === true,
  `阻断项：${String((ready.data?.blocking || []).join('、') || '无')}`);

/* 把真实届次里那几条"名单外生效任务"在夹具里同样铺出来（手工补派是现实里最常见的一种脏数据来源） */
const offRes = [];
for (const plan of offPlan) {
  const pid = withDb(true, raw => raw.prepare('SELECT id FROM project WHERE batch_id = ? AND recommend_seq = ?').get(fixtureId, plan.seq)?.id || '');
  const r = await admin.json('/api/assign/one', { method: 'POST', body: { batch_id: fixtureId, project_id: pid, expert_id: plan.expert_id } });
  offRes.push({ ...plan, status: r.status, message: r.data?.message || '' });
}
const f2 = withDb(true, raw => counts(raw, fixtureId));
ok(`夹具里按真实届次的同一口径铺出名单外任务（${offPlan.length} 条）`,
  offActive(f2) === offPlan.length && offRes.every(x => x.status === 200),
  `名单内 ${f2.taskIn} + 名单外 ${offActive(f2)} = 生效 ${f2.taskActive}`
  + (offRes.length ? `；补派结果 ${offRes.map(x => `${x.group}×${x.login}:${x.status}`).join(' ')}` : '；真实届次没有名单外任务，本轮收回基线为 0 条'));
const baseline = f2;

/* =====================================================================
 * ⑤ 镜像预览：同一份表对着夹具再导一次，应零问题
 * ===================================================================== */
head('⑤ 镜像工作簿预览（应零问题）');
const pv = await admin.form('/api/groups/import-panel/preview', asForm(mirrorBuf, fixtureId));
const p = pv.data || {};
ok('镜像工作簿预览成功', pv.status === 200 && !!p.summary, `${pv.status}`);
ok('识别全部组与成员', p.summary?.groups_total === expGroups && p.summary?.panel_members > 0,
  `组 ${p.summary?.groups_total}/${expGroups} · 评委 ${p.summary?.panel_members} · 成果 ${p.summary?.projects_to_group}`);
ok('预览判定为可执行', p.summary?.blocked === false, `issues=${p.summary?.issues} ${JSON.stringify((p.issues || []).slice(0, 2))}`);
ok('应派任务数与手工口径一致', Number(p.summary?.tasks_expected) > 0, `tasks_expected=${p.summary?.tasks_expected}`);

/* =====================================================================
 * ⑥ 镜像重放：名单内一条不多、一条不少；名单外那几条**如实被收回**
 * ===================================================================== */
head('⑥ 镜像重放（不新建、不重复派，名单外如实收回）');
const cm = await admin.form('/api/groups/import-panel/commit', asForm(mirrorBuf, fixtureId));
const c = cm.data || {};
ok('镜像导入执行成功', cm.status === 200 && c.stats?.groups_failed === 0,
  `${cm.status} ${JSON.stringify((c.results || []).map(x => x.errors)).slice(0, 90)}`);
ok('不新建组', (c.stats?.groups_created || 0) === 0, `groups_created=${c.stats?.groups_created}`);
ok('不重复建任务', (c.stats?.tasks_assigned || 0) === 0, `tasks_assigned=${c.stats?.tasks_assigned}`);
ok('不新增也不改动归组关系', (c.stats?.projects_added || 0) === 0 && (c.stats?.projects_moved || 0) === 0 && (c.stats?.projects_kept || 0) > 0,
  `added=${c.stats?.projects_added} moved=${c.stats?.projects_moved} kept=${c.stats?.projects_kept}`);
const after = withDb(true, raw => counts(raw, fixtureId));
/* 断言口径：名单内 + 名单外 + 总行数一起数。
   老写法只数名单内，于是"名单外被收回"这件事根本不进断言——假绿。
   现在把收回条数摆到台面上：接口报的 tasks_recalled 必须等于收回前的名单外条数，
   收回后名单外生效数必须为 0，而任务总行数一条不少（收回只转历史，不删行）。 */
ok('名单内任务一条不少（重放既不多派也不少派）', after.taskIn === baseline.taskIn,
  `名单内 ${baseline.taskIn}→${after.taskIn}`);
ok('名单外任务如实收回（老口径看不见的真实删除）',
  Number(c.stats?.tasks_recalled || 0) === offActive(baseline) && offActive(after) === 0,
  `收回前 ${offActive(baseline)} 条 → 收回后 ${offActive(after)} 条，接口报 tasks_recalled=${c.stats?.tasks_recalled}`);
ok('收回只转历史、不删任务行', after.taskRows === baseline.taskRows,
  `任务总行数 ${baseline.taskRows}→${after.taskRows}（生效 ${baseline.taskActive}→${after.taskActive}）`);
ok('名单与归组关系不变', after.panel === baseline.panel && after.links === baseline.links,
  `名单 ${baseline.panel}→${after.panel}，归组 ${baseline.links}→${after.links}`);
ok('夹具内已交分的任务未被收回（本夹具没有提交分，应为 0）',
  Number(c.stats?.tasks_recalled_scored || 0) === 0 && after.submissions === baseline.submissions,
  `tasks_recalled_scored=${c.stats?.tasks_recalled_scored} 提交 ${baseline.submissions}→${after.submissions}`);

/* =====================================================================
 * ⑦ 故意写错：应整体阻塞并给中文原因；拒绝执行时不留组
 * ===================================================================== */
head('⑦ 故意写错的工作簿（应整体阻塞并给中文原因）');
const badBuf = wbOf([
  ['评审组', [['评审组名称', '学科方向', '成果数下限', '成果数上限', '固定评委数下限', '固定评委数上限'],
    ['错误试验组', '测试', 2, 8, 3, 7]]],
  ['组内成果', [['评审组名称', '单位推荐序号', '成果名称'],
    ['错误试验组', 999999, '不存在的成果']]],
  ['组评委', [['评审组名称', '登录账号', '专家姓名'],
    ['错误试验组', 'nobody_0000', '查无此人']]],
]);
const pvBad = await admin.form('/api/groups/import-panel/preview', asForm(badBuf, fixtureId));
const b = pvBad.data || {};
ok('错误工作簿被判定为不可执行', b.summary?.blocked === true, `issues=${b.summary?.issues}`);
const reasons = (b.issues || []).map(x => x.reason).join('；');
ok('序号不存在有中文提示', /不存在/.test(reasons), reasons.slice(0, 70));
ok('账号不存在有中文提示', /nobody_0000|建号/.test(reasons), reasons.slice(0, 70));
const cmBad = await admin.form('/api/groups/import-panel/commit', asForm(badBuf, fixtureId));
ok('阻塞状态下拒绝写入', cmBad.status >= 400 && /未执行/.test(String(cmBad.data?.message || '')), `${cmBad.status} ${cmBad.data?.message}`);
const ghost = withDb(true, raw => raw.prepare("SELECT COUNT(*) c FROM review_group WHERE batch_id = ? AND name = '错误试验组'").get(fixtureId).c);
ok('拒绝执行时确实没建组', ghost === 0, `夹具内残留 ${ghost} 组`);

/* =====================================================================
 * ⑧ 非 xlsx 文件
 * ===================================================================== */
const junk = new FormData();
junk.append('file', new Blob([Buffer.from('not a workbook')], { type: 'application/octet-stream' }), 'x.txt');
junk.append('batch_id', fixtureId);
const j1 = await admin.form('/api/groups/import-panel/preview', junk);
ok('非工作簿被拒并说明原因', j1.status >= 400 && /xlsx|格式/.test(String(j1.data?.message || '')), `${j1.status} ${j1.data?.message}`);

/* =====================================================================
 * ⑨ 收尾：夹具自删彻底、审计留痕不动、真实届次一行未改
 * ===================================================================== */
head('⑨ 夹具清理与影响面核对');
const auditFixtureBefore = withDb(true, raw => raw.prepare('SELECT COUNT(*) c FROM audit_log WHERE batch_id = ?').get(fixtureId).c);
const auditTotalBefore = withDb(true, raw => raw.prepare('SELECT COUNT(*) c FROM audit_log').get().c);
const dropped = dropFixture(fixtureId);
cleaned = true;
const resid = residueOf(fixtureId);
const leftovers = Object.entries(resid).filter(([, v]) => v !== 0);
ok('夹具届次已删除', dropped === 1, `DELETE batch 影响 ${dropped} 行`);
ok(`夹具数据清理干净（${Object.keys(RESIDUE).length} 张表按夹具届次计数全为 0，审计不在其内）`,
  leftovers.length === 0, leftovers.map(([t, v]) => `${t}=${v}`).join('，') || '无残留');
const auditFixtureAfter = withDb(true, raw => raw.prepare('SELECT COUNT(*) c FROM audit_log WHERE batch_id = ?').get(fixtureId).c);
const auditTotalAfter = withDb(true, raw => raw.prepare('SELECT COUNT(*) c FROM audit_log').get().c);
ok('审计 audit_log 一行都没动（夹具留痕仍在库里，只增不减）',
  auditFixtureAfter === auditFixtureBefore && auditTotalAfter >= auditTotalBefore,
  `夹具留痕 ${auditFixtureBefore}→${auditFixtureAfter} 条，全库留痕 ${auditTotalBefore}→${auditTotalAfter} 条`
  + '（夹具的留痕本来就该留在库里——它是"谁在什么时候派了什么、收回了什么"的唯一凭证）');
const srcAfter = withDb(true, raw => counts(raw, src.batch.id));
ok('真实届次在本次运行前后一行未改（全口径：成果 / 组 / 归组 / 名单 / 任务总行 / 生效 / 名单内 / 名单外 / 评分表 / 提交 / 材料）',
  sameBiz(src.counts, srcAfter),
  `源届次 ${BIZ_KEYS.length} 项业务计数比对：${diffBiz(src.counts, srcAfter)}`);
ok('真实届次的留痕只增不减（夹具操作没带走它的任何一条审计）',
  srcAfter.audit >= src.counts.audit, `源届次留痕 ${src.counts.audit}→${srcAfter.audit} 条`);
ok('名单外任务的真实删除只在夹具里发生过（收回前后差值如实报出）',
  offActive(srcAfter) === offActive(src.counts),
  `源届次名单外 ${offActive(src.counts)}→${offActive(srcAfter)} 条；夹具本轮收回 ${offActive(baseline)} 条`);

console.log(`\n建组·评委·派发批量导入验收：${pass} 通过 / ${fail} 失败（夹具届次 ${FIXTURE_CODE} ${cleaned ? '已自建自删' : '未清理'}）`);
process.exit(fail ? 1 : 0);
