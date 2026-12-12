/**
 * 分步导入 + 派发前完整性校验验收（需求 §5.2 §5.3 / 任务 47）
 *
 * 一次性届次内按真实流程走一遍：
 *   ① 先导入成果信息汇总表（含「评审组」列 → 自动建组归组，此时评审对象无材料）
 *   ② 只导材料：分批上传 zip，多次可重复；未匹配上的材料必须显式报出来
 *   ③ 内容一致的重复上传不产生新版本（幂等）
 *   ④ 派发前完整性校验：缺材料 / 无名单 / 组内评审对象数越界 / 评委停用 一律阻断，
 *      回避冲突与正文缺失只提示；闸门拦下 /api/assign/by-group，补齐后放行
 * 结束后级联删除该届次。
 *
 * 用法：node scripts/check-readiness.mjs        （默认 127.0.0.1:8788 与本机演示库）
 *       PORT=8790 node scripts/check-readiness.mjs
 *       FIXTURE_DB=.fixture/review.db PORT=8791 STORAGE_DIR=.fixture/storage BACKUP_DIR=.fixture/backups \
 *         ADMIN_PW=<副本实例口令> node scripts/check-readiness.mjs      （影子副本，不动演示数据）
 */
import * as XLSX from 'xlsx';
import { ADMIN_PW } from './acceptance-cred.mjs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { zip } from '../server/lib/zip.mjs';

/* 夹具库：默认是开发实例那份；想完全不动演示数据，就设 FIXTURE_DB=<VACUUM INTO 出的副本> 并配同名实例的 PORT。
   为什么必须支持副本：本脚本走的是真接口链路——建一次性届次、导汇总表、分批上传材料包、配名单、
   启用评分模板、一键派发，最后由这里的 dropBatch/dropAccounts **直接开库连接删夹具**。
   默认那份就是本机演示库，等于每跑一次就绪验收就往演示数据里写一批再删一批；
   而"派发前完整性校验"这条产品口径恰恰要求看到真实在评数据，演示库一旦被这批夹具污染，
   后面所有打同一份库的脚本（panel / preview / exports / perf）都在测一份被改脏的数据。
   副本 = `VACUUM INTO` 一份库 + 拷一份 storage/，实例进程导 DB_FILE、脚本进程导 FIXTURE_DB，两边同一个 PORT。 */
const DB_FILE = process.env.FIXTURE_DB || fileURLToPath(new URL('../data/review.db', import.meta.url));
/* 本脚本会写库（接口写 + 收尾级联删夹具），两条路都跟着上面的 FIXTURE_DB 走，
   所以副本环境里要给**实例进程与脚本进程同一份**副本路径，否则会"脚本对着副本核对、实例还在写演示库"。
   材料落哪、备份落哪由实例进程的 STORAGE_DIR / BACKUP_DIR 决定（副本实例指到副本目录）。 */
if (!process.env.FIXTURE_DB) {
  console.warn('⚠ 未设 FIXTURE_DB，本脚本正在写真实演示库 data/review.db（影子副本跑法见 docs/05-开发与质量.md）');
  console.warn('  建议先 `node scripts/preflight.mjs --provision` 建副本并起独立端口实例，再按它给的 FIXTURE_DB / PORT / ADMIN_PW 跑本脚本。');
}
const dropBatch = id => {
  try {
    const raw = new DatabaseSync(DB_FILE);
    raw.exec('PRAGMA foreign_keys = ON');
    const n = raw.prepare('DELETE FROM batch WHERE id = ?').run(id).changes;
    raw.close();
    return n;
  } catch { return 0; }
};
/** 验收用的专家账号也一并清掉：专家账号是全局的，不随届次级联删除 */
const dropAccounts = ids => {
  try {
    const raw = new DatabaseSync(DB_FILE);
    raw.exec('PRAGMA foreign_keys = ON');
    const list = (ids || []).filter(Boolean);
    for (const id of list) {
      raw.prepare('DELETE FROM expert_profile WHERE account_id = ?').run(id);
      raw.prepare('DELETE FROM avoid_check_log WHERE expert_id = ?').run(id);
      raw.prepare('DELETE FROM account WHERE id = ?').run(id);
    }
    raw.close();
    return list.length;
  } catch { return 0; }
};

const BASE = `http://127.0.0.1:${process.env.PORT || 8788}`;
const TAG = String(Date.now()).slice(-6);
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
      const [kv] = s.split(';');
      const i = kv.indexOf('=');
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  return {
    json: async (p, opt = {}) => {
      const r = await send(p, { ...opt, body: opt.body ? JSON.stringify(opt.body) : undefined,
        headers: { ...(opt.body ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) } });
      return { status: r.status, data: await r.json().catch(() => null) };
    },
    form: async (p, fd) => {
      const r = await send(p, { method: 'POST', body: fd });
      return { status: r.status, data: await r.json().catch(() => null) };
    },
  };
}

const pdf = label => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R%% ${label}>>\n%%EOF\n`, 'utf8');
const HDR = ['单位推荐序号', '推荐成果名称', '成果完成人总人数', '第一完成人姓名', '第一完成人工号', '第一完成人手机号', '推荐单位', '类别代码', '评审组'];

function summaryWorkbook(rows) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HDR, ...rows]), '成果信息汇总表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}

const asForm = (buf, name, extra = {}) => {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/zip' }), name);
  fd.append('batch_id', batchId);
  for (const [k, v] of Object.entries(extra)) fd.append(k, String(v));
  return fd;
};

const admin = client();
const login = await admin.json('/api/auth/login', { method: 'POST', body: { login_name: 'admin', password: ADMIN_PW } });
ok('管理员登录', login.status === 200, String(login.status));

const created = await admin.json('/api/batches', { method: 'POST', body: {
  year: 2098, code: `RDY${TAG}`, name: `分步导入验收 ${TAG}`, level: '校级',
  review_start: '2098-01-05T09:00', review_end: '2098-02-05T18:00' } });
const batchId = created.data?.id || '';
ok('创建一次性届次（自动带评分模板草稿）', !!batchId, batchId);
if (!batchId) { console.log('无法继续：届次创建失败'); process.exit(1); }
process.on('exit', () => { dropBatch(batchId); });

/* ---------- ① 汇总表：三行评审对象，「评审组」列一次完成导入与分组 ---------- */
head('① 导入成果信息汇总表（含评审组列）');
const U1 = '某某大学电子工程学院', N1 = '张三';
const U2 = '计算机科学与技术学院', N2 = '李四';
const U3 = '某某大学经济与管理学院', N3 = '王五';
const rows = [
  [201, `${TAG}过程化考核评价改革`, 3, N1, 'T01', '13800000001', U1, '05', '就绪验收组'],
  [202, `${TAG}项目式课程改造`, 2, N2, 'T02', '13800000002', U2, '06', '就绪验收组'],
  [203, `${TAG}课程思政育人体系`, 1, N3, 'T03', '13800000003', U3, '11', '就绪验收组'],
];
const imp = await admin.form('/api/projects/import', (() => {
  const fd = new FormData();
  fd.append('file', new Blob([summaryWorkbook(rows)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'summary.xlsx');
  fd.append('batch_id', batchId); fd.append('dry_run', '0');
  return fd;
})());
ok('导入 3 项评审对象', imp.status === 200 && imp.data.imported === 3, JSON.stringify(imp.data.stats || imp.data.message || {}));

const plist = await admin.json(`/api/projects?batch_id=${batchId}`);
const bySeq = Object.fromEntries((plist.data.projects || []).map(p => [p.recommend_seq, p]));
ok('导入即按「评审组」列建组归组', (plist.data.projects || []).every(p => p.group_name === '就绪验收组'),
  (plist.data.projects || []).map(p => p.group_name).join(','));

const groups = await admin.json(`/api/groups?batch_id=${batchId}`);
const gid = (groups.data.groups || [])[0]?.id || '';
ok('自动新建的评审组可查', !!gid, groups.data.groups?.map(x => `${x.name}(${x.project_count}项)`).join(' / '));

/* 材料还没上传，此时只导材料不该报错；先验证"无项目"的届次有中文提示 */
const emptyBatch = await admin.json('/api/batches', { method: 'POST', body: {
  year: 2097, code: `RDYEMPTY${TAG}`, name: `空届次 ${TAG}`, level: '校级',
  review_start: '2097-01-05T09:00', review_end: '2097-02-05T18:00' } });
process.on('exit', () => { dropBatch(emptyBatch.data?.id); });
const earlyZip = zip([{ name: `${U1}-${N1}/${U1}-${N1}-申报书.pdf`, data: pdf('x') }]);
const noProj = await admin.form('/api/projects/import-materials/preview', (() => {
  const fd = new FormData();
  fd.append('file', new Blob([earlyZip], { type: 'application/zip' }), 'early.zip');
  fd.append('batch_id', emptyBatch.data?.id || '');
  return fd;
})());
ok('无评审对象时先导材料给出中文原因', noProj.status === 400 && /请先导入成果信息汇总表/.test(noProj.data?.message || ''), noProj.data?.message);

/* ---------- ② 材料分批导入：第一批 2 项 + 1 个未匹配文件夹 ---------- */
head('② 只导材料（第一批）');
const mkZip = list => zip(list.flatMap(([u, n, tag2, opts = {}]) => [
  ...(opts.noApp ? [] : [{ name: `${u}-${n}/${u}-${n}-申报书.pdf`, data: pdf(`${tag2}-app`) }]),
  ...(opts.noAnnex ? [] : [{ name: `${u}-${n}/${u}-${n}-附件.pdf`, data: pdf(`${tag2}-annex`) }]),
]));
const batch1 = mkZip([[U1, N1, 'b1'], [U2, N2, 'b2'], ['外国语学院', '赵六', 'ghost']]);

const pv1 = await admin.form('/api/projects/import-materials/preview', asForm(batch1, 'batch1.zip'));
const s1 = pv1.data?.summary || {};
ok('材料导入预览（只读、不落库）', pv1.status === 200 && s1.mode === 'materials_only', JSON.stringify(s1));
ok('预览按项目逐条给出挂接动作', (pv1.data.rows || []).length === 3, `${s1.projects_total} 项评审对象`);
ok('已匹配 2 个文件夹', s1.folders_matched === 2 && s1.will_attach === 2, `folders ${s1.folders_total}`);
ok('未匹配的多余材料显式报出', s1.unmatched_folders === 1
  && (pv1.data.unmatched_folders || []).some(f => /赵六/.test(f.name) && /未找到对应的项目/.test(f.unmatched_reason || '')),
  (pv1.data.unmatched_folders || []).map(f => f.unmatched_reason).join(' | ').slice(0, 60));
ok('无材料的项目被点名', s1.projects_without_material === 1
  && (pv1.data.rows || []).some(r => r.recommend_seq === 203 && !r.matched_folder));

const cm1 = await admin.form('/api/projects/import-materials/commit', asForm(batch1, 'batch1.zip'));
ok('第一批材料挂接成功', cm1.status === 200 && cm1.data.attached === 2 && cm1.data.versions === 4,
  `attached=${cm1.data?.attached} versions=${cm1.data?.versions} skipped=${cm1.data?.skipped}`);
ok('未匹配文件夹不落库', (cm1.data.unmatched_folders || []).length === 1, String(cm1.data?.unmatched_folders?.length));
const mats201 = await admin.json(`/api/materials?project_id=${bySeq[201].id}`);
ok('评审对象 201 两份材料都有当前版', (mats201.data.materials || []).every(m => m.current),
  (mats201.data.materials || []).map(m => `${m.kind}:v${m.current?.ver_no ?? '—'}`).join(','));

/* ---------- ③ 重复上传同一批：内容一致不新增版本 ---------- */
head('③ 同一批材料再次上传（幂等）');
const pv2 = await admin.form('/api/projects/import-materials/preview', asForm(batch1, 'batch1-again.zip'));
const acts = (pv2.data.rows || []).flatMap(r => (r.materials || []).map(m => m.action));
ok('重复内容判定为"无需新增"', pv2.status === 200 && acts.includes('unchanged') && pv2.data.summary.will_attach === 0,
  [...new Set(acts)].join(','));
const cm2 = await admin.form('/api/projects/import-materials/commit', asForm(batch1, 'batch1-again.zip'));
ok('重复提交不产生新版本', cm2.status === 200 && cm2.data.versions === 0 && cm2.data.unchanged === 2,
  `unchanged=${cm2.data?.unchanged} versions=${cm2.data?.versions}`);
const vers201 = await admin.json(`/api/materials/${(mats201.data.materials || [])[0].id}/versions`);
ok('版本链未被重复上传撑大', (vers201.data.versions || []).length === 1, `${vers201.data.versions?.length} 个版本`);

/* ---------- ④ 派发前完整性校验 ---------- */
head('④ 派发前完整性校验');
const rd1 = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const c1 = Object.fromEntries((rd1.data.checks || []).map(x => [x.key, x]));
ok('校验接口可用', rd1.status === 200 && rd1.data.stats.projects_total === 3, JSON.stringify(rd1.data.stats));
ok('缺材料 → 阻断', rd1.data.ok === false && !c1.materials.ok && c1.materials.level === 'block',
  c1.materials.problems?.map(p => `${p.recommend_seq}:${p.missing}`).join(' | '));
ok('无固定评委 → 阻断', !c1.group_panel?.ok && c1.group_panel?.level === 'block', c1.group_panel?.note || '');
ok('评分模板未启用 → 阻断', !c1.template.ok, c1.template.problems?.map(p => p.what).join('|'));
ok('阻断项汇总进 blocking 文案', (rd1.data.blocking || []).length >= 3, rd1.data.blocking.join('、'));

const mkExpert = async (login2, name, org) => {
  const r = await admin.json('/api/experts', { method: 'POST',
    body: { login_name: login2, name, org_name: org, discipline: '新工科', avoid_orgs: [] } });
  return r.data?.id;
};
const e1 = await mkExpert(`rdy_e1_${TAG}`, '验收甲', '清华大学');
const e2 = await mkExpert(`rdy_e2_${TAG}`, '验收乙', '哈尔滨工业大学');
const avoider = await mkExpert(`rdy_e3_${TAG}`, '验收丙', '某某大学经济与管理学院');
ok('建 3 位验收专家', !!e1 && !!e2 && !!avoider);
process.on('exit', () => { dropAccounts([e1, e2, avoider]); });

const blockedSync = await admin.json('/api/assign/by-group', { method: 'POST', body: { batch_id: batchId } });
ok('未通过校验时闸门拦下派发', blockedSync.status === 409 && blockedSync.data.error === 'DISPATCH_NOT_READY'
  && blockedSync.data.readiness?.stats?.materials_missing === 1, String(blockedSync.data.message || '').slice(0, 60));
ok('闸门响应带回完整校验报告', Array.isArray(blockedSync.data.readiness?.checks) && blockedSync.data.readiness.checks.length >= 8);

/* 材料分批到位：这一批只带主材料，附件下一批再补 */
const partial = mkZip([[U3, N3, 'b3part', { noAnnex: true }]]);
const cmP = await admin.form('/api/projects/import-materials/commit', asForm(partial, 'part.zip'));
ok('只含主材料的分批包照常挂接', cmP.status === 200 && cmP.data.attached === 1 && cmP.data.versions === 1,
  `attached=${cmP.data?.attached} versions=${cmP.data?.versions}`);
const rdP = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const cp = Object.fromEntries((rdP.data.checks || []).map(x => [x.key, x]));
const gap203 = (cp.materials.problems || []).find(x => x.recommend_seq === 203);
ok('分批导入后仍如实报缺哪一份', rdP.data.ok === false && !!gap203
  && gap203.missing === '教学成果奖申报书附件', `${cp.materials.problems?.length || 0} 项缺：${gap203?.missing || ''}`);

/* 名单一配、材料补齐、模板配好分档并启用 → 校验应转为通过 */
await admin.json(`/api/assign/groups/${gid}/experts`, { method: 'PUT', body: { expert_ids: [e1, e2, avoider] } });
const tplList = await admin.json(`/api/batches/${batchId}/templates`);
const tid = (tplList.data.templates || [])[0]?.id;
const conf = await admin.json(`/api/batches/${batchId}/templates/${tid}`, { method: 'PUT', body: {
  total_score: 100,
  indicators: (tplList.data.templates[0].indicators || []).map((x, i) => ({ ...x, max_score: 100, weight: [0.3, 0.3, 0.25, 0.15][i] })),
  bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 80, max: 89.99 }, { name: '一般', min: 70, max: 79.99 }, { name: '较差', min: 0, max: 69.99 }],
  rules: [{ key: 'min_spread', threshold: 6, action: 'warn', message: '极差不足' }],
} });
ok('补齐分档与区分度规则', conf.status === 200, JSON.stringify(conf.data?.message || '').slice(0, 40));
const act = await admin.json(`/api/batches/${batchId}/templates/${tid}/activate`, { method: 'POST', body: {} });
ok('启用评分模板', act.status === 200, JSON.stringify(act.data?.problems || act.data?.active || '').slice(0, 60));
const batch2 = mkZip([[U3, N3, 'b3', { noApp: true }]]);
const cm3 = await admin.form('/api/projects/import-materials/commit', asForm(batch2, 'batch2.zip'));
ok('第二批材料补齐最后一项', cm3.status === 200 && cm3.data.attached === 1 && cm3.data.versions === 1,
  `attached=${cm3.data?.attached} versions=${cm3.data?.versions}`);

const rd2 = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const c2 = Object.fromEntries((rd2.data.checks || []).map(x => [x.key, x]));
ok('材料齐 + 有名单 + 模板启用 → 通过', rd2.data.ok === true && rd2.data.blocking.length === 0,
  `阻断：${rd2.data.blocking.join('、') || '无'}`);
ok('回避冲突只提示不阻断', !c2.avoidance.ok && c2.avoidance.level === 'warn' && rd2.data.ok === true,
  c2.avoidance.problems?.map(p => `${p.recommend_seq}×${p.expert}`).join(','));
ok('应派任务数 = 评审对象数 × 评委数', rd2.data.stats.tasks_expected === 9,
  String(rd2.data.stats.tasks_expected));

/* 组内评审对象数越界与停用账号应立即转为阻断 */
await admin.json(`/api/groups/${gid}`, { method: 'PATCH', body: { min_projects: 5 } });
const rd3 = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const c3 = Object.fromEntries((rd3.data.checks || []).map(x => [x.key, x]));
ok('组内评审对象数低于下限 → 阻断', !c3.group_limits.ok && rd3.data.ok === false,
  c3.group_limits.problems?.map(p => `${p.group}:${p.why}`).join('|'));
await admin.json(`/api/groups/${gid}`, { method: 'PATCH', body: { min_projects: 3 } });

await admin.json(`/api/experts/${e2}/status`, { method: 'POST', body: { status: 'disabled' } });
const rd4 = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const c4 = Object.fromEntries((rd4.data.checks || []).map(x => [x.key, x]));
ok('名单内评委被停用 → 阻断', !c4.panel_accounts.ok && rd4.data.ok === false,
  c4.panel_accounts.problems?.map(p => `${p.expert}:${p.why}`).join('|'));
const blocked2 = await admin.json('/api/assign/by-group', { method: 'POST', body: { batch_id: batchId } });
ok('停用评委时单组派发同样被拦下', blocked2.status === 409, String(blocked2.data?.message || '').slice(0, 48));
await admin.json(`/api/experts/${e2}/status`, { method: 'POST', body: { status: 'active' } });

/* ---------- ⑤ 校验通过后派发，且按组范围校验可单独使用 ---------- */
head('⑤ 派发与按组范围校验');
const synced = await admin.json('/api/assign/by-group', { method: 'POST', body: { batch_id: batchId } });
ok('校验通过后一键派发成功', synced.status === 200 && synced.data.assigned === 8 && synced.data.skipped === 1,
  `assigned=${synced.data?.assigned} skipped=${synced.data?.skipped}`);
const hit = (synced.data.results || []).flatMap(x => x.skipped || []).find(x => /回避/.test(x.reason || ''));
ok('命中回避的「评审对象×专家」自动跳过并留痕', !!hit, String(hit?.reason || '').slice(0, 40));

const scoped = await admin.json(`/api/projects/readiness?batch_id=${batchId}&group_id=${gid}`);
ok('按组范围校验只统计本组评审对象', scoped.status === 200 && scoped.data.scoped === true
  && scoped.data.stats.projects_total === 3 && scoped.data.ok === true, JSON.stringify(scoped.data.stats));

const after = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
ok('派发后已派任务数入账', after.data.stats.tasks_dispatched === 8, String(after.data.stats.tasks_dispatched));

console.log(`\n分步导入与派发前校验验收：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
