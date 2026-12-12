/**
 * 全过程业务流测试（v1.7 口径）：在一次性沙箱库里，通过 HTTP 接口把真实业务从头走到尾——
 *   建届次/配置 → ① 导入汇总表（含「评审组」列自动建组）→ ② 分批导入材料（未匹配显式报出、幂等）
 *   → ③ 派发前完整性校验（闸门必须挡住）→ ④ 建专家/设评委 → ⑤ 派发（回避自动跳过并留痕）
 *   → ⑥ 专家评审（草稿/提交/档位自动判定/撤回/区分度确认/实质修改触发需重评）
 *   → ⑦ 实时评分与过程稿导出 → 全部评完 → 一键导出评审结果 → 汇总快照/锁定/解锁/排名导出
 * 同时抽查三条硬约束：材料不可下载、专家之间评分隔离、越权访问被拒。
 * 用法：node scripts/check-full-flow.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmrfRetry } from './common.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-flow-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'flow.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'flow-test-secret';
process.env.PORT = String(19100 + (process.pid % 700));

/* 静态 import 会在本行之前就完成配置解析，因此业务模块一律用动态 import */
const { createApp } = await import('../server/app.mjs');
const { migrate, db } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
const { IMPORT_COLUMNS } = await import('../server/services/xlsx-import.mjs');
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const XLSX = await import('xlsx');

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(cfg.db.file) || !inside(cfg.storage.dir)) {
  console.error(`\n\x1b[31m✗ 安全闸：库或存储不在临时目录内，已中止（db=${cfg.db.file}）\x1b[0m`);
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = `http://127.0.0.1:${process.env.PORT}`;

let passed = 0, failed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { passed++; console.log(`  \x1b[32m✔\x1b[0m ${name}${extra ? ' ' + extra : ''}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? ' ' + extra : ''}`); }
};
const head = t => console.log(`\n\x1b[36m${t}\x1b[0m`);
const show = v => JSON.stringify(v ?? null).slice(0, 150);

function client() {
  let cookie = '';
  const save = res => {
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    for (const c of sc) cookie = c.split(';')[0];
  };
  const call = async (method, p, body, { form, headers = {}, rid } = {}) => {
    const opt = { method, headers: { ...headers } };
    if (cookie) opt.headers.Cookie = cookie;
    if (rid) opt.headers['X-Request-Id'] = rid;
    if (form) opt.body = form;
    else if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, opt);
    save(res);
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, ct, headers: res.headers };
  };
  return {
    get: p => call('GET', p),
    post: (p, b, o = {}) => call('POST', p, b, o),
    put: (p, b, o = {}) => call('PUT', p, b, o),
    del: p => call('DELETE', p),
    form: (p, fd, o = {}) => call('POST', p, undefined, { form: fd, ...o }),
    raw: p => fetch(BASE + p, { headers: cookie ? { Cookie: cookie } : {} }),
  };
}

/* ---------- 演示数据：5 项评审对象 / 2 个评审组 / 1 项故意留作未分组 ---------- */
const UNIT = {
  1: '某某大学电子工程学院', 2: '某某大学微电子学院',
  3: '某某大学马克思主义学院', 4: '某某大学空间科学与技术学院',
  5: '某某大学本科生院',
};
const PROJ = [
  { seq: 1, first: '高志远', title: 'A 面向卓越工程师的培养模式改革', cat: '05', group: '信息科技组', members: ['高志远', '李娜', '王强'] },
  { seq: 2, first: '马文斌', title: 'B 集成电路人才培养模式创新', cat: '06', group: '信息科技组', members: ['马文斌', '刘洋'] },
  { seq: 3, first: '徐丽华', title: 'C 信息特色大思政育人体系', cat: '01', group: '综合育人组', members: ['徐丽华', '赵磊', '孙倩'] },
  { seq: 4, first: '邵一鸣', title: 'D 空天领域拔尖人才早期培养', cat: '02', group: '综合育人组', members: ['邵一鸣', '周涛'] },
  { seq: 5, first: '钱建华', title: 'E 数智赋能的教学质量保障体系', cat: '11', group: '', members: ['钱建华', '吴敏'] },
];
const folderOf = p => `${UNIT[p.seq]}-${p.first}`;
const pdfOf = (p, kind) => simplePdf({
  title: `No.${p.seq} ${kind === 'application' ? 'APPLICATION' : 'ANNEX'}`,
  lines: ['Full-flow test material', `Project: ${p.title}`, `Unit: ${UNIT[p.seq]}  First: ${p.first}`],
});
const entriesOf = (p, only = null) => {
  const dir = folderOf(p);
  const kinds = only ? [only] : ['application', 'annex'];
  return kinds.map(k => ({ name: `${dir}/${dir}-${k === 'application' ? '申报书' : '附件'}.pdf`, data: pdfOf(p, k) }));
};

const admin = client();

/** 按推荐序号取项目 id（材料、回避留痕等接口都按评审对象维度查询）。
    推荐序号允许重复，命中多项时必须报错——静默取第一条会让断言打在错误的评审对象上还显示通过。 */
let projectCache = null;
async function pidOfSeq(seq, fresh = false) {
  if (fresh || !projectCache) projectCache = (await admin.get(`/api/projects?batch_id=${batchId}`)).data.projects;
  const hits = projectCache.filter(p => p.recommend_seq === seq);
  if (hits.length > 1) throw new Error(`夹具里推荐序号 ${seq} 对应 ${hits.length} 项评审对象，按序号取 id 会取错；请改用 project_id`);
  return hits[0]?.id;
}

/* ================= 0. 登录 ================= */
head('0. 登录与沙箱');
{
  const l = await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  ok('管理员登录', l.status === 200 && l.data.user?.role === 'admin');
  ok('沙箱库位于临时目录', inside(cfg.db.file), path.basename(cfg.db.file));
}

/* ================= 1. 届次与配置 ================= */
head('1. 建届次 → 参数 → 评分模板（全部走接口，无硬编码）');
let batchId, tplId;
{
  const c = await admin.post('/api/batches', {
    year: 2028, code: 'FLOW2028', name: '2028年教学成果奖（全过程测试）', level: '校级',
    review_start: '2020-01-05T09:00', review_end: '2028-02-05T18:00',
  });
  batchId = c.data.id;
  ok('新建届次', c.status === 200 && !!batchId);

  const set = await admin.put(`/api/batches/${batchId}/params`, {
    params: { group_min_projects: 2, group_max_projects: 6, summary_strategy: 'plain_avg', disc_min_samples: 2 },
  });
  ok('写入届次参数', set.status === 200 && set.data.params.group_max_projects === 6);

  tplId = (await admin.get(`/api/batches/${batchId}/templates`)).data.templates[0].id;
  const ind = (await admin.get(`/api/batches/${batchId}/templates`)).data.templates[0].indicators;
  await admin.put(`/api/batches/${batchId}/templates/${tplId}`, {
    total_score: 100,
    indicators: ind.map((x, i) => ({ ...x, max_score: 100, weight: [0.3, 0.3, 0.25, 0.15][i] })),
    bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 80, max: 89.99 },
      { name: '一般', min: 70, max: 79.99 }, { name: '较差', min: 0, max: 69.99 }],
    rules: [{ key: 'min_spread', threshold: 6, action: 'warn', message: '总分极差偏小，建议拉开区分度' }],
  });
  const act = await admin.post(`/api/batches/${batchId}/templates/${tplId}/activate`);
  ok('启用评分模板（百分制 + 四档）', act.status === 200, show(act.data.active));

  const r0 = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  ok('空届次的派发前校验判为不通过', r0.status === 200 && r0.data.ok === false);
  ok('校验报告点名"评审对象已导入"', (r0.data.blocking || []).includes('评审对象已导入'), show(r0.data.blocking));
}

/* ================= 2. ① 导入汇总表 ================= */
head('2. ① 导入汇总表：含「评审组」列 → 自动建组并归组');
const HEADER = IMPORT_COLUMNS.map(c => c.header);
function sheetBuffer(rows) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADER, ...rows]), '成果信息汇总表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}
function rowOf(p) {
  const row = HEADER.map(() => '');
  const put = (key, v) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = v; };
  put('recommend_seq', p.seq); put('title', p.title); put('member_total', p.members.length);
  p.members.forEach((m, i) => { put(`member${i + 1}_name`, m); put(`member${i + 1}_no`, `2028${p.seq}${i}`); });
  put('member1_mobile', '1380000' + String(1000 + p.seq));
  put('recommend_unit', UNIT[p.seq]);
  put('is_joint', '否'); put('member_units', UNIT[p.seq]);
  put('category_code', p.cat); put('practice_years', 3); put('is_reform_outcome', '是');
  put('group_name', p.group);
  put('keywords', '测试, 全过程');
  for (const code of ['S1', 'S2', 'S3', 'S4']) put(code, `测试正文 ${code}：${p.title}`);
  return row;
}
let xlsxBuf;
{
  xlsxBuf = sheetBuffer(PROJ.map(rowOf));
  const fd = new FormData();
  fd.append('file', new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), '汇总表.xlsx');
  fd.append('batch_id', batchId);
  const pv = await admin.form('/api/projects/import/preview', fd);
  ok('预览逐行校验通过 5 行', pv.status === 200 && pv.data.summary?.valid === 5, show(pv.data.summary));

  const fd2 = new FormData();
  fd2.append('file', new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), '汇总表.xlsx');
  fd2.append('batch_id', batchId); fd2.append('dry_run', '0');
  const im = await admin.form('/api/projects/import', fd2);
  ok('导入落库 5 项', im.status === 200 && im.data.imported === 5 && im.data.failed === 0, show(im.data.stats));

  const gs = await admin.get(`/api/groups?batch_id=${batchId}`);
  const gnames = (gs.data.groups || []).map(g => g.name);
  ok('按「评审组」列自动建出 2 个组', gnames.includes('信息科技组') && gnames.includes('综合育人组'), show(gnames));

  const list = await admin.get(`/api/projects?batch_id=${batchId}`);
  const un = list.data.projects.filter(p => !p.group_name);
  ok('第 5 项按表内空值保持未分组', un.length === 1 && un[0].recommend_seq === 5, show(un.map(x => x.recommend_seq)));
  ok('完成人与第一完成人随导入入库', list.data.projects[0].first_member_name === '高志远');

  const fd3 = new FormData();
  fd3.append('file', new Blob([xlsxBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), '汇总表.xlsx');
  fd3.append('batch_id', batchId); fd3.append('dry_run', '0');
  const again = await admin.form('/api/projects/import', fd3);
  ok('重复导入不产生重复评审对象', again.data.imported === 0 && again.data.skipped === 5, `${again.data.imported}/${again.data.skipped}`);

  const r1 = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  ok('校验报告点名"每项评审对象都已归组"', (r1.data.blocking || []).includes('每项评审对象都已归组'), show(r1.data.blocking));
  ok('校验报告点名"每项评审对象材料齐备"', (r1.data.blocking || []).includes('每项评审对象材料齐备'));
}

/* ================= 3. ② 分批导入材料 ================= */
head('3. ② 分批导入材料：未匹配显式报出 / 缺一份也能导 / 重复导入幂等');
async function uploadMaterial(buffer, name) {
  const fd = new FormData();
  fd.append('file', new Blob([buffer], { type: 'application/zip' }), name);
  fd.append('batch_id', batchId);
  return admin.form('/api/projects/import-materials/commit', fd);
}
async function previewMaterial(buffer, name) {
  const fd = new FormData();
  fd.append('file', new Blob([buffer], { type: 'application/zip' }), name);
  fd.append('batch_id', batchId);
  return admin.form('/api/projects/import-materials/preview', fd);
}
{
  const GHOST_DIR = '外国语学院-侯文亮';
  const zipA = zip([
    ...PROJ.slice(0, 3).flatMap(p => entriesOf(p)),
    ...['申报书', '附件'].map(n => ({ name: `${GHOST_DIR}/${GHOST_DIR}-${n}.pdf`,
      data: simplePdf({ title: 'GHOST', lines: ['不在汇总表内的评审材料', 'Project: 大学英语课程改革', 'Unit: 外国语学院  First: 侯文亮'] }) })),
  ]);

  const pvA = await previewMaterial(zipA, '材料包A.zip');
  ok('A 预览：3 个文件夹挂上、1 个未匹配', pvA.data.summary?.folders_matched === 3 && pvA.data.summary?.unmatched_folders === 1,
    `matched=${pvA.data.summary?.folders_matched} unmatched=${pvA.data.summary?.unmatched_folders}`);
  const gf = (pvA.data.folders || []).find(f => !f.matched);
  ok('未匹配文件夹给出可执行原因', /外国语学院/.test(gf?.unmatched_reason || '') && /库里没有/.test(gf?.unmatched_reason || ''),
    String(gf?.unmatched_reason || '').slice(0, 46));
  ok('未匹配文件夹同时报出文件数', /2 个文件/.test(gf?.unmatched_reason || ''), `file_count=${gf?.file_count}`);

  const cmA = await uploadMaterial(zipA, '材料包A.zip');
  if (process.env.FLOW_DEBUG) console.log('  · cmA rows =', JSON.stringify((cmA.data.rows || []).map(r => [r.recommend_seq, (r.materials || []).map(m => `${m.kind}:${m.status}/${m.reason || ''}`)]), null, 0));
  ok('A 落库：3 项 × 2 份 = 6 个新版本', cmA.status === 200 && cmA.data.attached === 3 && cmA.data.versions === 6,
    `attached=${cmA.data.attached} versions=${cmA.data.versions} failed=${cmA.data.failed}`);

  const zipBreal = zip(entriesOf(PROJ[3], 'annex'));      // 第 4 项只有附件先到
  const pvB = await previewMaterial(zipBreal, '材料包B.zip');
  const rowB = (pvB.data.rows || []).find(r => r.recommend_seq === 4);
  ok('B 预览：只到附件也认得出挂接对象', rowB?.matched_folder?.name === folderOf(PROJ[3]), show(rowB?.matched_folder));
  ok('B 预览：缺主材料被标为软问题（不阻断本次）', (rowB?.issues || []).some(x => x.soft && /缺少.*申报书/.test(x.reason)),
    show((rowB?.issues || []).map(x => x.reason)));
  const cmB = await uploadMaterial(zipBreal, '材料包B.zip');
  ok('B 落库：1 项挂上 1 份附件', cmB.data.attached === 1 && cmB.data.versions === 1, show(cmB.data));

  const rMid = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  ok('材料未齐时闸门仍阻断', rMid.data.ok === false && (rMid.data.blocking || []).includes('每项评审对象材料齐备'),
    `缺 ${rMid.data.stats.materials_missing} 项`);

  const zipC = zip([...entriesOf(PROJ[3], 'application'), ...entriesOf(PROJ[4])]);
  const cmC = await uploadMaterial(zipC, '材料包C.zip');
  ok('C 落库：补齐第 4 项主材料 + 第 5 项两份', cmC.data.attached === 2 && cmC.data.versions === 3,
    `attached=${cmC.data.attached} versions=${cmC.data.versions}`);

  const reA = await uploadMaterial(zipA, '材料包A-重传.zip');
  ok('同内容重传不产生新版本（幂等）', reA.data.attached === 0 && reA.data.versions === 0 && reA.data.unchanged === 3,
    `unchanged=${reA.data.unchanged}`);

  const rMat = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  ok('材料齐备项达到 5/5', rMat.data.stats.materials_ready === 5, show(rMat.data.stats));
}

/* ================= 4. ③④ 闸门 + 专家 + ⑤ 派发 ================= */
head('4. ③ 闸门必须先挡住 → ④ 建专家与评委 → ⑤ 派发（回避自动跳过）');
const groupIds = {};
const experts = {};
{
  const gs = await admin.get(`/api/groups?batch_id=${batchId}`);
  for (const g of gs.data.groups) groupIds[g.name] = g.id;

  const bad = await admin.post(`/api/assign/groups/${groupIds['信息科技组']}/sync`, {}, { rid: 'sync-nopanel' });
  ok('无评委时派发被拒（409）', bad.status === 409 && /评委|名单/.test(String(bad.data.message || '')), `status=${bad.status} msg=${String(bad.data.message).slice(0, 30)}`);

  const mk = await admin.post('/api/experts/batch', {
    experts: [
      { login_name: 'f_e1', name: '王建国', org_name: '清华大学教务处', discipline: '新工科', avoid_orgs: [] },
      { login_name: 'f_e2', name: '李慧敏', org_name: '北京航空航天大学教务处', discipline: '课程体系', avoid_orgs: [] },
      { login_name: 'f_e3', name: '陈志明', org_name: '浙江大学教师教学发展中心', discipline: '教学评价', avoid_orgs: [UNIT[4]] },
      { login_name: 'f_e4', name: '赵磊', org_name: '哈尔滨工业大学高等教育研究所', discipline: '大思政', avoid_orgs: [] },
    ],
  });
  ok('批量建专家 4 人并回显初始密码', mk.status === 200 && mk.data.created.length === 4
    && mk.data.created.every(c => !!c.initial_password), show(mk.data.created.map(c => c.login_name)));
  for (const c of mk.data.created) experts[c.login_name] = { id: c.id, name: c.name, pwd: c.initial_password };
  ok('新建专家必须首登改密', (await client().post('/api/auth/login', { login_name: 'f_e1', password: experts.f_e1.pwd })).data.user.must_change_pwd === true);

  const badPanel = await admin.put(`/api/assign/groups/${groupIds['信息科技组']}/experts`, { expert_ids: [experts.f_e4.id] }, { rid: 'panel-warmup' });
  ok('评委名单允许先配上有回避关系的专家（派发时才跳过）', badPanel.status === 200, `status=${badPanel.status}`);

  await admin.put(`/api/assign/groups/${groupIds['信息科技组']}/experts`, { expert_ids: [experts.f_e1.id, experts.f_e2.id] }, { rid: 'panel-a-1' });
  await admin.put(`/api/assign/groups/${groupIds['综合育人组']}/experts`, { expert_ids: [experts.f_e1.id, experts.f_e3.id, experts.f_e4.id] }, { rid: 'panel-b-1' });
  const ov = await admin.get(`/api/assign/groups-overview?batch_id=${batchId}`);
  const gb = (ov.data.groups || []).find(g => g.id === groupIds['综合育人组']);
  ok('综合组评委 3 人', gb?.panel_count === 3, `panel_count=${show(gb?.panel_count)}`);

  const blocked = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: 'bygroup-blocked' });
  ok('还有评审对象未归组时，一键派发被闸门挡住', blocked.status === 409 && /每项评审对象都已归组/.test(show(blocked.data)),
    `status=${blocked.status} msg=${String(blocked.data.message).slice(0, 40)}`);
  ok('409 里带回完整校验报告供界面直接展示', Array.isArray(blocked.data.readiness?.checks), `checks=${show(blocked.data.readiness?.checks?.length)}`);

  const earlyOpen = await admin.post(`/api/batches/${batchId}/status`, { to: 'reviewing' });
  ok('仍有评审对象未分组时不允许开启评审', earlyOpen.status === 409 && /未分组/.test(String(earlyOpen.data.message)),
    `status=${earlyOpen.status} ${String(earlyOpen.data.message || '').slice(0, 40)}`);

  const toB = await admin.post(`/api/groups/${groupIds['综合育人组']}/projects`, { project_ids: [(await admin.get(`/api/projects?batch_id=${batchId}`)).data.projects.find(p => p.recommend_seq === 5).id] });
  ok('把第 5 项并入综合组', toB.status === 200 && toB.data.added?.length === 1, show(toB.data.added || toB.data.message));

  const open = await admin.post(`/api/batches/${batchId}/status`, { to: 'reviewing' });
  ok('开启评审（草稿 → 评审中）', open.status === 200 && open.data.status === 'reviewing', `status=${show(open.data.status)}`);

  const rOk = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  ok('全部阻断项清零', rOk.data.ok === true && rOk.data.blocking.length === 0, show(rOk.data.blocking));
  ok('回避冲突只作为提示项', (rOk.data.warnings || []).includes('回避冲突'), show(rOk.data.warnings));

  const all = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: 'bygroup-1' });
  const skipReasons = (all.data.results || []).flatMap(r => (r.skipped || []).map(s => String(s.reason || '')));
  ok('一键派发共 11 条任务（13 个「评审对象 × 评委」- 2 回避）', all.status === 200 && all.data.assigned === 11,
    `assigned=${show(all.data.assigned)} results=${show((all.data.results || []).map(r => [r.group, r.assigned?.length]))}`);
  ok('回避 2 对自动跳过并给出原因', all.data.skipped === 2 && skipReasons.filter(x => /回避/.test(x)).length === 2,
    show(skipReasons.map(s => s.slice(0, 34))));

  const againSync = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: 'bygroup-2' });
  ok('重复派发不产生重复任务', againSync.status === 200 && againSync.data.assigned === 0,
    `assigned=${show(againSync.data.assigned)}`);

  const tasks = await admin.get(`/api/assign/tasks?batch_id=${batchId}`);
  const n = (tasks.data.tasks || []).length;
  ok('有效任务共 11 条', n === 11, `n=${n}`);
  const p3 = await pidOfSeq(3), p4 = await pidOfSeq(4);
  const log3 = await admin.get(`/api/assign/avoid-log?project_id=${p3}`);
  const log4 = await admin.get(`/api/assign/avoid-log?project_id=${p4}`);
  ok('回避留痕可按评审对象追溯', (log3.data.logs || []).length >= 1 && (log4.data.logs || []).length >= 1,
    `p3=${(log3.data.logs || []).length} p4=${(log4.data.logs || []).length}`);
}

/* ================= 5. ⑥ 专家评审 ================= */
head('5. ⑥ 专家评审：草稿 / 只输总分自动定档 / 撤回 / 区分度确认 / 隔离');
const ec = {};
const mine = {};                     // login -> { 推荐序号: task_id }
async function myTasks(key) {
  const r = await ec[key].get(`/api/review/tasks?batch_id=${batchId}`);
  const tasks = r.data.tasks || [];
  /* 推荐序号允许重复：按序号建字典会后一条顶掉前一条，断言就打在错误的任务上。
     夹具里出现重复序号说明这份测试的前提变了，必须当场报错而不是继续。 */
  const seen = new Set();
  for (const t of tasks) {
    const k = Number(t.recommend_seq);
    if (seen.has(k)) throw new Error(`专家 ${key} 的待评列表里推荐序号 ${k} 出现多次，按序号建 task_id 字典会互相覆盖；请改用 task_id/project_id`);
    seen.add(k);
  }
  mine[key] = Object.fromEntries(tasks.map(t => [Number(t.recommend_seq), t.task_id]));
  return r.data;
}
{
  for (const key of ['f_e1', 'f_e2', 'f_e3', 'f_e4']) {
    const c = client();
    const l = await c.post('/api/auth/login', { login_name: key, password: experts[key].pwd });
    ok(`${key} 登录`, l.status === 200 && l.data.user.role === 'expert');
    ec[key] = c;
  }
  await myTasks('f_e1'); await myTasks('f_e2'); await myTasks('f_e3'); await myTasks('f_e4');
  ok('王建国跨两组共 5 项', Object.keys(mine.f_e1).length === 5, show(Object.keys(mine.f_e1).sort()));
  ok('李慧敏负责第 1、2 项', JSON.stringify(Object.keys(mine.f_e2).sort()) === '["1","2"]', show(Object.keys(mine.f_e2)));
  ok('陈志明未被派发第 4 项（回避单位）', !('4' in mine.f_e3), show(Object.keys(mine.f_e3).sort()));
  ok('赵磊未被派发第 3 项（本人为完成人）', !('3' in mine.f_e4), show(Object.keys(mine.f_e4).sort()));

  /* —— 隔离：不是自己的任务，读、看、交都进不去 —— */
  const tid1 = mine.f_e1[1];
  ok('读他人任务被拒', (await ec.f_e3.get(`/api/review/task/${tid1}`)).status === 404);
  ok('读他人评审对象详情被拒', (await ec.f_e3.get(`/api/review/task/${tid1}/project`)).status === 404);
  ok('替他人提交被拒', (await ec.f_e3.post(`/api/review/task/${tid1}/submit`, { total_score: 60 }, { rid: 'x-e3-1' })).status === 404);
  ok('自己的任务能正常打开', (await ec.f_e2.get(`/api/review/task/${mine.f_e2[1]}`)).status === 200);
  ok('专家不能查看实时汇总', (await ec.f_e1.get(`/api/summary/live?batch_id=${batchId}`)).status === 403);
  ok('专家不能导出结果', (await ec.f_e2.get(`/api/export/live-scores?batch_id=${batchId}`)).status === 403);

  /* —— 只输分数：缺总分拦下，档位一律由服务端按分档区间判定 —— */
  const noTotal = await ec.f_e1.post(`/api/review/task/${tid1}/submit`, { total_score: null, overall_opinion: '空提交' }, { rid: 's-nototal' });
  ok('没有总分不能提交', noTotal.status === 400 && /总分/.test(String(noTotal.data.message)), `msg=${String(noTotal.data.message).slice(0, 20)}`);

  const dr = await ec.f_e1.put(`/api/review/task/${tid1}/draft`, { draft: { total_score: 77, overall_opinion: '草稿中' } });
  ok('草稿保存成功', dr.status === 200, `status=${dr.status}`);
  const liveDraft = await admin.get(`/api/summary/live?batch_id=${batchId}`);
  const rowDraft = (liveDraft.data.rows || []).find(r => r.recommend_seq === 1);
  ok('草稿不计入实时评分', rowDraft && Number(rowDraft.submitted || 0) === 0, `submitted=${show(rowDraft?.submitted)} avg=${show(rowDraft?.avg_total)}`);

  const hi = await ec.f_e1.post(`/api/review/task/${tid1}/submit`, { total_score: 95, overall_opinion: '方案系统、成效显著' }, { rid: 's-95' });
  ok('提交 95 分 → 自动判为优秀', hi.status === 200 && hi.data.grade === '优秀', `grade=${show(hi.data.grade)}`);

  const own = await ec.f_e1.get(`/api/review/task/${tid1}/project`);
  const ownBody = JSON.stringify(own.data);
  ok('评审对象详情不含他人分数与意见', !/李慧敏|陈志明|赵磊/.test(ownBody) && !/"cur_total"/.test(ownBody), `len=${ownBody.length}`);

  const wd = await ec.f_e1.post(`/api/review/task/${tid1}/withdraw`, { reason: '复核后调整' });
  ok('撤回成功', wd.status === 200 && wd.data.withdrawn === true, `ver=${show(wd.data.ver_no)}`);
  const back = await myTasks('f_e1');
  ok('撤回后任务回到待评', ['pending', 'in_progress'].includes((back.tasks || []).find(t => t.task_id === tid1)?.status),
    `status=${show((back.tasks || []).find(t => t.task_id === tid1)?.status)}`);
  const re = await ec.f_e1.post(`/api/review/task/${tid1}/submit`, { total_score: 82, overall_opinion: '调整后重提' }, { rid: 's-82' });
  ok('重提 82 分 → 自动判为良好', re.status === 200 && re.data.grade === '良好', `grade=${show(re.data.grade)} ver=${show(re.data.ver_no)}`);

  const forced = await ec.f_e1.post(`/api/review/task/${mine.f_e1[2]}/submit`,
    { total_score: 41, overall_grade: '优秀', overall_opinion: '故意传入矛盾档位' }, { rid: 's-41' });
  ok('前端传来的档位不作数：41 分仍判较差', forced.status === 200 && forced.data.grade === '较差', `grade=${show(forced.data.grade)}`);

  /* —— 区分度：同一评委分数几乎拉不开时，先要求确认，确认后才落库 —— */
  const f1 = await ec.f_e2.post(`/api/review/task/${mine.f_e2[1]}/submit`, { total_score: 88, overall_opinion: '甲' }, { rid: 'e2-a' });
  ok('李慧敏第 1 项提交成功', f1.status === 200, `status=${f1.status} ${String(f1.data.message || '').slice(0, 30)}`);
  const f2 = await ec.f_e2.post(`/api/review/task/${mine.f_e2[2]}/submit`, { total_score: 88.4, overall_opinion: '乙' }, { rid: 'e2-b' });
  ok('两项分差过小 → 先要求确认（409 + need_ack）', f2.status === 409 && f2.data.need_ack === true,
    `status=${f2.status} need_ack=${show(f2.data.need_ack)}`);
  const f3 = await ec.f_e2.post(`/api/review/task/${mine.f_e2[2]}/submit`,
    { total_score: 88.4, overall_opinion: '乙（已确认区分度）', acknowledged: true }, { rid: 'e2-c' });
  ok('确认后允许提交并随提交留痕', f3.status === 200 && (f3.data.warnings || []).length > 0,
    `warn=${show((f3.data.warnings || []).map(w => w.key))}`);

  /* 重放的判据要连请求体一起对：幂等回放的前提是"同一个请求号的同一件事"（2026-10-22 交叉复核 #4
     把请求体纳入了 scope），所以这里必须**逐字重发 f3 那一版**——早先这条用的是 f2 那次的体
     （`opinion: '乙'`、没有 acknowledged），它现在按新请求执行，测的就不再是回放。 */
  const rp = await ec.f_e2.post(`/api/review/task/${mine.f_e2[2]}/submit`,
    { total_score: 88.4, overall_opinion: '乙（已确认区分度）', acknowledged: true }, { rid: 'e2-c' });
  ok('同一 X-Request-Id + 同一请求体重放不产生新版本', rp.status === 200 && rp.data.replayed === true && rp.data.ver_no === f3.data.ver_no,
    `replayed=${show(rp.data.replayed)} ver=${show(rp.data.ver_no)}`);
  /* 反向那一半：同一请求号换内容必须明确冲突，不能覆盖原请求，也不能静默丢分。 */
  const rp2 = await ec.f_e2.post(`/api/review/task/${mine.f_e2[2]}/submit`,
    { total_score: 88.4, overall_opinion: '乙（同请求号换了措辞）', acknowledged: true }, { rid: 'e2-c' });
  ok('同一 X-Request-Id 但请求体不同 → 409，原提交与版本不被覆盖',
    rp2.status === 409 && rp2.data.error === 'IDEMPOTENCY_SCOPE_CONFLICT',
    `status=${rp2.status} error=${rp2.data.error || ''}`);

  /* —— 便签（第 11 条）：只有本人看得到、不提交不导出、提交与撤回都不丢 —— */
  /* 挑一项本节还没动过的任务来测，别和上面 tid1/序号 2 的提交流程互相踩 */
  const NT = mine.f_e1[Object.keys(mine.f_e1).map(Number).filter(k => k !== 1 && k !== 2).sort((a, b) => a - b)[0]];
  ok('便签用例取到了一项本还没动过的任务', !!NT, `keys=${show(Object.keys(mine.f_e1))}`);
  const NOTE = '第 8 页的推广数据要再核一遍；创新点偏向制度设计';
  const nt = await ec.f_e1.put(`/api/review/task/${NT}/note`, { note: NOTE });
  ok('便签单独入口保存成功', nt.status === 200 && Number(nt.data.note_chars) === NOTE.length, `${nt.status} ${show(nt.data)}`);
  const seen = await ec.f_e1.get(`/api/review/task/${NT}`);
  ok('便签随任务详情回到本人（回看时还在）', seen.data.draft?.note === NOTE, show(String(seen.data.draft?.note).slice(0, 24)));
  const dr2 = await ec.f_e1.put(`/api/review/task/${NT}/draft`, { draft: { total_score: 70, overall_opinion: '先记一笔' } });
  const seen2 = await ec.f_e1.get(`/api/review/task/${NT}`);
  ok('分数草稿照常保存，且不带 note 时不会把便签抹掉（两处各写各的键）',
    dr2.status === 200 && Number(seen2.data.draft?.total_score) === 70 && seen2.data.draft?.note === NOTE,
    show({ total: seen2.data.draft?.total_score, note: String(seen2.data.draft?.note || '').slice(0, 10) }));
  const submitWithNote = await ec.f_e1.post(`/api/review/task/${NT}/submit`,
    { total_score: 76, overall_opinion: '按便签复核后提交' }, { rid: 's-note' });
  ok('提交成功且提交体里不含便签（便签不是评审数据）', submitWithNote.status === 200
    && !/推广数据/.test(JSON.stringify(submitWithNote.data)), show(Object.keys(submitWithNote.data || {})));
  const afterSubmit = await ec.f_e1.get(`/api/review/task/${NT}`);
  ok('已提交状态仍能回看便签（"再看一遍"时要还在）', afterSubmit.data.draft?.note === NOTE, show(String(afterSubmit.data.draft?.note).slice(0, 20)));
  const noteAfterSubmit = await ec.f_e1.put(`/api/review/task/${NT}/note`, { note: `${NOTE}（提交后补记）` });
  ok('已提交任务可以只补便签（不借它改分数与状态）', noteAfterSubmit.status === 200
    && (await ec.f_e1.get(`/api/review/task/${NT}`)).data.task.status === 'submitted');
  const wdNote = await ec.f_e1.post(`/api/review/task/${NT}/withdraw`, { reason: '再看一遍材料' });
  ok('撤回后便签仍在（撤回是改评分，不是清备忘）', wdNote.status === 200
    && String((await ec.f_e1.get(`/api/review/task/${NT}`)).data.draft?.note).includes('提交后补记'));
  const noteIsolation = await ec.f_e3.put(`/api/review/task/${NT}/note`, { note: '越权改写' });
  ok('他人不能改我的便签（越权一律 404）', noteIsolation.status === 404, `status=${noteIsolation.status}`);

  /* 便签不进任何一条管理端与导出路径 */
  const liveNow = await admin.get(`/api/summary/live?batch_id=${batchId}`);
  ok('管理端实时评分里搜不到便签文字', !/推广数据/.test(JSON.stringify(liveNow.data)));
  const matrix = await admin.get(`/api/export/score-matrix?batch_id=${batchId}`);
  const myExport = await ec.f_e1.get(`/api/export/my-projects?batch_id=${batchId}`);
  const xlsxHas = async (buf, text) => {
    if (!buf) return false;
    const wbs = XLSX.read(buf, { type: 'buffer' });
    return wbs.SheetNames.some(n => JSON.stringify(XLSX.utils.sheet_to_json(wbs.Sheets[n], { header: 1, raw: false, defval: '' })).includes(text));
  };
  ok('导出表里也不含便签（得分表与本人清单两份都查）',
    !(await xlsxHas(matrix.data, '推广数据')) && !(await xlsxHas(myExport.data, '推广数据')),
    `matrix=${matrix.status} mine=${myExport.status}`);

  /* —— 位置感（第 12 条）：第 N / 共 M、上一条/下一条与待评列表同一排序 —— */
  const posList = (await ec.f_e1.get(`/api/review/tasks?batch_id=${batchId}`)).data.tasks;
  const posOf = await ec.f_e1.get(`/api/review/task/${NT}`);
  const pos = posOf.data.position || {};
  ok('工作台给出位置：第 N / 共 M，总数与列表一致', pos.total === posList.length && pos.index >= 1 && pos.index <= pos.total,
    `第 ${pos.index} / 共 ${pos.total}（列表 ${posList.length}）`);
  const expectIdx = posList.findIndex(t => t.task_id === NT) + 1;
  ok('排序与待评列表逐位对齐（界面不会说错自己排第几）', pos.index === expectIdx && expectIdx > 0, `position=${pos.index} 列表=${expectIdx}`);
  ok('上一条/下一条指向列表里的邻居', pos.prev?.task_id === posList[expectIdx - 2]?.task_id
    && pos.next?.task_id === posList[expectIdx]?.task_id,
    `prev=${show(pos.prev?.task_id?.slice(0, 6))} next=${show(pos.next?.task_id?.slice(0, 6))}`);
  ok('还剩几项没评完按同口径数出来（不含本条）', pos.open_left === posList.filter(t => t.task_id !== NT
    && ['pending', 'in_progress', 'needs_recheck'].includes(t.status)).length, `open_left=${show(pos.open_left)}`);
  const openIds = posList.filter(t => t.task_id !== NT && ['pending', 'in_progress', 'needs_recheck'].includes(t.status)).map(t => t.task_id);
  ok('「跳到下一个未评」指向列表里第一个还没评完的（本条之后优先）',
    openIds.length === 0 ? pos.next_open === null : openIds.includes(pos.next_open?.task_id), `next_open=${show(pos.next_open?.task_id?.slice(0, 6))}`);
  const posGuest = await ec.f_e3.get(`/api/review/task/${NT}`);
  ok('越权读任务时连位置一起被拒（不泄露别人的工作量）', posGuest.status === 404);
}

/* ================= 6. 实质修改 → 需重评 ================= */
head('6. 材料实质修改：已提交的自动转为"需重评"');
const pidOf = async seq => (await admin.get(`/api/projects?batch_id=${batchId}`)).data.projects.find(p => p.recommend_seq === seq).id;
{
  const pid = await pidOf(1);
  const mats = await admin.get(`/api/materials?project_id=${pid}&batch_id=${batchId}`);
  const list = mats.data.materials || [];
  const target = list.find(m => m.kind === 'application');
  ok('管理员可读该评审材料清单', !!target, `n=${list.length}`);
  const fd = new FormData();
  fd.append('file', new Blob([pdfOf(PROJ[0], 'application')], { type: 'application/pdf' }), `${folderOf(PROJ[0])}-申报书-v2.pdf`);
  fd.append('change_type', 'substantive');
  fd.append('note', '创新点章节实质修改');
  const up = await admin.form(`/api/materials/${target.id}/versions`, fd);
  ok('上传新版本（实质修改）', up.status === 200 && up.data.ver_no >= 2, `ver=${show(up.data.ver_no)}`);
  const vers = (await admin.get(`/api/materials/${target.id}/versions`)).data.versions;
  const savedName = vers.find(v => v.ver_no === up.data.ver_no)?.file_name;
  ok('中文文件名入库不被解码成乱码', savedName === `${folderOf(PROJ[0])}-申报书-v2.pdf`, show(savedName));
  ok('已提交该评审对象的两条任务同时转为需重评', up.data.recheck?.count === 2, `recheck=${show(up.data.recheck?.count)}`);

  /* 口径一致性：需重评的旧分只能算留痕，不能算"已评完"，否则过程稿与一键导出会把过期分数当结果 */
  const liveRc = await admin.get(`/api/summary/live?batch_id=${batchId}`);
  const rcRow = (liveRc.data.rows || []).find(r => r.recommend_seq === 1);
  ok('需重评的旧分不计入有效分进度', rcRow && rcRow.submitted === 0 && rcRow.assigned === 2,
    `submitted=${show(rcRow?.submitted)}/${show(rcRow?.assigned)}`);
  ok('需重评的评委出现在未评名单里', (rcRow?.pending_experts || []).length === 2, show(rcRow?.pending_experts));
  ok('格子仍显示旧分并标注为需重评', (rcRow?.cells || []).filter(c => c.state === 'recheck' && c.total !== null).length === 2,
    show((rcRow?.cells || []).map(c => [c.expert, c.state, c.total])));

  const t1 = await ec.f_e1.get(`/api/review/tasks?batch_id=${batchId}`);
  const rc = (t1.data.tasks || []).find(x => x.status === 'needs_recheck');
  ok('专家侧看到"需重评"', !!rc && rc.recommend_seq === 1, show((t1.data.tasks || []).map(x => [x.recommend_seq, x.status])));
  const fix = await ec.f_e1.post(`/api/review/task/${rc.task_id}/submit`, { total_score: 84, overall_opinion: '按新版材料复核' }, { rid: 's-recheck' });
  ok('重评提交后状态为已重提', fix.status === 200 && (await ec.f_e1.get(`/api/review/tasks?batch_id=${batchId}`))
    .data.tasks.find(x => x.task_id === rc.task_id)?.status === 'resubmitted', `status=${fix.status}`);
}

/* ================= 6b. 变更性质决定旧分是否有效（2026-10-22 深审实测到的 P1） =================
 * 反例是这么发生的：专家交了 88 分 → 管理员给这项评审对象**补一份附件**（界面明确写"补充附件，不触发重评"）
 * → 那条材料的版本号 +1 → 旧判据只看"版本集一字不差与否"，于是这 88 分从汇总里消失
 * （used_count 1→0、快照均分变空），而任务状态仍是「已提交」、催办名单不点他、专家端也不说要让他人重评。
 * 现在判据看的是**提交之后有没有实质修改 / 评过的材料有没有被移出**，补挂与补充都不挤掉分数。
 * 四段判据先用纯函数逐条钉住（分支多、且"说不清"那一支在端到端里造不出来），再用真接口验一遍链路接通。 */
head('6b. 材料补挂/补充不作废旧分；实质修改与移除仍作废（判据唯一出处 versionSetDrift）');
{
  const { versionSetDrift } = await import('../server/services/summary.mjs');
  const V = (mid, ver, ct) => ({ material_id: mid, ver_no: ver, change_type: ct });
  const M = new Map();                      // 纯函数用例不需要真实 id，写成可读的名字
  const okCase = (name, sub, cur, vers, expectNull) => {
    const got = versionSetDrift(sub, cur, vers);
    ok(name, expectNull ? got === null : !!got, got || '(无差异)');
    return got;
  };
  okCase('① 版本集完全一致 → 仍计入', { a: 1, b: 1 }, { a: 1, b: 1 },
    [V('a', 1, 'initial'), V('b', 1, 'initial')], true);
  okCase('② 提交之后只有补充（supplement）→ 仍计入', { a: 1, b: 1 }, { a: 1, b: 2 },
    [V('a', 1, 'initial'), V('b', 1, 'initial'), V('b', 2, 'supplement')], true);
  okCase('③ 提交之后补挂一份新材料（initial）→ 仍计入', { a: 1 }, { a: 1, c: 1 },
    [V('a', 1, 'initial'), V('c', 1, 'initial')], true);
  okCase('④ 中间那版是实质修改、当前版又是补充 → 作废（不能只看当前版的类型）', { a: 1 }, { a: 3 },
    [V('a', 1, 'initial'), V('a', 2, 'substantive'), V('a', 3, 'supplement')], false);
  okCase('⑤ 专家评过的那份材料被移出清单 → 作废', { a: 1, b: 1 }, { a: 1 },
    [V('a', 1, 'initial'), V('b', 1, 'initial')], false);
  okCase('⑥ 版本号对不上却查不到中间任何一版（历史不完整）→ 保守作废，宁缺不错', { a: 1 }, { a: 5 }, [], false);
  const r4 = versionSetDrift({ a: 1 }, { a: 3 }, [V('a', 1, 'initial'), V('a', 2, 'substantive')]);
  const r5 = versionSetDrift({ a: 1, b: 1 }, { a: 1 }, [V('a', 1, 'initial'), V('b', 1, 'initial')]);
  ok('⑦ 两类作废给的是两句不同的中文原因（管理员要知道是"要重评"还是"材料被撤了"）',
    /实质更新/.test(String(r4)) && /移出/.test(String(r5)), `${r4} ｜ ${r5}`);

  /* 接通到真实链路：拿刚重评完的那项评审对象（seq 1，李慧敏那份 84 分此刻是有效分）补一次附件 */
  const pid1 = await pidOf(1);
  const before = (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data.rows.find(r => r.recommend_seq === 1);
  const annex = (await admin.get(`/api/materials?project_id=${pid1}&batch_id=${batchId}`)).data.materials.find(m => m.kind === 'annex');
  const fd = new FormData();
  fd.append('file', new Blob([pdfOf(PROJ[0], 'annex')], { type: 'application/pdf' }), `${folderOf(PROJ[0])}-附件-补充.pdf`);
  fd.append('change_type', 'supplement');
  fd.append('note', '补一份获奖证明扫描件');
  const upSup = await admin.form(`/api/materials/${annex.id}/versions`, fd);
  ok('补充附件上传成功且不触发重评', upSup.status === 200 && Number(upSup.data.recheck?.count) === 0,
    `ver=${show(upSup.data.ver_no)} recheck=${show(upSup.data.recheck?.count)}`);
  const after = (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data.rows.find(r => r.recommend_seq === 1);
  ok('补充之后有效分个数与均分一字不变（旧行为是 1→0、均分变空）',
    after && before && Number(after.used_count) === Number(before.used_count)
    && Number(after.submitted) === Number(before.submitted) && String(after.live_avg) === String(before.live_avg),
    `used ${show(before?.used_count)}→${show(after?.used_count)}，submitted ${show(before?.submitted)}→${show(after?.submitted)}，均分 ${show(before?.live_avg)}→${show(after?.live_avg)}`);
  ok('补充之后没有新增"不计入"的格子', Number(after?.stale ?? 0) === Number(before?.stale ?? 0),
    `stale ${show(before?.stale)}→${show(after?.stale)}`);
  /* 专家侧同一件事的另一种表述：补挂之后**不该**再看到"你的评分对应旧材料版本"（旧代码就是在这里一起骗人） */
  const seq1Task = ((await ec.f_e1.get(`/api/review/tasks?batch_id=${batchId}`)).data.tasks || []).find(x => x.recommend_seq === 1);
  const sheetAfterSup = await ec.f_e1.get(`/api/review/task/${seq1Task?.task_id}`);
  ok('补充之后专家端的 stale 仍为假（旧判据在这里会误报"评分对应旧材料版本"）',
    sheetAfterSup.status === 200 && sheetAfterSup.data?.stale === false,
    `stale=${show(sheetAfterSup.data?.stale)} task=${show(seq1Task?.status)}`);
  /* 反向对照：同一项评审对象再来一次**实质修改**，旧分必须立刻不计入、任务转需重评（放宽不许过头） */
  const app = (await admin.get(`/api/materials?project_id=${pid1}&batch_id=${batchId}`)).data.materials.find(m => m.kind === 'application');
  const fd2 = new FormData();
  fd2.append('file', new Blob([pdfOf(PROJ[0], 'application')], { type: 'application/pdf' }), `${folderOf(PROJ[0])}-申报书-v3.pdf`);
  fd2.append('change_type', 'substantive');
  fd2.append('note', '探针：再来一次实质修改');
  const upSub2 = await admin.form(`/api/materials/${app.id}/versions`, fd2);
  const after2 = (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data.rows.find(r => r.recommend_seq === 1);
  /* 格子状态是 'recheck'（需要重评）而不是 'excluded'（不计入但有分），所以这里看 used_count 与 state，
     不能看 row.stale——那个字段只数 excluded 的格子（与第 6 段同一口径）。 */
  ok('实质修改之后旧分立刻不计入（判据没有被放宽过头）',
    upSub2.status === 200 && Number(upSub2.data.recheck?.count) >= 1
    && Number(after2?.used_count) === 0 && Number(after2?.submitted) === 0
    && (after2?.cells || []).every(c => c.state !== 'ok'),
    `used=${show(after2?.used_count)} submitted=${show(after2?.submitted)} recheck=${show(upSub2.data.recheck?.count)} states=${show((after2?.cells || []).map(c => c.state))}`);
  /* 专家端那句提示也走同一条判据：`stale` 必须为真、原因由服务端下发（界面不许自己写结论）。
     这条同时是"界面依赖服务端字段不许退化"的一处取证——少了它，专家看到的就是界面猜的一句话。
     任务号现查（第 6 段的 `rc` 在它自己的块级作用域里，这里取不到）。 */
  const myTasks = (await ec.f_e1.get(`/api/review/tasks?batch_id=${batchId}`)).data.tasks || [];
  const myRow1 = myTasks.find(x => x.recommend_seq === 1);
  const sheetMine = await ec.f_e1.get(`/api/review/task/${myRow1?.task_id}`);
  ok('专家端工作台的 stale 与 stale_reason 由服务端同一条判据给出',
    myRow1?.status === 'needs_recheck' && sheetMine.status === 200 && sheetMine.data?.stale === true
    && /实质更新/.test(String(sheetMine.data?.stale_reason || '')),
    `task=${show(myRow1?.status)} stale=${show(sheetMine.data?.stale)} reason=${String(sheetMine.data?.stale_reason || '').slice(0, 30)}`);
}

/* ================= 7. 材料不可下载（硬约束） ================= */
head('7. 材料只能在线预览，技术上不可下载');
{
  const pid = (await admin.get(`/api/projects?batch_id=${batchId}`)).data.projects[0].id;
  const ms = await admin.get(`/api/materials?project_id=${pid}&batch_id=${batchId}`);
  const ver = (await admin.get(`/api/materials/${ms.data.materials[0].id}/versions`)).data.versions[0];
  const tok = await admin.get(`/api/materials/versions/${ver.id}/preview-token`);
  ok('管理员预览票据 download 恒为 false', tok.status === 200 && tok.data.download === false);
  const stream = await admin.raw(`/api/materials/stream/${ver.id}?t=${encodeURIComponent(tok.data.token)}`);
  const cd = stream.headers.get('content-disposition') || '';
  ok('响应头为 inline，无 attachment', stream.status === 200 && /^inline/i.test(cd), cd.slice(0, 40));
  const noTok = await admin.raw(`/api/materials/stream/${ver.id}`);
  ok('无票据直接取流被拒', noTok.status === 403, `status=${noTok.status}`);

  const et = await ec.f_e3.get(`/api/materials/versions/${ver.id}/preview-token`);
  ok('未被分配的专家申请预览被拒', et.status === 403, `status=${et.status} msg=${String(et.data.message).slice(0, 24)}`);
  const e1tok = (await ec.f_e1.get(`/api/materials/versions/${ver.id}/preview-token`)).data.token;
  ok('分配的专家可取预览票据', !!e1tok);
  const swap = await ec.f_e1.raw(`/api/materials/stream/ffffffffffffffffffffffffffffffff?t=${encodeURIComponent(e1tok)}`);
  ok('票据与材料版本绑定，换个版本 id 就取不到', swap.status === 403, `status=${swap.status}`);
  const forged = await ec.f_e1.raw(`/api/materials/stream/${ver.id}?t=${encodeURIComponent('a'.repeat(40))}`);
  ok('伪造票据被拒', forged.status === 403, `status=${forged.status}`);
  const viaCookie = await ec.f_e3.raw(`/api/materials/stream/${ver.id}`);
  ok('只带登录会话、无票据也取不到内容', viaCookie.status === 403, `status=${viaCookie.status}`);
}

/* ================= 8. ⑦ 实时评分 / 过程稿 / 一键结果 / 汇总 ================= */
head('8. ⑦ 实时评分 → 过程稿导出 → 评完一键导出 → 快照锁定');
{
  const live = await admin.get(`/api/summary/live?batch_id=${batchId}`);
  ok('实时评分无需等专家评完', live.status === 200 && (live.data.rows || []).length === 5, `rows=${live.data.rows?.length}`);
  ok('未评完时 complete=false 并统计进度', live.data.stats?.complete === false
    && live.data.stats.tasks_expected === 11 && live.data.stats.tasks_submitted < 11,
    `${live.data.stats?.tasks_submitted}/${live.data.stats?.tasks_expected}`);
  ok('实时表带评委名单与逐人格子', (live.data.experts || []).length >= 4 && (live.data.rows || []).every(r => Array.isArray(r.cells)),
    `experts=${live.data.experts?.length}`);

  const draft = await admin.get(`/api/export/live-scores?batch_id=${batchId}`);
  ok('过程稿导出 200', draft.status === 200 && draft.ct.includes('spreadsheet'), `ct=${draft.ct}`);
  const dwb = XLSX.read(draft.data, { type: 'buffer' });
  ok('过程稿结构：实时评分第一张（打开即见）、未评完清单、说明在末张',
    dwb.SheetNames.join('+') === '实时评分+未评完清单+说明', show(dwb.SheetNames));
  const noteTxt = XLSX.utils.sheet_to_json(dwb.Sheets['说明'], { header: 1 }).flat().map(String).join('|');
  ok('末张「说明」写明未完成', /未完成|过程稿|草稿/.test(noteTxt), noteTxt.slice(0, 60));
  const scoreSheet = dwb.SheetNames.find(n => /实时/.test(n));
  const cellTxt = XLSX.utils.sheet_to_json(dwb.Sheets[scoreSheet], { header: 1 }).flat().map(String).join('|');
  ok('未评的格子如实写"未评"', /未评/.test(cellTxt), cellTxt.slice(0, 50));

  const notFinal = await admin.get(`/api/export/final?batch_id=${batchId}`);
  ok('未评完时一键结果被拒 409', notFinal.status === 409 && notFinal.data.error === 'REVIEW_NOT_COMPLETE',
    `status=${notFinal.status} error=${show(notFinal.data.error)}`);
  ok('409 里点名还差谁', /缺|未评/.test(String(notFinal.data.message || '')), String(notFinal.data.message || '').slice(0, 60));

  /* 其余评委把剩下的任务评完（只输总分） */
  for (const key of ['f_e1', 'f_e2', 'f_e3', 'f_e4']) {
    const tk = await ec[key].get(`/api/review/tasks?batch_id=${batchId}`);
    const open = (tk.data.tasks || []).filter(t => ['pending', 'in_progress', 'needs_recheck'].includes(t.status));
    if (process.env.FLOW_DEBUG) console.log(`  · ${key} open=${JSON.stringify(open.map(t => t.recommend_seq))}`);
    let i = 0;
    for (const t of open) {
      const base = { f_e1: 85, f_e2: 88, f_e3: 79, f_e4: 92 }[key];
      const r = await ec[key].post(`/api/review/task/${t.task_id}/submit`,
        { total_score: base - (i % 3) * 7, overall_opinion: `${key} 第 ${i + 1} 份`, acknowledged: true }, { rid: `fin-${key}-${t.task_id}` });
      if (r.status !== 200) ok(`${key} 提交第 ${t.recommend_seq} 项`, false, `status=${r.status} ${String(r.data.message).slice(0, 40)}`);
      i += 1;
    }
  }
  const live2 = await admin.get(`/api/summary/live?batch_id=${batchId}`);
  ok('全部评完后 complete=true', live2.data.stats?.complete === true,
    `${live2.data.stats?.tasks_submitted}/${live2.data.stats?.tasks_expected} 未完成评审对象=${show(live2.data.stats?.unfinished_projects)}`);

  const fin = await admin.get(`/api/export/final?batch_id=${batchId}`);
  ok('一键导出评审结果 200', fin.status === 200 && fin.ct.includes('spreadsheet'), `status=${fin.status}`);
  const fwb = XLSX.read(fin.data, { type: 'buffer' });
  ok('结果 = 实时评分 / 评分明细与意见 / 说明 三张表（排名与等级已并进实时评分）',
    fwb.SheetNames.join('+') === '实时评分+评分明细与意见+说明', show(fwb.SheetNames));
  const lsheet2 = XLSX.utils.sheet_to_json(fwb.Sheets['实时评分'], { header: 1, defval: '' });
  const lh2 = (lsheet2[0] || []).map(String);
  ok('实时评分一张表看得全：所在分组 + 组内排名 + 总排名 + 档位',
    ['所在分组', '组内排名', '总排名', '档位'].every(n => lh2.includes(n)), lh2.slice(-7).join('|'));
  const iT2 = lh2.indexOf('总排名'), iG2 = lh2.indexOf('组内排名');
  const body2 = lsheet2.slice(1).filter(r => String(r[1] ?? '') !== '');
  const tr2 = body2.map(r => Number(r[iT2])).filter(n => Number.isFinite(n));
  ok('总排名的分母是整届（5 项排出 1…K），组内排名各桶各自从 1 起',
    tr2.length > 0 && Math.min(...tr2) === 1 && Math.max(...tr2) <= 5
    && [...new Set(body2.map(r => String(r[2])))].every(g => {
      const gr = body2.filter(r => String(r[2]) === g).map(r => Number(r[iG2])).filter(Number.isFinite);
      return gr.length === 0 || Math.min(...gr) === 1;
    }), `总名次=${show(tr2.sort((a, b) => a - b))} 分组=${show([...new Set(body2.map(r => String(r[2])))])}`);
  const iG3 = lh2.indexOf('所在分组'), iA3 = lh2.indexOf('实时均分');
  const gs3 = body2.map(r => String(r[iG3]));
  const segs3 = [...new Set(gs3)];
  const desc3 = segs3.every(g => {
    const avgs = body2.filter((r, i) => gs3[i] === g).map(r => { const v = Number(r[iA3]); return Number.isFinite(v) ? v : -1; });
    return avgs.every((v, i) => i === 0 || v <= avgs[i - 1]);
  });
  ok('打开就是评审顺序：同组的行段内连续、组内实时均分从高到低',
    segs3.length >= 2 && gs3.join('|') === segs3.flatMap(g => gs3.filter(x => x === g)).join('|') && desc3,
    `分组「${segs3.join(' / ')}」· 组内降序=${desc3}`);

  const run = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'plain_avg', drop_high: 0, drop_low: 0 }, { rid: 'run-1' });
  ok('生成汇总快照', run.status === 200 && run.data.snapshot_id, `rows=${show(run.data.rows)} seq=${show(run.data.seq_no)}`);
  const rowsSnap = await admin.get(`/api/summary/snapshot/${run.data.snapshot_id}`);
  const snapRows = rowsSnap.data.rows || [];
  const avg1 = snapRows.find(r => r.recommend_seq === 1)?.avg_total;
  const live1 = (live2.data.rows || []).find(r => r.recommend_seq === 1)?.live_avg;
  ok('快照均分与实时均分一致', Math.abs(Number(avg1) - Number(live1)) < 0.001, `快照=${show(avg1)} 实时=${show(live1)}`);
  ok('快照覆盖全部 5 项评审对象并按均分排名', snapRows.length === 5 && snapRows.every(r => r.rank_no !== null && r.rank_no !== undefined),
    `n=${snapRows.length} ranks=${show(snapRows.map(r => r.rank_no))}`);

  const badCfg = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'trim_avg' }, { rid: 'run-bad' });
  ok('非法汇总策略被中文拦下（不再是数据库约束 500）', badCfg.status === 400 && /汇总策略/.test(String(badCfg.data.message)),
    `status=${badCfg.status} ${String(badCfg.data.message).slice(0, 40)}`);
  const badDrop = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'drop_high_low', drop_high: -1 }, { rid: 'run-baddrop' });
  ok('去高低个数越界同样拦下', badDrop.status === 400 && /整数/.test(String(badDrop.data.message)), `status=${badDrop.status}`);

  const lock = await admin.post(`/api/summary/snapshot/${run.data.snapshot_id}/lock`, {});
  ok('锁定快照', lock.status === 200, `status=${lock.status}`);
  const fd = new FormData();
  fd.append('file', new Blob([pdfOf(PROJ[0], 'application')], { type: 'application/pdf' }), `${folderOf(PROJ[0])}-申报书-v3.pdf`);
  fd.append('change_type', 'substantive'); fd.append('note', '锁定后试图更新材料');
  const upd = await admin.form(`/api/materials/${(await admin.get(`/api/materials?project_id=${(await admin.get(`/api/projects?batch_id=${batchId}`)).data.projects[0].id}&batch_id=${batchId}`)).data.materials[0].id}/versions`, fd);
  ok('锁定后材料更新被拒', upd.status === 409, `status=${upd.status} ${String(upd.data.message).slice(0, 30)}`);
  const cm = await uploadMaterial(zip(entriesOf(PROJ[0], 'annex')), '锁定后材料包.zip');
  ok('锁定后材料导入同样被拒', cm.status === 409, `status=${cm.status}`);

  const badUnlock = await admin.post(`/api/summary/snapshot/${run.data.snapshot_id}/unlock`, { reason: '' });
  ok('解锁必须填写原因', badUnlock.status === 400);
  const unl = await admin.post(`/api/summary/snapshot/${run.data.snapshot_id}/unlock`, { reason: '补录一份佐证材料后重算' });
  ok('带原因可解锁重算', unl.status === 200, `status=${unl.status}`);
  /* N-7：阻断口径显式带 ack（换组后某评审对象评委数少，去 1 剩 1 属阻断级） */
  const run2 = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'drop_high_low', drop_high: 1, drop_low: 1, jury_ack: true }, { rid: 'run-2' });
  ok('换策略重算生成第 2 号快照', run2.status === 200 && run2.data.seq_no === 2, `seq=${show(run2.data.seq_no)}`);

  const rk = await admin.get(`/api/export/ranking?batch_id=${batchId}&snapshot_id=${run2.data.snapshot_id}`);
  ok('排名表导出 200', rk.status === 200 && rk.ct.includes('spreadsheet'), `status=${rk.status}`);
  const snapList = await admin.get(`/api/summary/snapshots/${batchId}`);
  ok('快照历史含 2 条', (snapList.data.snapshots || []).length === 2, `n=${snapList.data.snapshots?.length}`);
}

/* ================= 9. 收尾抽查 ================= */
head('9. 收尾抽查：审计、提醒、覆盖确认');
{
  for (const a of ['project.import', 'project.import_materials', 'assign.panel_set', 'assign.by_group', 'batch.status',
    'review.submit', 'review.withdraw', 'material.upload_version', 'summary.run', 'summary.lock', 'export.final']) {
    const one = await admin.get(`/api/audit?batch_id=${batchId}&action=${a}&size=5`);
    const rows = one.data.logs || one.data.rows || [];
    ok(`审计留痕：${a}`, rows.length > 0, `n=${rows.length} total=${show(one.data.total)}`);
  }

  /* —— 日志摘要与筛选（#109 第 7 条）：界面与导出读到的必须是同一句人话 —— */
  const allLog = await admin.get(`/api/audit?batch_id=${batchId}&size=50`);
  const logRows = allLog.data.logs || [];
  ok('每条留痕都带一句摘要（不再是 detail 的键值对）',
    logRows.length > 0 && logRows.every(r => typeof r.summary === 'string' && r.summary.length > 0),
    `样本="${String(logRows[0]?.summary).slice(0, 46)}"`);
  ok('摘要里不出现原始动作 key（英文 key 只留在"动作"列里给程序用）',
    !logRows.some(r => r.summary === r.action), show(logRows.filter(r => r.summary === r.action).map(r => r.action)));
  const impRow = logRows.find(r => r.action === 'project.import');
  ok('导入那条读起来是一句话：数字都在句子里',
    /新增 \d+ 项、跳过 \d+ 项、失败 \d+ 项/.test(String(impRow?.summary)), String(impRow?.summary).slice(0, 60));
  ok('动作分布按整个筛选条件统计（不是当前这一页的数字）',
    (allLog.data.facets?.actions || []).every(f => f.count <= Number(allLog.data.total))
    && (allLog.data.facets?.actions || []).reduce((a, f) => a + f.count, 0) <= Number(allLog.data.total),
    show((allLog.data.facets?.actions || []).slice(0, 3)));
  const page2 = await admin.get(`/api/audit?batch_id=${batchId}&size=5`);
  ok('换页不改变分布数字：分布与 total 同源于同一 WHERE',
    JSON.stringify(page2.data.facets?.actions?.slice(0, 1)) === JSON.stringify(allLog.data.facets?.actions?.slice(0, 1))
    && Number(page2.data.total) === Number(allLog.data.total),
    `page1=${show(allLog.data.total)} page2=${show(page2.data.total)}`);
  ok('时间跨度一起给出来（"这批记录是哪一段的"不用自己算）',
    !!allLog.data.facets?.first_at && !!allLog.data.facets?.last_at,
    `${show(allLog.data.facets?.first_at)} → ${show(allLog.data.facets?.last_at)}`);
  const auditXls = await admin.get(`/api/export/audit?batch_id=${batchId}`);
  const awb = auditXls.status === 200 ? XLSX.read(auditXls.data, { type: 'buffer' }) : null;
  const asheet = awb ? XLSX.utils.sheet_to_json(awb.Sheets[awb.SheetNames[0]], { header: 1, raw: false, defval: '' }) : [];
  ok('导出的日志表同样有"做了什么"列，内容与界面一致',
    asheet[0]?.includes('做了什么') && String(asheet[1]?.[asheet[0].indexOf('做了什么')] || '').length > 0,
    show(asheet[0]));
  const rb = await admin.post('/api/dashboard/remind', { batch_id: batchId });
  ok('全部评完后催办无可发对象（接口如实反馈而非静默）', rb.status === 200 || rb.status === 400,
    `status=${rb.status} sent=${show(rb.data.sent ?? rb.data.count)}`);

  const zipDup = zip([...entriesOf(PROJ[0]), { name: `${UNIT[1]}-高志远（副本）/${UNIT[1]}-高志远（副本）-申报书.pdf`, data: pdfOf(PROJ[0], 'application') }]);
  const pv = await previewMaterial(zipDup, '重名包.zip');
  const hit = (pv.data.rows || []).find(r => r.recommend_seq === 1);
  ok('近似文件夹不会把材料挂到别的项目', hit?.matched_folder?.name === folderOf(PROJ[0]), show(hit?.matched_folder));
  const unmatched = (pv.data.folders || []).filter(f => !f.matched);
  ok('另一个近似文件夹退回人工确认并说明原因', unmatched.every(f => /同一个评审对象|只接受一个文件夹|人工|核对/.test(String(f.unmatched_reason || ''))),
    show(unmatched.map(f => String(f.unmatched_reason || '').slice(0, 30))));

  const fdBad = new FormData();
  fdBad.append('file', new Blob([pdfOf(PROJ[0], 'application')], { type: 'application/zip' }), '申报书.pdf');
  fdBad.append('batch_id', batchId);
  const notZip = await admin.form('/api/projects/import-materials/preview', fdBad);
  ok('非 zip 上传被中文提示拦下', notZip.status === 400 && /zip/.test(String(notZip.data.message)), String(notZip.data.message).slice(0, 46));

  /* 合并导入（表 + 材料一起给）：命中库中已有评审对象时必须先由管理员给出覆盖决定 */
  const packBuf = zip([{ name: '成果信息汇总表.xlsx', data: sheetBuffer([rowOf(PROJ[0])]) }, ...entriesOf(PROJ[0])]);
  const fdPack = new FormData();
  fdPack.append('file', new Blob([packBuf], { type: 'application/zip' }), '合并包.zip');
  fdPack.append('batch_id', batchId);
  const noOw = await admin.form('/api/projects/import-package/commit', fdPack);
  ok('合并导入缺覆盖决定时先要求确认', noOw.status === 400 && /覆盖|处理方式/.test(String(noOw.data.message)), String(noOw.data.message).slice(0, 46));

  const fdPack2 = new FormData();
  fdPack2.append('file', new Blob([packBuf], { type: 'application/zip' }), '合并包.zip');
  fdPack2.append('batch_id', batchId);
  fdPack2.append('overwrite', 'none');
  const skipAll = await admin.form('/api/projects/import-package/commit', fdPack2);
  ok('选"跳过"后不新增不覆盖', skipAll.status === 200 && (skipAll.data.imported ?? 0) === 0,
    `imported=${show(skipAll.data.imported)} skipped=${show(skipAll.data.skipped)} status=${skipAll.status}`);
  const still = await admin.get(`/api/projects?batch_id=${batchId}`);
  ok('评审对象总数保持 5 项', (still.data.projects || []).length === 5, `n=${still.data.projects?.length}`);
}

head(`结果：通过 ${passed} / 失败 ${failed}`);
server.close();
await db.close?.();
rmrfRetry(TMP);
process.exit(failed ? 1 : 0);
