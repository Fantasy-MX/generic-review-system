/**
 * 变更专项测试（资深测试视角）：派发前完整性校验 · 实时评分 · 档位服务端派生 · 材料分步导入
 *
 * 分四层覆盖，全部跑在一次性临时库上，绝不碰开发库：
 *   L1 单元：回避判定纯函数矩阵（A/B/C/D 四类依据 + 归一化 + 空值安全）
 *   L2 边界/异常：八项阻断逐条单独翻转、跨届次 group_id、材料被移除、账号停用、
 *                 非专家账号进名单、时间倒挂、模板启用但无分档、空组、非 zip、缺匹配键、文件夹抢占
 *   L3 集成：闸门与派发/名单调整/材料更新的联动，liveScores 三态与"按组过滤列一致"，
 *            submitMany 以服务端分档为准，导出门禁（过程稿 / 一键结果）
 *   L4 回归护栏：校验零副作用（不写回避留痕、不建半成品任务）、重复导入幂等
 *
 * 用法：node scripts/test-gate-live.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-gate-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'gate.db');
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.STORAGE_DRIVER = 'local';
process.env.AUTH_SECRET = 'gate-test-secret';
process.env.PORT = String(19100 + (process.pid % 800));

/* 关键：服务层模块必须"设完环境变量再动态 import"。
   ESM 的静态 import 会被提前求值——曾经因为顶部静态引了 avoidance.mjs（它带 db/config），
   config 在环境变量生效前就按开发库解析，测试数据直接写进了 data/review.db。
   下面这道硬闸保证同类事故不可能再发生：库文件或存储目录不在临时目录里就立刻退出。 */
const { zip } = await import('../server/lib/zip.mjs');
const { evaluateAvoidance } = await import('../server/services/avoidance.mjs');
const config = (await import('../server/config.mjs')).default;
const outside = p => !path.resolve(p || '').startsWith(path.resolve(TMP));
if (outside(config.db.file) || outside(config.storage.dir)) {
  console.error(`\n\x1b[31m✗ 安全闸：测试库/存储不在临时目录内，已中止（db=${config.db.file} storage=${config.storage.dir}）\x1b[0m`);
  process.exit(1);
}

const { createApp } = await import('../server/app.mjs');
const { migrate, db } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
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

function client() {
  let cookie = '';
  const call = async (method, p, body, { form, headers = {}, rid } = {}) => {
    const opt = { method, headers: { ...headers } };
    if (cookie) opt.headers.Cookie = cookie;
    if (rid) opt.headers['X-Request-Id'] = rid;
    if (form) opt.body = form;
    else if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, opt);
    const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of sc) cookie = c.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, ct, headers: res.headers };
  };
  return {
    get: p => call('GET', p),
    post: (p, b, o = {}) => call('POST', p, b, o),
    put: (p, b) => call('PUT', p, b),
    patch: (p, b) => call('PATCH', p, b),
    del: (p, b) => call('DELETE', p, b),
    form: (p, fd, o = {}) => call('POST', p, undefined, { form: fd, ...o }),
    login: async (login_name, password) => call('POST', '/api/auth/login', { login_name, password }),
  };
}

const pdf = label => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R%% ${label}>>\n%%EOF\n`, 'utf8');
const inList = (arr, v) => (arr || []).includes(v);

/* ================= L1 单元：回避判定纯函数 ================= */
head('L1 回避判定 evaluateAvoidance（纯函数矩阵）');
{
  const P = (units, members) => ({ units, members });
  const E = (name, login, ep) => ({ expert: { name, login_name: login }, ep });
  const A = evaluateAvoidance(P(['某某大学'], [{ name: '张三', staffNo: 'T01', unit: '某某大学' }]), E('张三', 'T01', { org_name: '北京大学' }), 'p1');
  ok('A 类：工号命中完成人即拦截', !A.passed && A.reasons[0].type === 'A', A.reasons[0]?.reason);
  const A2 = evaluateAvoidance(P(['某某大学'], [{ name: '李四', staffNo: 'T02', unit: 'x' }]), E('李四', 'other', { org_name: '北京大学' }), 'p1');
  ok('A 类：工号不同但姓名一致也拦截', !A2.passed && A2.reasons.some(r => r.type === 'A'));
  const B = evaluateAvoidance(P(['某某大学空间科学与技术学院'], []), E('王五', 'T05', { org_name: '某某大学空间科学与技术学院', avoid_orgs: [] }), 'p1');
  ok('B 类：专家单位与评审对象单位完全一致即拦截', !B.passed && B.reasons.some(r => r.type === 'B'), B.reasons[0]?.reason?.slice(0, 30));
  const B2 = evaluateAvoidance(P(['某某大学'], []), E('王五', 'T05', { org_name: '某某大学空间科学与技术学院', avoid_orgs: [] }), 'p1');
  ok('B 类：评审对象单位是专家单位的上级（互相包含）同样拦截', !B2.passed && B2.reasons.some(r => r.type === 'B'));
  const B3 = evaluateAvoidance(P(['某某大学空间学院'], []), E('王五', 'T05', { org_name: '某某大学空间科学与技术学院', avoid_orgs: [] }), 'p1');
  ok('边界：两侧互不包含的近似单位名不误拦（只按包含/相等判定）', B3.passed, JSON.stringify(B3.reasons));
  const C = evaluateAvoidance(P(['甲学院'], []), E('赵六', 'T06', { org_name: '乙学院', avoid_orgs: [' 甲 学院 '] }), 'p1');
  ok('C 类：登记的回避单位去空格后命中', !C.passed && C.reasons.some(r => r.type === 'C'));
  const D = evaluateAvoidance(P(['甲学院'], []), E('钱七', 'T07', { org_name: '乙学院', avoid_orgs: [], avoid_projects: ['p1'] }), 'p1');
  ok('D 类：显式回避清单命中', !D.passed && D.reasons.some(r => r.type === 'D'));
  const OK = evaluateAvoidance(P(['甲学院'], [{ name: '孙八', staffNo: 'T08', unit: '丙' }]), E('周九', 'T09', { org_name: '乙学院', avoid_orgs: ['丁学院'] }), 'p1');
  ok('无任何命中时判为通过', OK.passed && OK.reasons.length === 0);
  ok('边界：专家档案缺失不误拦', evaluateAvoidance(P(['甲'], []), { expert: null, ep: null }, 'p1').passed);
  ok('边界：单位为空串不产生"空包含空"的假命中', evaluateAvoidance(P(['', null], []), E('甲', 'x', { org_name: '' }), 'p1').passed);
  ok('边界：清单为空数组时不抛错', evaluateAvoidance(P(['甲'], []), E('乙', 'x', { org_name: '丙', avoid_orgs: [], avoid_projects: [] }), 'p1').passed);
  const multi = evaluateAvoidance(P(['甲', '乙'], [{ name: '丙', staffNo: 'z', unit: '' }]), E('丙', 'z', { org_name: '乙', avoid_orgs: [] }), 'p1');
  ok('多依据同时命中时逐条列出', multi.reasons.length >= 2, multi.reasons.map(r => r.type).join('+'));
}

/* ================= 夹具 ================= */
const admin = client();
head('L0 夹具搭建（届次 / 模板 / 专家 / 评审对象 / 材料 / 分组 / 名单）');
{
  const h = await admin.get('/api/health');
  ok('服务可用', h.status === 200 && h.data.ok === true, `db=${h.data.db}`);
  await admin.login('admin', 'Admin@2026');
}
const bRes = await admin.post('/api/batches', {
  year: 2031, code: 'GATE0001', name: '闸门与实时评分测试届次', level: '校级',
  review_start: '2031-01-05T09:00', review_end: '2031-02-05T18:00',
});
const batchId = bRes.data?.id || '';
ok('建届次（自动带草稿模板）', !!batchId, `${bRes.status} ${bRes.data?.message || ''} ${batchId.slice(0, 8)}`);
if (!batchId) { console.log('\n无法继续：届次创建失败'); process.exit(1); }

const tplList = await admin.get(`/api/batches/${batchId}/templates`);
const tplId = tplList.data.templates[0].id;
const experts = {}, expertPwds = {};
for (const [k, [login, name, org]] of Object.entries({
  e1: ['gt_e1', '甲专家', '清华大学'],
  e2: ['gt_e2', '乙专家', '北京航空航天大学'],
  e3: ['gt_e3', '丙专家', '哈尔滨工业大学'],
  e4: ['gt_e4', '丁专家', '某某大学电院'],
})) {
  const r = await admin.post('/api/experts', { login_name: login, name, org_name: org, discipline: '新工科', avoid_orgs: [] });
  experts[k] = r.data.id;
  expertPwds[k] = r.data.initial_password;
}
ok('建 4 位专家', Object.values(experts).every(Boolean));

const projects = {};
for (const [k, seq] of Object.entries({ p1: 11, p2: 12, p3: 13 })) {
  const r = await admin.post('/api/projects', {
    batch_id: batchId, recommend_seq: seq, title: `测试评审对象${seq}号`, category_code: '05',
    members_text: `完成人${seq}`, first_member_name: `完成人${seq}`,
    recommend_unit: `电院${seq}`, member_units: `电院${seq}`, practice_years: 3, is_reform_outcome: '否',
  });
  projects[k] = r.data.id;
}
ok('建 3 项评审对象', Object.values(projects).every(Boolean));

const gA = (await admin.post('/api/groups', { batch_id: batchId, name: 'A组', discipline: '新工科', category_codes: ['05'], min_projects: 1, max_projects: 10 })).data.id;
const gB = (await admin.post('/api/groups', { batch_id: batchId, name: 'B组', discipline: '新工科', category_codes: ['05'], min_projects: 1, max_projects: 10 })).data.id;
await admin.post(`/api/groups/${gA}/projects`, { project_ids: [projects.p1, projects.p2] });
await admin.post(`/api/groups/${gB}/projects`, { project_ids: [projects.p3] });
ok('建两组并归组', !!gA && !!gB);

const matIds = {};
for (const [key, pid] of Object.entries(projects)) {
  for (const kind of ['application', 'annex']) {
    const m = await admin.post('/api/materials', { project_id: pid, kind, name: kind === 'application' ? '教学成果奖申报书' : '教学成果奖申报书附件' });
    matIds[`${key}.${kind}`] = m.data.material.id;
  }
}
ok('为 3 项评审对象建两份材料条目', Object.keys(matIds).length === 6);

const rd = async gid => (await admin.get(`/api/projects/readiness?batch_id=${batchId}${gid ? `&group_id=${gid}` : ''}`)).data;
const ck = r => Object.fromEntries((r.checks || []).map(c => [c.key, c]));
const upload = async (matId, label, changeType = 'initial') => {
  const fd = new FormData();
  fd.append('file', new Blob([pdf(label)], { type: 'application/pdf' }), `${label}.pdf`);
  fd.append('change_type', changeType); fd.append('note', '测试上传');
  return admin.form(`/api/materials/${matId}/versions`, fd);
};

/* ================= L2 边界：八项阻断逐条翻转 ================= */
head('L2 阻断项逐条判定（每次只让一项不合规）');
{
  let r = await rd();
  let c = ck(r);
  ok('空材料 → materials 阻断且点名缺哪两份', !r.ok && !c.materials.ok && c.materials.problems.every(p => /申报书、.*附件/.test(p.missing)),
    `${c.materials.count} 项`);
  ok('未配名单 → group_panel 阻断', !c.group_panel.ok && c.group_panel.problems.length === 2, c.group_panel.note || '');
  ok('模板未启用 → template 阻断', !c.template.ok, c.template.problems[0]?.what);
  ok('回避/完成人/匹配键属提示级', c.avoidance.level === 'warn' && c.members.level === 'warn' && c.match_keys.level === 'warn');
  ok('完成人名单齐全时无提示', c.members.ok && c.members.count === 0, `${c.members.count} 项`);
  ok('四章节已从系统移除：校验项里不再有 sections',
    !c.sections && !(r.checks || []).some(x => x.key === 'sections'));
  ok('匹配键齐全时无提示', c.match_keys.ok);
  /* 完成人名单缺失只提示不阻断：它是回避判定"这位专家是不是完成人"的唯一依据，缺了会漏拦 */
  const blockedBefore = (r.blocking || []).length;
  await db.run("UPDATE project SET members_text = '' WHERE id = ?", [projects.p2]);
  const rM = await rd();
  c = ck(rM);
  ok('完成人名单被清空 → members 有提示并点名是哪项评审对象',
    !c.members.ok && c.members.count === 1 && c.members.problems[0]?.recommend_seq === 12,
    c.members.note || '');
  ok('提示项未过不新增阻断项（不拦派发）', (rM.blocking || []).length === blockedBefore,
    `${blockedBefore} → ${(rM.blocking || []).length}`);
  await db.run('UPDATE project SET members_text = ? WHERE id = ?', ['完成人12', projects.p2]);
  ok('应派数 = Σ 组内评审对象 × 组内可用评委 = 0（尚未配名单）', c.group_panel.count > 0 && r.stats.tasks_expected === 0);

  /* 时间倒挂：写入口先拦一道；闸门自己那道判断仍然要成立（历史库里的脏数据不能漏过） */
  const bad = await admin.patch(`/api/batches/${batchId}`, { review_end: '2031-01-01T00:00' });
  ok('截止时间早于开始时间 → 接口直接拒绝并给中文原因',
    bad.status === 400 && /截止.*晚于开始|晚于/.test(String(bad.data.message)), `status=${bad.status} ${String(bad.data.message || '').slice(0, 40)}`);
  const badDate = await admin.post('/api/batches', { year: 2099, code: 'GATE0099', name: '不存在的日期', level: '校级', review_start: '2099-02-30T09:00', review_end: '2099-06-01T18:00' });
  ok('2 月 30 日这类不存在的日期被拒', badDate.status === 400 && /有效日期|格式/.test(String(badDate.data.message)),
    `status=${badDate.status} ${String(badDate.data.message || '').slice(0, 40)}`);
  await db.run('UPDATE batch SET review_end = ? WHERE id = ?', ['2031-01-01T00:00', batchId]);   // 模拟历史脏数据
  r = await rd(); c = ck(r);
  ok('库里已有倒挂数据时 batch_config 仍阻断（不依赖写入端校验）', !c.batch_config.ok, c.batch_config.problems.map(p => p.what).join('/').slice(0, 46));
  await db.run('UPDATE batch SET review_end = ? WHERE id = ?', ['2031-02-05T18:00', batchId]);
  const norm = await admin.patch(`/api/batches/${batchId}`, { review_end: '2031-02-05 18:00:00' });
  const stored = await db.get('SELECT review_end FROM batch WHERE id = ?', [batchId]);
  /* 口径改过一次：原先统一成 ISO 的 `T` 形态，而全系统的"现在"是 nowStr() 的空格形态，
     字符串比较时 ' '(0x20) < 'T'(0x54) 让"截止当天"整天都不算过期（交叉检查 S1）。
     现在两侧同族，落库一律空格形态。 */
  ok('空格与带秒的写法被统一成与 nowStr() 同族的形态落库（截止判定按字符串比较才不会出错）',
    norm.status === 200 && stored.review_end === '2031-02-05 18:00', String(stored.review_end));
  const normT = await admin.patch(`/api/batches/${batchId}`, { review_end: '2031-02-05T18:00' });
  const storedT = await db.get('SELECT review_end FROM batch WHERE id = ?', [batchId]);
  ok('界面交来的 T 形态与空格形态归一为同一个值（两种写法不再有两种比较结果）',
    normT.status === 200 && storedT.review_end === '2031-02-05 18:00', String(storedT.review_end));

  /* 模板启用但没有分档：新届次的表自带默认四档，这里要显式清空才测得到"无分档不允许启用" */
  await admin.put(`/api/batches/${batchId}/templates/${tplId}`, {
    total_score: 100,
    bands: [],
    indicators: (tplList.data.templates[0].indicators || []).map((x, i) => ({ ...x, max_score: 100, weight: [0.3, 0.3, 0.25, 0.15][i] })),
    rules: [{ key: 'min_spread', threshold: 6, action: 'warn', message: '极差不足' }],
  });
  const act0 = await admin.post(`/api/batches/${batchId}/templates/${tplId}/activate`);
  ok('无分档区间不允许启用模板', act0.status === 400 && (act0.data.problems || []).length > 0, `${(act0.data.problems || []).length} 条提示`);
  await admin.put(`/api/batches/${batchId}/templates/${tplId}`, {
    bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 80, max: 89.99 }, { name: '一般', min: 70, max: 79.99 }, { name: '较差', min: 0, max: 69.99 }],
  });
  ok('补齐分档后可启用', (await admin.post(`/api/batches/${batchId}/templates/${tplId}/activate`)).status === 200);
  r = await rd(); c = ck(r);
  ok('模板项转为通过', c.template.ok && r.stats.template_total_score === 100);

  /* 跨届次 group_id */
  let other = (await admin.get('/api/batches')).data.batches.find(b => b.id !== batchId);
  if (!other) other = (await admin.post('/api/batches', { year: 2031, code: 'GATE-CROSS', name: '跨届次夹具', level: '校级', review_start: '2031-01-01T09:00', review_end: '2031-02-01T18:00' })).data;
  const og = (await admin.post('/api/groups', { batch_id: other.id, name: '别届次组', min_projects: 1, max_projects: 9 })).data.id;
  const cross = await admin.get(`/api/projects/readiness?batch_id=${batchId}&group_id=${og}`);
  ok('传别届次的组 id 直接 404，不给出误导性结论', cross.status === 404, String(cross.data?.message || ''));

  /* 不存在的组 / 空 group_id 参数 */
  const none = await admin.get(`/api/projects/readiness?batch_id=${batchId}&group_id=not-exist`);
  ok('组不存在同样 404', none.status === 404);
  const noBatch = await admin.get('/api/projects/readiness');
  ok('缺 batch_id 返回中文 404', noBatch.status === 404, String(noBatch.data?.message || ''));
}

/* ================= L3 材料分步导入边界 ================= */
head('L3 只导材料的边界与异常');
{
  const U = '电院11', N = '完成人11';
  const mkZip = list => zip(list.flatMap(([dir, files]) => files.map(f => ({ name: `${dir}/${f}`, data: pdf(`${dir}-${f}`) }))));

  const noProj = await admin.post('/api/batches', { year: 2032, code: 'GATE0002', name: '空届次', level: '校级', review_start: '2032-01-01T09:00', review_end: '2032-02-01T18:00' });
  const emptyFd = new FormData();
  emptyFd.append('file', new Blob([mkZip([['随便-某人', ['申报书.pdf']]])], { type: 'application/zip' }), 'e.zip');
  emptyFd.append('batch_id', noProj.data.id);
  const early = await admin.form('/api/projects/import-materials/preview', emptyFd);
  ok('届次无评审对象时先导材料 → 400 中文原因', early.status === 400 && /请先导入成果信息汇总表/.test(early.data?.message || ''), String(early.data?.message || '').slice(0, 30));

  const notZip = new FormData();
  notZip.append('file', new Blob([Buffer.from('RAR6.0 not a zip at all......')], { type: 'application/zip' }), 'bad.zip');
  notZip.append('batch_id', batchId);
  const nz = await admin.form('/api/projects/import-materials/preview', notZip);
  ok('非 zip 内容被拒并提示改压成 zip', nz.status === 400 && /zip/.test(nz.data?.message || ''), String(nz.data?.message || '').slice(0, 40));

  /* 空文件夹（只有系统垃圾文件） */
  const junk = new FormData();
  junk.append('file', new Blob([zip([
    { name: `${U}-${N}/${U}-${N}-申报书.pdf`, data: pdf('a1') },
    { name: `${U}-${N}/${U}-${N}-附件.pdf`, data: pdf('a2') },
    { name: '外国语学院-赵六/.DS_Store', data: 'junk' },
    { name: '外国语学院-赵六/Thumbs.db', data: 'junk' },
  ])], { type: 'application/zip' }), 'junk.zip');
  junk.append('batch_id', batchId);
  const pv = await admin.form('/api/projects/import-materials/preview', junk);
  const ghost = (pv.data.unmatched_folders || [])[0] || {};
  ok('只有垃圾文件的文件夹报为"空文件夹"', pv.status === 200 && ghost.file_count === 0 && /空文件夹/.test(ghost.unmatched_reason || ''),
    `${ghost.name} · ${ghost.unmatched_reason}`.slice(0, 60));
  ok('垃圾文件计入忽略清单', (pv.data.ignored || []).length >= 2, `${(pv.data.ignored || []).length} 个`);

  /* 两个文件夹都能对上同一项评审对象（全角数字变体）→ 只能有一个挂上，另一个必须被点名 */
  const dupDir = `${U}-完成人１１`;      /* 全角数字变体：归一化后与「电院11-完成人11」完全一致 */
  const steal = new FormData();
  steal.append('file', new Blob([zip([
    { name: `${U}-${N}/${U}-${N}-申报书.pdf`, data: pdf('s1') },
    { name: `${U}-${N}/${U}-${N}-附件.pdf`, data: pdf('s2') },
    { name: `${dupDir}/${dupDir}-申报书.pdf`, data: pdf('t1') },
    { name: `${dupDir}/${dupDir}-附件.pdf`, data: pdf('t2') },
  ])], { type: 'application/zip' }), 'steal.zip');
  steal.append('batch_id', batchId);
  const pv2 = await admin.form('/api/projects/import-materials/preview', steal);
  const un2 = pv2.data.unmatched_folders || [];
  const reason2 = un2[0]?.unmatched_reason || '';
  ok('两个文件夹同指一项评审对象时，被挤掉的显式报出且说明原因', pv2.status === 200 && un2.length === 1
    && /推荐序号 11/.test(reason2) && /一个(成果|评审对象)只接受一个文件/.test(reason2), reason2.slice(0, 76));
  ok('歧义保护：低置信的那一侧不会被跨挂到别的项目上',
    !(pv2.data.rows || []).filter(r => r.recommend_seq !== 11).some(r => r.matched_folder),
    (pv2.data.rows || []).filter(r => r.matched_folder).map(r => `${r.recommend_seq}←${r.matched_folder.name}`).join(' '));
  ok('抢占提示不再出现"第 N 行"这种对不上号的表述',
    !un2.some(f => /已归属第 \d+ 行/.test(f.unmatched_reason || '')));
  ok('全角变体也能识别为同一评审对象（相似度按归一化后比较）',
    (pv2.data.rows || []).some(r => r.recommend_seq === 11 && r.matched_folder));

  /* 正常挂接 + 幂等 */
  const good = new FormData();
  good.append('file', new Blob([zip([
    { name: `${U}-${N}/${U}-${N}-申报书.pdf`, data: pdf('g1') },
    { name: `${U}-${N}/${U}-${N}-附件.pdf`, data: pdf('g2') },
  ])], { type: 'application/zip' }), 'good.zip');
  good.append('batch_id', batchId);
  const cm = await admin.form('/api/projects/import-materials/commit', good);
  ok('按「推荐单位-第一完成人」挂接成功', cm.status === 200 && cm.data.attached === 1 && cm.data.versions === 2,
    `attached=${cm.data?.attached} versions=${cm.data?.versions}`);
  const cm2 = await admin.form('/api/projects/import-materials/commit', good);
  ok('同一包重复导入零新版本（sha256 判定）', cm2.status === 200 && cm2.data.versions === 0 && cm2.data.unchanged === 1,
    `versions=${cm2.data?.versions} unchanged=${cm2.data?.unchanged}`);

  /* 只带一份材料 → 如实报缺 */
  const half = new FormData();
  half.append('file', new Blob([zip([
    { name: '电院12-完成人12/电院12-完成人12-申报书.pdf', data: pdf('h1') },
  ])], { type: 'application/zip' }), 'half.zip');
  half.append('batch_id', batchId);
  const cmh = await admin.form('/api/projects/import-materials/commit', half);
  const rHalf = await rd();
  const gap12 = (ck(rHalf).materials.problems || []).find(p => p.recommend_seq === 12);
  ok('只导入主材料时评审对象仍缺附件并被点名', cmh.status === 200 && cmh.data.versions === 1 && !!gap12 && gap12.missing === '教学成果奖申报书附件',
    gap12?.missing || '');

  /* 材料被移除后不再算"齐备" */
  const mats = (await admin.get(`/api/materials?project_id=${projects.p1}`)).data.materials;
  const annex = mats.find(m => m.kind === 'annex');
  const rm = await admin.post(`/api/materials/${annex.id}/remove`, {});
  const rRm = await rd();
  const gap11 = (ck(rRm).materials.problems || []).find(p => p.recommend_seq === 11);
  ok('移除材料后该评审对象判为缺件（已移除材料的当前版不再计入）', rm.status === 200 && !!gap11 && /附件/.test(gap11.missing),
    `remove=${rm.status}；缺件：${gap11?.missing || '无'}`);
}

/* ================= L2 续：名单与账号边界 ================= */
head('L2 评委名单与账号边界');
{
  /* 被移除的附件：走"导入材料"应自动恢复条目并挂接（回归：移除后再也传不上去） */
  const restoreFd = new FormData();
  restoreFd.append('file', new Blob([zip([
    { name: '电院11-完成人11/电院11-完成人11-附件.pdf', data: pdf('restore-annex') },
  ])], { type: 'application/zip' }), 'restore.zip');
  restoreFd.append('batch_id', batchId);
  const cmR = await admin.form('/api/projects/import-materials/commit', restoreFd);
  const mats11 = (await admin.get(`/api/materials?project_id=${projects.p1}`)).data.materials;
  ok('移除后的附件可由导入材料自动恢复并挂接', cmR.status === 200 && cmR.data.attached === 1
    && mats11.some(m => m.kind === 'annex'), `attached=${cmR.data?.attached} 材料数=${mats11.length}`);

  await upload(matIds['p2.application'], 'p2-app');
  await upload(matIds['p2.annex'], 'p2-annex');
  await upload(matIds['p3.application'], 'p3-app');
  await upload(matIds['p3.annex'], 'p3-annex');
  let r = await rd();
  ok('补齐材料后 materials 通过', ck(r).materials.ok && r.stats.materials_missing === 0,
    `${r.stats.materials_ready}/${r.stats.projects_total}`);

  await admin.put(`/api/assign/groups/${gA}/experts`, { expert_ids: [experts.e1, experts.e2] });
  await admin.put(`/api/assign/groups/${gB}/experts`, { expert_ids: [experts.e3] });
  r = await rd();
  ok('配好名单后 group_panel 通过', ck(r).group_panel.ok && r.stats.groups_without_panel === 0);
  ok('应派数 = 2×2 + 1×1 = 5', r.stats.tasks_expected === 5, String(r.stats.tasks_expected));

  /* 停用评委 → 阻断；应派数同步扣掉不可用评委 */
  await admin.post(`/api/experts/${experts.e2}/status`, { status: 'disabled' });
  let c = ck(await rd());
  ok('名单内评委被停用 → panel_accounts 阻断', !c.panel_accounts.ok && c.panel_accounts.problems[0].why === '账号已停用',
    c.panel_accounts.problems.map(p => p.expert).join('、'));
  ok('应派数不含停用评委（A 组只剩 1 位可用 × 2 项 + B 组 1 位 × 1 项 = 3）',
    (await rd()).stats.tasks_expected === 3, String((await rd()).stats.tasks_expected));
  const blocked = await admin.post('/api/assign/by-group', { batch_id: batchId });
  ok('停用评委时一键派发被闸门拦下', blocked.status === 409 && blocked.data.error === 'DISPATCH_NOT_READY',
    String(blocked.data?.message || '').slice(0, 40));
  ok('闸门拦下时确实没建任何任务', (await admin.get(`/api/assign/tasks?batch_id=${batchId}`)).data.tasks.length === 0);
  await admin.post(`/api/experts/${experts.e2}/status`, { status: 'active' });

  /* 组内评审对象数越界 */
  await admin.patch(`/api/groups/${gA}`, { min_projects: 5 });
  c = ck(await rd());
  ok('组内评审对象低于下限 → group_limits 阻断', !c.group_limits.ok && /低于下限/.test(c.group_limits.problems[0].why || ''), c.group_limits.problems[0]?.why);
  await admin.patch(`/api/groups/${gA}`, { min_projects: 1 });

  /* 空组 */
  const gEmpty = (await admin.post('/api/groups', { batch_id: batchId, name: '空组', min_projects: 1, max_projects: 9 })).data.id;
  c = ck(await rd());
  ok('新建空组立即出现在 group_limits 与 group_panel 明细里',
    c.group_limits.problems.some(p => p.group === '空组') && c.group_panel.problems.some(p => p.group === '空组'),
    c.group_limits.problems.map(p => p.group).join('、'));
  await admin.del(`/api/groups/${gEmpty}`);
  ok('空组删除后校验项恢复', (await rd()).stats.groups_total === 2);
}

/* ================= L3 集成：派发 + 实时评分 ================= */
head('L3 派发与实时评分（三态标注 / 按组列一致 / 均分口径）');
let taskOf = {};
{
  const synced = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: 'sync-a' });
  ok('校验通过后一键派发 5 条', synced.status === 200 && synced.data.assigned === 5, `assigned=${synced.data?.assigned}`);
  const tasks = (await admin.get(`/api/assign/tasks?batch_id=${batchId}`)).data.tasks;
  tasks.forEach(t => { taskOf[`${t.recommend_seq}:${t.expert_id}`] = t.id; });
  const r = await rd();
  ok('已派数入账', r.stats.tasks_dispatched === 5 && r.stats.tasks_expected === 5);

  /* 回避冲突只提示不阻断 */
  await admin.patch(`/api/experts/${experts.e4}`, { avoid_orgs: ['电院13'] });
  await admin.put(`/api/assign/groups/${gB}/experts`, { expert_ids: [experts.e3, experts.e4] });
  const r2 = await rd();
  const c2 = ck(r2);
  ok('名单里新增有回避冲突的评委 → 只提示，仍判通过', c2.avoidance.count >= 1 && c2.avoidance.level === 'warn' && r2.ok === true,
    `冲突 ${c2.avoidance.count} 对：${(c2.avoidance.problems || []).map(p => `${p.recommend_seq}×${p.expert}`).join(' ')}`);
  const p3 = projects.p3;
  const before = ((await admin.get(`/api/assign/avoid-log?project_id=${p3}`)).data.logs || []).length;
  await rd(); await rd();
  const after = ((await admin.get(`/api/assign/avoid-log?project_id=${p3}`)).data.logs || []).length;
  ok('连续两次校验不写 avoid_check_log（闸门零副作用）', after === before, `留痕 ${before} → ${after}`);
  const sync2 = await admin.post(`/api/assign/groups/${gB}/sync`, {}, { rid: 'sync-b' });
  ok('派发时命中回避的那一对自动跳过并给原因', sync2.status === 200 && (sync2.data.skipped || []).length === 1
    && /回避/.test(sync2.data.skipped[0].reason || ''), sync2.data.skipped?.[0]?.reason?.slice(0, 34));
  ok('被跳过的冲突对确实没建任务', (sync2.data.assigned || []).length === 0, `assigned=${(sync2.data.assigned || []).length}`);
  await admin.put(`/api/assign/groups/${gB}/experts`, { expert_ids: [experts.e3] });
  const sync3 = await admin.post(`/api/assign/groups/${gB}/sync`, {}, { rid: 'sync-c' });
  ok('移出从未派发过的冲突评委：无任务可收回，也不报错', sync3.status === 200
    && (sync3.data.recalled || []).length === 0 && (sync3.data.assigned || []).length === 0,
    `recalled=${(sync3.data.recalled || []).length} assigned=${(sync3.data.assigned || []).length}`);
}

head('L3 提交与档位：服务端以分档配置为准');
{
  const e1 = client(); await e1.login('gt_e1', expertPwds.e1);
  const t1 = taskOf['11:' + experts.e1];
  const s1 = await e1.post(`/api/review/task/${t1}/submit`, { total_score: 95, overall_opinion: '很好', overall_grade: '较差', acknowledged: true });
  ok('提交成功（客户端传来的错档位不生效）', s1.status === 200, `ver=${s1.data?.ver_no}`);
  const live = (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data;
  const row11 = live.rows.find(r => r.recommend_seq === 11);
  const cell11 = row11.cells.find(x => x.expert_id === experts.e1);
  ok('实时表里该格计入且行档位为优秀', cell11.state === 'ok' && cell11.total === 95 && row11.band === '优秀',
    `${cell11.total}/${row11.band}`);
  ok('落库档位由服务端按分档改写为优秀（不是客户端的"较差"）', cell11.grade === '优秀', String(cell11.grade));

  const s2 = await e1.post(`/api/review/task/${taskOf['11:' + experts.e1]}/submit`, { total_score: 140, acknowledged: true });
  ok('超出满分的分数被拒', s2.status === 400 || s2.status === 409, String(s2.data?.message || '').slice(0, 30));
  const s3 = await e1.post(`/api/review/task/${taskOf['11:' + experts.e1]}/submit`, { total_score: 0, acknowledged: true });
  ok('边界：0 分可以提交（档位=较差）', s3.status === 200, `ver=${s3.data?.ver_no}`);
  const s4 = await e1.post(`/api/review/task/${taskOf['11:' + experts.e1]}/submit`, { total_score: 100, acknowledged: true });
  ok('边界：满分 100 可以提交（档位=优秀）', s4.status === 200);
  const live2 = (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data;
  ok('实时均分随最新提交更新', live2.rows.find(r => r.recommend_seq === 11).live_avg === 100,
    String(live2.rows.find(r => r.recommend_seq === 11).live_avg));
  const s5 = await e1.post(`/api/review/task/${taskOf['11:' + experts.e1]}/submit`, { total_score: 88, acknowledged: true });
  ok('边界：档间空档外的分数（88→良好）自动判档', s5.status === 200);
  ok('档位随分数变化：88 判为良好',
    (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data.rows.find(r => r.recommend_seq === 11).band === '良好');

  /* 材料实质更新 → 该专家需重评，其分数按口径排除 */
  await upload(matIds['p1.application'], 'p1-app-v2', 'substantive');
  const live3 = (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data;
  const row3 = live3.rows.find(r => r.recommend_seq === 11);
  const cell3 = row3.cells.find(x => x.expert_id === experts.e1);
  ok('材料实质更新后旧分不计入均分（格上标"需重评"）',
    cell3.state === 'recheck' && /实质更新|移出|版本/.test(cell3.reason || '') && (row3.live_avg === null || row3.live_avg !== 88)
    && row3.submitted < row3.assigned && (row3.pending_experts || []).includes(cell3.expert),
    `${cell3.state} · ${cell3.reason}`.slice(0, 40));
  /* 重评后重新计入 */
  const re = await e1.post(`/api/review/task/${taskOf['11:' + experts.e1]}/submit`, { total_score: 88, acknowledged: true });
  ok('重评提交后重新计入', re.status === 200
    && (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data.rows.find(r => r.recommend_seq === 11).live_avg === 88);

  /* 名单调整后收回的旧任务：分数留痕但不计入，且列必须出现在表里 */
  const e2c = client();
  await e2c.login('gt_e2', expertPwds.e2);
  const e2sub = await e2c.post(`/api/review/task/${taskOf['11:' + experts.e2]}/submit`, { total_score: 82, acknowledged: true });
  ok('第二位专家也提交（构造"移出名单后留有分数"的场景）', e2sub.status === 200, `ver=${e2sub.data?.ver_no}`);
  await admin.put(`/api/assign/groups/${gA}/experts`, { expert_ids: [experts.e1] });
  await admin.post(`/api/assign/groups/${gA}/sync`, {}, { rid: 'sync-d' });
  const live4 = (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data;
  const row4 = live4.rows.find(r => r.recommend_seq === 11);
  const off = row4.cells.filter(x => x.state === 'off_panel');
  ok('被移出名单的专家以 off_panel 留痕可见', off.length === 1 && off[0].total === 82, `off=${off.map(o => `${o.expert}:${o.total}`).join('、')}`);
  ok('留痕分数不计入均分', row4.live_avg === 88 && row4.submitted === 1, `avg=${row4.live_avg} 已交=${row4.submitted}`);
  const colIds = new Set(live4.experts.map(e => e.id));
  const cellIds = new Set(live4.rows.flatMap(r => r.cells.map(x => x.expert_id)));
  ok('列头覆盖所有出现过分数的专家（无"看不见的分数"）', [...cellIds].every(id => colIds.has(id)),
    `列 ${colIds.size} / 格 ${cellIds.size}`);
  await admin.put(`/api/assign/groups/${gA}/experts`, { expert_ids: [experts.e1, experts.e2] });
  await admin.post(`/api/assign/groups/${gA}/sync`, {}, { rid: 'sync-e' });
  const live4b = (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data;
  const row4b = live4b.rows.find(r => r.recommend_seq === 11);
  ok('重新加回名单后旧分数仍不计入（换了新任务，需重新提交）',
    row4b.live_avg === 88 && row4b.cells.some(x => x.expert_id === experts.e2 && x.state === 'excluded'),
    row4b.cells.map(x => `${x.expert}:${x.state}`).join(' '));
}

head('L3 按组过滤：列与分数必须自洽');
{
  const scoped = (await admin.get(`/api/summary/live?batch_id=${batchId}&group_id=${gB}`)).data;
  ok('按组过滤只含本组评审对象', scoped.scoped === true && scoped.rows.every(r => r.group_id === gB) && scoped.rows.length === 1,
    `${scoped.rows.length} 项`);
  const colIds = new Set(scoped.experts.map(e => e.id));
  ok('本组每一格的专家都在列头里', scoped.rows.every(r => r.cells.every(x => colIds.has(x.expert_id))));
  ok('B 组应派数 = 1 评审对象 × 1 评委', scoped.stats.tasks_expected === 1, String(scoped.stats.tasks_expected));
  const badScope = await admin.get(`/api/summary/live?batch_id=${batchId}&group_id=zzz`);
  ok('不存在的组：实时表按"无评审对象"如实返回', badScope.status === 200 && badScope.data.rows.length === 0, `${badScope.data?.rows?.length} 行`);
}

/* ================= L4 导出与门禁 ================= */
head('L4 实时评分导出与一键结果门禁');
{
  const lv = await admin.get(`/api/export/live-scores?batch_id=${batchId}`);
  ok('过程稿可导（未评完也放行）', lv.status === 200 && Buffer.isBuffer(lv.data), `${lv.data?.length} 字节`);
  const wb = XLSX.read(lv.data, { type: 'buffer' });
  ok('含 实时评分 / 未评完清单 / 说明 三张表，且实时评分在第一张、说明在末张',
    wb.SheetNames.join('+') === '实时评分+未评完清单+说明', wb.SheetNames.join('+'));
  const info = XLSX.utils.sheet_to_json(wb.Sheets['说明'], { header: 1, defval: '' });
  const val = k => (info.find(r => String(r[0]).includes(k)) || [])[1] || '';
  ok('说明页写明"过程稿"与完成进度', /过程稿/.test(val('数据性质')) && /\d+\/\d+/.test(val('完成进度')), `${val('数据性质')} · ${val('完成进度')}`);
  const sc = XLSX.utils.sheet_to_json(wb.Sheets['实时评分'], { header: 1, defval: '' });
  const flat = sc.slice(1).flat().map(String);
  ok('未提交的格写"未评"而不是空或 0', flat.includes('未评'), `出现 ${flat.filter(x => x === '未评').length} 次`);
  ok('已移出名单的分数写"（不计）"', flat.some(x => /（不计）/.test(x)), flat.filter(x => /（不计）/.test(x)).join(' / ').slice(0, 40));

  const fin = await admin.get(`/api/export/final?batch_id=${batchId}`);
  ok('未评完时一键导出被拒', fin.status === 409 && fin.data.error === 'REVIEW_NOT_COMPLETE', String(fin.data?.message || '').slice(0, 40));
  ok('拒绝响应带回还差几项', (fin.data?.progress?.unfinished_projects ?? fin.data?.readiness?.stats?.unfinished_projects) > 0,
    JSON.stringify(fin.data?.progress || fin.data?.readiness?.stats || {}));

  /* 让全部评委评完：任务 id 会因名单调整而重建，必须重新取一次，只补开放中的任务 */
  const OPEN = new Set(['pending', 'in_progress', 'needs_recheck']);
  const loginOf = { [experts.e1]: 'gt_e1', [experts.e2]: 'gt_e2', [experts.e3]: 'gt_e3' };
  const cli = {};
  const pwOf = { gt_e1: expertPwds.e1, gt_e2: expertPwds.e2, gt_e3: expertPwds.e3 };
  for (const [id, lg] of Object.entries(loginOf)) { const c = client(); await c.login(lg, pwOf[lg]); cli[id] = c; }
  const openTasks = (await admin.get(`/api/assign/tasks?batch_id=${batchId}`)).data.tasks.filter(t => OPEN.has(t.status));
  let submits = 0, fails = [];
  for (const t of openTasks) {
    const r0 = await cli[t.expert_id]?.post(`/api/review/task/${t.id}/submit`, { total_score: 78 + (submits % 5) * 3, acknowledged: true });
    if (r0?.status === 200) submits += 1; else fails.push(`${t.recommend_seq}:${r0?.data?.message || '无客户端'}`);
  }
  ok('补齐全部开放任务', fails.length === 0 && submits === openTasks.length, `${submits}/${openTasks.length}${fails.length ? ' ' + fails.join(' | ') : ''}`);
  const live5 = (await admin.get(`/api/summary/live?batch_id=${batchId}`)).data;
  ok('全部评完后 complete 标记为真', live5.stats.complete === true,
    `${live5.stats.tasks_submitted}/${live5.stats.tasks_expected}，未评完 ${live5.stats.unfinished_projects} 项`);
  const fin2 = await admin.get(`/api/export/final?batch_id=${batchId}`);
  ok('评完后一键导出成功', fin2.status === 200 && Buffer.isBuffer(fin2.data), `${fin2.data?.length} 字节`);
  if (fin2.status === 200) {
    const wb2 = XLSX.read(fin2.data, { type: 'buffer' });
    const sc2 = XLSX.utils.sheet_to_json(wb2.Sheets['实时评分'], { header: 1, defval: '' });
    const h2 = sc2[0].map(String);
    ok('一键结果三张表：实时评分 → 评分明细与意见 → 说明（排名 sheet 已撤、名次列并入第一张）',
      wb2.SheetNames.join('+') === '实时评分+评分明细与意见+说明'
      && h2.includes('组内排名') && h2.includes('总排名') && h2.includes('所在分组') && !h2.includes('名次'),
      `${wb2.SheetNames.join('+')} · 列尾 ${h2.slice(-6).join('|')}`);
    /* 逐行复核"所在分组 / 组内排名 / 总排名"：拿界面同一份 rows 的均分**现算**密集名次
       （并列同名次、无可用分不参与、评委不足按 single 档不参与），不看导出自己算的数。
       这样"两张表各排一套名次"这种最伤信任的错才会当场红，而不是等落选方追问才发现。 */
    {
      const body2 = sc2.slice(1).filter(r => String(r[1] ?? '') !== '');
      const dense = list => {
        const m = new Map();
        [...new Set(list.map(x => x.live_avg).filter(v => Number.isFinite(v)))].sort((a, b) => b - a)
          .forEach((v, i) => m.set(v, i + 1));
        return m;
      };
      const singlePolicy = body2.some(r => String(r[h2.indexOf('总排名')]) === '评委不足');
      const pool = singlePolicy ? live5.rows.filter(r => !r.short_panel) : live5.rows;
      const tMap = dense(pool);
      const gMap = new Map();
      for (const r of pool) {
        const k = String(r.group_name ?? '');
        if (!gMap.has(k)) gMap.set(k, dense(pool.filter(x => String(x.group_name ?? '') === k)));
      }
      const iGrp = h2.indexOf('所在分组'), iG = h2.indexOf('组内排名'), iT = h2.indexOf('总排名');
      const seqRow = new Map(live5.rows.map(r => [String(r.recommend_seq), r]));
      const mism = [];
      for (const row of body2) {
        const src = seqRow.get(String(row[0]));
        if (!src) { mism.push(`导出第 ${row[0]} 行在界面 rows 里找不到`); continue; }
        if (String(row[iGrp]) !== String(src.group_name)) mism.push(`第 ${row[0]} 项所在分组「${row[iGrp]}」≠界面「${src.group_name}」`);
        const want = !Number.isFinite(src.live_avg) ? '无可用分'
          : (singlePolicy && src.short_panel ? '评委不足' : String(tMap.get(src.live_avg)));
        const wantG = !Number.isFinite(src.live_avg) ? '无可用分'
          : (singlePolicy && src.short_panel ? '评委不足' : String(gMap.get(String(src.group_name)).get(src.live_avg)));
        if (String(row[iT]) !== want) mism.push(`第 ${row[0]} 项总排名导出「${row[iT]}」≠重算「${want}」（均分 ${src.live_avg}，${singlePolicy ? 'single' : 'mark'} 档）`);
        if (String(row[iG]) !== wantG) mism.push(`第 ${row[0]} 项组内排名导出「${row[iG]}」≠重算「${wantG}」（${src.group_name} 均分 ${src.live_avg}）`);
      }
      ok('  所在分组/组内排名/总排名与界面均分逐行对得上（独立重算，不是自证）', mism.length === 0,
        mism.length ? mism.slice(0, 2).join(' | ') : `${body2.length} 行 · ${singlePolicy ? 'single' : 'mark'} 档`);
      /* 行序：先按所在分组聚成一段、组内按实时均分从高到低——"打开就是这个顺序"这件事
         必须由断言守住，否则改了 data 的拼装顺序没人知道（列都对、顺序错在 Excel 里最显眼） */
      {
        const iGrp0 = h2.indexOf('所在分组'), iAvg0 = h2.indexOf('实时均分');
        const rows0 = sc2.slice(1).filter(r => String(r[1] ?? '') !== '');
        const gs = rows0.map(r => String(r[iGrp0]));
        const segs = [...new Set(gs)];
        const contiguous = gs.join('|') === segs.flatMap(g => gs.filter(x => x === g)).join('|');
        const descBad = [];
        for (const g of segs) {
          const avgs = rows0.filter((r, i) => gs[i] === g)
            .map(r => { const v = Number(r[iAvg0]); return Number.isFinite(v) ? v : -1; });
          avgs.forEach((v, i) => { if (i > 0 && v > avgs[i - 1]) descBad.push(`${g} 第 ${i + 1} 行 ${v} 高于上一行 ${avgs[i - 1]}`); });
        }
        ok('  行序＝所在分组聚段 + 组内实时均分从高到低（无可用分沉到本组表尾）',
          contiguous && segs.length >= 2 && descBad.length === 0,
          contiguous ? (descBad.slice(0, 2).join(' | ') || `分组「${segs.join(' / ')}」各段连续`) : '同一分组的行被拆散到两处');
      }
      /* 按组过滤导出时总排名的分母不许跟着缩：件里只装本组评审对象，名次仍要在整届里排。
         否则"第 1 名"在两个文件里指的是不同的事，落选方拿着组内件追问就答不上来。 */
      const gid = (live5.rows.find(r => r.group_id) || {}).group_id || null;
      if (gid) {
        const fg = await admin.get(`/api/export/final?batch_id=${batchId}&group_id=${gid}`);
        const fwb = fg.status === 200 ? XLSX.read(fg.data, { type: 'buffer' }) : null;
        const fsc = fwb ? XLSX.utils.sheet_to_json(fwb.Sheets['实时评分'], { header: 1, defval: '' }) : [];
        const fh = (fsc[0] || []).map(String);
        const fBody = fsc.slice(1).filter(r => String(r[1] ?? '') !== '');
        const iT2 = fh.indexOf('总排名');
        const wholeT = new Map(body2.map(r => [String(r[0]), String(r[iT])]));
        const bad = fBody.filter(r => wholeT.get(String(r[0])) !== String(r[iT2]))
          .map(r => `第 ${r[0]} 项：过滤件总排名「${r[iT2]}」≠ 整届件「${wholeT.get(String(r[0]))}」`);
        ok('  按组过滤导出只缩行数、不缩总排名的分母（同一评审对象两处总排名一致）',
          iT2 >= 0 && bad.length === 0 && fBody.length > 0 && fBody.length < body2.length,
          bad.slice(0, 1).join(' | ') || `本组 ${fBody.length}/${body2.length} 行`);
      }
    }
    const det = XLSX.utils.sheet_to_json(wb2.Sheets['评分明细与意见'], { header: 1, defval: '' }).slice(1);
    ok('明细的「是否计入」只取三种口径标注', det.every(r => ['计入', '不计入', '不计入（已移出名单）', '未提交', '需重评']
      .includes(String(r[6]))), `标注种类：${[...new Set(det.map(r => String(r[6])))].join('/')}`);
    /* 端到端口径一致：导出表里的"实时均分"必须等于同一行里所有"计入"分数的均值 */
    const avgIdx = h2.indexOf('实时均分');
    const checked = sc2.slice(1).filter(r => Number.isFinite(Number(r[avgIdx])));
    const mismatch = checked.filter(r => {
      const kept = h2.slice(4, h2.indexOf('实时均分'))
        .map((_, i) => String(r[4 + i] ?? ''))
        .filter(x => x && !/未评|（不计）/.test(x) && Number.isFinite(Number(x)))
        .map(Number);
      return !kept.length || Math.abs(kept.reduce((a, b) => a + b, 0) / kept.length - Number(r[avgIdx])) > 0.005;
    });
    ok('导出均分 = 同行"计入"分数的算术平均（界面/导出/汇总口径一致）', mismatch.length === 0,
      `${checked.length - mismatch.length}/${checked.length} 行核对通过`);
  }
}

head('L4 回归护栏');
{
  const r = await rd();
  ok('闸门通过后整届次校验为 ok', r.ok === true && r.blocking.length === 0, `阻断：${r.blocking.join('、') || '无'}`);
  const g = await rd(gA);
  ok('按组校验同样通过', g.ok === true && g.scoped === true);
  const dup = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: 'sync-f' });
  ok('重复派发不新增任务（幂等）', dup.status === 200 && dup.data.assigned === 0, `assigned=${dup.data?.assigned}`);
  const same = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  const same2 = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  ok('两次校验结论稳定', JSON.stringify(same.data.checks) === JSON.stringify(same2.data.checks));
  const noAuth = await (await fetch(`${BASE}/api/projects/readiness?batch_id=${batchId}`)).status;
  ok('未登录访问校验接口 401', noAuth === 401, String(noAuth));
}

console.log(`\n通过 ${passed} / 失败 ${failed}`);
console.log(`临时库：${TMP}`);
server.close();
process.exit(failed ? 1 : 0);
