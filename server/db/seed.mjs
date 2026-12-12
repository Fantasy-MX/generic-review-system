import { db, initDb, migrate } from './index.mjs';
import { newId, nowStr, js } from '../lib/util.mjs';
import { hashPassword, sealPassword, genPassword } from '../lib/auth.mjs';
import { applyPreset, setParams } from '../lib/params.mjs';
import { addVersion } from '../services/material.mjs';
import { setGroupPanel, syncGroupTasks } from '../services/assign.mjs';
import { submitMany } from '../services/review.mjs';
import { runSummary } from '../services/summary.mjs';
import { importProjects, IMPORT_COLUMNS, IMPORT_MATERIALS } from '../services/xlsx-import.mjs';
import { planMaterialsOnlyImport, commitMaterialsOnlyImport } from '../services/package-import.mjs';
import { projectReadiness } from '../services/readiness.mjs';
import { simplePdf } from '../lib/pdf.mjs';
import { CATEGORY_14 } from '../services/states.mjs';
import { TEMPLATE_SHEET_NAME } from '../services/xlsx-export.mjs';
import { defaultBands, defaultRules } from '../services/template.mjs';
import * as XLSX from 'xlsx';
import { zip } from '../lib/zip.mjs';
import { ensureReviewTypes, bindUnboundBatches } from '../services/review-type.mjs';

/**
 * 演示数据种子：**完全按 v1.7 的业务路径生成**，不再手写业务表 INSERT。
 *   ① 生成「成果信息汇总表」xlsx → 走 importProjects()（含「评审组」列 → 自动建组并归组）
 *   ② 生成材料 zip → 走 commitMaterialsOnlyImport() 分三批挂接：第一批故意带一个"库里没有对应项目"
 *      的文件夹（演示显式报出），第二、三批演示"申报书先到、附件后到"，最后重复导入验证幂等
 *   ③ 派发前完整性校验  ④ 各组固定评委名单  ⑤ 按组派发（走闸门，命中回避自动跳过并留痕）
 *   ⑥ 专家提交（留出未提交项与一次实质修改→需重评）  ⑦ 生成一次汇总快照（未锁定）
 * 配置类数值全部落配置表（batch_param / score_indicator / grade_band / score_rule），代码中不含魔法数字。
 */

const CAT = Object.fromEntries(CATEGORY_14);

const EXPERTS = [
  { login: 'wgj1001', name: '王建国', org: '清华大学教务处', discipline: '新工科与信息科技', title: '教授', avoid: [] },
  { login: 'lhm1002', name: '李慧敏', org: '北京航空航天大学教务处', discipline: '课程体系与教材建设', title: '教授', avoid: [] },
  { login: 'zyq1003', name: '张永强', org: '哈尔滨工业大学高等教育研究所', discipline: '大思政与实践育人', title: '研究员', avoid: [] },
  { login: 'cmz1004', name: '陈志明', org: '浙江大学教师教学发展中心', discipline: '教师发展与教学评价', title: '教授', avoid: ['某某大学空间科学与技术学院'] },
  { login: '100023', name: '赵文华', org: '西北工业大学电子信息学院', discipline: '新工科与产教融合', title: '教授', avoid: [] },
];

const GROUPS = [
  { name: '信息科技与新工科组', discipline: '新工科与信息科技', cats: ['02', '05', '06', '07', '08'] },
  { name: '综合育人与教学改革组', discipline: '大思政与实践育人', cats: ['01', '04', '10', '11', '12', '13', '14'] },
];

const PROJECTS = [
  { seq: 1, first: '高志远', title: '一流引领的电子信息类专业课程体系重构与教学实践', cat: '05', unit: '某某大学电子工程学院', years: 4, members: 6, units: 2, reform: 1 },
  { seq: 2, first: '马文斌', title: '面向国家战略急需的集成电路人才培养模式创新与实践', cat: '06', unit: '某某大学微电子学院', years: 4, members: 8, units: 3, reform: 1 },
  { seq: 3, first: '徐丽华', title: '“信息+思政”双轮驱动的育人体系构建与五年实践', cat: '01', unit: '某某大学马克思主义学院', years: 5, members: 7, units: 2, reform: 0 },
  { seq: 4, first: '邵一鸣', title: '空天领域拔尖创新人才早期培养的实践探索', cat: '02', unit: '某某大学空间科学与技术学院', years: 3, members: 5, units: 2, reform: 1 },
  { seq: 5, first: '钱建华', title: '数智赋能的教学质量保障体系建设与运行实效', cat: '11', unit: '某某大学本科生院', years: 3, members: 6, units: 1, reform: 0 },
  { seq: 6, first: '冯晓东', title: '面向新工科的项目式实践教学平台建设与推广', cat: '06', unit: '某某大学计算机科学与技术学院', years: 4, members: 7, units: 3, reform: 1 },
  { seq: 7, first: '韩雪', title: '教师教学能力提升的三级培养体系构建与运行', cat: '12', unit: '某某大学教师教学发展中心', years: 4, members: 5, units: 1, reform: 0 },
  { seq: 8, first: '曹宁', title: '创新创业教育与专业教育深度融合的本校方案', cat: '10', unit: '某某大学经济与管理学院', years: 3, members: 6, units: 2, reform: 1 },
  { seq: 9, first: '卢永刚', title: '基于产出评价的课程考核方式改革与全域推广', cat: '13', unit: '某某大学通信工程学院', years: 2, members: 10, units: 5, reform: 1 },
];


const MEMBER_NAMES = ['张伟', '李娜', '王强', '刘洋', '陈静', '杨帆', '赵磊', '孙倩', '周涛', '吴敏'];
const groupNameOf = p => (GROUPS[1].cats.includes(p.cat) ? GROUPS[1].name : GROUPS[0].name);
const firstMemberOf = p => p.first;
const projOf = seq => PROJECTS.find(p => p.seq === seq);

async function makeAccount({ login, name, role, org, discipline, title, avoid }, pwd) {
  const id = newId();
  const { salt, hash } = hashPassword(pwd);
  await db.run('INSERT INTO account (id, login_name, name, role, password_hash, password_salt, pwd_enc, must_change_pwd, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [id, login, name, role, hash, salt, sealPassword(pwd), 0, 'active', nowStr()]);
  if (role === 'expert') {
    await db.run('INSERT INTO expert_profile (id, account_id, org_name, discipline, title, avoid_orgs, avoid_projects, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [newId(), id, org, discipline, title, js(avoid || []), '[]', nowStr()]);
  }
  return id;
}

/* ---------------- ① 成果信息汇总表（与线上导入模板同源：单 sheet「表格视图」，列同名同序） ---------------- */
function buildSummaryWorkbook() {
  /* 前 41 列就是兄弟系统导出的原样，第 42 列「评审组」是本系统独有的可选列 */
  const headers = IMPORT_COLUMNS.map(c => c.header);
  const put = (row, key, v) => {
    const i = IMPORT_COLUMNS.findIndex(c => c.key === key);
    if (i >= 0) row[i] = v;
  };
  const data = PROJECTS.map(p => {
    const row = headers.map(() => '');
    put(row, 'submit_time', `2026-03-1${p.seq % 9} 09:2${p.seq % 9}`);
    put(row, 'answer_id', `Q${1000 + p.seq}`);
    put(row, 'answer_seconds', 480 + p.seq * 7);
    put(row, 'submitter', p.first);
    put(row, 'recommend_seq', p.seq);
    put(row, 'title', p.title);
    put(row, 'member_total', p.members);
    const members = Array.from({ length: Math.min(p.members, 10) }, (_, i) =>
      /* 第一完成人取 p.first（与材料文件夹命名同源，保证「推荐单位-第一完成人」能对上）；
         第 9 项的第 4 完成人 = 专家赵文华 → 演示回避规则 A（本人是该成果完成人） */
      (i === 0 ? p.first : ((p.seq === 9 && i === 3) ? '赵文华' : MEMBER_NAMES[i])));
    members.forEach((name, i) => put(row, `member${i + 1}_name`, name));
    put(row, 'recommend_unit', p.unit);
    put(row, 'member_units', [p.unit, ...Array.from({ length: Math.max(0, p.units - 1) },
      (_, i) => ['产业学院', '实验教学中心', '合作学院', '研究生院'][i % 4])].join('、'));
    put(row, 'category_code', p.cat);
    put(row, 'practice_years', p.years);
    put(row, 'is_reform_outcome', p.reform ? '是' : '否');
    put(row, 'group_name', groupNameOf(p));
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...data]), TEMPLATE_SHEET_NAME);
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}

/* ---------------- ② 材料 zip（分批到齐） ---------------- */
const folderOf = p => `${p.unit}-${firstMemberOf(p)}`;
const materialPdf = (p, kind) => simplePdf({
  title: `No.${p.seq} ${kind === 'application' ? 'APPLICATION FORM' : 'ANNEX'}`,
  lines: [
    'Demo University · Teaching Achievement Award · External Review Material',
    '(演示用 PDF，正式评审前请替换为真实申报书)',
    `Material: ${IMPORT_MATERIALS.find(m => m.kind === kind)?.name || kind}`,
    `Project: ${p.title}`,
    `Recommend unit: ${p.unit}    First member: ${firstMemberOf(p)}`,
    `Category: ${p.cat} ${CAT[p.cat] || ''}    Practice years: ${p.years}`,
    `Members: ${p.members}    Units: ${p.units}`,
    '',
    kind === 'application'
      ? 'Contents: 封面 · 基本信息 · 四章节正文 · 完成人与单位 · 应用效果'
      : 'Contents: 总结报告 · 支撑材料目录 · 获奖与应用证明',
  ],
});

/** 一个申报书文件夹 = 两份材料；skipKind 用于演示"其中一份还没到" */
function folderEntries(p, skipKind = null) {
  const dir = folderOf(p);
  return IMPORT_MATERIALS.filter(m => m.kind !== skipKind)
    .map(m => ({ name: `${dir}/${dir}-${m.kind === 'application' ? '申报书' : '附件'}.pdf`, data: materialPdf(p, m.kind) }));
}

/* ---------------- 主流程 ---------------- */
export async function seed({ force = true, adminPwd = 'Admin@2026' } = {}) {
  await initDb();
  await migrate();
  await ensureReviewTypes();
  const existed = await db.get('SELECT COUNT(*) AS c FROM batch');
  if ((existed?.c || 0) > 0 && !force) return { created: false, summary: '库中已有数据，跳过种子（force=true 可强制新建一个届次）' };

  const { ensureAdmin } = await import('./bootstrap.mjs');
  const boot = await ensureAdmin({ password: adminPwd });
  const adminId = boot.id;
  const short = v => {
    if (v === null || v === undefined) return String(v);
    if (typeof v === 'object') return JSON.stringify(v).slice(0, 160);
    return String(v).slice(0, 160);
  };
  /* 流程轨迹：既随返回值给出，也实时打印，便于命令行直接看到每一步结果 */
  const flow = [];
  const say = o => {
    flow.push(o);
    console.log('[flow] ' + Object.entries(o).map(([k, v]) => `${k}=${short(v)}`).join(' | '));
    return o;
  };
  if (boot.refused) throw new Error(boot.reason);
  if (boot.created) console.log('[seed] 已创建管理员 admin（口令见 ADMIN_INIT_PASSWORD 或 seed 参数；日志不回显）');

  /* ---- 届次与参数、评分表模板（配置类数据） ---- */
  const batchId = newId();
  const year = 2026;
  /* 演示窗口必须**相对当前时间**：原先写死 2026-10-20 ~ 2026-11-20，日期一过，
     seed ⑥ 的提交全部被截止闸拒掉（review_submission 0 条），依赖"有已交分"的回归当场变红。
     演示数据不是业务规则：只把窗口挪到"已开始、尚未截止"的 30 天，其余口径不变。 */
  const dayAt = (offset, hms) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hms}`;
  };
  await db.run('INSERT INTO batch (id, year, code, name, level, status, review_start, review_end, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [batchId, year, `JXCG${year}`, `${year}年某某大学高等教育（本科）教学成果奖`, '校级', 'draft',
      dayAt(-20, '09:00:00'), dayAt(10, '18:00:00'), adminId, nowStr()]);
  await applyPreset(batchId, '校级');
  await bindUnboundBatches();
  /* 演示届次的分组上下限与出厂预设保持一致：下限 1、上限 50（需求方 2026-10-20 定）。
     下限写 1 才演示得出"组里只有 1 项也派得出去任务"；上限 50 是新建组与页面归组的默认护栏，
     超过时由管理员表态（services/group-cap.mjs），不是把成果挡在组外。 */
  await setParams(batchId, { group_min_projects: 1, group_max_projects: 50, summary_strategy: 'plain_avg', disc_min_samples: 4 });

  const tplId = newId();
  await db.run('INSERT INTO score_template (id, batch_id, name, total_score, status, created_at) VALUES (?,?,?,?,?,?)',
    [tplId, batchId, '教学成果奖评分表（百分制）', 100, 'active', nowStr()]);
  const IND = [
    ['SCI', '成果科学性', 100, 0.30, '是否符合教育规律与教学实际，方案是否系统完整、经过实践检验'],
    ['INN', '成果创新性', 100, 0.30, '理念、机制、模式、方法的原创性与突破性'],
    ['EFF', '成果实效性', 100, 0.25, '解决教学问题的实际效果与育人质量提升幅度'],
    ['SPR', '成果推广性', 100, 0.15, '示范效应、可复制性与推广应用范围'],
  ];
  for (const [i, [code, name, max, weight, guide]] of IND.entries()) {
    await db.run('INSERT INTO score_indicator (id, template_id, code, name, max_score, weight, min_score, guide, sort) VALUES (?,?,?,?,?,?,?,?,?)',
      [newId(), tplId, code, name, max, weight, 0, guide, i]);
  }
  /**
   * 分档与区分度规则直接用服务端的默认骨架（services/template.mjs），演示数据不再自己写一份数值：
   * 之前 seed 里记的极差下限是 6，与"默认 10 分"分叉，新届次和演示届两套口径。
   * 需要演示"本届次自己调过"的场景，请在系统里改，而不是在这里改数字。
   */
  for (const [i, b] of defaultBands(100).entries()) {
    await db.run('INSERT INTO grade_band (id, template_id, name, min_total, max_total, sort) VALUES (?,?,?,?,?,?)',
      [newId(), tplId, b.name, b.min, b.max, i]);
  }
  for (const r of defaultRules()) {
    await db.run('INSERT INTO score_rule (id, template_id, rule_key, threshold, action, message, enabled) VALUES (?,?,?,?,?,?,1)',
      [newId(), tplId, r.key, r.threshold, r.action, r.message]);
  }

  const expertIds = {};
  /* 每位演示专家各生成一份随机口令，并保证彼此不同：演示库也遵守"不同专家不得共用口令"，
     口令随建号结果回传（`db:seed` 的 stdout 可见），之后仍可由管理员在「查看密码」里反复查看。 */
  const expertPwds = {};
  const usedPwds = new Set();
  for (const e of EXPERTS) {
    let pwd = '';
    do { pwd = genPassword(); } while (usedPwds.has(pwd));
    usedPwds.add(pwd);
    expertPwds[e.login] = pwd;
    expertIds[e.login] = await makeAccount({ ...e, role: 'expert' }, pwd);
  }

  /* ---- ① 导入汇总表（真实解析链路：基本信息七项 + 完成人 + 单位 + 自动建组归组） ---- */
  const imp = await importProjects(buildSummaryWorkbook(), { batchId, actorId: adminId, dryRun: false, filename: '成果信息汇总表.xlsx' });
  say({ step: '① 导入汇总表', 新增: imp.imported, 跳过: imp.skipped, 失败: imp.failed, 匹配列数: imp.stats?.matched_columns, 待传材料成果: imp.stats?.pending_materials });
  for (const r of (imp.rows || []).filter(x => x.status === 'failed')) {
    say({ step: '① 导入失败行', 行: r.row_no, 原因: (r.issues || []).map(i => i.reason).join('；') });
  }

  const projects = await db.all(
    `SELECT p.id, p.recommend_seq, p.title, p.status, l.group_id
       FROM project p LEFT JOIN project_group_link l ON l.project_id = p.id
      WHERE p.batch_id = ? ORDER BY p.recommend_seq`, [batchId]);
  const bySeq = Object.fromEntries(projects.map(p => [p.recommend_seq, p]));
  const groups = await db.all('SELECT id, name, min_projects, max_projects FROM review_group WHERE batch_id = ? ORDER BY created_at', [batchId]);
  say({ step: '① 按「评审组」列自动建组归组',
    组: groups.map(g => `${g.name}（上下限 ${g.min_projects}~${g.max_projects}，含 ${projects.filter(p => p.group_id === g.id).length} 项）`).join(' / ') });

  /* ---- ② 材料分批导入 ---- */
  const GHOST = { seq: 99, first: '侯文亮', title: '（演示）未列入汇总表的成果', cat: '05', unit: '外国语学院', members: 1, units: 1, years: 3 };
  const zip1 = zip([
    ...[1, 2, 3, 4, 5, 6].flatMap(seq => folderEntries(projOf(seq))),
    ...folderEntries(GHOST),
  ]);
  const pv1 = await planMaterialsOnlyImport(zip1, { batchId });
  const cm1 = await commitMaterialsOnlyImport(zip1, { batchId, actorId: adminId });
  say({ step: '② 材料第一批', 挂接: cm1.attached, 新版本: cm1.versions,
    未匹配文件夹: (pv1.unmatched_folders || []).map(f => `${f.name} → ${(f.unmatched_reason || '').slice(0, 30)}…`) });

  const zip2 = zip([7, 8, 9].flatMap(seq => folderEntries(projOf(seq), 'annex')));
  const zip3 = zip([7, 8, 9].flatMap(seq => folderEntries(projOf(seq), 'application')));
  const cm2 = await commitMaterialsOnlyImport(zip2, { batchId, actorId: adminId });
  const cm3 = await commitMaterialsOnlyImport(zip3, { batchId, actorId: adminId });
  const again = await commitMaterialsOnlyImport(zip1, { batchId, actorId: adminId });
  say({ step: '② 材料第二批（申报书到、附件未到）', 挂接: cm2.attached, 新版本: cm2.versions });
  say({ step: '② 材料第三批（补齐附件）', 挂接: cm3.attached, 新版本: cm3.versions });
  say({ step: '② 重复导入第一批（幂等验证）', 挂接: again.attached, 新版本: again.versions, 内容一致: again.unchanged });

  /* ---- ③ 派发前完整性校验 ---- */
  const ready = await projectReadiness(batchId);
  say({ step: '③ 派发前完整性校验', 通过: ready.ok, 阻断项: ready.blocking, 提示项: ready.warnings,
    成果: ready.stats.projects_total, 材料齐备: `${ready.stats.materials_ready}/${ready.stats.projects_total}`, 应派任务: ready.stats.tasks_expected });

  /* ---- ④⑤ 固定评委名单 + 按组派发（走闸门） ---- */
  await db.run("UPDATE batch SET status = 'reviewing', updated_at = ? WHERE id = ?", [nowStr(), batchId]);
  const PANELS = {
    [GROUPS[0].name]: ['wgj1001', 'lhm1002', 'cmz1004'],   // 陈志明回避第 4 项（空间学院）→ 该项不派发并留痕
    [GROUPS[1].name]: ['zyq1003', '100023', 'lhm1002'],    // 赵文华是第 9 项完成人 → 该项不派发并留痕
  };
  for (const g of groups) {
    const logins = PANELS[g.name] || [];
    await setGroupPanel({ groupId: g.id, expertIds: logins.map(l => expertIds[l]), actorId: adminId });
    const sync = await syncGroupTasks({ groupId: g.id, actorId: adminId });
    say({ step: '⑤ 按组派发（含闸门）', 组: g.name, 评委: logins.length, 新派任务: sync.assigned.length,
      回避跳过: sync.skipped.map(s => `${s.title.slice(0, 12)}：${s.reason}`) });
  }

  /* ---- ⑥ 专家提交（留出待办 + 一次实质修改触发重评） ---- */
  const taskMap = {};
  for (const t of await db.all(
    'SELECT t.id, t.expert_id, p.recommend_seq FROM assign_task t JOIN project p ON p.id = t.project_id WHERE t.batch_id = ? AND t.active_key IS NOT NULL', [batchId])) {
    taskMap[`${t.recommend_seq}:${t.expert_id}`] = t.id;
  }
  const profileBase = { 1: 95, 2: 91, 3: 86, 4: 78, 5: 90, 6: 83, 7: 76, 8: 88, 9: 72 };
  let submitted = 0;
  for (const p of projects) {
    const ids = Object.entries(taskMap).filter(([k]) => k.startsWith(`${p.recommend_seq}:`)).map(([, v]) => v);
    const base = profileBase[p.recommend_seq] ?? 85;
    for (let i = 0; i < ids.length; i++) {
      if (p.recommend_seq % 3 === 0 && i === ids.length - 1) continue;   // 刻意留白，便于演示待办与催办
      const task = await db.get('SELECT * FROM assign_task WHERE id = ?', [ids[i]]);
      const total = Math.max(0, Math.min(100, base + [0, -4, 3, -7][i % 4]));
      try {
        /* 只提交总分：档位由服务端按分档区间自动判定 */
        await submitMany({ taskId: ids[i], expertId: task.expert_id, totalScore: total,
          overallOpinion: `成果整体水平${total >= 90 ? '突出' : total >= 80 ? '良好' : '一般'}，建议按对应档位评定。`,
          acknowledged: true });
        submitted += 1;
      } catch (e) { say({ step: '⑥ 提交失败', 序号: p.recommend_seq, 原因: e.message.slice(0, 60) }); }
    }
  }
  say({ step: '⑥ 专家提交评分（只输总分，档位自动判定）', 已提交: submitted, 留作待办: Object.keys(taskMap).length - submitted });

  const app1 = await db.get(
    "SELECT id FROM material WHERE project_id = ? AND kind = 'application' AND status = 'active'", [bySeq[1].id]);
  let recheck = 0, newVer = 0;
  if (app1) {
    const v = await addVersion({
      projectId: bySeq[1].id, materialId: app1.id, kind: 'application', name: '教学成果奖申报书',
      buffer: materialPdf(projOf(1), 'application'), fileName: `${folderOf(projOf(1))}-申报书.pdf`,
      changeType: 'substantive', note: '演示：创新点章节实质修改，触发重评', actorId: adminId,
    });
    recheck = (v.recheck && v.recheck.count) || 0;
    newVer = v.ver_no;
  }
  say({ step: '⑥ 材料实质修改', 项目: '第 1 项', 新版本: `v${newVer}`, 转为需重评: recheck });

  /* 演示"改完材料再重评"：让其中一位评委按新版材料重提，成果不至于因全员待重评而无可用分；
     其余两位保持"需重评"，界面与导出仍能同时看到两种状态。 */
  let resubmitted = 0;
  const openRecheck = await db.all(
    "SELECT id, expert_id FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL AND status = 'needs_recheck' ORDER BY assigned_at",
    [bySeq[1].id]);
  if (openRecheck.length > 1) {
    const t = openRecheck[0];
    await submitMany({ taskId: t.id, expertId: t.expert_id, totalScore: 84,
      overallOpinion: '已按更新后的申报书复核，创新点表述更聚焦，维持推荐。', acknowledged: true });
    resubmitted = 1;
  }
  say({ step: '⑥ 需重评后重提', 项目: '第 1 项', 已重提: resubmitted, 仍需重评: openRecheck.length - resubmitted });

  /* ---- ⑦ 生成一次汇总快照（未锁定，便于演示重算与锁定） ---- */
  let snapshot = null;
  try {
    const r = await runSummary({ batchId,
      cfg: { strategy: 'plain_avg', drop_high: 0, drop_low: 0, missing_policy: 'exclude', overdue_policy: 'exclude' },
      actorId: adminId });
    snapshot = { id: r.snapshot_id, seq_no: r.seq_no, rows: r.rows, strategy: r.strategy, locked: false };
    say({ step: '⑦ 生成汇总快照', 快照号: r.seq_no, 行数: r.rows, 策略: r.strategy });
  } catch (e) { say({ step: '⑦ 汇总失败', 原因: e.message.slice(0, 80) }); }

  await db.run('INSERT INTO audit_log (id, batch_id, actor_id, actor_role, action, object_type, object_label, detail_json, ip, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [newId(), batchId, adminId, 'admin', 'seed.bootstrap', 'batch', batchId,
      js({ projects: projects.length, experts: EXPERTS.length, groups: groups.length, submitted, recheck, snapshot }), 'seed', nowStr()]);

  const counts = await db.get(
    `SELECT (SELECT COUNT(*) FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL) AS tasks,
            (SELECT COUNT(*) FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL AND status IN ('submitted','resubmitted')) AS done,
            (SELECT COUNT(*) FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL AND status = 'needs_recheck') AS recheck_tasks`,
    [batchId, batchId, batchId]);

  return {
    created: true,
    summary: {
      batch: batchId, admin: adminId, experts: Object.keys(expertIds).length,
      projects: projects.length, groups: groups.length,
      tasks: counts?.tasks || 0, submitted: counts?.done || 0, needs_recheck: counts?.recheck_tasks || 0,
      snapshot, template: tplId,
    },
    flow,
    accounts: {
      admin: { login_name: 'admin', password: adminPwd },
      experts: EXPERTS.map(e => ({ login_name: e.login, password: expertPwds[e.login], name: e.name, org: e.org, avoid: e.avoid })),
    },
  };
}
