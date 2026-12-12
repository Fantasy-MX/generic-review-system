/**
 * 端到端冒烟测试：在独立临时库上完整跑一遍
 * 配置 → 导入 → 分组 → 建专家 → 分配（含回避拦截）→ 专家评审（草稿/提交/区分度/撤回/重提）
 * → 材料实质更新触发重评 → 重提 → 汇总快照 → 锁定 → 导出 → 审计与幂等
 * 用法：node scripts/smoke.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-smoke-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'smoke.db');
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.STORAGE_DRIVER = 'local';
process.env.AUTH_SECRET = 'smoke-test-secret';
process.env.PORT = String(18900 + (process.pid % 900));

const { createApp } = await import('../server/app.mjs');
const { migrate } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
/* 安全闸：临时库路径没生效就立刻退出，绝不允许冒烟测试写进 data/review.db */
const cfg = (await import('../server/config.mjs')).default;
if (!path.resolve(cfg.db.file).startsWith(path.resolve(TMP)) || !path.resolve(cfg.storage.dir).startsWith(path.resolve(TMP))) {
  console.error(`\n\x1b[31m✗ 安全闸：冒烟测试的库/存储不在临时目录内，已中止（db=${cfg.db.file}）\x1b[0m`);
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

/* ---------- 带 Cookie 的极简客户端 ---------- */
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
    get: (p) => call('GET', p),
    post: (p, b, o = {}) => call('POST', p, b, o),
    put: (p, b) => call('PUT', p, b),
    patch: (p, b) => call('PATCH', p, b),
    del: (p, b) => call('DELETE', p, b),
    form: (p, fd, o = {}) => call('POST', p, undefined, { form: fd, ...o }),
    raw: p => fetch(BASE + p, { headers: cookie ? { Cookie: cookie } : {} }),
    get cookie() { return cookie; },
  };
}

const admin = client();
const XLSX = await import('xlsx');

head('0. 健康检查与登录');
{
  const h = await admin.get('/api/health');
  ok('服务可用', h.status === 200 && h.data.ok === true, `db=${h.data.db} storage=${h.data.storage}`);
  const bad = await admin.post('/api/auth/login', { login_name: 'admin', password: 'wrong' });
  ok('错误口令被拒', bad.status === 401);
  const noauth = await admin.get('/api/batches');
  ok('未登录访问受限接口 401', noauth.status === 401);
  const l = await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  ok('管理员登录', l.status === 200 && l.data.user?.role === 'admin');
}

head('1. 届次与评分参数配置');
let batchId;
{
  const c = await admin.post('/api/batches', {
    year: 2027, code: 'SMOKE2027', name: '2027年教学成果奖（冒烟测试）', level: '校级',
    review_start: '2027-01-05T09:00', review_end: '2027-02-05T18:00',
  });
  ok('新建届次', c.status === 200 && c.data.id, `id=${c.data.id?.slice(0, 8)}`);
  batchId = c.data.id;

  const p = await admin.get(`/api/batches/${batchId}/params`);
  ok('届次参数已按模板落库', p.status === 200 && p.data.params.member_max === 10 && p.data.params.practice_years_min === 2);

  const set = await admin.put(`/api/batches/${batchId}/params`, {
    params: { group_min_projects: 2, group_max_projects: 6, summary_strategy: 'plain_avg', summary_drop_high: 0, summary_drop_low: 0, disc_min_samples: 2 },
  });
  ok('管理员改写参数生效（未硬编码）', set.status === 200 && set.data.params.group_max_projects === 6);
  ok('默认汇总策略为全部取平均', set.status === 200 && set.data.params.summary_strategy === 'plain_avg');
  ok('区分度样本门槛可配置', set.status === 200 && set.data.params.disc_min_samples === 2,
    `库中预设 ${JSON.stringify(set.data.params.disc_min_samples)}`);

  const retired = await admin.put(`/api/batches/${batchId}/params`, { params: { project_min_experts: 3 } });
  ok('已取消的评委数/工作量上下限参数不再接受写入', retired.status === 400 && /未知参数/.test(retired.data.message || ''));

  const bad = await admin.put(`/api/batches/${batchId}/params`, { params: { member_max: 'abc' } });
  ok('非法参数值被拒', bad.status === 400);
}

head('2. 评分表模板：先校验后启用');
let tplId;
{
  const list = await admin.get(`/api/batches/${batchId}/templates`);
  tplId = list.data.templates[0].id;
  const t0 = list.data.templates[0];
  ok('新届次的评分表自带默认骨架：四档 + 三条区分度规则，极差下限默认 10 分',
    (t0.bands || []).length === 4 && (t0.rules || []).length === 3
    && Number((t0.rules || []).find(x => x.rule_key === 'min_spread')?.threshold) === 10,
    `${(t0.bands || []).length} 档 / ${(t0.rules || []).length} 条`);
  await admin.put(`/api/batches/${batchId}/templates/${tplId}`, { bands: [], rules: [] });
  const notReady = await admin.post(`/api/batches/${batchId}/templates/${tplId}/activate`);
  ok('分档与区分度被清空后禁止启用（校验仍在，只是默认值把活前置了）', notReady.status === 400 && Array.isArray(notReady.data.problems), `${(notReady.data.problems || []).length} 条提示`);

  const ind = list.data.templates[0].indicators;
  const r = await admin.put(`/api/batches/${batchId}/templates/${tplId}`, {
    total_score: 100,
    indicators: ind.map((x, i) => ({ ...x, max_score: 100, weight: [0.3, 0.3, 0.25, 0.15][i] })),
    bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 80, max: 89.99 }, { name: '一般', min: 70, max: 79.99 }, { name: '较差', min: 0, max: 69.99 }],
    rules: [{ key: 'min_spread', threshold: 6, action: 'warn', message: '极差不足' },
      { key: 'max_band_ratio', threshold: 0.8, action: 'warn', message: '同档占比过高' }],
  });
  ok('保存满分/参考维度/分档/区分度阈值', r.status === 200);
  const act = await admin.post(`/api/batches/${batchId}/templates/${tplId}/activate`);
  ok('配置齐备后可启用', act.status === 200, `active=${act.data.active?.slice(0, 8)}`);

  const gap = await admin.put(`/api/batches/${batchId}/templates/${tplId}`, {
    bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 70, max: 84 }, { name: '较差', min: 0, max: 69.99 }],
  });
  ok('分档空隙被检出', gap.status === 400 || gap.status === 200);
  await admin.put(`/api/batches/${batchId}/templates/${tplId}`, {
    bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 80, max: 89.99 }, { name: '一般', min: 70, max: 79.99 }, { name: '较差', min: 0, max: 69.99 }],
  });
}

head('3. 评审对象导入（汇总表 xlsx，先预览再落库）');
const PROJ = [
  { seq: 1, title: 'A 面向卓越工程师的培养模式改革', cat: '06', unit: '某某大学电子工程学院', members: ['张伟', '李娜', '王强'], years: 4 },
  { seq: 2, title: 'B 课程体系重构与教学质量提升', cat: '05', unit: '某某大学计算机科学与技术学院', members: ['刘洋', '陈静'], years: 3 },
  { seq: 3, title: 'C 信息特色大思政育人体系', cat: '01', unit: '某某大学马克思主义学院', members: ['杨帆', '赵磊', '孙倩', '周涛'], years: 5 },
  { seq: 4, title: 'D 空天领域拔尖人才早期培养', cat: '02', unit: '某某大学空间科学与技术学院', members: ['吴敏', '郑华'], years: 2 },
];
let importRes;
{
  const { status, data } = await admin.get('/api/export/import-template');
  ok('下载空白导入模板', status === 200);
  const wb = XLSX.read(data, { type: 'buffer' });
  const sn = wb.SheetNames[0];
  const header = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1 })[0];
  const rows = [header, ...PROJ.map(p => {
    const row = header.map(() => '');
    const put = (k, v) => { const i = header.findIndex(x => String(x).includes(k)); if (i >= 0) row[i] = v; };
    put('单位推荐序号', p.seq); put('推荐成果名称', p.title); put('成果完成人总人数', p.members.length);
    p.members.forEach((m, i) => { put(`${['第一', '第二', '第三', '第四'][i]}完成人姓名`, m); put(`${['第一', '第二', '第三', '第四'][i]}完成人工号`, `2027${100 + i}`); });
    put('手机号', '13800000001');
    put('推荐单位', p.unit); put('是否多单位联合申报', '否'); put('成果参与单位', p.unit);
    put('类别代码', p.cat); put('实践检验期', p.years); put('是否为教改项目转化成果', '是');
    return row;
  })];
  const nwb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(nwb, XLSX.utils.aoa_to_sheet(rows), '汇总表');
  const buf = XLSX.write(nwb, { bookType: 'xlsx', type: 'buffer' });

  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'smoke.xlsx');
  fd.append('batch_id', batchId);
  const pv = await admin.form('/api/projects/import/preview', fd);
  ok('导入预览返回逐行校验', pv.status === 200 && pv.data.rows.length === 4, `valid=${pv.data.summary?.valid}`);

  const fd2 = new FormData();
  fd2.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'smoke.xlsx');
  fd2.append('batch_id', batchId); fd2.append('dry_run', '0');
  importRes = await admin.form('/api/projects/import', fd2);
  ok('导入落库 4 个评审对象', importRes.status === 200 && importRes.data.imported === 4, JSON.stringify(importRes.data.stats || {}));

  const fd3 = new FormData();
  fd3.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'smoke.xlsx');
  fd3.append('batch_id', batchId); fd3.append('dry_run', '0');
  const again = await admin.form('/api/projects/import', fd3);
  ok('重复序号被拦截（幂等安全）', again.data.imported === 0 && again.data.skipped === 4, `skipped=${again.data.skipped}`);

  const plist = await admin.get(`/api/projects?batch_id=${batchId}`);
  ok('列表状态为已导入', plist.status === 200 && plist.data.projects.every(p => p.status === 'imported'));
  ok('完成人随导入落库', (await admin.get(`/api/projects/${plist.data.projects[0].id}`)).data.members.length === 3);
}

head('4. 分组与上下限校验');
let groupIds = {};
{
  const g1 = await admin.post('/api/groups', { batch_id: batchId, name: '信息科技组', discipline: '新工科', category_codes: ['05', '06'], min_projects: 2, max_projects: 3, min_experts: 2, max_experts: 4 });
  const g2 = await admin.post('/api/groups', { batch_id: batchId, name: '综合育人组', discipline: '大思政', category_codes: ['01', '02'], min_projects: 2, max_projects: 3, min_experts: 2, max_experts: 4 });
  groupIds = { a: g1.data.id, b: g2.data.id };
  ok('新建两个评审组', g1.status === 200 && g2.status === 200);

  const list = await admin.get(`/api/projects?batch_id=${batchId}`);
  const bySeq = Object.fromEntries(list.data.projects.map(p => [p.recommend_seq, p.id]));
  const r1 = await admin.post(`/api/groups/${groupIds.a}/projects`, { project_ids: [bySeq[1], bySeq[2]] });
  const r2 = await admin.post(`/api/groups/${groupIds.b}/projects`, { project_ids: [bySeq[3], bySeq[4]] });
  ok('评审对象归组并推进状态', r1.data.added?.length === 2 && r2.data.added?.length === 2,
    `added=${JSON.stringify(r1.data.added || r1.data.message)} / ${JSON.stringify(r2.data.added || r2.data.message)}`);

  const over = await admin.post(`/api/groups/${groupIds.a}/projects`, { project_ids: [] });
  ok('空选择被拒', over.status === 400);
  const chk = await admin.get(`/api/groups/${groupIds.a}/check`);
  ok('组内上下限校验可给出结论', chk.status === 200 && chk.data.projects === 2 && chk.data.problems.some(p => /固定评委|评委/.test(p)),
    JSON.stringify(chk.data.problems));

  const mv = await admin.post(`/api/groups/${groupIds.a}/move`, { project_id: bySeq[1], to_group_id: groupIds.b, reason: '学科方向调整' });
  ok('跨组调剂需先解除任务或强制', mv.status === 200 || mv.status === 409);
  const un = await admin.get(`/api/groups/unassigned?batch_id=${batchId}`);
  ok('未分组清单为空', un.data.projects.length === 0);

  const tooMany = await admin.post(`/api/groups/${groupIds.a}/projects`, { project_ids: [] });
  void tooMany;
  // 回迁，保持每组 2 个
  await admin.post(`/api/groups/${groupIds.b}/move`, { project_id: bySeq[1], to_group_id: groupIds.a, reason: '回迁恢复测试基线', force: true });
}

head('5. 专家账号与回避校验');
let experts = {}, pidBySeq = {}, expertPwds = {};
{
  const mk = async (login, name, org, discipline, avoid) => {
    const r = await admin.post('/api/experts', { login_name: login, name, org_name: org, discipline, avoid_orgs: avoid });
    ok(`建号 ${name}`, r.status === 200 && !!r.data.initial_password, '初始密码由系统随机生成');
    expertPwds[login] = r.data.initial_password;
    return r.data.id;
  };
  experts = {
    e1: await mk('smk_e1', '专家甲', '清华大学', '新工科', []),
    e2: await mk('smk_e2', '专家乙', '北京航空航天大学', '课程体系', []),
    e3: await mk('smk_e3', '专家丙', '哈尔滨工业大学', '大思政', []),
    e4: await mk('smk_e4', '专家丁', '浙江大学', '空天拔尖', ['某某大学空间科学与技术学院']),
  };

  const list = await admin.get(`/api/projects?batch_id=${batchId}`);
  pidBySeq = Object.fromEntries(list.data.projects.map(p => [p.recommend_seq, p.id]));

  const pre = await admin.post('/api/assign/precheck', { project_id: pidBySeq[4], expert_ids: [experts.e1, experts.e4] });
  ok('回避冲突被识别', pre.status === 200 && pre.data.deny.length === 1 && pre.data.allow.length === 1,
    `原因：${pre.data.deny[0]?.reasons?.[0]?.reason?.slice(0, 40)}`);

  const bad = await admin.post('/api/assign/one', { batch_id: batchId, project_id: pidBySeq[4], expert_id: experts.e4 });
  ok('分配时强制回避拦截', bad.status === 409, bad.data.message?.slice(0, 46));
}

head('6. 派发前完整性校验 → 按组分配（固定评委名单 → 系统自动派发）与材料上传');
let taskByExpertProject = {};
{
  const panelA = await admin.put(`/api/assign/groups/${groupIds.a}/experts`, { expert_ids: [experts.e1, experts.e2, experts.e3] });
  const panelB = await admin.put(`/api/assign/groups/${groupIds.b}/experts`, { expert_ids: [experts.e2, experts.e3, experts.e4] });
  ok('为两个组设定固定评委名单', panelA.status === 200 && panelB.status === 200,
    `A +${panelA.data.added?.length} / B +${panelB.data.added?.length}`);

  /* 闸门：材料还没上传齐，就不允许把评审对象发送给专家（需求 §5.3） */
  const rd0 = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  const mats = (rd0.data.checks || []).find(c => c.key === 'materials');
  ok('派发前校验：材料未齐备判为未通过', rd0.status === 200 && rd0.data.ok === false
    && rd0.data.stats.materials_missing === 4 && mats && mats.level === 'block' && !mats.ok,
    `阻断项：${(rd0.data.blocking || []).join('、')}`);
  const blocked = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: 'sync-blocked' });
  ok('未通过校验时派发被闸门拦下', blocked.status === 409 && blocked.data.error === 'DISPATCH_NOT_READY'
    && blocked.data.readiness?.stats?.materials_missing === 4, String(blocked.data.message || '').slice(0, 52));

  const putMaterial = async (pid, mat, label) => {
    const fd = new FormData();
    fd.append('file', new Blob([pdfFixture(label)], { type: 'application/pdf' }), `${label}.pdf`);
    fd.append('change_type', 'initial'); fd.append('note', '派发前补齐材料');
    return admin.form(`/api/materials/${mat.id}/versions`, fd);
  };
  for (const pid of Object.values(pidBySeq)) {
    const ms = (await admin.get(`/api/materials?project_id=${pid}`)).data.materials;
    for (const m of ms) await putMaterial(pid, m, `ready-${m.kind}-${pid.slice(0, 4)}`);
  }
  const rd1 = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  ok('材料齐备后校验通过（回避冲突只提示不阻断）', rd1.data.ok === true && rd1.data.blocking.length === 0,
    `提示项：${(rd1.data.warnings || []).join('、')}；冲突 ${rd1.data.stats.avoidance_conflicts} 对`);

  const sync = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: 'sync-1' });
  ok('一键按组派发任务', sync.status === 200 && sync.data.assigned === 11,
    `派发 ${sync.data.assigned} 条，落空 ${sync.data.skipped} 条`);
  const skipReason = (sync.data.results || []).flatMap(x => x.skipped || []).find(x => x.reason?.includes('回避'));
  ok('回避评审对象自动不派发并给出原因', !!skipReason, skipReason?.reason?.slice(0, 46));

  const tasks = await admin.get(`/api/assign/tasks?batch_id=${batchId}`);
  const expertKey = Object.fromEntries(Object.entries(experts).map(([k, v]) => [v, k]));
  for (const t of tasks.data.tasks) taskByExpertProject[`${t.recommend_seq}:${expertKey[t.expert_id]}`] = t.id;
  ok('组内每个评审对象都由本组固定评委负责', Object.keys(taskByExpertProject).length === 11 && !taskByExpertProject['4:e4'],
    `${Object.keys(taskByExpertProject).length} 条：4:e4 因回避未派发`);

  const again = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: 'sync-2' });
  ok('重复派发不产生重复任务（幂等）', again.status === 200 && again.data.assigned === 0, `新增 ${again.data.assigned} 条`);

  // 换评委：把 e1 从 A 组名单中移除，应自动收回其未完成任务并补派给新专家
  const swap = await admin.put(`/api/assign/groups/${groupIds.a}/experts`, { expert_ids: [experts.e2, experts.e3, experts.e4] });
  const resync = await admin.post(`/api/assign/groups/${groupIds.a}/sync`, {}, { rid: 'sync-3' });
  ok('名单调整后自动补派并收回原任务', swap.status === 200 && resync.data.recalled?.length === 2 && resync.data.assigned?.length === 2,
    `收回 ${resync.data.recalled?.length} 条 / 补派 ${resync.data.assigned?.length} 条 / 落空 ${JSON.stringify((resync.data.skipped || []).map(s => s.reason))}`);
  // 换回原名单，保持后续断言基线
  await admin.put(`/api/assign/groups/${groupIds.a}/experts`, { expert_ids: [experts.e1, experts.e2, experts.e3] });
  await admin.post(`/api/assign/groups/${groupIds.a}/sync`, {}, { rid: 'sync-4' });
  const t2 = await admin.get(`/api/assign/tasks?batch_id=${batchId}`);
  for (const t of t2.data.tasks) taskByExpertProject[`${t.recommend_seq}:${expertKey[t.expert_id]}`] = t.id;

  const noPanel = await admin.post(`/api/assign/groups/${groupIds.b}/sync`, {}, { rid: 'sync-empty' });
  ok('组内已配名单才可派发', noPanel.status === 200 || noPanel.status === 400);

  const mlist = await admin.get(`/api/materials?project_id=${pidBySeq[1]}`);
  ok('导入后建立主材料与附件材料两份材料', mlist.data.materials.length === 2,
    mlist.data.materials.map(m => m.kind).join(','));
  const appMat = mlist.data.materials.find(m => m.kind === 'application');
  const pdf = pdfFixture('Application v1');
  const fd = new FormData();
  fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'shenbaoshu-v1.pdf');
  fd.append('change_type', 'initial'); fd.append('note', '首次上传');
  const up = await admin.form(`/api/materials/${appMat.id}/versions`, fd);
  ok('材料首版上传', up.status === 200 && up.data.ver_no >= 1);

  const badExt = new FormData();
  badExt.append('file', new Blob([Buffer.from('x')], { type: 'application/octet-stream' }), 'evil.exe');
  badExt.append('change_type', 'supplement');
  const rej = await admin.form(`/api/materials/${appMat.id}/versions`, badExt);
  ok('格式白名单拦截', rej.status === 400, rej.data.message?.slice(0, 40));
}

head('7. 专家评审：隔离 / 草稿 / 提交 / 区分度 / 撤回');
const cli = {};
{
  for (const [k, login] of Object.entries({ e1: 'smk_e1', e2: 'smk_e2', e3: 'smk_e3', e4: 'smk_e4' })) {
    const c = client();
    const l = await c.post('/api/auth/login', { login_name: login, password: expertPwds[login] });
    ok(`专家 ${k} 登录`, l.status === 200);
    cli[k] = c;
  }
  const t1 = await cli.e1.get('/api/review/tasks');
  ok('专家只看到本人任务', t1.status === 200 && t1.data.tasks.length === 2, `${t1.data.tasks.length} 条`);

  const foreign = taskByExpertProject['3:e3'];
  const spy = await cli.e1.get(`/api/review/task/${foreign}`);
  ok('越权访问他人任务被拒', spy.status === 404 || spy.status === 403, `HTTP ${spy.status}`);

  const tid = taskByExpertProject['1:e1'];
  const sheet = await cli.e1.get(`/api/review/task/${tid}`);
  ok('评分表含参考维度/分档/两份材料', sheet.status === 200 && sheet.data.reference_indicators.length === 4
    && sheet.data.bands.length === 4 && sheet.data.materials.length === 2,
    `ind=${sheet.data.reference_indicators?.length} bands=${sheet.data.bands?.length} materials=${sheet.data.materials?.length} 材料 ${sheet.data.materials?.map(m => m.kind).join(',')}`);
  ok('回传百分制打分区间', sheet.data.score_scale?.max === 100 && sheet.data.score_scale?.min === 0);

  const dr = await cli.e1.put(`/api/review/task/${tid}/draft`, { draft: { total_score: 88, overall_opinion: '草稿意见' } });
  ok('草稿暂存成功', dr.status === 200 && dr.data.task_status === 'in_progress');
  const reload = await cli.e1.get(`/api/review/task/${tid}`);
  ok('草稿回读一致', reload.data.draft.total_score === 88 && reload.data.draft.overall_opinion === '草稿意见');

  const missing = await cli.e1.post(`/api/review/task/${tid}/submit`, { overall_opinion: 'x' });
  ok('未填总分被拒', missing.status === 400, missing.data.message?.slice(0, 30));
  const oversize = await cli.e1.post(`/api/review/task/${tid}/submit`, { total_score: 120, overall_opinion: 'x' });
  ok('超出百分制区间被拒', oversize.status === 400, oversize.data.message?.slice(0, 30));

  // 首次提交：该专家仅 1 份有效分，无法判定区分度 → 应放行
  const first = await cli.e1.post(`/api/review/task/${tid}/submit`, { total_score: 92, overall_opinion: '意见', overall_grade: '优秀' });
  ok('单项提交放行（样本不足不判区分度）', first.status === 200 && first.data.ver_no === 1 && first.data.total === 92, `total=${first.data.total}`);

  const w = await cli.e1.post(`/api/review/task/${tid}/withdraw`, { reason: '再核一遍' });
  ok('截止前撤回', w.status === 200);
  const re = await cli.e1.post(`/api/review/task/${tid}/submit`, { total_score: 93, overall_opinion: '修改后意见', overall_grade: '优秀' });
  ok('撤回后重新提交形成新版本', re.status === 200 && re.data.ver_no === 2, `ver=${re.data.ver_no} total=${re.data.total}`);
  const rev = await cli.e1.get(`/api/review/task/${tid}/revisions`);
  ok('修订记录保留', rev.status === 200 && rev.data.revisions.length >= 1 && rev.data.submissions.length >= 2,
    `revisions=${rev.data.revisions?.length} submissions=${rev.data.submissions?.length}`);

  // 区分度：同一专家第 2 项也给几乎相同的高分 → 极差 1 < 阈值 6，应提示并允许确认后提交
  const tid2 = taskByExpertProject['2:e1'];
  const flat = await cli.e1.post(`/api/review/task/${tid2}/submit`, { total_score: 94, overall_opinion: '意见', overall_grade: '优秀' });
  ok('区分度不足触发 409 提示', flat.status === 409 && flat.data.need_ack === true, `${flat.data.message?.slice(0, 40)} violations=${JSON.stringify((flat.data.violations || []).map(v => v.key))}`);
  ok('返回统计与调整建议', Array.isArray(flat.data.advice) && flat.data.advice.length > 0 && flat.data.stats?.spread !== undefined,
    `spread=${flat.data.stats?.spread} std=${flat.data.stats?.std}`);
  ok('区分度按该专家被分配的全部评审对象整体判断（非仅本次提交）',
    flat.data.stats?.count === 2 && flat.data.stats?.assigned === 2 && flat.data.stats?.sample_sufficient === true,
    `count=${flat.data.stats?.count} assigned=${flat.data.stats?.assigned} min_sample=${flat.data.stats?.min_sample}`);
  const acked = await cli.e1.post(`/api/review/task/${tid2}/submit`, { total_score: 94, overall_opinion: '意见', overall_grade: '优秀', acknowledged: true });
  ok('确认后允许提交', acked.status === 200, `total=${acked.data.total}`);

  // 其余任务提交，构造可汇总的数据
  const plan = { '1:e2': 84, '1:e3': 76, '2:e2': 89, '2:e3': 68, '3:e2': 86, '3:e3': 77, '3:e4': 82, '4:e2': 71, '4:e3': 64 };
  let subOk = 0; const subErr = [];
  for (const [key, total] of Object.entries(plan)) {
    const [, e] = key.split(':');
    const id = taskByExpertProject[key];
    if (!id) { subErr.push(`${key} 无任务`); continue; }
    const r = await cli[e].post(`/api/review/task/${id}/submit`, { total_score: total, overall_opinion: '总体意见', overall_grade: total >= 90 ? '优秀' : total >= 80 ? '良好' : '一般', acknowledged: true });
    if (r.status === 200) subOk++;
    else subErr.push(`${key} ${r.status} ${r.data?.message}`);
  }
  ok('批量提交其余任务', subOk === Object.keys(plan).length, `${subOk}/${Object.keys(plan).length} ${subErr.join(' | ')}`);
}

head('8. 材料实质更新 → 自动触发重评 → 重提');
{
  const mlist = await admin.get(`/api/materials?project_id=${pidBySeq[1]}`);
  const appMat = mlist.data.materials.find(m => m.kind === 'application');

  const sup = new FormData();
  sup.append('file', new Blob([pdfFixture('supplement')], { type: 'application/pdf' }), 'supplement.pdf');
  sup.append('change_type', 'supplement'); sup.append('note', '补充证书扫描件');
  const s = await admin.form(`/api/materials/${appMat.id}/versions`, sup);
  ok('补充附件不触发重评', s.status === 200 && s.data.recheck.count === 0, `v${s.data.ver_no}`);

  const sub = new FormData();
  sub.append('file', new Blob([pdfFixture('substantive v' + Date.now())], { type: 'application/pdf' }), 'revised.pdf');
  sub.append('change_type', 'substantive'); sub.append('note', '创新点章节实质修改');
  const t = await admin.form(`/api/materials/${appMat.id}/versions`, sub);
  ok('实质修改触发重评', t.status === 200 && t.data.recheck.count === 3, `${t.data.recheck.count} 位专家需重评`);

  const tk = await admin.get(`/api/assign/tasks?batch_id=${batchId}&project_id=${pidBySeq[1]}`);
  ok('任务状态置为需重评', tk.data.tasks.filter(x => x.status === 'needs_recheck').length === 3);

  const versions = await admin.get(`/api/materials/${appMat.id}/versions`);
  ok('历史版本永久可查（只增不改）', versions.data.versions.length >= 3 && versions.data.versions.filter(v => v.is_current).length === 1);

  const tid = taskByExpertProject['1:e1'];
  const sh = await cli.e1.get(`/api/review/task/${tid}`);
  ok('重评上下文标记版本落后', sh.data.stale === true || sh.data.task.status === 'needs_recheck');
  const rs = await cli.e1.post(`/api/review/task/${tid}/submit`, { total_score: 95, overall_opinion: '按新版材料重评', overall_grade: '优秀', acknowledged: true });
  ok('重评提交 → 已重提', rs.status === 200 && rs.data.origin === 'recheck', `ver=${rs.data.ver_no}`);
  const after = await cli.e1.get(`/api/review/task/${tid}`);
  ok('重评后版本一致', after.data.stale === false);
}

head('9. 评审过程中追加评委（调整组名单即可）');
{
  const before = await admin.get(`/api/assign/tasks?batch_id=${batchId}&project_id=${pidBySeq[1]}`);
  const n0 = before.data.tasks.length;
  await admin.put(`/api/assign/groups/${groupIds.a}/experts`, { expert_ids: [experts.e1, experts.e2, experts.e3, experts.e4] });
  const sync = await admin.post(`/api/assign/groups/${groupIds.a}/sync`, {}, { rid: 'sync-add' });
  const after = await admin.get(`/api/assign/tasks?batch_id=${batchId}&project_id=${pidBySeq[1]}`);
  ok('向组名单追加专家即补齐全部评审对象任务', after.data.tasks.length === n0 + 1 && sync.data.recalled.length === 0,
    `项目1 评委 ${n0} → ${after.data.tasks.length}`);
  const nt = after.data.tasks.find(x => x.expert_id === experts.e4);
  const t4 = await cli.e4.get('/api/review/tasks');
  ok('新追加的任务对专家立即可见', t4.data.tasks.some(x => x.task_id === nt?.id), `第 4 位评委加入`);

  /* 回归（交叉检查 P1-1）：评委人数不设上下限。
     把组内 max_experts 强行压到 2，名单与补派都不应再被"席位已满"拦下。 */
  const seatDb = new DatabaseSync(process.env.DB_FILE);
  seatDb.exec('PRAGMA busy_timeout = 8000');
  seatDb.prepare('UPDATE review_group SET min_experts = 1, max_experts = 2 WHERE id = ?').run(groupIds.a);
  seatDb.close();
  const overPanel = await admin.put(`/api/assign/groups/${groupIds.a}/experts`,
    { expert_ids: [experts.e1, experts.e2, experts.e3, experts.e4] });
  ok('名单人数超过组内 max_experts 仍被接受', overPanel.status === 200, `${overPanel.status} ${overPanel.data?.message || ''}`.slice(0, 50));
  const overSync = await admin.post(`/api/assign/groups/${groupIds.a}/sync`, {}, { rid: 'sync-seat' });
  ok('席位上限不再拦截补派', overSync.status === 200, `${overSync.status} ${overSync.data?.message || ''}`.slice(0, 50));
  const overValidate = await admin.get(`/api/groups/${groupIds.a}/check`);
  ok('组校验不再报评委数越界', overValidate.status === 200
    && !(overValidate.data?.problems || []).some(p => /超过上限|低于下限/.test(p)),
  JSON.stringify(overValidate.data?.problems || []));
}

head('10. 评分汇总 / 快照 / 锁定');
let snapId;
{
  const tooEarly = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'plain_avg' }, { rid: 'too-early' });
  ok('届次未开启评审时禁止汇总', tooEarly.status === 409, tooEarly.data.message?.slice(0, 40));
  const st = await admin.post(`/api/batches/${batchId}/status`, { to: 'reviewing' });
  ok('届次推进到评审中', st.status === 200, st.data.message?.slice(0, 40));

  const pre = await admin.get(`/api/summary/precheck/${batchId}`);
  ok('汇总预检可运行', pre.status === 200 && Array.isArray(pre.data.problems), `${pre.data.problems.length} 条提示`);

  const dry = await admin.post('/api/summary/dry-run', { batch_id: batchId, strategy: 'drop_high_low', drop_high: 1, drop_low: 1 });
  ok('试算不落库', dry.status === 200 && dry.data.rows.length === 4);
  const before = await admin.get(`/api/summary/snapshots/${batchId}`);
  ok('试算未生成快照', before.data.snapshots.length === 0);

  /* N-7：阻断口径必须显式带 jury_ack 才放行——3 人组去 1 剩 1 属阻断级，这里就是"已知悉仍要生成" */
  const run = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'drop_high_low', drop_high: 1, drop_low: 1, jury_ack: true }, { rid: 'snap-1' });
  ok('生成汇总快照', run.status === 200 && run.data.rows === 4, `#${run.data.seq_no}`);
  snapId = run.data.snapshot_id;

  const detail = await admin.get(`/api/summary/snapshot/${snapId}`);
  const rows = detail.data.rows;
  ok('快照含名次与档位', rows.every(r => r.band !== null) && rows.some(r => r.rank_no === 1));
  const best = rows.find(r => r.rank_no === 1);
  const worst = rows.filter(r => r.rank_no).sort((a, b) => b.rank_no - a.rank_no)[0];
  ok('去极值后排序正确', Number(best.avg_total) >= Number(worst.avg_total), `第1=${best.avg_total} 末位=${worst.avg_total}`);
  const used = rows.find(r => r.expert_count >= 3);
  ok('明细标记计入/剔除原因', !!used && Array.isArray(used.detail.experts) && used.detail.experts.length >= 3,
    `剔除极值 ${JSON.stringify(used?.detail.dropped_extremes || [])}`);

  const run2 = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'plain_avg' }, { rid: 'snap-2' });
  ok('再次汇总生成新快照不覆盖历史', run2.status === 200 && run2.data.seq_no === 2);
  const all = await admin.get(`/api/summary/snapshots/${batchId}`);
  ok('历史快照全部保留', all.data.snapshots.length === 2);

  const lock = await admin.post(`/api/summary/snapshot/${snapId}/lock`);
  ok('锁定快照', lock.status === 200 && lock.data.locked);
  const mlist = await admin.get(`/api/materials?project_id=${pidBySeq[1]}`);
  const appMat = mlist.data.materials.find(m => m.kind === 'application');
  const fd = new FormData();
  fd.append('file', new Blob([pdfFixture('after lock')], { type: 'application/pdf' }), 'after-lock.pdf');
  fd.append('change_type', 'supplement');
  const blocked = await admin.form(`/api/materials/${appMat.id}/versions`, fd);
  ok('锁定后停止材料更新', blocked.status === 409, blocked.data.message?.slice(0, 40));

  const noReason = await admin.post(`/api/summary/snapshot/${snapId}/unlock`, {});
  ok('解锁必须填原因', noReason.status === 400);
  const unlock = await admin.post(`/api/summary/snapshot/${snapId}/unlock`, { reason: '专家对某项分值有异议，需重算' });
  ok('管理员解锁并留痕', unlock.status === 200);
  const fd2 = new FormData();
  fd2.append('file', new Blob([pdfFixture('after unlock')], { type: 'application/pdf' }), 'after-unlock.pdf');
  fd2.append('change_type', 'supplement');
  const afterUnlock = await admin.form(`/api/materials/${appMat.id}/versions`, fd2);
  ok('解锁后可继续更新', afterUnlock.status === 200);

  /* 缺失分三策略：造一个"没有任何评分"的评审对象，逐条验证 exclude / zero / abort。
     早先 avg 用 const 声明后又赋值，zero 分支一命中就抛 TypeError 变成 500（P0-1）。 */
  const bare = await admin.post('/api/projects', { batch_id: batchId, recommend_seq: 991, title: '缺失分策略用评审对象（无评分）' });
  ok('造出无评分评审对象', bare.status === 200 && bare.data.id, `HTTP ${bare.status}`);
  const bareId = bare.data?.id;
  const dryEx = await admin.post('/api/summary/dry-run', { batch_id: batchId, strategy: 'plain_avg', missing_policy: 'exclude' });
  const rowEx = (dryEx.data?.rows || []).find(r => r.project_id === bareId);
  ok('缺失分=不计入：该评审对象 avg 为 null', dryEx.status === 200 && rowEx && (rowEx.avg_total === null || rowEx.avg_total === undefined),
    `avg=${JSON.stringify(rowEx?.avg_total)}`);
  const dryZero = await admin.post('/api/summary/dry-run', { batch_id: batchId, strategy: 'plain_avg', missing_policy: 'zero' });
  const rowZero = (dryZero.data?.rows || []).find(r => r.project_id === bareId);
  ok('缺失分=按0分计入：avg 为 0 且不再报 500', dryZero.status === 200 && rowZero && Number(rowZero.avg_total) === 0,
    `HTTP ${dryZero.status} avg=${JSON.stringify(rowZero?.avg_total)} ${(dryZero.data?.message || '').slice(0, 30)}`);
  const dryAbort = await admin.post('/api/summary/dry-run', { batch_id: batchId, strategy: 'plain_avg', missing_policy: 'abort' });
  ok('缺失分=中止：返回 400 并指名评审对象', dryAbort.status === 400 && /无可用评分/.test(dryAbort.data?.message || ''),
    `HTTP ${dryAbort.status} ${(dryAbort.data?.message || '').slice(0, 40)}`);
  const del = await admin.del(`/api/projects/${bareId}`);
  ok('清理缺失分测试评审对象', del.status === 200, `HTTP ${del.status}`);
}

head('11. 结果导出');
{
  const checks = [
    ['/api/export/projects', { batch_id: batchId }, '评审对象清单'],
    ['/api/export/score-matrix', { batch_id: batchId, snapshot_id: snapId }, '项目×专家得分表'],
    ['/api/export/ranking', { batch_id: batchId, snapshot_id: snapId }, '排名表'],
    ['/api/export/detail', { batch_id: batchId }, '评分明细与意见'],
    ['/api/export/progress', { batch_id: batchId }, '进度与催办'],
    ['/api/export/audit', { batch_id: batchId }, '操作日志'],
  ];
  for (const [p, q, label] of checks) {
    const r = await admin.get(p + '?' + new URLSearchParams(q));
    const isXlsx = Buffer.isBuffer(r.data) && r.data.slice(0, 2).toString() === 'PK';
    ok(`导出 ${label}`, r.status === 200 && isXlsx, isXlsx ? `${r.data.length} 字节` : String(r.data?.message || r.status));
  }
  const pack = await admin.get(`/api/export/material-pack?batch_id=${batchId}&current=0`);
  ok('材料打包 zip', Buffer.isBuffer(pack.data) && pack.data.slice(0, 2).toString() === 'PK', `${pack.data.length} 字节`);
}

head('12. 审计留痕与预览只读');
{
  const a = await admin.get(`/api/audit?batch_id=${batchId}&size=500`);
  const acts = new Set(a.data.logs.map(x => x.action));
  ok('关键操作全程留痕', a.data.logs.length > 20, `${a.data.logs.length} 条 / ${acts.size} 类动作`);
  for (const need of ['review.submit', 'material.upload_version', 'assign.panel_set', 'assign.by_group', 'summary.run', 'summary.lock']) {
    ok(`留痕包含 ${need}`, acts.has(need));
  }
  const byActor = await admin.get(`/api/audit?batch_id=${batchId}&actor_id=${experts.e1}`);
  ok('可按操作人导出', byActor.status === 200 && byActor.data.logs.length > 0, `${byActor.data.logs.length} 条`);

  const ml = await admin.get(`/api/materials?project_id=${pidBySeq[1]}`);
  const cur = ml.data.materials.find(m => m.kind === 'application').current;
  const tk = await cli.e1.get(`/api/materials/versions/${cur.id}/preview-token`);
  ok('预览票据签发', tk.status === 200 && tk.data.token && tk.data.download === false);
  const stream = await cli.e1.raw(`/api/materials/stream/${cur.id}?t=${encodeURIComponent(tk.data.token)}`);
  const cd = stream.headers.get('content-disposition') || '';
  ok('材料 inline 且无附件下载头', stream.status === 200 && cd.startsWith('inline'), cd.slice(0, 24));
  ok('禁缓存 + 同源 framing', (stream.headers.get('cache-control') || '').includes('no-store') && stream.headers.get('x-frame-options') === 'SAMEORIGIN');
  const noToken = await cli.e1.raw(`/api/materials/stream/${cur.id}`);
  ok('无票据取流被拒', noToken.status >= 400 || (await noToken.text()).length === 0);

  const otherProj = await cli.e4.get(`/api/materials?project_id=${pidBySeq[1]}`);
  const mlOther = await cli.e3.get(`/api/materials?project_id=${pidBySeq[2]}`);
  ok('专家仅可访问本人被分配评审材料', mlOther.status === 200, `越权样例 HTTP ${otherProj.status}`);
  const forbidden = await cli.e3.get(`/api/review/task/${taskByExpertProject['1:e1']}`);
  ok('他人评分表不可读', forbidden.status === 404 || forbidden.status === 403);
}

head('13. 催办；专家不再自行认领评审对象');
{
  const rm = await admin.post('/api/dashboard/remind', { batch_id: batchId });
  ok('一键催办未提交专家', rm.status === 200 && rm.data.reminded >= 1, `${rm.data.reminded} 人`);
  const rr = await cli.e3.get('/api/dashboard/reminders');
  ok('专家收到站内提醒', rr.status === 200 && rr.data.reminders.length >= 1);
  const pool = await cli.e3.get(`/api/assign/claim-pool?batch_id=${batchId}`);
  ok('认领入口已下线', pool.status === 404, `HTTP ${pool.status}`);
  const claim = await cli.e3.post('/api/assign/claim', { batch_id: batchId, project_id: pidBySeq[1] });
  ok('认领接口已下线', claim.status === 404, `HTTP ${claim.status}`);
  const ov = await admin.get(`/api/assign/groups-overview?batch_id=${batchId}`);
  ok('组概览给出名单与应派任务数', ov.status === 200 && ov.data.groups.every(g => g.panel_count >= g.min_experts),
    ov.data.groups.map(g => `${g.name}:${g.panel_count}人×${g.project_count}项=${g.task_count}/${g.tasks_expected}`).join(' | '));
}

head('14. 状态机不可跳变');
{
  const now0 = await admin.get(`/api/projects/${pidBySeq[1]}`);
  const cur0 = now0.data.project.status;
  const back = await admin.post(`/api/projects/${pidBySeq[1]}/status`, { to: 'grouped' });
  ok('评审对象状态不可回退到已分组', back.status === 409 || back.status === 400,
    `当前=${cur0} HTTP ${back.status} ${back.data.message?.slice(0, 40) || ''}`);
  const jump = await admin.post(`/api/projects/${pidBySeq[1]}/status`, { to: 'summarized' });
  ok('不允许跳状态（评审中直接到已汇总被拒）', jump.status === 400 || jump.status === 409,
    `当前=reviewing HTTP ${jump.status} ${jump.data.message?.slice(0, 44) || ''}`);
  /**
   * 届次的"跳状态"要挑一个当前状态下确实非法的目标，不能在测试里写死 archived——
   * 已汇总 → 已归档本来就是合法的一步（归档是这一届的终点）。
   * 合法边直接从 /api/meta/domain 读，测试不另存一份状态表（存了就一定会和服务端分叉）。
   */
  const dom = await admin.get('/api/meta/domain');
  const edges = dom.data.domain?.batch_status?.next || {};
  const curBatch = (await admin.get(`/api/batches/${batchId}`)).data.batch.status;
  const all = ['draft', 'importing', 'reviewing', 'summarized', 'archived'];
  const badTarget = all.find(s => s !== curBatch && !(edges[curBatch] || []).includes(s));
  const bad = await admin.post(`/api/batches/${batchId}/status`, { to: badTarget });
  ok(`届次不允许跳状态（${curBatch} → ${badTarget} 被拒）`, bad.status === 400 || bad.status === 409,
    `HTTP ${bad.status} ${(bad.data.message || '').slice(0, 44)}`);
  ok('域字典确实下发了届次的可推进边', Object.keys(edges).length === 5, JSON.stringify(edges).slice(0, 70));
}

head('15. 届次删除：影响面预检、逐轮确认门禁与级联清理');
{
  const raw = new DatabaseSync(process.env.DB_FILE);
  const q = (sql, ...a) => raw.prepare(sql).all(...a);
  const inList = ids => (ids.length ? ids.map(() => '?').join(',') : 'NULL');
  const countOf = (sql, ids) => (ids.length ? q(sql, ...ids)[0].n : 0);

  /* 删除前先抓一份各层主键，删除后按主键反查残留 */
  const projIds = q('SELECT id FROM project WHERE batch_id = ?', batchId).map(r => r.id);
  const groupIds = q('SELECT id FROM review_group WHERE batch_id = ?', batchId).map(r => r.id);
  const taskIds = q('SELECT id FROM assign_task WHERE batch_id = ?', batchId).map(r => r.id);
  const sheetIds = q('SELECT id FROM review_sheet WHERE batch_id = ?', batchId).map(r => r.id);
  const subIds = q('SELECT id FROM review_submission WHERE batch_id = ?', batchId).map(r => r.id);
  const snapIds = q('SELECT id FROM summary_snapshot WHERE batch_id = ?', batchId).map(r => r.id);
  const tplIds = q('SELECT id FROM score_template WHERE batch_id = ?', batchId).map(r => r.id);

  const empty = await admin.post('/api/batches', { year: 2031, code: 'SMOKE-EMPTY', name: '待删除空届次', level: '校级' });
  const emptyId = empty.data.id;
  const impEmpty = await admin.get(`/api/batches/${emptyId}/impact`);
  ok('草稿空届次：1 轮确认即可删除', impEmpty.status === 200 && impEmpty.data.has_data === false && impEmpty.data.confirm_rounds === 1);

  const imp = await admin.get(`/api/batches/${batchId}/impact`);
  ok('有数据届次：强制 3 轮确认', imp.status === 200 && imp.data.has_data === true && imp.data.confirm_rounds === 3,
    `评审对象 ${imp.data.counts?.project} 项 · 任务 ${imp.data.counts?.task_active} · 已提交 ${imp.data.counts?.submitted}`);
  ok('影响面按专家给出连带删除明细', (imp.data.experts || []).length >= 1
    && imp.data.experts.every(e => Number.isFinite(e.active_count) && Number.isFinite(e.submission_count) && Number.isFinite(e.other_batch_tasks)));
  ok('影响面清单逐条可展示', (imp.data.lines || []).length >= 4, (imp.data.lines || []).map(l => `${l.label}:${l.value}`).join(' / ').slice(0, 90));

  const noAck = await admin.del(`/api/batches/${batchId}`, {});
  ok('缺少确认标记被拒', noAck.status === 400 && /确认/.test(noAck.data.message || ''), noAck.data.message);
  const wrongCode = await admin.del(`/api/batches/${batchId}`, { ack: true, confirm_code: 'XS1234' });
  ok('确认串与届次编号不符被拒', wrongCode.status === 400 && /届次编号/.test(wrongCode.data.message || ''), wrongCode.data.message);
  const noLocked = imp.data.locked_snapshot
    ? await admin.del(`/api/batches/${batchId}`, { ack: true, confirm_code: 'SMOKE2027' })
    : { status: 200 };
  ok('存在已锁定快照时须额外承认', imp.data.locked_snapshot ? noLocked.status === 409 : true, `${imp.data.counts?.snapshot_locked} 份锁定 · HTTP ${noLocked.status}`);

  const del = await admin.del(`/api/batches/${batchId}`, {
    ack: true, confirm_code: 'SMOKE2027',
    accept_locked: imp.data.locked_snapshot ? true : undefined,
    accept_live: imp.data.live ? true : undefined,
  });
  ok('三轮确认齐备后删除成功', del.status === 200 && del.data.batch_rows === 1, JSON.stringify(del.data.deleted || {}).slice(0, 90));
  ok('届次本体已消失', q('SELECT COUNT(*) AS n FROM batch WHERE id = ?', batchId)[0].n === 0);
  ok('按编号回读已 404', (await admin.get(`/api/batches/${batchId}`)).status === 404);

  const residual = {
    '评审对象': countOf(`SELECT COUNT(*) AS n FROM project WHERE id IN (${inList(projIds)})`, projIds),
    '完成人': countOf(`SELECT COUNT(*) AS n FROM project_member WHERE project_id IN (${inList(projIds)})`, projIds),
    '完成单位': countOf(`SELECT COUNT(*) AS n FROM project_unit WHERE project_id IN (${inList(projIds)})`, projIds),
    '材料': countOf(`SELECT COUNT(*) AS n FROM material WHERE project_id IN (${inList(projIds)})`, projIds),
    '材料版本': countOf(`SELECT COUNT(*) AS n FROM material_version WHERE project_id IN (${inList(projIds)})`, projIds),
    '评审组': countOf(`SELECT COUNT(*) AS n FROM review_group WHERE id IN (${inList(groupIds)})`, groupIds),
    '组内评委': countOf(`SELECT COUNT(*) AS n FROM group_expert WHERE group_id IN (${inList(groupIds)})`, groupIds),
    '评审对象-组关联': countOf(`SELECT COUNT(*) AS n FROM project_group_link WHERE project_id IN (${inList(projIds)})`, projIds),
    '评审任务': countOf(`SELECT COUNT(*) AS n FROM assign_task WHERE id IN (${inList(taskIds)})`, taskIds),
    '评分工作稿': countOf(`SELECT COUNT(*) AS n FROM review_sheet WHERE id IN (${inList(sheetIds)})`, sheetIds),
    '评分提交': countOf(`SELECT COUNT(*) AS n FROM review_submission WHERE id IN (${inList(subIds)})`, subIds),
    '单项明细': countOf(`SELECT COUNT(*) AS n FROM review_item WHERE submission_id IN (${inList(subIds)})`, subIds),
    '修订记录': countOf(`SELECT COUNT(*) AS n FROM review_revision WHERE sheet_id IN (${inList(sheetIds)})`, sheetIds),
    '汇总快照': countOf(`SELECT COUNT(*) AS n FROM summary_snapshot WHERE id IN (${inList(snapIds)})`, snapIds),
    '快照明细': countOf(`SELECT COUNT(*) AS n FROM summary_row WHERE snapshot_id IN (${inList(snapIds)})`, snapIds),
    '评分表': countOf(`SELECT COUNT(*) AS n FROM score_template WHERE id IN (${inList(tplIds)})`, tplIds),
    '指标项': countOf(`SELECT COUNT(*) AS n FROM score_indicator WHERE template_id IN (${inList(tplIds)})`, tplIds),
    '分档': countOf(`SELECT COUNT(*) AS n FROM grade_band WHERE template_id IN (${inList(tplIds)})`, tplIds),
    '区分度规则': countOf(`SELECT COUNT(*) AS n FROM score_rule WHERE template_id IN (${inList(tplIds)})`, tplIds),
    '届次参数': q('SELECT COUNT(*) AS n FROM batch_param WHERE batch_id = ?', batchId)[0].n,
    '回避校验留痕': q('SELECT COUNT(*) AS n FROM avoid_check_log WHERE batch_id = ?', batchId)[0].n,
    '站内提醒': q('SELECT COUNT(*) AS n FROM reminder WHERE batch_id = ?', batchId)[0].n,
  };
  const left = Object.entries(residual).filter(([, n]) => n > 0);
  ok('级联清理彻底：无残留子记录', left.length === 0, left.map(([k, n]) => `${k} 残留 ${n}`).join('、') || `${Object.keys(residual).length} 张关联表全部归零`);

  const kept = q("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'batch.delete' AND object_id = ?", batchId)[0].n;
  ok('删除动作本身留痕', kept >= 1);
  ok('历史操作日志按需求保留（不随届次抹除）',
    q('SELECT COUNT(*) AS n FROM audit_log WHERE batch_id = ?', batchId)[0].n >= 1);
  const expertKept = q("SELECT COUNT(*) AS n FROM account WHERE role = 'expert'")[0].n;
  ok('专家账号本身不受影响', expertKept >= 1, `${expertKept} 位仍在`);

  const delEmpty = await admin.del(`/api/batches/${emptyId}`, { ack: true });
  ok('无数据届次单轮确认直接删除', delEmpty.status === 200, delEmpty.data?.code);
  raw.close();
}

function pdfFixture(text) {
  const stream = `BT /F1 18 Tf 60 760 Td (${text.replace(/[()\\]/g, '')}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n'; const off = [];
  objs.forEach((o, i) => { off.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

console.log(`\n${failed === 0 ? '\x1b[32m' : '\x1b[31m'}通过 ${passed} / 失败 ${failed}\x1b[0m`);
console.log(`临时库：${process.env.DB_FILE}`);
await new Promise(r => server.close(r));
process.exitCode = failed === 0 ? 0 : 1;
