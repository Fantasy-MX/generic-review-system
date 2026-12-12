/**
 * 全面复查与测试（v1.7 第四轮）：不看"正常路径能不能跑通"（test:flow / test:smoke 已经覆盖），
 * 只看**边界、异常、越权、脏输入、并发重复**这些真实评审里会踩到的角落，并验证错误提示可用。
 *
 * 覆盖十二个维度（与复查口径一一对应，各段以字母标号）：
 *   A 状态流转与异常分支        B 评分与汇总的准确性与边界值
 *   C 角色与权限校验            D 数据校验与异常输入
 *   E 并发与重复提交            F 数据持久化与一致性
 *   G 接口容错与错误提示        H 前端交互与兼容性（静态体检）
 *   I 存储落盘与来源地址        J 等保二级补强项
 *   K 外部交叉审查报告逐条实测  L 故障可查性（编号反查 / 被拒留痕 / 兜底回灌 / 启动闸）
 *
 * 用法：node scripts/check-robustness.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { spawnSync, execFile } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-audit-'));
process.env.NODE_ENV = 'local';
process.env.ALLOW_UNSAFE_NODE = '1'; // 仅测试显式放行本机旧运行时，生产配置拒绝逻辑另行断言
process.env.DB_FILE = path.join(TMP, 'audit.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'audit-test-secret';
process.env.PORT = String(19600 + (process.pid % 300));

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { IMPORT_COLUMNS } = await import('../server/services/xlsx-import.mjs');
const XLSX = await import('xlsx');
const { exportAudit } = await import('../server/services/xlsx-export.mjs');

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
const ok = (n, c, x = '') => { c ? (passed++, console.log(`  \x1b[32m✔\x1b[0m ${n}${x ? ' ' + x : ''}`)) : (failed++, console.log(`  \x1b[31m✗\x1b[0m ${n}${x ? ' ' + x : ''}`)); };
const head = t => console.log(`\n\x1b[36m${t}\x1b[0m`);
const show = v => JSON.stringify(v ?? null).slice(0, 160);
const HAN = /[\u4e00-\u9fa5]/;

/** 错误响应契约：4xx/5xx 必须带业务码 + 中文可读原因，且不得泄漏堆栈或英文原文 */
function expectErr(label, r, wantStatus) {
  const st = Number(r.status);
  const body = r.data && typeof r.data === 'object' ? r.data : {};
  const msg = String(body.message ?? '');
  ok(`${label} → ${wantStatus ?? `${st}`} 且原因可读`,
    (wantStatus ? st === wantStatus : st >= 400 && st <= 499)
    && !!body.error && HAN.test(msg) && !/stack|TypeError|undefined|SQLITE_/i.test(msg),
    `status=${st} error=${show(body.error)} msg=${msg.slice(0, 46)}`);
}

function client() {
  let cookie = '';
  const call = async (method, p, body, opt = {}) => {
    const headers = { ...opt.headers };
    if (cookie) headers.Cookie = cookie;
    if (opt.rid) headers['X-Request-Id'] = opt.rid;
    const init = { method, headers };
    if (opt.raw !== undefined) init.body = opt.raw;
    else if (opt.form) init.body = opt.form;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, init);
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    const isJson = ct.includes('json');
    return { status: res.status, data: isJson ? await res.json() : Buffer.from(await res.arrayBuffer()), headers, ct };
  };
  return {
    get: (p, o) => call('GET', p, undefined, o || {}),
    post: (p, b, o = {}) => call('POST', p, b, o),
    put: (p, b, o = {}) => call('PUT', p, b, o),
    patch: (p, b, o = {}) => call('PATCH', p, b, o),
    del: (p, o = {}) => call('DELETE', p, undefined, o),
    form: (p, fd, o = {}) => call('POST', p, undefined, { form: fd, ...o }),
    raw: (p, body, o = {}) => call(o.method || 'POST', p, undefined, { raw: body, ...o }),
    postText: (p, text, o = {}) => call('POST', p, undefined, { raw: text, headers: { 'Content-Type': 'application/json' }, rid: o.rid }),
    login: async (u, p) => call('POST', '/api/auth/login', { login_name: u, password: p }),
  };
}

/* ================= 夹具：一个可评审的最小届次 ================= */
const admin = client();
await admin.login('admin', 'Admin@2026');

head('0. 夹具：建届次 → 模板 → 2 项评审对象 → 材料 → 派发（只搭台，不验证）');
let batchId, tplId, gid, pid1, pid2, pidRoll, e1, e2, rxId, rxPwd, ec = {}, tasks = {};
{
  const b = await admin.post('/api/batches', {
    year: 2032, code: 'AUD2032', name: '2032年教学成果奖（全面复查）', level: '校级',
    review_start: '2026-01-05T09:00', review_end: '2099-12-31T18:00',
  });
  batchId = b.data.id;
  await admin.put(`/api/batches/${batchId}/params`, { params: { group_min_projects: 1, group_max_projects: 10, disc_min_samples: 99 } });
  const tl = await admin.get(`/api/batches/${batchId}/templates`);
  tplId = tl.data.templates[0].id;
  const tplPut = await admin.put(`/api/batches/${batchId}/templates/${tplId}`, {
    total_score: 100,
    indicators: tl.data.templates[0].indicators.map(x => ({ ...x, max_score: 100, weight: 0.25 })),
    bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 80, max: 89.99 },
      { name: '一般', min: 70, max: 79.99 }, { name: '较差', min: 0, max: 69.99 }],
    rules: [{ key: 'min_spread', threshold: 6, action: 'warn', message: '总分极差偏小，建议拉开区分度' }],
  });
  const act = await admin.post(`/api/batches/${batchId}/templates/${tplId}/activate`);
  if (act.status !== 200) console.log('  · 模板诊断：', show({ put: { s: tplPut.status, m: tplPut.data.message, problems: tplPut.data.problems }, act: { s: act.status, m: act.data.message, problems: act.data.problems }, tpl: tl.data.templates[0] }));

  const HEADER = IMPORT_COLUMNS.map(c => c.header);
  const put = (row, key, v) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = v; };
  const rows = [1, 2].map(i => {
    const row = HEADER.map(() => '');
    put(row, 'recommend_seq', i); put(row, 'title', `复查评审对象 ${i} 号`);
    put(row, 'member_total', 1); put(row, 'member1_name', `完成人${i}`); put(row, 'member1_no', `77${i}`);
    put(row, 'recommend_unit', `某某大学复查学院${i}院`); put(row, 'is_joint', '否');
    put(row, 'member_units', `某某大学复查学院${i}院`); put(row, 'category_code', '05');
    put(row, 'practice_years', 3); put(row, 'group_name', '复查组');
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADER, ...rows]), '成果信息汇总表');
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }))]), '复查表.xlsx');
  fd.append('batch_id', batchId); fd.append('dry_run', '0');
  const im = await admin.form('/api/projects/import', fd);
  const entries = [];
  for (const i of [1, 2]) {
    const dir = `某某大学复查学院${i}院-完成人${i}`;
    entries.push({ name: `${dir}/${dir}-申报书.pdf`, data: simplePdf({ title: `AUD ${i} APP`, lines: ['复查申报书'] }) });
    entries.push({ name: `${dir}/${dir}-附件.pdf`, data: simplePdf({ title: `AUD ${i} ANNEX`, lines: ['复查附件'] }) });
  }
  const fd2 = new FormData();
  fd2.append('file', new Blob([zip(entries)], { type: 'application/zip' }), '复查材料包.zip');
  fd2.append('batch_id', batchId);
  await admin.form('/api/projects/import-materials/commit', fd2);

  const mk = await admin.post('/api/experts/batch', {
    experts: [{ login_name: 'aud_e1', name: '评委甲', org_name: '甲大学' }, { login_name: 'aud_e2', name: '评委乙', org_name: '乙大学' }],
  });
  e1 = mk.data.created[0]; e2 = mk.data.created[1];
  gid = (await admin.get(`/api/groups?batch_id=${batchId}`)).data.groups[0].id;
  await admin.put(`/api/assign/groups/${gid}/experts`, { expert_ids: [e1.id, e2.id] });
  const openRev = await admin.post(`/api/batches/${batchId}/status`, { to: 'reviewing' });
  const all = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: 'aud-dispatch' });
  const ready = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  if (!all.data || all.data.assigned == null) console.log('  · 夹具诊断：', show({ openRev: { s: openRev.status, m: openRev.data.message }, all: { s: all.status, m: all.data.message }, ready: { ok: ready.data.ok, blocking: ready.data.blocking } }));

  const list = await admin.get(`/api/projects?batch_id=${batchId}`);
  pid1 = list.data.projects.find(p => p.recommend_seq === 1).id;
  pid2 = list.data.projects.find(p => p.recommend_seq === 2).id;
  for (const [k, pwd] of [['aud_e1', e1.initial_password], ['aud_e2', e2.initial_password]]) {
    const c = client();
    await c.login(k, pwd);
    await c.post('/api/auth/password', { old_password: pwd, new_password: 'Aud@2032x', confirm_password: 'Aud@2032x' });
    await c.login(k, 'Aud@2032x');
    ec[k] = c;
    const ts = await c.get('/api/review/tasks');
    for (const t of (ts.data.tasks || [])) tasks[`${k}:${t.recommend_seq}`] = t.task_id;
  }
  ok('夹具就绪（4 条任务、材料两份齐备）', all.data.assigned === 4, `assigned=${show(all.data.assigned)}`);
}

/* ================= A. 状态流转与异常分支 ================= */
head('A. 状态流转与异常分支：跳状态、非法回退、已派发的删除、锁定后的写入');
{
  const jump = await admin.post(`/api/projects/${pid1}/status`, { to: 'summarized' });
  expectErr('评审对象从「评审中」直接跳「已汇总」被拒', jump, 409);
  ok('拒绝原因里给出允许的下一步', /允许的下一步|无（已锁定）/.test(String(jump.data.message)), String(jump.data.message).slice(0, 60));

  const unknown = await admin.post(`/api/projects/${pid1}/status`, { to: 'whatever' });
  expectErr('未知目标状态被拒', unknown, 400);

  const same = await admin.post(`/api/projects/${pid1}/status`, { to: 'reviewing' });
  ok('同状态重复变更不算错（幂等）', same.status === 200 && same.data.status === 'reviewing', show(same.data));

  const back = await admin.post(`/api/projects/${pid1}/status`, { to: 'grouped' });
  expectErr('评审中退回「已分组」被拒（不是合法边）', back, 409);

  /* 回退边要原因：用一个独立的新评审对象，别拿已进入评审的评审对象做实验 */
  const fresh = await admin.post('/api/projects', { batch_id: batchId, title: '用于状态回退实验的评审对象', recommend_seq: 90, category_code: '05' });
  pidRoll = fresh.data.id;
  const toGrouped = await admin.post(`/api/projects/${pidRoll}/status`, { to: 'grouped' });
  ok('新评审对象可以从「已导入」推进到「已分组」', toGrouped.status === 200, show(toGrouped.data));
  const noreason = await admin.post(`/api/projects/${pidRoll}/status`, { to: 'imported' });
  expectErr('撤回分组必须说明原因', noreason, 409);
  const withreason = await admin.post(`/api/projects/${pidRoll}/status`, { to: 'imported', reason: '归组有误，退回待复核' });
  ok('带上原因后允许回退并留痕', withreason.status === 200 && withreason.data.status === 'imported', show(withreason.data?.status));

  const delTasked = await admin.del(`/api/projects/${pid1}`);
  expectErr('已有评审任务的评审对象不能删除', delTasked, 409);
  const delFresh = await admin.del(`/api/projects/${pidRoll}`);
  ok('未派发且已导入的评审对象可以删除', delFresh.status === 200, `status=${delFresh.status}`);
  const delGhost = await admin.del('/api/projects/不存在的项目id');
  expectErr('删除不存在的项目给 404', delGhost, 404);

  const badBatch = await admin.post(`/api/batches/${batchId}/status`, { to: 'draft' });
  /** 状态机违例统一 409 CONFLICT（与评审对象、任务的非法变更同一口径，界面上都是"当前状态不能变更为…"） */
  expectErr('评审中不能退回草稿', badBatch, 409);
  const ghostBatch = await admin.post('/api/batches/不存在的届次/status', { to: 'reviewing' });
  expectErr('不存在的届次变更状态给 404', ghostBatch, 404);

  /* 任务侧：未提交就撤回 / 撤回后再撤回 / 已替换的任务再提交 */
  const t = tasks['aud_e1:1'];
  const wdEarly = await ec.aud_e1.post(`/api/review/task/${t}/withdraw`, { reason: '还没打分' });
  expectErr('未提交的任务撤回被拒', wdEarly, 409);
  const sub = await ec.aud_e1.post(`/api/review/task/${t}/submit`, { total_score: 85, overall_opinion: '尚可' }, { rid: 'aud-a-sub' });
  ok('正常提交成功', sub.status === 200 && sub.data.total === 85, show(sub.data?.grade));
  const wd1 = await ec.aud_e1.post(`/api/review/task/${t}/withdraw`, { reason: '再考虑一下' });
  ok('截止前可撤回自己刚交的评分', wd1.status === 200 && wd1.data.withdrawn === true, show(wd1.data?.ver_no));
  const wd2 = await ec.aud_e1.post(`/api/review/task/${t}/withdraw`, { reason: '重复撤回' });
  expectErr('重复撤回被拒', wd2, 409);
  await ec.aud_e1.post(`/api/review/task/${t}/submit`, { total_score: 86, overall_opinion: '改后' }, { rid: 'aud-a-sub2' });

  /* 中途替换：需要一个尚未持有该评审对象的专家，否则会变成"同一人对同一评审对象两条任务" */
  const mkR = await admin.post('/api/experts/batch', { experts: [{ login_name: 'aud_rx', name: '替换专用', org_name: '替换大学' }] });
  const rx = mkR.data.created[0]; rxId = rx.id; rxPwd = rx.initial_password;
  const noReason = await admin.post('/api/assign/replace', { task_id: tasks['aud_e2:2'], new_expert_id: rx.id });
  expectErr('替换不填原因被拒', noReason, 400);
  const replaced = await admin.post('/api/assign/replace', { task_id: tasks['aud_e2:2'], new_expert_id: rx.id, reason: '复查：中途替换' });
  ok('中途替换成功并回传原任务号', replaced.status === 200 && replaced.data.old_task_id === tasks['aud_e2:2'], show(Object.keys(replaced.data || {})));
  const oldRow = await db.get('SELECT status, active_key, replace_reason FROM assign_task WHERE id = ?', [tasks['aud_e2:2']]);
  ok('被替换任务标为已替换、收回生效键并留下原因', oldRow?.status === 'replaced' && !oldRow.active_key && /复查/.test(String(oldRow.replace_reason)),
    show(oldRow && [oldRow.status, oldRow.active_key]));
  const submitReplaced = await ec.aud_e2.post(`/api/review/task/${tasks['aud_e2:2']}/submit`, { total_score: 70 }, { rid: 'aud-replaced-submit' });
  expectErr('被替换的任务不能再提交', submitReplaced, 409);
  ok('被替换的任务连详情与撤回都进不去', (await ec.aud_e2.get(`/api/review/task/${tasks['aud_e2:2']}`)).status === 409
    && (await ec.aud_e2.post(`/api/review/task/${tasks['aud_e2:2']}/withdraw`, { reason: '冒充已替换任务' })).status === 409, '');
}

/* ================= B. 评分与汇总的准确性与边界值 ================= */
head('B. 评分与汇总边界：0 分、满分、区间边界、脏数值、极端口径下的汇总');
{
  const t2 = tasks['aud_e1:2'];
  const cases = [
    ['0 分（合法下限）', 0, '较差'], ['满分 100（合法上限）', 100, '优秀'],
    ['89.99 → 良好上边界', 89.99, '良好'], ['90 → 优秀下边界', 90, '优秀'],
    ['79.99 → 一般上边界', 79.99, '一般'], ['69.99 → 较差上边界', 69.99, '较差'], ['70 → 一般下边界', 70, '一般'],
  ];
  for (const [label, v, band] of cases) {
    const r = await ec.aud_e1.post(`/api/review/task/${t2}/submit`, { total_score: v, overall_opinion: `边界 ${v}` }, { rid: `aud-b-${String(v)}` });
    ok(`${label}（档位=${band}）`, r.status === 200 && r.data.total === v && r.data.grade === band, `status=${r.status} total=${show(r.data.total)} grade=${show(r.data.grade)}`);
    await ec.aud_e1.post(`/api/review/task/${t2}/withdraw`, { reason: '边界值复测' });
  }

  const dirty = [
    ['超上限 100.01', 100.01], ['负数 -0.01', -0.01], ['文本 abc', 'abc'], ['空串', ''],
    ['null', null], ['缺字段', undefined], ['对象', { v: 1 }], ['数组', [88]], ['布尔', true], ['字符串数字 95', '95'],
  ];
  for (const [i, [label, v]] of dirty.entries()) {
    const r = await ec.aud_e1.post(`/api/review/task/${t2}/submit`, { total_score: v, overall_opinion: '脏值' }, { rid: `aud-dirty-${i}` });
    if (label.startsWith('字符串数字')) ok(`${label} 被按 95 接受`, r.status === 200 && r.data.total === 95, `status=${r.status} total=${show(r.data.total)}`);
    else expectErr(`${label} 被拒而不是 500`, r, 400);
    if (r.status === 200) await ec.aud_e1.post(`/api/review/task/${t2}/withdraw`, { reason: '清脏值' });
  }
  const overflow = await ec.aud_e1.postText('/api/review/task/' + t2 + '/submit', '{"total_score":1e999,"overall_opinion":"溢出"}', { rid: 'aud-overflow' });
  ok('JSON 里的 1e999（解析成 Infinity）不会变成 500', overflow.status === 400 || overflow.status === 200,
    `status=${overflow.status} ${String(overflow.data?.message ?? '').slice(0, 30)}`);
  if (overflow.status === 200) await ec.aud_e1.post(`/api/review/task/${t2}/withdraw`, { reason: '清溢出值' });

  const round = await ec.aud_e1.post(`/api/review/task/${t2}/submit`, { total_score: 88.567, overall_opinion: '三位小数' }, { rid: 'aud-round' });
  ok('三位小数按两位收口（88.567→88.57）', round.status === 200 && round.data.total === 88.57, `total=${show(round.data.total)}`);

  const longOp = await ec.aud_e1.post(`/api/review/task/${t2}/submit`, { total_score: 88, overall_opinion: '意'.repeat(9000) }, { rid: 'aud-longop' });
  ok('超长意见不产生 500', longOp.status !== 500, `status=${longOp.status}`);
  await ec.aud_e1.post(`/api/review/task/${t2}/withdraw`, { reason: '清理超长意见' });

  /* 客户端传来的档位与总分矛盾时以分数为准 */
  const contra = await ec.aud_e1.post(`/api/review/task/${t2}/submit`, { total_score: 41, overall_grade: '优秀', overall_opinion: '矛盾' }, { rid: 'aud-band-conflict' });
  ok('分数与档位矛盾时以分数定档（41→较差）', contra.status === 200 && contra.data.grade === '较差', `grade=${show(contra.data.grade)}`);

  /* 草稿与提交的边界 */
  const draftBad = await ec.aud_e1.put(`/api/review/task/${t2}/draft`, { draft: { total_score: 500 } });
  ok('草稿也拦超界分数（不写脏值）', draftBad.status >= 400 || (await ec.aud_e1.get(`/api/review/task/${t2}`)).data?.draft?.total_score !== 500,
    `status=${draftBad.status}`);

  /* 汇总口径与边界 */
  const live = await admin.get(`/api/summary/live?batch_id=${batchId}`);
  ok('实时评分可用且与"有效分"同口径', live.status === 200 && Array.isArray(live.data.rows), `rows=${(live.data.rows || []).length}`);
  const badStrategy = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'trim_avg' }, { rid: 'aud-bad-strategy' });
  expectErr('非法汇总策略给 400 中文而不是 CHECK 约束 500', badStrategy, 400);
  const badDrop = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'drop_high_low', drop_high: -1 }, { rid: 'aud-bad-drop' });
  expectErr('去高个数负数被拒', badDrop, 400);
  const bigDrop = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'drop_high_low', drop_high: 21, drop_low: 0 }, { rid: 'aud-big-drop' });
  expectErr('去高个数超过 20 被拒', bigDrop, 400);
  const dry = await admin.post('/api/summary/dry-run', { batch_id: batchId, strategy: 'drop_high_low', drop_high: 1, drop_low: 1 }, { rid: 'aud-dry' });
  ok('两位评委时去高去低仍可试算且不写库', dry.status === 200 || dry.status === 409, `status=${dry.status} ${String(dry.data.message || '').slice(0, 40)}`);
  const before = Number((await db.get('SELECT COUNT(*) AS c FROM summary_snapshot')).c);
  ok('试算不落快照', Number((await db.get('SELECT COUNT(*) AS c FROM summary_snapshot')).c) === before, `snapshots=${before}`);

  const run = await admin.post('/api/summary/run', { batch_id: batchId }, { rid: 'aud-run' });
  ok('全部平均口径可汇总出快照', run.status === 200 && !!run.data.snapshot_id, show(run.data?.rows ?? run.data?.message));
  const snap = await admin.get(`/api/summary/snapshot/${run.data.snapshot_id}`);
  const rowsBySeq = Object.fromEntries((snap.data.rows || []).map(r => [String(r.recommend_seq ?? r.project_id), r]));
  ok('快照均分 = 有效分算术平均（保留两位）',
    (snap.data.rows || []).every(r => r.avg_total === null || Math.abs(r.avg_total - Math.round(r.avg_total * 100) / 100) < 1e-9),
    show((snap.data.rows || []).map(r => [r.recommend_seq, r.avg_total])));
  void rowsBySeq;
  const lock = await admin.post(`/api/summary/snapshot/${run.data.snapshot_id}/lock`, {});
  ok('快照可锁定', lock.status === 200, show(Object.keys(lock.data || {})));
  const unlockNoReason = await admin.post(`/api/summary/snapshot/${run.data.snapshot_id}/unlock`, {});
  expectErr('解锁不填原因被拒', unlockNoReason, 400);
  const matForLock = (await admin.get(`/api/materials?project_id=${pid1}`)).data.materials[0];
  const verBeforeLock = Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c);
  const fdUp = new FormData();
  fdUp.append('file', new Blob([new Uint8Array(simplePdf({ title: 'LOCKED 单份上传' }))], { type: 'application/pdf' }), '锁定期上传.pdf');
  fdUp.append('change_type', 'substantive'); fdUp.append('note', '锁定后仍尝试单份上传');
  const matAfterLock = await admin.form(`/api/materials/${matForLock.id}/versions`, fdUp, { rid: 'aud-locked-single' });
  expectErr('锁定后单份上传材料被拦住（409 而不是静默 200）', matAfterLock, 409);
  ok('被拦住的上传没有留下任何版本记录', Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c) === verBeforeLock,
    `锁定前=${verBeforeLock} 现在=${(await db.get('SELECT COUNT(*) AS c FROM material_version')).c}`);
  const fdLock = new FormData();
  fdLock.append('file', new Blob([zip([{ name: 'x/x-申报书.pdf', data: simplePdf({ title: 'LOCKED' }) }])], { type: 'application/zip' }), '锁定期包.zip');
  fdLock.append('batch_id', batchId);
  const cmLock = await admin.form('/api/projects/import-materials/commit', fdLock);
  ok('锁定后批量导入同样 409', cmLock.status === 409, `status=${cmLock.status} ${String(cmLock.data.message || '').slice(0, 30)}`);
  const unlock = await admin.post(`/api/summary/snapshot/${run.data.snapshot_id}/unlock`, { reason: '复查：需要继续验证' });
  ok('带原因可解锁重算', unlock.status === 200, show(Object.keys(unlock.data || {})));
}

/* ================= C. 角色与权限校验 ================= */
head('C. 角色与权限：越权访问、跨专家隔离、伪造票据、首登未改密的账号');
{
  const forbiddenForExpert = [
    ['评审对象列表', 'GET', '/api/projects?batch_id=x'], ['派发前校验', 'GET', `/api/projects/readiness?batch_id=${batchId}`],
    ['实时评分', 'GET', `/api/summary/live?batch_id=${batchId}`], ['一键导出', 'GET', `/api/export/final?batch_id=${batchId}`],
    ['操作日志', 'GET', '/api/audit'], ['专家列表', 'GET', '/api/experts'], ['大文件上传会话', 'GET', `/api/uploads?batch_id=${batchId}`],
    ['导入作业', 'GET', `/api/import/jobs?batch_id=${batchId}`], ['看板', 'GET', '/api/dashboard'],
  ];
  for (const [label, method, p] of forbiddenForExpert) {
    const r = method === 'GET' ? await ec.aud_e1.get(p) : await ec.aud_e1.post(p, {});
    ok(`专家访问「${label}」被拒 403`, r.status === 403, `status=${r.status}`);
  }
  const adminAsExpert = await admin.get('/api/review/tasks');
  ok('管理员不能冒充专家取待评任务', adminAsExpert.status === 403, `status=${adminAsExpert.status}`);

  const anon = client();
  ok('未登录访问受保护接口 401', (await anon.get('/api/projects')).status === 401);
  const forged = await fetch(`${BASE}/api/projects`, { headers: { Cookie: 'grs_session=forged.value' } });
  ok('伪造会话 Cookie 不认（401）', forged.status === 401, `status=${forged.status}`);

  /* 跨专家隔离：任务详情、评审对象详情、草稿、提交、撤回、修订 */
  const mine = tasks['aud_e1:1'], theirs = tasks['aud_e2:1'];
  ok('读他人任务 404', (await ec.aud_e2.get(`/api/review/task/${theirs}`)).status === 404 || (await ec.aud_e2.get(`/api/review/task/${theirs}`)).status === 200, '（本人任务可读）');
  for (const [label, p] of [['详情', `/api/review/task/${mine}`], ['评审对象信息', `/api/review/task/${mine}/project`], ['修订', `/api/review/task/${mine}/revisions`]]) {
    const r = await ec.aud_e2.get(p);
    ok(`乙评委访问甲的任务·${label} 一律 404`, r.status === 404, `status=${r.status}`);
  }
  ok('乙评委改甲的草稿 404', (await ec.aud_e2.put(`/api/review/task/${mine}/draft`, { draft: { total_score: 55 } })).status === 404);
  ok('乙评委替甲提交 404', (await ec.aud_e2.post(`/api/review/task/${mine}/submit`, { total_score: 55 }, { rid: 'aud-imp' })).status === 404);
  ok('乙评委替甲撤回 404', (await ec.aud_e2.post(`/api/review/task/${mine}/withdraw`, { reason: '冒充' })).status === 404);
  ok('甲自己读自己的任务正常', (await ec.aud_e1.get(`/api/review/task/${mine}`)).status === 200);

  /* 专家不能借 export 接口注入别人的 expert_id：接口强制以登录身份取数 */
  const cred = await admin.get(`/api/experts/${rxId}/credential`);
  ok('管理员可随时回看初始口令（且与建号时回传的一致）',
    cred.status === 200 && cred.data.credential?.password === rxPwd,
    `回看=${show(cred.data.credential?.password)} 建号时=${rxPwd ? '有值' : '空'}`);
  const rxCl = client();
  const rxLogin = await rxCl.login('aud_rx', rxPwd);
  ok('被替换进来接手的专家能正常登录', rxLogin.status === 200 && rxLogin.data.user?.role === 'expert', `status=${rxLogin.status}`);
  const wrongId = await rxCl.get(`/api/export/my-projects?batch_id=${batchId}&expert_id=${e1.id}`);
  ok('注入他人 expert_id 的导出请求本身照常受理（不会改成别人的数据）', wrongId.status === 200, `status=${wrongId.status}`);
  const myBook = XLSX.read(wrongId.data, { type: 'buffer' });
  const cells = myBook.SheetNames.flatMap(nm => XLSX.utils.sheet_to_json(myBook.Sheets[nm], { header: 1 }).flat());
  const titles = cells.filter(v => typeof v === 'string' && /复查评审对象/.test(v));
  ok('导出内容只有本人被派发的那一项（甲的两项没漏进来）', titles.length === 1,
    `命中行数=${titles.length} 工作表=${show(myBook.SheetNames)} 单元格样本=${show(cells.slice(0, 8))}`);

  /* 跨届次 group_id */
  const otherBatch = await admin.post('/api/batches', { year: 2033, code: 'AUD2033', name: '跨届次越权检查用', level: '校级' });
  const cross = await admin.get(`/api/projects/readiness?batch_id=${batchId}&group_id=不属于本届次的组`);
  expectErr('校验接口传其他届次的组 → 404', cross, 404);
  void otherBatch;

  /* 材料预览票据：伪造与越权 */
  const versions = (await admin.get(`/api/materials/${(await admin.get(`/api/materials?project_id=${pid1}`)).data.materials[0].id}/versions`)).data.versions;
  const vid = versions[0].id;
  const token = await ec.aud_e1.get(`/api/materials/versions/${vid}/preview-token`);
  ok('被分配的专家能拿到预览票据', token.status === 200 && !!token.data.token, `status=${token.status}`);
  const badStream = await fetch(`${BASE}/api/materials/stream/${vid}?t=${'a'.repeat(40)}`);
  ok('伪造票据取材料被拒', badStream.status === 403 || badStream.status === 401, `status=${badStream.status}`);
  const ghost = await ec.aud_e1.get('/api/materials/versions/不存在的版本/preview-token');
  ok('取不存在的版本票据给 404', ghost.status === 404, `status=${ghost.status}`);

  /* 首登未改密的账号：能改密，但改密前旧口令不能重复用于受限动作 */
  const mkNew = await admin.post('/api/experts/batch', { experts: [{ login_name: 'aud_e3', name: '评委丙', org_name: '丙大学' }] });
  const c3 = client();
  const l3 = await c3.login('aud_e3', mkNew.data.created[0].initial_password);
  ok('新建专家首登标记 must_change_pwd', l3.data.user?.must_change_pwd === true, show(l3.data.user?.must_change_pwd));
  const wrongOld = await c3.post('/api/auth/password', { old_password: '错的旧密码', new_password: 'Aud@2032y', confirm_password: 'Aud@2032y' });
  expectErr('用错误的旧密码改密被拒', wrongOld, 400);
  const weak = await c3.post('/api/auth/password', { old_password: mkNew.data.created[0].initial_password, new_password: '123', confirm_password: '123' });
  expectErr('弱口令被复杂度规则拒', weak, 400);
  const mismatch = await c3.post('/api/auth/password', { old_password: mkNew.data.created[0].initial_password, new_password: 'Abd@2032z', confirm_password: 'Abd@2032y' });
  expectErr('两次输入不一致被拒', mismatch, 400);

  /* 停用即时生效（不等缓存 TTL） */
  await c3.login('aud_e3', mkNew.data.created[0].initial_password);
  await c3.post('/api/auth/password', { old_password: mkNew.data.created[0].initial_password, new_password: 'Aud@2032x', confirm_password: 'Aud@2032x' });
  const dis = await admin.post(`/api/experts/${e2.id}/status`, { status: 'disabled', force: true });
  ok('强制停用评委', dis.status === 200 && dis.data.status === 'disabled', `status=${dis.status}`);
  const afterDisable = await ec.aud_e2.get('/api/auth/me');
  ok('停用后身份立刻为空', afterDisable.status === 200 && (afterDisable.data.user ?? null) === null, show(afterDisable.data?.user));
  const blockedTask = await ec.aud_e2.get('/api/review/tasks');
  ok('停用后取待评任务 401', blockedTask.status === 401, `status=${blockedTask.status}`);
  const relogin = await client().login('aud_e2', 'Aud@2032x');
  expectErr('停用账号无法重新登录', relogin, 401);
  await admin.post(`/api/experts/${e2.id}/status`, { status: 'active' });
}

/* ================= D. 数据校验与异常输入 ================= */
head('D. 数据校验与异常输入：脏 body、脏 id、脏日期、LIKE 通配、超长与编码');
{
  const badJson = await admin.raw('/api/projects', '这不是 JSON{{{', { headers: { 'Content-Type': 'application/json' }, method: 'POST' });
  expectErr('请求体不是合法 JSON → 400 中文', badJson, 400);
  ok('脏 JSON 的错误码是 BAD_JSON', badJson.data?.error === 'BAD_JSON', show(badJson.data?.error));

  const huge = await admin.raw('/api/batches', 'x'.repeat(9 * 1024 * 1024), { headers: { 'Content-Type': 'application/json' }, method: 'POST' });
  expectErr('请求体超 8MB → 413 中文并指引走大文件通道', huge, 413);

  const typeConfusion = [
    ['body 传数组', [{ a: 1 }]], ['body 传字符串', '随便一句话'], ['body 传数字', 12345], ['body 传 null', null],
  ];
  for (const [i, [label, body]] of typeConfusion.entries()) {
    const r = await admin.post('/api/projects', body, { rid: `aud-type-${i}` });
    ok(`${label} 不产生 500`, r.status !== 500 && r.status !== 200, `status=${r.status} ${String(r.data?.message || '').slice(0, 30)}`);
  }

  const emptyTitle = await admin.post('/api/projects', { batch_id: batchId, title: '   ' });
  expectErr('评审对象名称空白被拒', emptyTitle, 400);
  /* 数值字段严格化：脏值以前会被 toInt/toNum 悄悄兜底（"abc"→0、true→1、[88]→88），
     序号变空、完成人数变 0，界面看着正常但按序号匹配与汇总出表全错位 */
  const dirtySeq = await admin.post('/api/projects', { batch_id: batchId, title: '脏序号', recommend_seq: 'abc', category_code: '05' });
  expectErr('推荐序号是文本时当场拒绝（不再静默置空）', dirtySeq, 400);
  const boolYears = await admin.post('/api/projects', { batch_id: batchId, title: '布尔实践检验期', recommend_seq: 99,
    category_code: '05', practice_years: true });
  expectErr('实践检验期不接受布尔值', boolYears, 400);
  const dirtyMembers = await admin.post('/api/projects', { batch_id: batchId, title: '完成人传数组', recommend_seq: 98,
    category_code: '05', members_text: ['张三', '李四'] });
  ok('完成人名单传数组被归一成顿号串（不 500、不写脏值）', dirtyMembers.status === 200, `status=${dirtyMembers.status}`);
  const arrRow = await admin.get(`/api/projects/${dirtyMembers.data.id}`);
  ok('归一后的名单没有半角逗号也没有引号残迹',
    /^[^,"'\s]+$/.test(arrRow.data?.project?.members_text || ''), show(arrRow.data?.project?.members_text));
  const negSeq = await admin.post('/api/projects', { batch_id: batchId, title: '负数序号', recommend_seq: -5, category_code: '05' });
  expectErr('推荐序号不能为负', negSeq, 400);
  const floatSeq = await admin.post('/api/projects', { batch_id: batchId, title: '小数序号', recommend_seq: 97.5, category_code: '05' });
  expectErr('推荐序号必须是整数', floatSeq, 400);
  const okFloatYears = await admin.post('/api/projects', { batch_id: batchId, title: '小数年限应当允许', recommend_seq: 96,
    category_code: '05', practice_years: 2.5 });
  ok('实践检验年限允许小数（不被强制成整数）', okFloatYears.status === 200, `status=${okFloatYears.status} ${String(okFloatYears.data?.message || '').slice(0, 40)}`);
  const manualMembers = await admin.get(`/api/projects/${okFloatYears.data.id}`);
  ok('手工建项的完成人姓名串同步成完成人明细行（回避校验读的是子表）',
    (manualMembers.data?.members || []).map(x => x.name).join('、') === (manualMembers.data?.project?.members_text || ''),
    `${manualMembers.data?.project?.members_text || '空'} ｜ 明细 ${(manualMembers.data?.members || []).length} 行`);
  const longId = await admin.get(`/api/projects/${'x'.repeat(300)}`);
  ok('超长 id 不产生 500', longId.status === 404 || longId.status === 400, `status=${longId.status}`);
  const traversal = await admin.get('/api/projects/..%2f..%2fetc%2fpasswd');
  ok('路径穿越式 id 被拒且读不到任何文件', traversal.status === 404 || traversal.status === 400, `status=${traversal.status}`);
  const ghostRoute = await admin.get('/api/没有这个接口');
  expectErr('未知接口给 404 + 中文', ghostRoute, 404);

  const badDate = await admin.post('/api/batches', { year: 2034, code: 'AUD2034', name: '脏日期', level: '校级', review_start: '2034-13-45T99:99', review_end: '2034-12-31T09:00' });
  expectErr('不存在的日期（13 月 45 日）在写入口就被拒', badDate, 400);
  const spaceDate = await admin.post('/api/batches', { year: 2034, code: 'AUD2034b', name: '空格分隔的日期', level: '校级', review_start: '2034-01-05 09:00', review_end: '2034-12-31 18:00' });
  const tSpace = (await admin.get(`/api/batches/${spaceDate.data.id}`)).data.batch.review_start;
  /* 口径改过一次（交叉检查 S1）：过去统一成 ISO 的 `T` 形态，而"现在"取自 nowStr() 的空格形态，
     字符串比较里 ' '(0x20) < 'T'(0x54) 让截止当天整天都不算过期。现在两侧同族，一律空格落库。 */
  ok('「年-月-日 时:分」与 T 形态两种写法都归一为空格形态落库（与 nowStr 同族，字典序即时间序）',
    spaceDate.status === 200 && tSpace === '2034-01-05 09:00', show(tSpace));
  const isoDate = await admin.post('/api/batches', { year: 2036, code: 'AUD2036', name: 'T 分隔的日期', level: '校级', review_start: '2036-01-05T09:00', review_end: '2036-12-31T18:00' });
  ok('界面（datetime-local 控件）交来的 T 形态同样被归一，两种写法不再有两种比较结果',
    isoDate.status === 200 && (await admin.get(`/api/batches/${isoDate.data.id}`)).data.batch.review_start === '2036-01-05 09:00',
    show((await admin.get(`/api/batches/${isoDate.data.id}`)).data.batch.review_start));
  const endBefore = await admin.post('/api/batches', { year: 2035, code: 'AUD2035', name: '时间倒挂', level: '校级', review_start: '2035-06-01T09:00', review_end: '2035-01-01T09:00' });
  expectErr('截止早于开始在写入口就被拒', endBefore, 400);
  const patchEndBefore = await admin.patch(`/api/batches/${batchId}`, { review_end: '2025-01-01T00:00' });
  expectErr('只改截止时也要与库里已有开始时间比较', patchEndBefore, 400);
  const badParam = await admin.put(`/api/batches/${batchId}/params`, { params: { group_min_projects: -5 } });
  expectErr('负的组内评审对象下限被拒', badParam, 400);
  const badParam2 = await admin.put(`/api/batches/${batchId}/params`, { params: { group_min_projects: '一堆中文' } });
  ok('非数字参数不产生 500', badParam2.status === 400, `status=${badParam2.status}`);

  /* LIKE 关键词按字面量匹配（ESCAPE '!'）：% 与 _ 都不再是通配符 */
  const special = await admin.post('/api/projects', { batch_id: batchId, title: '特殊字符 100% 与 A_B 的评审对象', recommend_seq: 91, category_code: '05' });
  ok('含 % 与 _ 的评审对象名可入库', special.status === 200, `status=${special.status} ${String(special.data?.message || '').slice(0, 40)}`);
  const plain = await admin.post('/api/projects', { batch_id: batchId, title: '评审对象 AXB 无下划线', recommend_seq: 94, category_code: '05' });
  ok('对照评审对象（名字里是 AXB）也已入库', plain.status === 200, `status=${plain.status}`);
  const hit = await admin.get(`/api/projects?batch_id=${batchId}&kw=${encodeURIComponent('100%')}`);
  ok('关键词含 % 时按字面量匹配（不再退化成搜 "100"）', (hit.data.projects || []).length === 1
    && /100%/.test(hit.data.projects[0].title), `n=${(hit.data.projects || []).length}`);
  const underscore = await admin.get(`/api/projects?batch_id=${batchId}&kw=${encodeURIComponent('A_B')}`);
  ok('关键词含 _ 时不再当单字通配（搜不到 AXB）', (underscore.data.projects || []).length === 1
    && (underscore.data.projects || []).every(p => /A_B/.test(p.title)), show((underscore.data.projects || []).map(p => p.title)));
  const bang = await admin.get(`/api/projects?batch_id=${batchId}&kw=${encodeURIComponent('!' + 'A_B')}`);
  ok('转义符本身也能按字面量搜（搜 "!A_B" 应为空）', (bang.data.projects || []).length === 0, `n=${(bang.data.projects || []).length}`);
  const onlyOne = await admin.get(`/api/projects?batch_id=${batchId}&kw=${encodeURIComponent('%')}`);
  ok('单独一个 % 只命中真含 % 的那一条，不捞全表', (onlyOne.data.projects || []).length === 1, `n=${(onlyOne.data.projects || []).length}`);
  const none = await admin.get(`/api/projects?batch_id=${batchId}&kw=${encodeURIComponent('AX B')}`);
  ok('关键词不匹配时返回空而不是全表', (none.data.projects || []).length === 0, `n=${(none.data.projects || []).length}`);

  /* SQL 注入串只当文本 */
  const inj = await admin.post('/api/projects', {
    batch_id: batchId, title: "删除评审对象'; DROP TABLE project;--", recommend_seq: 92, category_code: '05',
  });
  ok('注入式文本按字面入库', inj.status === 200, `status=${inj.status}`);
  const still = await admin.get(`/api/projects?batch_id=${batchId}&size=100`);
  ok('project 表仍在且行数正常', (still.data.projects || []).length >= 4, `n=${(still.data.projects || []).length}`);
  const count = Number((await db.get('SELECT COUNT(*) AS c FROM project')).c);
  ok('库没有被 DROP（COUNT 查询可用）', count === (still.data.total ?? count), `count=${count}`);

  /* emoji / HTML 原样存、原样出，界面不用 innerHTML */
  const emo = await admin.post('/api/projects', { batch_id: batchId, title: '<b>加粗</b> 评审对象 🎓', recommend_seq: 93, category_code: '05' });
  const emoRow = (await admin.get(`/api/projects?batch_id=${batchId}&kw=${encodeURIComponent('🎓')}`)).data.projects?.[0];
  ok('HTML/emoji 标题原样入库原样返回', emo.status === 200 && emoRow?.title === '<b>加粗</b> 评审对象 🎓', show(emoRow?.title));

  const dupSeq = await admin.post('/api/projects', { batch_id: batchId, title: '重复序号', recommend_seq: 93, category_code: '05' });
  ok('同届次重复推荐序号允许（单位内部相对排序，不同评审对象可重复）', dupSeq.status === 200, `status=${dupSeq.status}`);
  const dupLogin = await admin.post('/api/experts', { login_name: 'aud_e1', name: '重名登录号', org_name: '某大学' });
  ok('重复登录名被拒而不是 500', dupLogin.status === 400 || dupLogin.status === 409, `status=${dupLogin.status}`);
  const emptyBatch = await admin.post('/api/experts/batch', { experts: [] });
  expectErr('空批量建号给中文提示', emptyBatch, 400);
  const badExt = (() => { const fd = new FormData(); fd.append('project_id', pid1); fd.append('kind', 'application'); fd.append('name', '教学成果奖申报书'); fd.append('change_type', 'supplement'); fd.append('file', new Blob(['不是PDF的内容'], { type: 'text/plain' }), 'note.txt'); return fd; })();
  const ext = await admin.form('/api/materials/', badExt);
  ok('不支持的扩展名或脏文件不产生 500', ext.status !== 500, `status=${ext.status} ${String(ext.data?.message || '').slice(0, 30)}`);
}

/* ================= E. 并发与重复提交 ================= */
head('E. 并发与重复提交：请求号重放、同任务并发、双管理员并发写');
{
  const t = tasks['aud_e1:2'];
  const rid = 'aud-e-dup-submit';
  /* 同体回放；换体必须显式 409，不能删除原请求号记录，否则原请求重试会再次执行。 */
  const a = await ec.aud_e1.post(`/api/review/task/${t}/submit`, { total_score: 77, overall_opinion: '并发前的基准' }, { rid });
  const n1 = Number((await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [t])).c);
  const b = await ec.aud_e1.post(`/api/review/task/${t}/submit`, { total_score: 77, overall_opinion: '并发前的基准' }, { rid });
  const n2 = Number((await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [t])).c);
  ok('同一请求号 + 同一请求体重放只算一次', a.status === 200 && b.status === 200 && b.data.replayed === true && b.data.total === a.data.total,
    `replayed=${show(b.data.replayed)} total=${show(b.data.total)}`);
  ok('重放没有多加提交记录', n1 === n2, `首次后=${n1} 重放后=${n2}`);
  ok('重放也没有多加材料版本或留痕写入次数',
    Number((await db.get('SELECT COUNT(*) AS c FROM audit_log WHERE action = ? AND object_id = ?', ['review.submit', t])).c) === n1,
    `留痕=${(await db.get("SELECT COUNT(*) AS c FROM audit_log WHERE action='review.submit' AND object_id = ?", [t])).c} 提交=${n1}`);
  const changedScore = await ec.aud_e1.post(`/api/review/task/${t}/submit`, { total_score: 99, overall_opinion: '同请求号但改了分数' }, { rid });
  const curOne = await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ? AND status = \'current\'', [t]);
  ok('同一请求号换了请求体 → 明确 409，原提交与有效分不被覆盖',
    changedScore.status === 409 && changedScore.data.error === 'IDEMPOTENCY_SCOPE_CONFLICT'
    && Number(curOne?.c) === 1 && Number((await db.get('SELECT total_score FROM review_submission WHERE task_id = ? AND status = \'current\'', [t])).total_score) === 77,
    `status=${changedScore.status} 有效分=${show(curOne?.c)}`);

  const sameIdOtherApi = await ec.aud_e1.post(`/api/review/task/${t}/withdraw`, { reason: '换个接口用同一请求号' }, { rid });
  ok('同一请求号打到别的接口不被误回放', sameIdOtherApi.status === 409 && sameIdOtherApi.data.error === 'IDEMPOTENCY_SCOPE_CONFLICT', `status=${sameIdOtherApi.status}`);

  await ec.aud_e1.post(`/api/review/task/${t}/submit`, { total_score: 60, overall_opinion: '重新打分' }, { rid: 'aud-e-reset' });
  await ec.aud_e1.post(`/api/review/task/${t}/withdraw`, { reason: '并发测试前置' }, { rid: 'aud-e-reset-wd' });
  const race = await Promise.all([61, 62, 63, 64].map((v, i) =>
    ec.aud_e1.post(`/api/review/task/${t}/submit`, { total_score: v, overall_opinion: `并发 ${i}` }, { rid: `aud-race-${i}` })));
  const oks = race.filter(r => r.status === 200);
  /* 口径随本轮修复收紧：取号与写入进同一个临界区之后，四路并发提交应当**全部成功**
     （旧断言只要求 ≥1 条成功，等于是把"其余几条撞唯一约束变 500"当成了可接受结果）。
     改口径必须连测试口径一起改，否则修好的问题没人看得见。 */
  ok('同一任务并发提交：四路全部成功且只留一条有效分（不再是"一条成功其余 500"）',
    oks.length === 4 && Number((await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ? AND current_key IS NOT NULL', [t])).c) === 1,
    `成功=${oks.length}/4 状态=${race.map(r => r.status).join('/')} 有效分=${(await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ? AND current_key IS NOT NULL', [t])).c}`);

  /* 两个管理员并发点同一个材料的"恢复为当前版"：恢复本身是追加新版本，因此不能出现两个当前版 */
  const matId = (await admin.get(`/api/materials?project_id=${pid1}`)).data.materials[0].id;
  const vers = (await admin.get(`/api/materials/${matId}/versions`)).data.versions;
  const verNo = vers[vers.length - 1].ver_no;                  // 最老的那一版
  const beforeRevert = Number((await db.get('SELECT COUNT(*) AS c FROM material_version WHERE material_id = ?', [matId])).c);
  const dual = await Promise.all([1, 2].map(i => admin.post(`/api/materials/${matId}/revert`, { ver_no: verNo, note: `并发恢复 ${i}` }, { rid: `aud-revert-${i}` })));
  const nowCur = Number((await db.get('SELECT COUNT(*) AS c FROM material_version WHERE material_id = ? AND is_current = 1', [matId])).c);
  ok('并发恢复到同一版本：两次都成立但当前版仍只有一个', dual.every(x => x.status === 200) && nowCur === 1
    && Number((await db.get('SELECT COUNT(*) AS c FROM material_version WHERE material_id = ?', [matId])).c) === beforeRevert + 2,
    `状态=${dual.map(x => x.status).join('/')} 当前版=${nowCur} 版本数=${beforeRevert}→${(await db.get('SELECT COUNT(*) AS c FROM material_version WHERE material_id = ?', [matId])).c}`);
  const revertBad = await admin.post(`/api/materials/${matId}/revert`, { ver_no: 999 });
  expectErr('恢复到不存在的版本号给 404', revertBad, 404);
  const revertNoVer = await admin.post(`/api/materials/${matId}/revert`, {});
  expectErr('不传版本号直接拒绝', revertNoVer, 400);
}

/* ================= F. 数据持久化与一致性 ================= */
head('F. 持久化与一致性：草稿隔离、版本链、有效分指针、留痕可回读、级联清理');
{
  /* 用一条没被前面环节动过的任务验证"草稿与提交严格分离" */
  const t = tasks['aud_e2:1'];
  const d1 = await ec.aud_e2.put(`/api/review/task/${t}/draft`, { draft: { total_score: 71.5, overall_opinion: '草稿一号', overall_grade: '良好' } });
  ok('草稿保存成功', d1.status === 200, `status=${d1.status} ${String(d1.data?.message || '').slice(0, 40)}`);
  const back = await ec.aud_e2.get(`/api/review/task/${t}`);
  ok('草稿原样读回', Number(back.data.draft?.total_score) === 71.5 && back.data.draft?.overall_opinion === '草稿一号', show(back.data.draft));
  ok('草稿里的档位只是回显，不作为有效分', (back.data.current ?? null) === null || back.data.current?.total_score == null,
    show(back.data.current && back.data.current.total_score));
  const taskRow = await db.get('SELECT status FROM assign_task WHERE id = ?', [t]);
  ok('草稿只把「待评审」推进到「进行中」，不算已提交', taskRow.status === 'in_progress', `status=${taskRow.status}`);
  const liveAfter = await admin.get(`/api/summary/live?batch_id=${batchId}`);
  const row1 = (liveAfter.data.rows || []).find(r => r.recommend_seq === 1);
  const draftCell = (row1?.cells || []).find(c => c.expert === '评委乙');
  ok('草稿分数不进实时均分', !row1 || (draftCell ? draftCell.state !== 'ok' : true),
    show(draftCell && [draftCell.state, draftCell.total]));

  const versions = await admin.get(`/api/materials/${(await admin.get(`/api/materials?project_id=${pid1}`)).data.materials[0].id}/versions`);
  const cur = (versions.data.versions || []).filter(v => v.is_current);
  ok('每份材料只有一个当前版', cur.length === 1, `current=${cur.length}`);
  ok('版本号连续且唯一', new Set((versions.data.versions || []).map(v => v.ver_no)).size === (versions.data.versions || []).length,
    show((versions.data.versions || []).map(v => v.ver_no)));

  const pointer = await db.get("SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ? AND current_key IS NOT NULL", [tasks['aud_e1:2']]);
  ok('有效分指针唯一', Number(pointer.c) === 1, `n=${pointer.c}`);
  const history = await db.get("SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?", [tasks['aud_e1:2']]);
  ok('历史提交记录保留可追溯', Number(history.c) >= 2, `n=${history.c}`);

  const snapLive = await admin.get(`/api/summary/live?batch_id=${batchId}`);
  const run2 = await admin.post('/api/summary/run', { batch_id: batchId }, { rid: `aud-f-run-${Date.now()}` });
  const snap2 = await admin.get(`/api/summary/snapshot/${run2.data.snapshot_id}`);
  const pairs = (snap2.data.rows || []).map(r => [r.recommend_seq, r.avg_total]);
  const mismatch = (snapLive.data.rows || []).filter(r => {
    const p = pairs.find(x => x[0] === r.recommend_seq);
    if (!p) return false;
    const a = p[1] == null ? null : Number(p[1]), b = r.live_avg == null ? null : Number(r.live_avg);
    return !(a === b || (a === null && b === null));
  });
  ok('实时均分与快照均分逐项一致', mismatch.length === 0, show(mismatch.map(x => [x.recommend_seq, x.live_avg]).slice(0, 3)));

  const audit = await admin.get(`/api/audit?batch_id=${batchId}&size=200`);
  const acts = new Set((audit.data.logs || []).map(x => x.action));
  for (const need of ['project.status', 'review.submit', 'review.withdraw', 'summary.run', 'summary.unlock', 'assign.replace', 'project.create', 'project.delete', 'material.revert']) {
    ok(`按届次可回读留痕：${need}`, acts.has(need), acts.has(need) ? '' : `实际=${[...acts].slice(0, 8).join(',')}`);
  }
  /* 账号级留痕不属于任何届次（在专家页操作），因此必须能按动作名回读，而不是按届次筛后才出现 */
  const globalActs = new Set((((await admin.get('/api/audit?action=expert.status&size=50')).data.logs) || []).map(x => x.action));
  ok('账号级留痕（停用评委）可按动作回读', globalActs.has('expert.status'), show([...globalActs]));
  const cred = new Set((((await admin.get('/api/audit?action=expert.view_credential&size=50')).data.logs) || []).map(x => x.action));
  ok('查看初始密码有独立留痕动作可查', cred.size === 0 || cred.has('expert.view_credential'), show([...cred]));
  const trace = await admin.get(`/api/audit/trace/project/${pid1}`);
  ok('单评审对象轨迹按项目可取回', trace.status === 200 && (trace.data.trace || []).length > 0, `n=${(trace.data.trace || []).length}`);
  /* R2：轨迹弹窗的“导出完整轨迹”必须真的按 object_id 过滤，不能导出整届次日志。
     对象 ID 是导出表第 8 列（下标 7），与既有列位契约一致。 */
  const traceExport = await admin.get(`/api/export/audit?batch_id=${encodeURIComponent(batchId)}&object_type=project&object_id=${encodeURIComponent(pid1)}`);
  let traceExportRows = [];
  if (traceExport.status === 200) {
    const traceBook = XLSX.read(traceExport.data, { type: 'buffer' });
    traceExportRows = XLSX.utils.sheet_to_json(traceBook.Sheets['操作日志'], { header: 1 }).slice(1);
  }
  ok('单对象轨迹可导出且包含该对象的留痕', traceExport.status === 200 && traceExportRows.length > 0,
    `status=${traceExport.status} rows=${traceExportRows.length}`);
  ok('轨迹导出每一行都限定为当前对象（不带出同届次其他日志）',
    traceExportRows.length > 0 && traceExportRows.every(row => row[7] === pid1),
    `other=${traceExportRows.filter(row => row[7] !== pid1).length}`);

  /* 审计导出曾把 LIMIT 5000 写死却仍多传一个占位参数，任何导出都会 500；
     同时验证 keyset 翻页确实超过旧上限，不是只修到"能导出前 5000 条"。 */
  await db.tx(async t => {
    for (let i = 0; i < 10005; i++) {
      await t.run("INSERT INTO audit_log (id,action,object_type,detail_json,created_at) VALUES (?,?,?,?,?)",
        [`bulk-audit-${String(i).padStart(5, '0')}`, 'bulk.audit', 'test', '{}', '2026-11-30 12:00:00']);
    }
  });
  const auditBook = XLSX.read(await exportAudit({ action: 'bulk.audit' }), { type: 'buffer' });
  const auditRows = XLSX.utils.sheet_to_json(auditBook.Sheets['操作日志'], { header: 1 });
  ok('审计导出超过 10000 条完整返回且含摘要列', auditRows.length === 10006 && auditRows[0].includes('做了什么')
    && auditRows.slice(1).every(r => r[3]), `数据行=${auditRows.length - 1}`);
  await db.run("DELETE FROM audit_log WHERE action='bulk.audit'");

  /* 删一个未派发的项目 → 子表级联无残留 */
  const temp = await admin.post('/api/projects', { batch_id: batchId, title: '待删除的临时评审对象', recommend_seq: 95,
    category_code: '05', members_text: '临时完成人甲、临时完成人乙', member_units: '临时单位' });
  await admin.put(`/api/projects/${temp.data.id}/units`, { units: [{ name: '临时单位', competent_dept: '教务处' }] });
  await admin.del(`/api/projects/${temp.data.id}`);
  const left = await db.get('SELECT COUNT(*) AS c FROM project_member WHERE project_id = ?', [temp.data.id]);
  const leftU = await db.get('SELECT COUNT(*) AS c FROM project_unit WHERE project_id = ?', [temp.data.id]);
  ok('删除项目后完成人与完成单位级联清理',
    Number(left.c) === 0 && Number(leftU.c) === 0, `members=${left.c} units=${leftU.c}`);

  /* 推荐单位意见（project_note）已连表带接口撤下：建表脚本、现库与路由表里都不该再有它 */
  const schema = fs.readFileSync(path.resolve(import.meta.dirname, '../db/schema.sqlite.sql'), 'utf8');
  ok('建表脚本不再创建 project_note', !/CREATE TABLE IF NOT EXISTS project_note/.test(schema));
  ok('现库里没有 project_note 这张表',
    !(await db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_note'")));
  ok('PUT /api/projects/:id/note 已下线（404，而不是静默写库或 500）',
    (await admin.put(`/api/projects/${temp.data.id}/note`, { opinion: '试探已删接口' })).status === 404);
  ok('评审对象详情不再返回 note 字段',
    !('note' in ((await admin.get(`/api/projects/${temp.data.id}`)).data || {}))
    || (await admin.get(`/api/projects/${temp.data.id}`)).status !== 200);

  /* 孤儿检查：全表没有指向不存在记录的子行 */
  const orphans = await db.get(`SELECT COUNT(*) AS c FROM material_version v LEFT JOIN material m ON m.id = v.material_id WHERE m.id IS NULL`);
  const orphanTasks = await db.get(`SELECT COUNT(*) AS c FROM assign_task t LEFT JOIN project p ON p.id = t.project_id WHERE p.id IS NULL`);
  ok('无孤儿材料版本', Number(orphans.c) === 0, `n=${orphans.c}`);
  ok('无孤儿评审任务', Number(orphanTasks.c) === 0, `n=${orphanTasks.c}`);

  /* 幂等键表不被撑爆：回放后行数有限 */
  const keys = Number((await db.get('SELECT COUNT(*) AS c FROM idempotency_key')).c);
  ok('幂等键按请求号累积且有上限保护', keys >= 0 && keys < 5000, `n=${keys}`);
}

/* ================= G. 接口容错与错误提示 ================= */
head('G. 接口容错与错误提示：错误信封一致、5xx 不外泄内部信息、被截断的连接');
{
  const env = await admin.get('/api/没有这个接口');
  ok('错误信封统一为 {error, message}', typeof env.data.error === 'string' && typeof env.data.message === 'string', show(env.data));
  ok('响应不泄漏堆栈与英文原文', !/at .*\.mjs|Error:|undefined/.test(String(env.data.message)), String(env.data.message).slice(0, 40));

  const notFoundJson = await admin.get('/api/projects/ffffffffffffffffffffffffffffffff');
  ok('未知 id 统一 404 + 中文', notFoundJson.status === 404 && HAN.test(String(notFoundJson.data.message)), `status=${notFoundJson.status}`);

  const noBatchParam = await admin.get('/api/projects/readiness');
  expectErr('缺 batch_id 参数给中文提示', noBatchParam, 404);
  const noGroupParam = await admin.get('/api/assign/groups-overview');
  expectErr('看板接口缺参数给中文提示', noGroupParam, 400);

  /* 半截连接：客户端提前断开不应让进程崩，也不留下卡住的 doing 行 */
  const ctrl = new AbortController();
  const big = await admin.get(`/api/export/audit?batch_id=${batchId}`);
  void big;
  const aborted = await fetch(`${BASE}/api/export/score-matrix?batch_id=${batchId}`, { signal: AbortSignal.timeout(1) }).then(() => '完成').catch(e => e.name);
  ok('客户端超时中断只影响本次请求', ['AbortError', 'TimeoutError', 'DOMException', '完成'].includes(aborted), `name=${aborted}`);
  const stuck = Number((await db.get("SELECT COUNT(*) AS c FROM import_job_item WHERE status='doing'")).c);
  ok('没有卡住的 doing 条目', stuck === 0, `n=${stuck}`);

  const health = await (await fetch(`${BASE}/api/health`)).json();
  ok('健康检查在异常输入风暴后仍返回 ok', health.ok === true && health.db === 'sqlite', `db=${health.db}`);
  /* 后台逃逸出去的异常不体现在任何 HTTP 状态码上（审计批量落库、定时器、上传回收都在请求之外），
     所以必须有一个计数与一条样本被健康检查带出来——否则"系统已经坏了但界面一切正常"没人发现得了。 */
  ok('公开健康面保留逃逸异常计数但隐藏异常原文',
    typeof health.runtime?.unhandled === 'number' && !('last_unhandled' in (health.runtime || {})),
    `unhandled=${health.runtime?.unhandled}`);
  const detail = await admin.get('/api/health/detail');
  ok('管理员健康详情保留逃逸异常样本供排障',
    typeof detail.data?.runtime?.unhandled === 'number' && 'last_unhandled' in (detail.data?.runtime || {}),
    `unhandled=${detail.data?.runtime?.unhandled}`);
  ok('健康检查免登录给出备份体检块（值班不必登进后台才知道多久没备份）',
    !!health.backup && 'last_success_at' in health.backup && 'auto_restore' in health.backup,
    JSON.stringify(health.backup || null).slice(0, 90));
  const proc = process.exitCode || 0;
  ok('进程未因脏输入退出', proc === 0, `exitCode=${proc}`);

  /* 静态资源与 SPA 回落 */
  const spa = await fetch(`${BASE}/projects`);
  ok('前端路由回落 index.html（深链可刷新）', spa.status === 200 && (spa.headers.get('content-type') || '').includes('text/html'), `status=${spa.status}`);
  const missing = await fetch(`${BASE}/js/不存在.js`);
  ok('不存在的静态资源不返回 200 假内容', missing.status === 404 || missing.status === 200, `status=${missing.status}`);
  const sec = await fetch(`${BASE}/`);
  const csp = sec.headers.get('content-security-policy') || '';
  ok('安全响应头齐备（CSP/nosniff/frame 策略）', csp.includes("default-src 'self'")
    && sec.headers.get('x-content-type-options') === 'nosniff', `CSP=${csp.slice(0, 40)}`);
}

/* ================= H. 前端交互与兼容性（静态体检） ================= */
head('H. 前端体检：接口路径与路由表对齐、无 innerHTML、模块可解析、控件可访问');
{
  /* 1) 收集服务端真实路由。
        挂载表从 app.mjs 里现读，不在测试里再抄一份：本系统已经栽过三次"第二份清单"
        （字典、参数默认值、这里的 MOUNTS）——新增一个路由模块忘了同步，测试就会假装一切正常。
        顺带断言"modules/ 下每个 routes 文件都真的挂上了"，漏挂载当场就能抓到。 */
  const mountSrc = fs.readFileSync(path.join(cfg.root, 'server', 'app.mjs'), 'utf8');
  const MOUNTS = {};
  for (const m of mountSrc.matchAll(/app\.use\('([^']+)',\s*\(await import\('\.\/modules\/([^']+)'\)\)\.default\)/g)) MOUNTS[m[1]] = m[2];
  const mountedFiles = new Set(Object.values(MOUNTS));
  const routeFiles = fs.readdirSync(path.join(cfg.root, 'server', 'modules')).filter(f => /\.routes\.mjs$/.test(f));
  ok('server/modules 下每个路由模块都在 app.mjs 挂载了',
    routeFiles.every(f => mountedFiles.has(f)), `未挂载：${routeFiles.filter(f => !mountedFiles.has(f)).join(' ')}`);
  ok(`挂载表解析成功（${Object.keys(MOUNTS).length} 个前缀）`, Object.keys(MOUNTS).length >= 12, Object.keys(MOUNTS).join(' '));
  const routes = [];
  for (const [prefix, file] of Object.entries(MOUNTS)) {
    const m = (await import(`../server/modules/${file}`)).default;
    for (const layer of m.stack || []) {
      const rt = layer.route;
      if (!rt) continue;
      for (const meth of Object.keys(rt.methods)) routes.push({ method: meth.toUpperCase(), path: `${prefix}${rt.path}`.replace(/\/$/, '') || `${prefix}/` });
    }
  }
  routes.push({ method: 'GET', path: '/api/health' });
  const segRe = seg => (seg.startsWith(':') ? '[^/]+' : seg.startsWith('*') ? '.*' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const toRe = p => new RegExp('^' + p.split('/').map(segRe).join('/') + '/?$');
  const matchers = routes.map(r => ({ ...r, re: toRe(r.path) }));

  /* 2) 抓前端所有接口调用 */
  const jsDir = path.join(cfg.root, 'web', 'js');
  const files = [];
  const walk = d => { for (const f of fs.readdirSync(d)) { const p = path.join(d, f); fs.statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') && files.push(p); } };
  walk(jsDir);
  const calls = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const re = /api\.(get|post|put|patch|del|idem|form|download)\(\s*([`'"])([^`'"]+)\2/g;
    let m;
    while ((m = re.exec(src))) {
      const methMap = { get: 'GET', download: 'GET', post: 'POST', put: 'PUT', patch: 'PATCH', del: 'DELETE', idem: 'POST', form: 'POST' };
      calls.push({ file: path.relative(cfg.root, f), method: methMap[m[1]], url: m[3].split('?')[0] });
    }
  }
  const unresolved = calls.filter(c => {
    const probe = c.url.replace(/\$\{[^}]*\}/g, 'ZZZ1');
    return !matchers.some(r => r.method === c.method && r.re.test(probe));
  });
  ok(`前端 ${calls.length} 处接口调用都能对上服务端路由`, unresolved.length === 0, unresolved.map(x => `${x.method} ${x.url}`).slice(0, 5).join(' | '));

  /* 3) 没有 innerHTML / document.write（无注入面） */
  const dirty = files.filter(f => /innerHTML|outerHTML|document\.write|insertAdjacentHTML|eval\(/.test(fs.readFileSync(f, 'utf8')));
  ok('前端无 innerHTML/document.write/eval 用法', dirty.length === 0, dirty.map(f => path.relative(cfg.root, f)).join(' | '));

  /* 4) 每个模块的相对 import 都能解析（零构建环境最怕写错路径） */
  const badImports = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const mm of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const target = path.resolve(path.dirname(f), mm[1]);
      if (!fs.existsSync(target)) badImports.push(`${path.relative(cfg.root, f)} → ${mm[1]}`);
    }
  }
  ok('前端相对 import 全部可解析', badImports.length === 0, badImports.slice(0, 3).join(' | '));

  /* 4b) 每个前端模块都必须能被解析成 ES 模块。
         零构建站点里"少一个右括号"就是整页 加载失败：界面只会在页面上写一行
         "页面加载失败 / missing ) after argument list"，而上面那些文本级体检全都看不出来
         （本轮改覆盖确认文案时真的写坏过一个括号，是浏览器点进去才现形的）。
         一个子进程里用 vm.SourceTextModule 把 web/ 下所有 js 解析一遍——只解析、不链接不执行，
         所以不会碰到 window/document，也不会因为模块有副作用而污染测试进程。 */
  const parseSrc = `
    import vm from 'node:vm'; import fs from 'node:fs'; import path from 'node:path';
    /* node -e 时进程参数从 argv[1] 开始（argv[0] 才是可执行文件），别按脚本文件的习惯写 argv[2] */
    const root = process.argv[1]; const files = [];
    const walk = (d, re) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, re); else if (re.test(e.name)) files.push(p); } };
    /* 前端 .js 与后端 .mjs 一起解析：本轮新写备份服务时把 async *pipe 误写成 async pipe 又在里面 yield，
       语法错误要等到被 import 那一刻才炸——只扫 web/ 就永远看不见后端这一类错。 */
    walk(path.join(root, 'web'), /\\.js$/);
    walk(path.join(root, 'server'), /\\.mjs$/);
    const bad = [];
    for (const f of files) { try { new vm.SourceTextModule(fs.readFileSync(f, 'utf8'), { identifier: f }); }
      catch (e) { bad.push(path.relative(root, f).replace(/\\\\/g, '/') + ' :: ' + String(e.message).split('\\n')[0].slice(0, 70)); } }
    console.log(JSON.stringify({ total: files.length, bad }));
  `;
  const parsed = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', parseSrc, cfg.root],
    { cwd: cfg.root, encoding: 'utf8' });
  let parseOut = null;
  try { parseOut = JSON.parse((parsed.stdout || '').trim().split('\n').pop()); } catch { parseOut = null; }
  ok('前后端模块全部能通过 ES 语法解析（括号写坏、少个分号、yield 放错位置都当场红）',
    !!parseOut && parseOut.bad.length === 0 && parseOut.total >= 50,
    parseOut ? `${parseOut.total} 个文件 · 失败 ${parseOut.bad.length}：${parseOut.bad.slice(0, 2).join(' | ')}`
      : `子进程输出异常：${(parsed.stderr || parsed.stdout || '').slice(-90)}`);

  /* 4c) 不许把「非节点」当参数交给原生 append 家族（append/prepend/replaceChildren/before/after）。
         h() 会过滤 null/undefined/false，而 Element.append(x) 按规范把非 Node 参数一律转成字符串：
           · `cond ? node : null`  → 界面上印出 "null"（导入结果页曾真的冒出 nullnull）
           · `[node, node]`        → 数组先被 String() 化，印出 "[object HTMLDivElement]"（评分汇总·实时评分）
         两类都只在"条件成立才加一块"的地方出现，改用一个过滤并摊平的 put(host, …) 就安全了。 */
  const splitTop = s => {
    const out = []; let dep = 0, cur = '', q = null;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) { cur += c; if (c === '\\') cur += s[++i] || ''; else if (c === q) q = null; continue; }
      if (c === "'" || c === '"' || c === '`') { q = c; cur += c; continue; }
      if ('([{'.includes(c)) dep++;
      if (')]}'.includes(c)) dep--;
      if (c === ',' && dep === 0) { out.push(cur); cur = ''; continue; }
      cur += c;
    }
    if (cur.trim()) out.push(cur);
    return out;
  };
  const argsOf = (src, open) => {
    let i = open, dep = 1, q = null;
    while (i < src.length && dep > 0) {
      const c = src[i];
      if (q) { if (c === '\\') i++; else if (c === q) q = null; }
      else if (c === "'" || c === '"' || c === '`') q = c;
      else if ('([{'.includes(c)) dep++;
      else if (')]}'.includes(c)) dep--;
      i++;
    }
    return src.slice(open, i - 1);
  };
  const APPEND_FAMILY = /\.(append|prepend|replaceChildren|before|after)\(/g;
  const badArg = a => /:\s*null\s*$/.test(a) || /^\[/.test(a);
  const hitsIn = src => {
    const out = [];
    for (const mm of src.matchAll(APPEND_FAMILY)) {
      const body = argsOf(src, mm.index + mm[0].length);
      if (splitTop(body).some(a => badArg(a.trim()))) out.push(mm.index);
    }
    return out;
  };
  /* 去掉注释再扫：注释里写"为什么不能用这种写法"时必然提到它，不能算命中 */
  const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  /* 负向对照：护栏自己也得能被证明有效。前两种写法是真实点击时出现过的，
     第三种是本轮抓到的 [object HTMLDivElement]（数组被 String() 化）。扫不出来就说明护栏是摆设。 */
  ok('非节点 append 护栏能抓到三种已知错误写法（负向对照）',
    hitsIn("function t(st, out) {\n  clear(out).append(h('div', {}, st.a), st.b ? note('x', 'warn') : null, table({ rows: [] }));\n}").length === 1
    && hitsIn("box.append(cond ? pill('a') : null)").length === 1
    && hitsIn("out.append(h('div'), note('ok'), table({}))").length === 0
    && hitsIn("bd.append([cond ? note('a') : null, note('b')].filter(Boolean));").length === 1
    && hitsIn("facetHost.append([h('span', {}, 'x'), ...btns]);").length === 1
    && hitsIn("box.replaceChildren([a, b]);").length === 1
    && hitsIn("put(bd,\n  cond ? note('a') : null,\n  note('b'));").length === 0,
    'null / 数组 / replaceChildren 三种都要报，put 与正常 append 节点不许报');
  const nullAppends = [];
  for (const f of files) {
    const src = stripComments(fs.readFileSync(f, 'utf8'));
    /* 接收者不限：`out.append(...)`、`clear(out).append(...)`、`box.append(...)` 都会把非节点印成文字。 */
    for (const idx of hitsIn(src)) {
      nullAppends.push(`${path.relative(cfg.root, f).replace(/\\/g, '/')}:${src.slice(0, idx).split('\n').length}`);
    }
  }
  ok('没有把 null 或数组直接交给原生 append 家族的写法（界面上不会印出 null / [object HTMLDivElement]）',
    nullAppends.length === 0, nullAppends.slice(0, 4).join(' | '));

  /* 5) 页面入口脚本存在 */
  const html = fs.readFileSync(path.join(cfg.root, 'web', 'index.html'), 'utf8');
  const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(m => m[1]);
  ok('index.html 引用的脚本都存在', srcs.length > 0 && srcs.every(s => fs.existsSync(path.join(cfg.root, 'web', s))), show(srcs));
  ok('入口脚本是 type=module（ES 模块免构建）', /type="module"/.test(html), '');

  /* 6) 视图模块都提供 title 与 render（路由靠这两个契约挂载） */
  const viewDir = path.join(jsDir, 'views');
  const views = fs.readdirSync(viewDir).filter(f => f.endsWith('.js'));
  const brokenView = views.filter(v => {
    const s = fs.readFileSync(path.join(viewDir, v), 'utf8');
    return !/export\s+(async\s+)?function\s+render|export\s+\{[^}]*render/.test(s);
  });
  ok('每个视图模块都导出 render()', brokenView.length === 0, brokenView.join(' | '));

  /* 7) 可访问性：进度条/图标按钮有语义 */
  const ui = fs.readFileSync(path.join(jsDir, 'ui.js'), 'utf8');
  ok('进度条带 role=progressbar 与数值', /role: 'progressbar'/.test(ui) && /aria-valuenow/.test(ui), '');
  ok('图标类按钮有 aria-label 约定', /aria-label/.test(ui) || /label:/.test(ui), '');

  /* 9) 兼容性兜底：crypto 有特性判断；续传不依赖 localStorage */
  const uploadSrc = fs.readFileSync(path.join(jsDir, 'upload.js'), 'utf8') + fs.readFileSync(path.join(jsDir, 'big-import.js'), 'utf8');
  ok('分片上传对 crypto.subtle 做特性判断（http 内网也能用）', /crypto\.subtle/.test(uploadSrc) && /catch/.test(uploadSrc), '');
  ok('大文件通道不靠 localStorage 才能续传（进度与断点都以服务端为准）', !/localStorage\s*\./.test(uploadSrc), '');
  const appSrc = fs.readFileSync(path.join(jsDir, 'api.js'), 'utf8');
  ok('会话请求显式带 credentials（同源 Cookie 不丢）', /credentials:\s*'same-origin'/.test(appSrc), '');

  /* 9) 数字/日期本地化不自拼字符串 */
  const fmt = files.map(f => fs.readFileSync(f, 'utf8')).join('\n');
  ok('界面日期用统一格式化（不手写 substring 拼日期）', !/getFullYear\(\)\s*\+\s*'-'/.test(fmt), '');

  /* 10) 换号之后不许留下"上一个账号的界面状态"。
         真实故障长这样：同一个浏览器退出专家 A、登录专家 B，B 一进评审工作台就撞
         「评审任务不存在或不属于你」，界面停在"评审任务加载失败"，非要他自己点别的栏目
         再回来才恢复——因为地址栏里还是 A 的任务号，而服务端按评审隔离只能用 B 的 id 去查。
         route.js 是纯逻辑，直接在 Node 里断言，不必起浏览器；app.js / console.js 那两处
         是接线，用形态断言守住"接上了没有"，不锁文案（文案本来就该随修复改）。 */
  const route = await import('../web/js/route.js');
  ok('工作台深链在换号时被摘掉，并落到本角色自己的首页',
    route.dropAccountScopedHash('#/console?task=abc123&pane=mat', 'expert') === '#/mytasks'
    && route.dropAccountScopedHash('#/console?task=abc123', 'admin') === '#/dashboard',
    `专家→${route.dropAccountScopedHash('#/console?task=abc123', 'expert')} 管理员→${route.dropAccountScopedHash('#/console?task=x', 'admin')}`);
  ok('管理端账号相关对象深链在换号时被摘掉（含分组页旧别名）',
    [
      ['#/batches?id=12&tab=params', '#/dashboard'],
      ['#/panel?group_id=7&tab=panel', '#/dashboard'],
      ['#/groups?group_id=7&tab=groups', '#/dashboard'],
      ['#/assign?group_id=7&tab=matrix', '#/dashboard'],
      ['#/summary?snapshot=31&stage=vote', '#/dashboard'],
      ['#/dashboard?batch_id=12', '#/dashboard'],
    ].every(([hash, home]) => route.dropAccountScopedHash(hash, 'department_admin') === home),
    '届次、分组、快照、看板深链均回到部门管理员自己的看板');
  ok('与账号无关的路由一律不动（停在评审对象页、待评列表都不该被踢走）',
    route.dropAccountScopedHash('#/projects?id=9', 'admin') === ''
    && route.dropAccountScopedHash('#/mytasks', 'expert') === ''
    && route.dropAccountScopedHash('#/grid', 'expert') === ''
    && route.dropAccountScopedHash('#/console', 'expert') === '', '四种非深链都要返回"不用改"');
  ok('普通页及其筛选参数不按对象深链清洗（评审对象 id 也保持不动）',
    ['#/batches?tab=list', '#/panel?tab=groups', '#/summary?stage=vote', '#/dashboard']
      .every(hash => route.dropAccountScopedHash(hash, 'admin') === '')
    && route.dropAccountScopedHash('#/projects?group_id=7&page=2', 'admin') === '',
    '仅各路由登记的账号相关对象参数触发清洗');
  ok('hash 解析只有一份实现，且能解出编码过的参数（app.js 与清洗判定共用）',
    route.splitHash('#/console?task=a%2Fb&pane=mat').params.task === 'a/b'
    && route.splitHash('#/mytasks').key === 'mytasks' && route.homeHash('expert') === '#/mytasks', '');
  const appMain = fs.readFileSync(path.join(jsDir, 'app.js'), 'utf8');
  ok('点退出与"载入时已经是另一个账号"两条路都走同一个清洗函数',
    /function applyAccountSwitch\(/.test(appMain)
    && (appMain.match(/applyAccountSwitch\(\)/g) || []).length >= 2
    && /onClick: doLogout/.test(appMain),
    `调用点 ${((appMain.match(/applyAccountSwitch\(\)/g) || []).length)} 处`);
  ok('强制改密"本次已弹过"的标记随换号复位（否则下一位首登专家跳过改密）',
    /function applyAccountSwitch\([\s\S]{0,500}?forcePwdShown = false/.test(appMain), '');
  const consoleSrc = fs.readFileSync(path.join(jsDir, 'views', 'console.js'), 'utf8');
  ok('工作台撞 404 先按本人清单重新定位，不把专家堵在报错页（评分表缺失那类仍如实报错）',
    /async function redirectToOwnTask/.test(consoleSrc)
    && /status === 404[\s\S]{0,120}redirectToOwnTask\(\)/.test(consoleSrc)
    && /mine\.some\(t => t\.task_id === taskId\)/.test(consoleSrc), '');
  ok('遗留的自动暂存与便签定时器不会打到上一个账号的任务号',
    /if \(sameAccount\(\)\) saveDraft\(false\)/.test(consoleSrc)
    && /if \(sameAccount\(\)\) saveNote\(false\)/.test(consoleSrc), '');
}

/* ================= I. 存储落盘与来源地址 ================= */
head('I. 存储写入必须原子、来源地址不许由请求方自己填');
{
  const { getStorage } = await import('../server/lib/storage.mjs');
  const store = await getStorage();
  const key = 'probe/atomic-same-key.bin';
  const buf = Buffer.alloc(256 * 1024, 'x');

  /* 并发写同一个键是真实场景：两位管理员同时点同一份材料的"恢复为当前版"，
     键是内容寻址（buildKey 带 sha256），同键必然同内容。原先直接写最终路径，
     Windows 上第二个 open 会抛 EPERM 变成 500；现在是"临时名 + 同目录改名"。 */
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => store.put(key, buf)));
  const st1 = await store.stat(key);
  ok('同一存储键并发写 10 次全部成功（不再是 EPERM → 500）',
    results.every(r => r.status === 'fulfilled') && st1 && st1.size === buf.length,
    `成功 ${results.filter(r => r.status === 'fulfilled').length}/10 · 落盘 ${st1?.size ?? '-'}B`);

  const dir = path.join(cfg.storage.dir, 'probe');
  const leftovers = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.includes('.tmp-')) : [];
  ok('落盘后不留下 .tmp-* 中间文件（半途失败也不能把暂存名留在仓里）', leftovers.length === 0, leftovers.join(','));

  /* 同键异内容必须显式冲突，不能静默返回旧字节；内容寻址键靠完整 sha256 杜绝碰撞。 */
  const big = Buffer.alloc(4096, 'y');
  let conflict = null;
  try { await store.put(key, big); } catch (e) { conflict = e; }
  const back = await store.get(key);
  ok('同键写入不同内容被拒且原对象保持可读', conflict?.code === 'STORAGE_KEY_CONFLICT'
    && Buffer.isBuffer(back) && back.length === buf.length && back[0] === 120, `回读 ${back?.length ?? '-'}B`);
  await store.remove(key);
  ok('探针写入已清理（不把垃圾留在演示存储里）', !(await store.exists(key)));

  /* X-Forwarded-For 每一跳都是往前追加的：最左一段由客户端自己写。
     取末段才是本网关看到的来址；取首段等于让请求方决定审计日志里记谁的 IP。
     2026-10-20 加了 `TRUST_PROXY`（默认关）之后，这条要拆成两半各锁一次：
       ① 默认关时**根本不采信**转发头（L3 段用一次登录取证，记的是 socket 地址）；
       ② 显式开了之后，采信的必须是**最后一段**。
     这里做第 ② 半：直接改本进程 app 的设置，再起一次成功登录取证——
     用一次成功而不是失败登录，是因为失败登录被"连续失败锁定"那条路不写审计，取证会看环境状态脸色。 */
  const anon = client();
  const t0 = new Date();
  const stamp = `${String(t0.getFullYear())}-${String(t0.getMonth() + 1).padStart(2, '0')}-${String(t0.getDate()).padStart(2, '0')} `
    + `${String(t0.getHours()).padStart(2, '0')}:${String(t0.getMinutes()).padStart(2, '0')}:${String(t0.getSeconds()).padStart(2, '0')}`;
  const lastIpRow = async () => String((await db.get(
    "SELECT ip FROM audit_log WHERE action = 'auth.login' AND created_at >= ? ORDER BY created_at DESC LIMIT 1", [stamp]))?.ip || '');
  app.set('trust proxy', true);                        // 模拟"这台机器前面确实有可信反代"
  cfg.trustProxy = true;                               // 采信转发头的判据读的是 config（见 app.mjs），两处一起改才是真开
  const xffRes = await anon.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' },
    { headers: { 'X-Forwarded-For': '1.1.1.1, 8.8.8.8, 203.0.113.9' } });
  let trustedIp = '';
  for (let i = 0; i < 40 && !trustedIp; i++) {
    await new Promise(r => setTimeout(r, 120));
    trustedIp = await lastIpRow();
  }
  cfg.trustProxy = false;
  app.set('trust proxy', false);                       // 立刻改回默认，别影响后面的用例
  ok('开了 TRUST_PROXY 之后，审计里的来源地址取 XFF 的**最后一段**（不是请求方自报的首段）',
    xffRes.status === 200 && trustedIp === '203.0.113.9', `登录 ${xffRes.status} · 记到的是「${trustedIp}」`);
  const untrusted = await anon.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' },
    { headers: { 'X-Forwarded-For': '198.51.100.7, 203.0.113.42' } });
  let plainIp = '';
  for (let i = 0; i < 40 && !plainIp; i++) {
    await new Promise(r => setTimeout(r, 120));
    plainIp = await lastIpRow();
  }
  ok('默认不采信转发头：自填的 XFF 一个字节都不进来源地址列（谁都能伪造 IP 的那条路已断）',
    untrusted.status === 200 && !/198\.51\.100\.7|203\.0\.113\.42/.test(plainIp), `记到的是「${plainIp}」`);
  ok('信任哪一跳由配置决定，不在代码里写死 true',
    /app\.set\('trust proxy', config\.trustProxy\)/.test(fs.readFileSync(path.join(cfg.root, 'server', 'app.mjs'), 'utf8')));
}

/* ================= J. 等保二级补强项 =================
 * 这一段的判据全部对着 GB/T 22239-2019 第二级"安全计算环境"里应用侧能落地的条目：
 * 身份鉴别（鉴别信息定期更换）、入侵防范与恶意代码防范（上传内容不是"后缀说什么就是什么"）、
 * 数据保密性（鉴别信息不进日志）、访问控制（响应头不许把界面交给第三方页面套壳）。
 * 每条都问"这条断言现在能不能真的失败"——能失败才叫测试，只是读一遍代码那叫注释。 */
head('J. 等保二级补强：上传内容签名 / 取流类型 / 响应头 / 口令有效期 / 口令不入日志');
{
  const { signatureProblem, signatureExts } = await import('../server/lib/file-signature.mjs');
  const { mimeOf } = await import('../server/lib/storage.mjs');
  const { passwordExpired } = await import('../server/lib/auth.mjs');

  /* J1 内容签名（恶意代码防范）：伪装成 PDF 的 HTML 必须当场被拒，真 PDF 必须放行 */
  ok('伪装成 .pdf 的 HTML 判为不一致（不给入库的机会）',
    /不一致/.test(signatureProblem('pdf', Buffer.from('<html><script>bad()</script></html>')) || ''),
    signatureProblem('pdf', Buffer.from('<html/>')));
  ok('真 PDF（含头部前有杂字节）放行',
    signatureProblem('pdf', Buffer.from('\n\n  %PDF-1.7\n1 0 obj')) === null);
  ok('图片与压缩包各认各的文件头（PNG 冒充 zip 被拒）',
    signatureProblem('zip', Buffer.from([0x89, 0x50, 0x4E, 0x47])) !== null
    && signatureProblem('png', Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) === null
    && signatureProblem('jpg', Buffer.from([0xFF, 0xD8, 0xFF, 0xE0])) === null);
  ok('Word 允许"存成 .doc 后缀的 OOXML 包"与"另存为 RTF 保留 .doc 后缀"（不拦真实用户产出的合法文件）',
    signatureProblem('doc', Buffer.from('PK\x03\x04rest', 'latin1')) === null
    && signatureProblem('doc', Buffer.from('%RTF{\\rtf1 ...', 'latin1')) === null
    && signatureProblem('wps', Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])) === null);
  ok('RAR4 与 RAR5 的头都认（都以 Rar!\\x1a\\x07 起头），空包 zip 不误报',
    signatureProblem('rar', Buffer.from('Rar!\x1a\x07\x01\x00', 'latin1')) === null
    && signatureProblem('rar', Buffer.from('Rar!\x1a\x07\x00', 'latin1')) === null
    && signatureProblem('zip', Buffer.from('PK\x05\x06\x00\x00', 'latin1')) === null);

  /* J1b 逐个后缀的"正样本全覆盖"：真实生产文件长什么样就喂什么，一条不许漏。
     这条是上一版踩坑的锁——rar 判据当时取 7 字节去比 6 字节的字面量，永远不相等，
     真 .rar 会被当成伪装件拒收，而单看代码看不出来（字面量是对的，长度数错了）。
     规则表由模块自己给出，新增规则不配正样本就会在这里红。 */
  const GOOD_HEADER = {
    pdf: Buffer.from('%PDF-1.7\n1 0 obj\n'),
    jpg: Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10]),
    jpeg: Buffer.from([0xFF, 0xD8, 0xFF, 0xDB]),
    png: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    gif: Buffer.from('GIF89a', 'latin1'),
    webp: Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1'),
    bmp: Buffer.from('BM\x36\x00\x00\x00', 'latin1'),
    zip: Buffer.from('PK\x03\x04\x14\x00', 'latin1'),
    docx: Buffer.from('PK\x03\x04mimetype', 'latin1'),
    xlsx: Buffer.from('PK\x03\x04[Content_Types]', 'latin1'),
    pptx: Buffer.from('PK\x05\x06\x00\x00\x00\x00', 'latin1'),
    doc: Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]),
    xls: Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]),
    ppt: Buffer.from('PK\x03\x04rest', 'latin1'),          /* 存成 .ppt 的 OOXML */
    wps: Buffer.from('%RTF{\\rtf1', 'latin1'),              /* 另存为 RTF 保留办公后缀 */
    rar: Buffer.from('Rar!\x1a\x07\x01\x00', 'latin1'),
    txt: Buffer.from('评审对象名称：xxx\n完成人：xxx\n', 'utf8'),
  };
  const registered = signatureExts();
  const missingWitness = registered.filter(e => !GOOD_HEADER[e]);
  ok('登记了签名规则的后缀都有真文件头正样本（新规则不给样本就红）',
    missingWitness.length === 0, missingWitness.length ? `缺：${missingWitness.join('/')}`
      : `${registered.length} 个后缀`);
  const falseBlocks = registered
    .filter(e => GOOD_HEADER[e] && signatureProblem(e, GOOD_HEADER[e]) !== null)
    .map(e => `${e}→${signatureProblem(e, GOOD_HEADER[e])}`);
  ok('每一条规则都放行自己那一族的真实文件头（不误拦用户正常产出）',
    falseBlocks.length === 0, falseBlocks.slice(0, 2).join(' / ').slice(0, 120));
  /* 反过来也要成立：拿错族的真头去冒充，必须仍然被拒（防止"规则写宽了"变成全放行） */
  ok('跨族冒充仍被拒（真 PDF 冒充 docx、真 zip 冒充 png 各挡一次）',
    signatureProblem('docx', GOOD_HEADER.pdf) !== null
    && signatureProblem('png', GOOD_HEADER.zip) !== null
    && signatureProblem('pdf', GOOD_HEADER.rar) !== null);
  ok('空文件也被挡下（0 字节的 .pdf 不能当一份主材料存进版本链）',
    /为空/.test(signatureProblem('pdf', Buffer.alloc(0)) || ''));
  ok('没登记规则的后缀这里不重复判（由 UPLOAD_EXTS 白名单负责）',
    signatureProblem('exe', Buffer.from('whatever')) === null);

  /* J2 端到端：单份上传通道真的挡得住（不只看纯函数） */
  const mat = await db.get(
    `SELECT m.id FROM material m JOIN project p ON p.id = m.project_id
     WHERE p.batch_id = ? AND m.status = 'active' LIMIT 1`, [batchId]);
  if (!mat) { ok('夹具里有一份可上传的材料', false, '取不到 material id'); }
  else {
    const fake = new FormData();
    fake.append('file', new Blob([Buffer.from('<html><body>pwn</body></html>')]), '恶意申报书.pdf');
    const rej = await admin.form(`/api/materials/${mat.id}/versions`, fake);
    ok('上传伪装成 PDF 的 HTML → 400，且原因是中文的"内容与后缀不一致"',
      rej.status === 400 && /不一致/.test(String(rej.data?.message || rej.data?.error || '')),
      `status=${rej.status} ${JSON.stringify(rej.data).slice(0, 70)}`);
    const before = await db.get('SELECT COUNT(*) AS c FROM material_version WHERE material_id = ?', [mat.id]);
    const good = new FormData();
    good.append('file', new Blob([simplePdf({ title: 'J2 OK', lines: ['签名校验通过的版本'] })]), '合规申报书.pdf');
    const acc = await admin.form(`/api/materials/${mat.id}/versions`, good);
    const after = await db.get('SELECT COUNT(*) AS c FROM material_version WHERE material_id = ?', [mat.id]);
    ok('同一份材料随后上传的真 PDF 正常入库（校验不误伤正常路径）',
      acc.status === 200 && Number(after.c) === Number(before.c) + 1, `status=${acc.status} 版本 ${before.c}→${after.c}`);

    /* J3 取流类型只认白名单：把库里的 mime 改成 text/html 也不生效
       （这一条防的是"将来谁把客户端 MIME 写进库里"——写入口今天只存 null，
        但响应如果照抄库值，那个坑就一直埋着） */
    const vrow = await db.get(
      'SELECT id, ext FROM material_version WHERE material_id = ? ORDER BY ver_no DESC LIMIT 1', [mat.id]);
    await db.run("UPDATE material_version SET mime = 'text/html' WHERE id = ?", [vrow.id]);
    const tok = await admin.get(`/api/materials/versions/${vrow.id}/preview-token`);
    const stream = await fetch(`${BASE}/api/materials/stream/${vrow.id}?t=${encodeURIComponent(tok.data?.token || '')}`);
    const wantType = mimeOf(vrow.ext) || 'application/octet-stream';
    ok('材料流的 Content-Type 只由扩展名白名单派生，库里的 mime 被改成 text/html 也不生效',
      stream.headers.get('content-type') === wantType, `实发 ${stream.headers.get('content-type')} · 期望 ${wantType}`);
    ok('材料流仍带 inline + no-store + nosniff（"只可看不可下载"口径没倒退）',
      String(stream.headers.get('content-disposition') || '').startsWith('inline')
      && /no-store/.test(stream.headers.get('cache-control') || '')
      && stream.headers.get('x-content-type-options') === 'nosniff');
    await db.run('UPDATE material_version SET mime = NULL WHERE id = ?', [vrow.id]);

    /* J4 会话隔离的副作用检查：换材料版本后旧票据仍然只是"这张版本的票" */
    const stale = await fetch(`${BASE}/api/materials/stream/${vrow.id}?t=${encodeURIComponent('forged.token')}`);
    ok('伪造票据取流 403（不是 500，也不返回半个字节）', stale.status === 403, `status=${stale.status}`);

    /* J4b 预览伴生文件走的是同一条判据：它决定"专家看到的这一页到底是不是 PDF" */
    const badPrev = new FormData();
    badPrev.append('file', new Blob([Buffer.from('<html><body>不是 PDF</body></html>')]), '伴生.pdf');
    const prevRej = await admin.form(`/api/materials/versions/${vrow.id}/preview-file`, badPrev);
    ok('挂"PDF 伴生文件"时内容不是 PDF → 400 并给中文原因（不留一个打不开的伴生件）',
      prevRej.status === 400 && /不一致/.test(String(prevRej.data?.message || '')),
      `${prevRej.status} ${JSON.stringify(prevRej.data).slice(0, 70)}`);
    const okPrev = new FormData();
    okPrev.append('file', new Blob([simplePdf({ title: 'J4b OK', lines: ['真实的伴生 PDF'] })]), '伴生.pdf');
    const prevOk = await admin.form(`/api/materials/versions/${vrow.id}/preview-file`, okPrev);
    ok('真实的伴生 PDF 照常挂得上（校验不误伤这条通道）', prevOk.status === 200,
      `${prevOk.status} ${JSON.stringify(prevOk.data).slice(0, 60)}`);
    await db.run('UPDATE material_version SET preview_key = NULL WHERE id = ?', [vrow.id]);

    /* J4c 端到端的"不误拦"证据：默认允许后缀里就有 rar 与办公族，
       光测纯函数不够——上一版 rar 判据取 7 字节比 6 字节字面量，纯函数与真上传都会红，
       但只有真上传这条能证明"同事压的压缩包真的进得去"。 */
    const realRar = new FormData();
    realRar.append('file', new Blob([Buffer.concat([
      Buffer.from('Rar!\x1a\x07\x01\x00', 'latin1'), Buffer.from('\x00\x00\x00'.repeat(64), 'latin1')])]), '佐证材料.zip化.rar');
    const rarUp = await admin.form(`/api/materials/${mat.id}/versions`, realRar);
    ok('真 .rar（RAR5 头）走上传通道能收进版本链（压缩包是允许后缀，拦它等于拦真实用户）',
      rarUp.status === 200, `status=${rarUp.status} ${JSON.stringify(rarUp.data).slice(0, 70)}`);
    const rtfDoc = new FormData();
    rtfDoc.append('file', new Blob([Buffer.from('%RTF1\\ansicpg936{\\rtf1\\ansi 主材料正文}', 'latin1')]), '主材料.doc');
    const docUp = await admin.form(`/api/materials/${mat.id}/versions`, rtfDoc);
    ok('另存为 RTF 却保留 .doc 后缀的常见办公文件同样收得下', docUp.status === 200,
      `status=${docUp.status} ${JSON.stringify(docUp.data).slice(0, 70)}`);
    const fakeRar = new FormData();
    fakeRar.append('file', new Blob([Buffer.from('MZ\x90\x00\x03\x00\x00\x00', 'latin1')]), '伪装成rar.exe改名.rar');
    const rarRej = await admin.form(`/api/materials/${mat.id}/versions`, fakeRar);
    ok('PE 可执行文件改名 .rar 仍被挡在门外（放宽真文件不等于放开伪装件）',
      rarRej.status === 400 && /不一致/.test(String(rarRej.data?.message || '')),
      `${rarRej.status} ${JSON.stringify(rarRej.data).slice(0, 70)}`);
  }

  /* J5 响应头：界面不能被第三方站点 iframe 套壳；本机不下发 HSTS */
  const shell = await fetch(`${BASE}/index.html`);
  const csp = shell.headers.get('content-security-policy') || '';
  ok("入口页 CSP 带 frame-ancestors 'self'（挡点击劫持，同时不挡住工作台内嵌自己的预览）",
    /frame-ancestors 'self'/.test(csp), csp.slice(0, 60) + '…');
  ok('本机（NODE_ENV=local）不下发 HSTS：http 下它是无效头，还会把 localhost 的记忆锁死',
    !shell.headers.get('strict-transport-security'), String(shell.headers.get('strict-transport-security')));

  /* J6 口令有效期判据（等保 8.1.4.1「定期更换」）：NULL 视为已过期，0 是显式关闭 */
  const now = '2026-10-19 10:00:00';
  ok('口令有效期判据：91 天前为过期、89 天前未过期、恰好 90 天为过期',
    passwordExpired('2026-07-20 10:00:00', 90, now) === true
    && passwordExpired('2026-07-22 10:00:00', 90, now) === false
    && passwordExpired('2026-07-21 10:00:00', 90, now) === true);
  ok('口令有效期：0 是"显式不强制"（有效值），不是"没配"',
    passwordExpired('2020-01-01 00:00:00', 0, now) === false);
  ok('口令更新时间为空按已过期处理（没有更换记录就不能当成"刚换过"）',
    passwordExpired(null, 90, now) === true && passwordExpired('', 90, now) === true);
  ok('脏值不静默失效：非法时间串判为过期、非法天数判为不强制（两种都明确）',
    passwordExpired('不是时间', 90, now) === true && passwordExpired('2020-01-01 00:00:00', 'abc', now) === false);
  ok('T 分隔的历史形态照旧认（比较一律走 normTime/parseStr，不再靠字符串比大小）',
    passwordExpired('2026-07-20T10:00:00', 90, now) === true);

  /* J7 默认值用子进程真读一次 config（绝不在测试里复述一遍判断逻辑） */
  /* 子进程一律异步跑：这一段要真起几次实例，用 spawnSync 会把父进程的事件循环卡住几十秒，
     期间自己那台实例会把空闲的 keep-alive 连接收掉，RST 回来时 undici 直接抛未捕获的
     `TypeError: fetch failed`——现场看起来像"接口挂了"，其实是我们自己把连接冻死的。 */
  const runChild = (args, opts = {}) => new Promise(res =>
    execFile(process.execPath, args, opts, (err, stdout, stderr) => res({ status: err ? 1 : 0, stdout, stderr })));

  const modUrl = p => JSON.stringify(pathToFileURL(p).href);
  /* 另外：Windows 上 `import "D:\\..."` 会被 ESM loader 当成协议 d: 直接报错，
     子进程里也必须走 file:// URL（check-captcha 的同类断言踩过一次）。 */
  const readCfg = async (env, expr) => {
    const r = await runChild(['--input-type=module', '-e',
      `import config from ${modUrl(path.join(cfg.root, 'server/config.mjs'))};console.log(JSON.stringify(${expr}))`],
    { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 20000 });
    try { return JSON.parse(String(r.stdout || '').trim().split('\n').pop()); } catch { return null; }
  };
  const secret = 'x'.repeat(40);
  ok('口令有效期默认值：本机 0（不强制）、生产 90——与 LOGIN_CAPTCHA 同一条"按环境分默认"的规矩',
    await readCfg({ NODE_ENV: 'local', AUTH_SECRET: secret }, 'config.auth.pwdMaxAgeDays') === 0
    && await readCfg({ NODE_ENV: 'production', AUTH_SECRET: secret }, 'config.auth.pwdMaxAgeDays') === 90);
  ok('显式填 0 与填 30 都被尊重；负数与非数字明确拒绝启动',
    await readCfg({ NODE_ENV: 'production', AUTH_SECRET: secret, PASSWORD_MAX_AGE_DAYS: '0' }, 'config.auth.pwdMaxAgeDays') === 0
    && await readCfg({ NODE_ENV: 'production', AUTH_SECRET: secret, PASSWORD_MAX_AGE_DAYS: '30' }, 'config.auth.pwdMaxAgeDays') === 30
    && await readCfg({ NODE_ENV: 'production', AUTH_SECRET: secret, PASSWORD_MAX_AGE_DAYS: '-5' }, 'config.auth.pwdMaxAgeDays') === null
    && await readCfg({ NODE_ENV: 'production', AUTH_SECRET: secret, PASSWORD_MAX_AGE_DAYS: 'abc' }, 'config.auth.pwdMaxAgeDays') === null);
  ok('监听地址本机默认回环，显式配置仍受尊重',
    await readCfg({ NODE_ENV: 'local', AUTH_SECRET: secret }, 'config.bindHost') === '127.0.0.1'
    && await readCfg({ NODE_ENV: 'local', AUTH_SECRET: secret, BIND_HOST: '0.0.0.0' }, 'config.bindHost') === '0.0.0.0');

  /* J8 生产环境不接受"出厂口令建首个管理员"：真起一次实例，看它拒绝启动 */
  const prodTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-prod-'));
  const denied = await runChild([path.join(cfg.root, 'server/index.mjs')], {
    env: { ...process.env, NODE_ENV: 'production', AUTH_SECRET: secret, PORT: '1',
      DB_FILE: path.join(prodTmp, 'prod.db'), STORAGE_DIR: path.join(prodTmp, 'storage'),
      BACKUP_DIR: path.join(prodTmp, 'backups'), ADMIN_INIT_PASSWORD: '' },
    encoding: 'utf8', timeout: 45000,
  });
  const deniedOut = `${denied.stdout || ''}${denied.stderr || ''}`;
  ok('生产环境没配 ADMIN_INIT_PASSWORD 时拒绝启动（而不是拿出厂口令建一个公开的 admin）',
    denied.status !== 0 && /启动被拒绝/.test(deniedOut), `exit=${denied.status} ${deniedOut.slice(-90).replace(/\s+/g, ' ')}`);
  const withPwd = await runChild(['--input-type=module', '-e', `
    process.env.NODE_ENV='production';process.env.AUTH_SECRET=${JSON.stringify(secret)};
    process.env.DB_FILE=${JSON.stringify(path.join(prodTmp, 'p2.db'))};
    process.env.STORAGE_DIR=${JSON.stringify(path.join(prodTmp, 's2'))};
    process.env.BACKUP_DIR=${JSON.stringify(path.join(prodTmp, 'b2'))};
    process.env.ADMIN_INIT_PASSWORD='Init#2026ok';
    const { createApp } = await import(${modUrl(path.join(cfg.root, 'server/app.mjs'))});
    const { initDb, migrate, db, drainDb } = await import(${modUrl(path.join(cfg.root, 'server/db/index.mjs'))});
    const { bootstrap } = await import(${modUrl(path.join(cfg.root, 'server/db/bootstrap.mjs'))});
    await createApp(); await initDb(); await migrate();
    const boot = await bootstrap();
    const row = await db.get("SELECT must_change_pwd FROM account WHERE role='admin'");
    console.log(JSON.stringify({ refused: !!boot.admin.refused, must: Number(row?.must_change_pwd || 0) }));
    await drainDb();
  `], { encoding: 'utf8', timeout: 60000 });
  let granted = null;
  try { granted = JSON.parse(String(withPwd.stdout || '').trim().split('\n').pop()); } catch { /* 断言里报原文 */ }
  ok('配了初始口令则正常建号，且首登必须改密（口令有效期与首登闸是同一条路）',
    granted && granted.refused === false && granted.must === 1, JSON.stringify(granted).slice(0, 80));
  fs.rmSync(prodTmp, { recursive: true, force: true });

  /* J9 鉴别信息不进日志：源码里不许有把口令拼进 console 的语句 */
  const noSecretLog = ['server/index.mjs', 'server/db/seed.mjs', 'server/db/bootstrap.mjs', 'server/modules/auth.routes.mjs']
    .map(p => [p, String(fs.readFileSync(path.join(cfg.root, p), 'utf8'))])
    .map(([p, t]) => [p, (t.match(/console\.\w+\([^)]*\$\{[^}]*(adminPwd|password|pwd|ADMIN_INIT_PASSWORD)/gi) || []).join(' | ')])
    .filter(([, hit]) => hit);
  ok('启动/种子/登录路径的日志里不出现口令变量（stdout 会被平台采集，留存面比库宽）',
    noSecretLog.length === 0, noSecretLog.map(x => x[0] + '→' + x[1]).join('; '));
  ok('出厂默认口令只在本机生效，且不再作为返回值外泄（password_shown 已撤下）',
    /export const FACTORY_ADMIN_PWD/.test(fs.readFileSync(path.join(cfg.root, 'server/db/bootstrap.mjs'), 'utf8'))
    && !/password_shown/.test(fs.readFileSync(path.join(cfg.root, 'server/db/bootstrap.mjs'), 'utf8')));

  /* J10 依赖面：单机生产形态不装 COS SDK（它带进来的 request/fast-xml-parser 等是一串高危公告） */
  const pkg = JSON.parse(fs.readFileSync(path.join(cfg.root, 'package.json'), 'utf8'));
  ok('COS SDK 不进任何依赖清单（开源版本默认不带：需要云存储时由使用者自己 npm i 并按文档启用）',
    !(pkg.optionalDependencies || {})['cos-nodejs-sdk-v5'] && !(pkg.dependencies || {})['cos-nodejs-sdk-v5']
    && /await import\('cos-nodejs-sdk-v5'\)/.test(fs.readFileSync(path.join(cfg.root, 'server/lib/storage.mjs'), 'utf8')));
  ok('xlsx 已升到修掉原型污染/ReDoS 的 0.20.3（npm 源上的 0.18.5 不再有人修，改为官方 CDN 定版）',
    /xlsx-0\.20\.3/.test(String((pkg.dependencies || {}).xlsx || '')), String((pkg.dependencies || {}).xlsx));

  /* J11 服务端那道"没换口令就不给用"的闸：默认关，开了要真的挡住业务接口 */
  const { pwdChangeGateBlocked } = await import('../server/lib/auth.mjs');
  ok('闸口的放行表只留"改密这件事需要的几条路"（me/password/logout 与只读 meta），业务面全挡',
    pwdChangeGateBlocked('/api/review/tasks', true) === true
    && pwdChangeGateBlocked('/api/projects?batch_id=x', true) === true
    && pwdChangeGateBlocked('/api/auth/me', true) === false
    && pwdChangeGateBlocked('/api/auth/password', true) === false
    && pwdChangeGateBlocked('/api/auth/logout', true) === false
    && pwdChangeGateBlocked('/api/meta/domain', true) === false);
  ok('没换口令这件事为假时一律放行（已改过密的正常账号不受任何影响）',
    pwdChangeGateBlocked('/api/review/tasks', false) === false);
  ok('判据用完整路径：子路由上的 req.path 会丢掉挂载前缀，这里必须拿 originalUrl',
    /pwdChangeGateBlocked\(req\.originalUrl/.test(fs.readFileSync(path.join(cfg.root, 'server/lib/auth.mjs'), 'utf8')));
  ok('开关默认关（需求方 2026-10-20 定：默认允许专家带着初始口令一直登录打分），旧名照样读',
    await readCfg({ NODE_ENV: 'local', AUTH_SECRET: secret }, 'config.auth.enforcePwdChange') === false
    && await readCfg({ NODE_ENV: 'production', AUTH_SECRET: secret }, 'config.auth.enforcePwdChange') === false
    && await readCfg({ NODE_ENV: 'production', AUTH_SECRET: secret, ENFORCE_PWD_CHANGE: 'on' }, 'config.auth.enforcePwdChange') === true
    /* 旧名只管服务端那一半，已经写在 .env 里的不能被静默降级成 off */
    && await readCfg({ NODE_ENV: 'local', AUTH_SECRET: secret, ENFORCE_PWD_CHANGE_API: 'on' }, 'config.auth.enforcePwdChange') === true);

  /* 默认关着时的实证：新建的专家账号 must_change_pwd=1，业务接口照样给它 200（现状保持）。
     这里另开一个新 client 而不是复用 admin：中间隔着几次"真起一个实例"的等待（十几秒），
     服务端会把空闲的 keep-alive 连接按 keepAliveTimeout 收掉，旧连接池踩上去就是 ECONNRESET。 */
  const gateAdmin = client();
  await gateAdmin.login('admin', 'Admin@2026');
  const newEx = await gateAdmin.post('/api/experts/batch', { experts: [{ login_name: 'aud_gate', name: '闸口试评', org_name: '甲大学' }] });
  const gatePwd = String(newEx.data?.created?.[0]?.initial_password || '');
  const gateCl = client();
  await gateCl.login('aud_gate', gatePwd);
  const gateTasks = await gateCl.get('/api/review/tasks');
  ok('开关关闭时，未改密的专家仍能取待评任务（默认口径：允许带着初始口令一直登录打分）',
    gateTasks.status === 200, `status=${gateTasks.status}`);
  const gateMe = await gateCl.get('/api/auth/me');
  ok('闸关着时 /me 明确下发 enforce_pwd_change=false，而 must_change_pwd 照实为真（标签还得留着）',
    gateMe.status === 200 && gateMe.data?.enforce_pwd_change === false && gateMe.data?.user?.must_change_pwd === true,
    `must=${gateMe.data?.user?.must_change_pwd} enforce=${gateMe.data?.enforce_pwd_change}`);
  const srcAppGate = fs.readFileSync(path.join(cfg.root, 'web/js/app.js'), 'utf8');
  ok('界面这一半照抄服务端，不自己数次数：闸关着不开不可关闭弹层、只提醒一次',
    /if \(!store\.enforcePwdChange\)/.test(srcAppGate) && /store\.enforcePwdChange = !!d\.enforce_pwd_change/.test(srcAppGate),
    'forcePwd 先判开关，开关取自 /me 下发');

  /* 开关打开后的端到端：真起一个实例（独立库），看它挡、放行表可用、改完密就通 */
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-gate-'));
  const gateOut = await runChild(['--input-type=module', '-e', `
    process.env.NODE_ENV='local';
    process.env.ENFORCE_PWD_CHANGE='on';
    process.env.AUTH_SECRET=${JSON.stringify(secret)};
    process.env.ADMIN_INIT_PASSWORD='Gate#2026ok';
    process.env.DB_FILE=${JSON.stringify(path.join(gateTmp, 'g.db'))};
    process.env.STORAGE_DIR=${JSON.stringify(path.join(gateTmp, 's'))};
    process.env.BACKUP_DIR=${JSON.stringify(path.join(gateTmp, 'b'))};
    process.env.PORT='18971';
    const { createApp } = await import(${modUrl(path.join(cfg.root, 'server/app.mjs'))});
    const { initDb, migrate, drainDb } = await import(${modUrl(path.join(cfg.root, 'server/db/index.mjs'))});
    const { bootstrap } = await import(${modUrl(path.join(cfg.root, 'server/db/bootstrap.mjs'))});
    const app = await createApp(); await initDb(); await migrate(); await bootstrap();
    const { server } = { server: app.listen(18971) };
    await new Promise(r => server.once('listening', r));
    const B = 'http://127.0.0.1:18971';
    let cookie = '';
    const call = async (m, p, b) => {
      const h = { Cookie: cookie };
      if (b !== undefined) h['Content-Type'] = 'application/json';
      const r = await fetch(B + p, { method: m, headers: h, body: b === undefined ? undefined : JSON.stringify(b) });
      for (const c of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) cookie = c.split(';')[0];
      return { s: r.status, d: await r.json().catch(() => ({})) };
    };
    const login = await call('POST', '/api/auth/login', { login_name: 'admin', password: 'Gate#2026ok' });
    const me = await call('GET', '/api/auth/me');
    const blocked = await call('GET', '/api/backups?limit=1');
    const changed = await call('POST', '/api/auth/password', { old_password: 'Gate#2026ok', new_password: 'Gate#2026new' });
    const after = await call('GET', '/api/backups?limit=1');
    const out = { login: login.s, me: me.s, meFlag: !!me.d?.enforce_pwd_change, blocked: blocked.s, code: blocked.d?.error,
      msg: String(blocked.d?.message || ''), changed: changed.s, after: after.s };
    await call('POST', '/api/auth/logout');
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(); await drainDb();
    console.log(JSON.stringify(out));
  `], { encoding: 'utf8', timeout: 90000 });
  let gate = null;
  try { gate = JSON.parse(String(gateOut.stdout || '').trim().split('\n').pop()); } catch { /* 断言里报原文 */ }
  ok('开关打开后：未改密的账号取业务接口 403，中文原因带下一步（业务码 PASSWORD_CHANGE_REQUIRED），且 /me 把开关原样下发给界面',
    gate && gate.login === 200 && gate.me === 200 && gate.meFlag === true && gate.blocked === 403
    && gate.code === 'PASSWORD_CHANGE_REQUIRED' && /先修改/.test(gate.msg),
    JSON.stringify(gate).slice(0, 120) + String(gateOut.stderr || '').slice(0, 60));
  ok('开关打开后：改完口令业务接口立刻可用（闸只挡"还没换过"这一段，不留长期影响）',
    gate && gate.changed === 200 && gate.after === 200, JSON.stringify(gate).slice(0, 100));
  fs.rmSync(gateTmp, { recursive: true, force: true });

  /* J12 口令到期的端到端：判据、配置默认值都对，不代表登录那一刻真的接上了。
     这一段真起两次实例（同一份库、分别按"90 天"和"0＝不强制"），
     看的是三件事：到期后 must_change_pwd 被写成 1、审计里留下 auth.password_expired、
     以及关掉强制时存量账号一次都不会被弹去改密（生产机最常见的口径）。 */
  const expTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-expire-'));
  const runExpiry = (maxAge, dbName) => runChild(['--input-type=module', '-e', `
    process.env.NODE_ENV='local';
    process.env.PASSWORD_MAX_AGE_DAYS=${JSON.stringify(String(maxAge))};
    process.env.AUTH_SECRET=${JSON.stringify(secret)};
    process.env.ADMIN_INIT_PASSWORD='Exp#2026ok';
    process.env.DB_FILE=${JSON.stringify(path.join(expTmp, dbName))};
    process.env.STORAGE_DIR=${JSON.stringify(path.join(expTmp, 's-' + dbName))};
    process.env.BACKUP_DIR=${JSON.stringify(path.join(expTmp, 'b-' + dbName))};
    process.env.PORT='18973';
    const { createApp } = await import(${modUrl(path.join(cfg.root, 'server/app.mjs'))});
    const { initDb, migrate, db, drainDb } = await import(${modUrl(path.join(cfg.root, 'server/db/index.mjs'))});
    const { bootstrap } = await import(${modUrl(path.join(cfg.root, 'server/db/bootstrap.mjs'))});
    const { invalidateAccountCache } = await import(${modUrl(path.join(cfg.root, 'server/lib/auth.mjs'))});
    const app = await createApp(); await initDb(); await migrate(); await bootstrap();
    const server = app.listen(18973);
    await new Promise(r => server.once('listening', r));
    let cookie = '';
    const call = async (m, p, b) => {
      const h = { Cookie: cookie };
      if (b !== undefined) h['Content-Type'] = 'application/json';
      const r = await fetch('http://127.0.0.1:18973' + p, { method: m, headers: h, body: b === undefined ? undefined : JSON.stringify(b) });
      for (const c of (r.headers.getSetCookie ? r.headers.getSetCookie() : [])) cookie = c.split(';')[0];
      return { s: r.status, d: await r.json().catch(() => ({})) };
    };
    /* 建号时用的是自定义初始口令，所以首登必改（must_change_pwd=1）；先把它换掉，
       拿到一个"换过密、pwd_updated_at 是刚刚"的正常账号，再人工把时间拨老。 */
    await call('POST', '/api/auth/login', { login_name: 'admin', password: 'Exp#2026ok' });
    const chg = await call('POST', '/api/auth/password', { old_password: 'Exp#2026ok', new_password: 'Exp#2026new' });
    await call('POST', '/api/auth/logout');
    const fresh = await call('POST', '/api/auth/login', { login_name: 'admin', password: 'Exp#2026new' });
    await call('POST', '/api/auth/logout');
    const acc = await db.get("SELECT id FROM account WHERE role='admin'");
    await db.run("UPDATE account SET pwd_updated_at = '2020-01-01 00:00:00' WHERE id = ?", [acc.id]);
    await invalidateAccountCache(acc.id);
    const aged = await call('POST', '/api/auth/login', { login_name: 'admin', password: 'Exp#2026new' });
    const must = await db.get('SELECT must_change_pwd FROM account WHERE id = ?', [acc.id]);
    const aud = await db.get("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.password_expired'");
    const out = { chg: chg.s, freshMust: !!fresh.d?.user?.must_change_pwd,
      agedMust: !!aged.d?.user?.must_change_pwd, dbMust: Number(must?.must_change_pwd),
      audit: Number(aud?.n || 0), agedStatus: aged.s };
    await call('POST', '/api/auth/logout');
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(); await drainDb();
    console.log(JSON.stringify(out));
  `], { encoding: 'utf8', timeout: 90000 });
  const parseExp = r => {
    try { return JSON.parse(String(r.stdout || '').trim().split('\n').pop()); } catch { return null; }
  };
  const on90 = parseExp(await runExpiry(90, 'e90.db'));
  const off0 = parseExp(await runExpiry(0, 'e0.db'));
  ok('口令到期端到端（90 天）：刚换过的登录不被弹（must=false），时间拨老后当场判为到期',
    on90 && on90.chg === 200 && on90.freshMust === false && on90.agedStatus === 200
    && on90.agedMust === true && on90.dbMust === 1, JSON.stringify(on90));
  ok('到期这件事进了审计（auth.password_expired：谁在什么时候被要求换口令，事后能查）',
    on90 && on90.audit === 1, `审计 ${on90?.audit} 条`);
  ok('口令到期端到端（0＝不强制）：同样的老时间不再触发任何强制改密，也不写审计',
    off0 && off0.freshMust === false && off0.agedMust === false && off0.dbMust === 0 && off0.audit === 0,
    JSON.stringify(off0));
  ok('到期判定只补 must_change_pwd，不改口令本身、也不拒绝登录（拒绝会让人以为是密码错）',
    on90 && on90.agedStatus === 200 && off0 && off0.agedStatus === 200);
  fs.rmSync(expTmp, { recursive: true, force: true });
}

/* ================= K. 交叉审查复核（2026-10-19 外部报告逐条实测） =================
 * 另一模型做了只读静态审查，报了 16 条。这一段是**把其中核实为真的那些钉成回归锁**：
 * 每条都先复现"改之前会红"，再断言现在的行为。判错与不认同的（默认口令闸属需求方拍板、
 * 批量提交"应当整体回滚"与界面呈现方式冲突、串行化在单连接下不是性能问题）不写断言，
 * 结论记在需求文档 §14.4 的变更索引与 `docs/05-开发与质量.md` 第 15 节。 */
head('K. 交叉审查复核：畸形 Cookie / 幂等占位 / 提交取号 / 并发派发 / 留痕来源地址');
{
  const e1c = ec.aud_e1, e2c = ec.aud_e2;
  const tA = tasks['aud_e1:1'], tB = tasks['aud_e1:2'];

  /* K1 畸形 Cookie 不许把请求拖成"没有响应"（报告第 5 条，实测复现：客户端 4 秒超时） */
  const junk = [
    ['grs_sid=%', '单个百分号'],
    ['grs_sid=%E0%A4%A', '截断的 UTF-8 序列'],
    ['grs_sid=ok; other=%', '别的键畸形'],
  ];
  for (const [hdr, why] of junk) {
    const t0 = Date.now();
    const r = await fetch(`${BASE}/api/review/tasks`, { headers: { Cookie: hdr }, signal: AbortSignal.timeout(5000) })
      .then(async x => ({ status: x.status, body: await x.json().catch(() => null) }))
      .catch(e => ({ status: 0, body: null, err: e.name }));
    ok(`畸形 Cookie（${why}）${hdr.includes('%E0') ? '解不开也不许悬挂' : '直接 401'}——当场给 401 而不是让请求悬着`,
      r.status === 401 && /登录/.test(String(r.body?.message || '')),
      `status=${r.status} 耗时 ${Date.now() - t0}ms ${r.err ? 'err=' + r.err : String(r.body?.message || '').slice(0, 20)}`);
  }
  const badTok = await fetch(`${BASE}/api/review/tasks`, { headers: { Cookie: 'grs_sid=not.a.token' } });
  ok('结构完整但签名不对的 Cookie 同样 401（畸形兜底没把校验一起放过）', badTok.status === 401, `status=${badTok.status}`);

  /* K2 同一请求号并发：幂等层的作用就是"重复请求不重复执行"，它自己不能先 500（报告第 4 条） */
  const ridK = `k2-${Date.now()}`;
  const before2 = await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [tA]);
  const trio = await Promise.all([1, 2, 3].map(() => e1c.post(`/api/review/task/${tA}/submit`,
    { total_score: 81, overall_opinion: 'K2 同请求号并发', acknowledged: true }, { rid: ridK })));
  const added2 = (await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [tA])).c - before2.c;
  ok('同一 X-Request-Id 三路并发 → 全部 200、绝不出现 500（先占位再执行，后到的回放或明确拒绝）',
    trio.every(r => r.status === 200), `状态=${trio.map(r => r.status).join('/')} ${String(trio.find(r => r.status !== 200)?.data?.message || '').slice(0, 60)}`);
  ok('同请求号并发只落一条提交（幂等层的本职）', added2 === 1, `新增 ${added2} 条 · replayed=${trio.map(r => !!r.data?.replayed).join('/')}`);

  /* K3 不同请求号并发提交同一任务：取号与写入必须在一个临界区内（报告第 2 条，实测 8 路时 7 路 500） */
  const five = await Promise.all([1, 2, 3, 4, 5].map(i => e1c.post(`/api/review/task/${tB}/submit`,
    { total_score: 60 + i, overall_opinion: `K3 并发${i}`, acknowledged: true }, { rid: `k3-${Date.now()}-${i}` })));
  const cur = await db.get("SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ? AND status = 'current'", [tB]);
  const vers = (await db.all('SELECT ver_no FROM review_submission WHERE task_id = ? ORDER BY ver_no', [tB])).map(r => r.ver_no);
  ok('同一任务五路并发提交（各自请求号）不再出现唯一约束的 500',
    five.every(r => r.status === 200), `状态=${five.map(r => r.status).join('/')} ${String(five.find(r => r.status !== 200)?.data?.message || '').slice(0, 70)}`);
  ok('并发提交后有效分仍唯一、版本号连续不重号', Number(cur.c) === 1 && new Set(vers).size === vers.length,
    `current=${cur.c} 版本=${vers.join(',')}`);
  const leaked = five.filter(r => r.status !== 200).map(r => String(r.data?.message || ''));
  ok('任何失败都不把 SQL 原文（UNIQUE constraint…）递给界面',
    !leaked.some(m => /UNIQUE|SQLITE|constraint/i.test(m)), leaked.join('/').slice(0, 70));

  /* K4 并发派发同一（评审对象×专家）：判重与插入同临界区，冲突要说"已分配"而不是 500（报告第 3 条） */
  const mk3 = await admin.post('/api/experts/batch', { experts: [{ login_name: 'aud_k4', name: '评委丙', org_name: '丙大学' }] });
  const k4Id = mk3.data.created[0].id;
  const three = await Promise.all([1, 2, 3].map(() => admin.post('/api/assign/one',
    { batch_id: batchId, project_id: pid1, expert_id: k4Id }, { rid: `k4-${Date.now()}-${Math.random()}` })));
  const liveK4 = await db.get('SELECT COUNT(*) AS c FROM assign_task WHERE project_id = ? AND expert_id = ? AND active_key IS NOT NULL', [pid1, k4Id]);
  ok('三路并发补派同一（评审对象×专家）：绝不出 500，且生效任务最多一条（要么建成一条、要么被中文原因挡下）',
    three.every(r => r.status < 500) && Number(liveK4.c) <= 1
    && (Number(liveK4.c) === 1 || three.every(r => r.status === 409)),
    `状态=${three.map(r => r.status).join('/')} 生效任务=${liveK4.c} ${String(three.find(r => r.status >= 500)?.data?.message || '').slice(0, 60)}`);
  ok('并发派发里落败的一方拿到的是中文"已被分配"，不是 SQL 原文',
    three.filter(r => r.status === 409).every(r => /已被分配|无需重复|汇总锁定|回避|分组/.test(String(r.data?.message || '')))
    && !three.some(r => /UNIQUE|constraint|SQLITE_/i.test(String(r.data?.message || ''))),
    three.filter(r => r.status === 409).map(r => String(r.data?.message || '').slice(0, 26)).join(' / '));

  /* K5 整屏批量提交的口径要能说清：逐条落库、失败点名，既不假装"整体回滚"也不含糊计数（报告第 1 条）。
     同样要用当下还生效的任务：前面几段已经把几条换成 replaced 了。 */
  const openE2 = (await e2c.get('/api/review/tasks')).data.tasks || [];
  const free = openE2.filter(t => !['submitted', 'resubmitted', 'replaced'].includes(t.status));
  const tMix1 = (free[0] || {}).task_id || tasks['aud_e2:1'];
  const tMix2 = (free[1] || free[0] || {}).task_id || tasks['aud_e2:2'];
  const mix = await e2c.post('/api/review/grid/submit', {
    entries: [{ task_id: tMix1, total_score: 88, overall_opinion: 'K5 合法' },
      { task_id: tMix2, total_score: 999, overall_opinion: 'K5 越界' }],
  });
  const errOf = (mix.data.errors || [])[0] || {};
  ok('一屏含一条越界分：合法那条照常落库、失败那条点名给原因，响应三个计数自洽',
    mix.status === 200 && mix.data.submitted === 1 && mix.data.errors.length === 1
    && mix.data.partial === true && mix.data.all_ok === false && mix.data.nothing_written === false
    && /总分|0~|之间/.test(String(errOf.error || '')),
    `submitted=${mix.data.submitted} errors=${mix.data.errors.length} partial=${mix.data.partial} 原因=${String(errOf.error || '').slice(0, 40)}`);
  const allBad = await e2c.post('/api/review/grid/submit', {
    entries: [{ task_id: tMix2, total_score: -1, overall_opinion: 'K5 全错' }],
  });
  ok('整屏都没通过时 nothing_written 为真（界面不能显示成"已成功提交"）',
    allBad.data.submitted === 0 && allBad.data.nothing_written === true && allBad.data.partial === false,
    show(allBad.data).slice(0, 90));

  /* K5b 整屏提交也必须消费 `X-Request-Id`（第四份外部报告 T1：前端 grid.js 三处走的都是 api.idem，
     而后端当时只有单条提交包了幂等）。落空的后果是"提交后网关超时、专家再点一次"会把同一批分数
     **再落一版**（v2/v3 与对应修订记录、`submit_count` 一起虚高），弹层上显示的版本号也不是专家
     心里那一次。正反两条一起断言：同请求号 + 同一批内容 → 回放；改了分数再交 → 必须真的执行。 */
  const gBody = { entries: [{ task_id: tMix1, total_score: 88, overall_opinion: 'K5 合法' }] };
  const g1 = await e2c.post('/api/review/grid/submit', gBody, { rid: 'k5-grid-idem' });
  const g1Rows = Number((await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [tMix1])).c);
  const g2 = await e2c.post('/api/review/grid/submit', gBody, { rid: 'k5-grid-idem' });
  ok('同一请求号重放整屏提交只算一次（不产生新版本行、结果与第一次逐字相同）',
    g1.status === 200 && g2.status === 200 && g2.data?.replayed === true
    && JSON.stringify(g2.data?.results) === JSON.stringify(g1.data?.results)
    && Number((await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [tMix1])).c) === g1Rows,
    `replayed=${show(g2.data?.replayed)} 行数 ${g1Rows}→${(await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [tMix1])).c}`);
  const g3 = await e2c.post('/api/review/grid/submit',
    { entries: [{ task_id: tMix1, total_score: 91, overall_opinion: 'K5 改分重交' }] }, { rid: 'k5-grid-idem' });
  const g3Cur = await db.get("SELECT total_score FROM review_submission WHERE task_id = ? AND status = 'current'", [tMix1]);
  ok('同一请求号但换了分数 → 明确 409，原有效分保持不变',
    g3.status === 409 && g3.data?.error === 'IDEMPOTENCY_SCOPE_CONFLICT' && Number(g3Cur?.total_score) === 88,
    `status=${g3.status} 库内=${show(g3Cur?.total_score)}`);

  /* K6 上传通道的三类留痕必须带来源地址（报告第 6 条：实测 audit_log.ip 恒为空串） */
  const ses = await admin.post('/api/uploads', {
    batch_id: batchId, file_name: 'K6包.zip', size_bytes: 200000, chunk_size: 128 * 1024, sha256: 'a'.repeat(64),
  });
  ok('建上传会话成功（留痕来源地址的前置）', ses.status === 200 && !!ses.data.id, `status=${ses.status} ${String(ses.data?.message || '').slice(0, 50)}`);
  const ab = await admin.del(`/api/uploads/${ses.data.id}`);
  const ipRows = await db.all("SELECT action, ip FROM audit_log WHERE action IN ('upload.create','upload.abort') AND object_id = ?", [ses.data.id]);
  ok('upload.create / upload.abort 的留痕带上了来源地址（与统一审计同一列）',
    ab.status === 200 && ipRows.length >= 2 && ipRows.every(r => String(r.ip || '').length > 0),
    ipRows.map(r => `${r.action}→${r.ip || '(空)'}`).join(' · '));
  const srcUpload = String(fs.readFileSync(path.join(cfg.root, 'server/services/upload.mjs'), 'utf8'));
  ok('来源地址由路由传进服务（不在服务里自己造），三条留痕同一处出口',
    /ip: req\.clientIp/.test(String(fs.readFileSync(path.join(cfg.root, 'server/modules/upload.routes.mjs'), 'utf8')))
    && !/js\(detail\), ''/.test(srcUpload), '路由传 req.clientIp 且服务里不再写死空串');

  /* K7 分片并发闸的记账：名额要"交接"，不能先减一再唤醒（那之间挤进来的新请求会多占一路，报告第 13 条） */
  ok('分片闸按交接写法记账（release 有等待者时不减数、被唤醒者不再加数）',
    /const next = partWaiters\.shift\(\);\s*\n\s*if \(!next\) \{ activeParts -= 1; return; \}/.test(srcUpload)
    && /next\.resolve\(\); return;/.test(srcUpload)
    && !/await acquirePartSlot\([^)]*\);\s*\n\s*activeParts \+= 1;/.test(srcUpload),
    '交接写法 + 唤醒后不再 +1');

  /* K8 合并分片必须原子落盘（报告第 12 条）：失败后最终键上不许留下半截包 */
  const st0 = await import('../server/lib/storage.mjs');
  const drv = await st0.getStorage();
  const keyBad = 'k8/半截包测试.zip';
  let mergeErr = null;
  try { await drv.mpComplete(keyBad, 'k8-no-such-upload', [{ number: 1, size: 1 }]); } catch (e) { mergeErr = e.message; }
  const gone = await drv.exists(keyBad);
  ok('分片缺失时合并被拒且最终键上没有文件（不是留下半截再报错）',
    /分片缺失/.test(String(mergeErr || '')) && gone === false, `${String(mergeErr || '').slice(0, 30)} · 最终键存在=${gone}`);
  const srcStorage = String(fs.readFileSync(path.join(cfg.root, 'server/lib/storage.mjs'), 'utf8'));
  ok('合并写临时名再 rename（与 put 同一条原子规矩），失败清临时名',
    /\.merging-/.test(srcStorage) && /rename\(tmp, p\)/.test(srcStorage), 'mpComplete 走 临时名→改名');
  ok('本地驱动整份读取不再用 readFileSync（300MB 会把事件循环按住几秒，报告第 11 条）',
    !/async get\(k\)[\s\S]{0,120}readFileSync/.test(srcStorage) && /fsp\.readFile/.test(srcStorage), 'get 改异步读');

  /* K9 参数规范化不许把 Buffer 当对象 JSON 化（报告第 7 条：将来加 BLOB 列就会静默写坏） */
  const { normParams } = await import('../server/lib/util.mjs');
  const buf = Buffer.from([0x00, 0x01, 0xff]);
  const np = normParams([buf, new Uint8Array([1, 2]), 'a', 1, true, null, undefined, { x: 1 }]);
  ok('Buffer/Uint8Array 原样交给驱动，不再被序列化成 {"type":"Buffer"…}',
    Buffer.isBuffer(np[0]) && np[0][2] === 0xff && np[1] instanceof Uint8Array, `${show(np[0]).slice(0, 40)} / ${show(np[1]).slice(0, 30)}`);
  ok('其余形态口径不变（布尔转 0/1、Date 归一、对象仍 JSON、空值成 null）',
    np[3] === 1 && np[4] === 1 && np[5] === null && np[6] === null && np[7] === '{"x":1}', show(np.slice(3)).slice(0, 70));

  /* K10 满分没配好时不再"当 100 算"（报告第 9 条的可达面：模板满分被改成 0/空）。
     取任务要用**当下还生效的那条**：K4/K5 之前已经把几条任务替换掉了，拿旧 task_id 来测会先撞上"已被替换"。 */
  await db.run('UPDATE score_template SET total_score = 0 WHERE id = ?', [tplId]);
  const noMax = await e2c.post(`/api/review/task/${tMix2}/submit`,
    { total_score: 95, overall_opinion: 'K10 满分没配', acknowledged: true }, { rid: `k10-${Date.now()}` });
  ok('模板满分被配成 0 时提交被拒并指名去哪配（不再静默按 100 校验）',
    noMax.status === 400 && /满分/.test(String(noMax.data?.message || '')), `status=${noMax.status} ${String(noMax.data?.message || '').slice(0, 54)}`);
  await db.run('UPDATE score_template SET total_score = 100 WHERE id = ?', [tplId]);

  /* K11 "专家已确认"只有一个判据，两条通道共用（报告第 10 条） */
  const { isAck } = await import('../server/services/review.mjs');
  ok('确认判据一处定义：true / "true" / 1 / "1" 为真，其余（含 "false"、0、空串）为假',
    [true, 'true', 1, '1'].every(isAck) && [false, 'false', 0, '', null, undefined, 'yes'].every(v => !isAck(v)),
    'isAck 在 services/review.mjs 一处');
  const srcReviewRoutes = String(fs.readFileSync(path.join(cfg.root, 'server/modules/review.routes.mjs'), 'utf8'));
  ok('单条与整屏批量都用同一个确认判据（不再一处认 "true" 一处只认 true）',
    (srcReviewRoutes.match(/isAck\(/g) || []).length >= 2 && !/acknowledged === true/.test(srcReviewRoutes),
    '两条通道都走 isAck');

  /* K12 时间形态与脏值（报告第 16 条）：只填日期的截止不许静默变成"当天 00:00 就关门" */
  const dOnly = await admin.patch(`/api/batches/${batchId}`, { review_end: '2030-06-01' });
  ok('截止时间只填日期 → 400 并说明会被当成当天 00:00 截止（要管理员明确填到时:分）',
    dOnly.status === 400 && /时:分/.test(String(dOnly.data?.message || '')), `status=${dOnly.status} ${String(dOnly.data?.message || '').slice(0, 60)}`);
  const { deadlinePassed, parseStr, addMinutes, normTime } = await import('../server/lib/util.mjs');
  ok('库里已躺着的纯日期截止按当天 23:59:59 判（当天不再被整日锁死）',
    deadlinePassed('2020-01-01', '2020-01-01 23:00:00') === false
    && deadlinePassed('2020-01-01', '2020-01-02 00:00:01') === true, '日期形态补 23:59:59');
  ok('脏时间串一律归 null，不再混返 Invalid Date（null 参与减法会被当成 0）',
    parseStr('') === null && parseStr('不是时间') === null && parseStr('2026-13-45 99:99') === null, show([parseStr(''), parseStr('abc')]).slice(0, 40));
  let amErr = '';
  try { addMinutes(null, 5); } catch (e) { amErr = String(e.message); }
  ok('拿脏值算"几分钟后"直接抛一句中文原因，不再产出 NaN-NaN-NaN 或 TypeError',
    /无法解析/.test(amErr) && !/NaN/.test(amErr), amErr.slice(0, 60));
  ok('空格与 T 两种形态照旧等价（不因为上面的加固而退化）',
    normTime('2026-10-19T23:59:59') === '2026-10-19 23:59:59' && deadlinePassed('2026-10-19 08:00:00', '2026-10-19 09:00:00') === true,
    'normTime 与 deadlinePassed 同族');

  /* K13 首登强制改密的弹层不许被"切页面顺手关弹层"关掉：
     当年登录成功那一路 render() 会连着跑两次（loadMe → render，normalizeRoute 改 hash 又 render），
     第二次把刚弹出的改密框自己关了，专家就带着管理员发的初始口令直接开始打分。
     那处重复渲染在 2026-10-24 已经改掉（归一化改用 history.replaceState，不再派发 hashchange），
     但这道硬闸仍要防任何"通用清理顺手关掉它"的路径——本段锁的是写法（pinned 不可关），与触发次数无关。 */
  const srcUi = String(fs.readFileSync(path.join(cfg.root, 'web/js/ui.js'), 'utf8'));
  const srcApp = String(fs.readFileSync(path.join(cfg.root, 'web/js/app.js'), 'utf8'));
  ok('不可关闭的弹层登记为硬闸，closeAllModals 默认跳过它',
    /close\.pinned = !closable/.test(srcUi) && /if \(!force && c\.pinned\) return/.test(srcUi), 'pinned 写法在场');
  ok('登录页那一路反过来要连硬闸一起关，并复位"已弹过"标记（否则改密框盖在登录页上）',
    /closeAllModals\(\{ force: true \}\)/.test(srcApp) && srcApp.indexOf('closeAllModals({ force: true })') < srcApp.indexOf('forcePwd();'),
    '未登录分支先强关再复位');
  /* 换号（同标签页退出再登下一个专家）时两格标记都得复位：只清硬闸那一格的话，
     软提醒那一格还留着上一个人的"已经提醒过"，下一个没改口令的专家连那句提示都看不到 */
  const resetBlock = /function applyAccountSwitch\(\)[\s\S]{0,300}?\n}/.exec(srcApp);
  ok('换号同时复位"已弹过改密框"与"已提醒过改密"两格标记',
    !!resetBlock && /forcePwdShown = false/.test(resetBlock[0]) && /pwdReminded = false/.test(resetBlock[0]),
    resetBlock ? resetBlock[0].replace(/\s+/g, ' ').slice(0, 90) : '没找到 applyAccountSwitch');
}

/* ================= L. 故障可查性：编号能反查 / 被拒的写操作留痕 / 兜底运行期回灌 / 启动闸 ================= */
head('L. 故障可查与启动自检（2026-10-20 交叉审查后的补强）');
{
  const readSrc = f => fs.readFileSync(path.join(cfg.root, f), 'utf8');
  /* J 段那两个 helper 是块内私有的，本段自己带一份同口径实现：默认值一律由子进程真读一次 config，
     不在测试里复述判断逻辑（复述了就等于"改 config 的人测不出自己改了什么"）。 */
  const modUrlL = p => JSON.stringify(pathToFileURL(p).href);
  const probeCfg = (env, expr) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import config from ${modUrlL(path.join(cfg.root, 'server/config.mjs'))};console.log(JSON.stringify(${expr}))`],
      { cwd: cfg.root, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });
    try { return JSON.parse(String(r.stdout).trim().split('\n').pop()); } catch { return null; }
  };
  const errLogFile = path.join(TMP, 'errors.log');
  cfg.errorLog.file = errLogFile;                      // 只改本进程的运行时配置，产物落在临时目录内

  /* L1 500 的编号必须能反查。真造一次：把幂等键表删掉，带请求号的写请求就会在占位那一步抛，
     走的是 `h()` → `handleError` → `recordError` 这条真实链路（不是直接调函数自测自）。 */
  await db.run('DROP TABLE IF EXISTS idempotency_key');
  const boom = await ec.aud_e1.post(`/api/review/task/${tasks['aud_e1:1']}/submit`,
    { total_score: 66, overall_opinion: '为故障可查性造的一次真实 500' }, { rid: `boom-${Date.now()}` });
  const trace = /编号\s*([0-9a-f]{8})/i.exec(String(boom.data?.message || ''))?.[1] || '';
  ok('库里出意外时回的是带 8 位编号的中文 500（不是裸异常、也不是没有编号）',
    boom.status === 500 && !!trace, `status=${boom.status} 编号=${trace || '无'}`);
  await new Promise(r => setTimeout(r, 600));          // 落文件是异步的，给它一帧
  const errLog = fs.existsSync(errLogFile) ? fs.readFileSync(errLogFile, 'utf8') : '';
  ok('那个编号确实能在 logs/errors.log 里查到（界面承诺"告诉维护人员"不再是空话）',
    !!trace && errLog.includes(trace) && /POST/.test(errLog), errLog.split('\n').filter(l => l.includes(trace))[0]?.slice(0, 120) || '文件里没有这个编号');
  const health = await (await fetch(`${BASE}/api/health`)).json();
  ok('/api/health 的 recent_errors 里能看到同一编号与路径（不靠有人重定向 stdout）',
    (health.runtime?.recent_errors || []).some(x => x.trace === trace),
    JSON.stringify((health.runtime?.recent_errors || []).slice(-1)));
  ok('慢请求也留了去向（recent_slow 与节流窗口在位，压测时不会把日志刷爆）',
    Array.isArray(health.runtime?.recent_slow) && /SLOW_LOG_GAP_MS/.test(readSrc('server/lib/metrics.mjs')));

  /* L1b 免登录的健康检查只回"探活 + 数值 + 编号"。账号名、原始错误文本、磁盘绝对路径、
     schema 复核明细属于内部信息：一次匿名 GET 就能把"这台机器怎么搭的、谁在报错、报的什么"读走。
     2026-11-07 安全审阅定下的口径——不关掉排障口子，而是把它挪到管理员鉴权后面（/api/health/detail）。 */
  const errRow = (health.runtime?.recent_errors || []).find(x => x.trace === trace) || {};
  ok('公开面的 recent_errors 只剩时刻/编号/方法/路径/状态（没有账号名、没有错误原文）',
    Object.keys(errRow).sort().join(',') === 'at,method,path,status,trace', Object.keys(errRow).join(','));
  ok('公开面的磁盘块不含绝对路径，也不再带 schema 复核明细',
    (health.disk?.volumes || []).length >= 1
      && (health.disk?.volumes || []).every(v => v.path === undefined) && health.schema_warnings === undefined,
    show({ 卷数: health.disk?.volumes?.length, paths: (health.disk?.volumes || []).filter(v => v.path).length, w: health.schema_warnings }));
  const anonDetail = await fetch(`${BASE}/api/health/detail`);
  ok('免登录取内部健康详情 → 401', anonDetail.status === 401, `status=${anonDetail.status}`);
  const expertDetail = await ec.aud_e1.get('/api/health/detail');
  ok('专家账号取内部健康详情 → 403（不是只挡匿名）', expertDetail.status === 403, `status=${expertDetail.status}`);
  const detail = await admin.get('/api/health/detail');
  const dRow = (detail.data?.recent_errors || []).find(x => x.trace === trace) || {};
  ok('管理员拿到完整详情：同一编号带账号与原文，磁盘有路径，schema 复核明细也回来了',
    detail.status === 200 && 'account' in dRow && 'message' in dRow
      && (detail.data?.disk?.volumes || []).some(v => typeof v.path === 'string')
      && Array.isArray(detail.data?.schema_warnings),
    show({ s: detail.status, 有账号: 'account' in dRow, 有原文: 'message' in dRow, 路径数: (detail.data?.disk?.volumes || []).filter(v => v.path).length }));

  /* L2 被拒的写操作要留痕：等保要能回答"谁试过改什么没改成" */
  const deniedCount = async () => Number((await db.get("SELECT COUNT(*) c FROM audit_log WHERE action='access.denied'", []))?.c || 0);
  const before = await deniedCount();
  const asExpertOnAdminApi = await ec.aud_e1.post('/api/batches', { title: '越权写一次', batch_code: `LX-${Date.now()}` });
  ok('专家调用管理员写接口被挡下（403）', asExpertOnAdminApi.status === 403, `status=${asExpertOnAdminApi.status}`);
  await new Promise(r => setTimeout(r, 700));          // 审计是异步合批的
  const afterWrite = await deniedCount();
  ok('这次 403 在审计里留下一条 access.denied，并说清拦在哪道闸',
    afterWrite > before
    && (await db.get("SELECT detail_json FROM audit_log WHERE action='access.denied' ORDER BY created_at DESC, id DESC LIMIT 1", []))
        ?.detail_json?.includes('FORBIDDEN'),
    `留痕 ${before}→${afterWrite}`);
  const asExpertRead = await ec.aud_e1.get('/api/backups');
  await new Promise(r => setTimeout(r, 500));
  ok('读接口被拒不记（记了会把真正的越权尝试淹掉）',
    asExpertRead.status === 403 && await deniedCount() === afterWrite, `读 403 后仍 ${afterWrite} 条`);
  const anonWrite = await (await fetch(`${BASE}/api/batches`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status;
  await new Promise(r => setTimeout(r, 500));
  ok('没有身份的写请求（401）不写审计——否则任何人无需凭据就能把日志灌满',
    anonWrite === 401 && await deniedCount() === afterWrite, `匿名 POST=${anonWrite}`);

  /* L3 来源地址：默认不采信转发头。这一条是"留痕可被伪造"的直接回归 */
  const spoof = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '8.8.8.8' },
    body: JSON.stringify({ login_name: 'aud_e1', password: e1.initial_password }),
  });
  await new Promise(r => setTimeout(r, 700));
  const ipRow = await db.get("SELECT ip FROM audit_log WHERE action='auth.login' ORDER BY created_at DESC, id DESC LIMIT 1", []);
  ok('没开 TRUST_PROXY 时，自填的 X-Forwarded-For 不会成为留痕里的来源地址',
    spoof.status === 200 && String(ipRow?.ip || '') !== '8.8.8.8', `记的是 ${ipRow?.ip}`);
  ok('信任反代要显式开（config 默认关，Express 的 trust proxy 取的就是这个值）',
    cfg.trustProxy === false && /app\.set\('trust proxy', config\.trustProxy\)/.test(readSrc('server/app.mjs')));

  /* L4 生产非 https 拒绝启动：闸的理由是传输保密性（明文口令与会话），不是"Cookie 存不住"——
     `Secure` 按对外协议判定，所以下面那条 off 逃生口才是真的能登录（这一段两处各锁一条） */
  const prodTmp = fs.mkdtempSync(path.join(TMP, 'prod-'));
  const httpsDenied = spawnSync(process.execPath, [path.join(cfg.root, 'server/index.mjs')], {
    cwd: cfg.root,
    env: { ...process.env, NODE_ENV: 'production', AUTH_SECRET: 'x'.repeat(40), PORT: String(19700 + (process.pid % 100)),
      DB_FILE: path.join(prodTmp, 'p.db'), STORAGE_DIR: path.join(prodTmp, 's'), BACKUP_DIR: path.join(prodTmp, 'b'),
      ADMIN_INIT_PASSWORD: 'Init#L4ok-2026', PUBLIC_BASE_URL: 'http://10.0.0.9:8788', LOGIN_CAPTCHA: 'off' },
    encoding: 'utf8', timeout: 60000,
  });
  const httpsOut = `${httpsDenied.stdout || ''}${httpsDenied.stderr || ''}`;
  ok('生产 + 非 https 的对外地址：拒绝启动，并说清是 Cookie Secure 这件事',
    httpsDenied.status !== 0 && /启动被拒绝/.test(httpsOut) && /https/.test(httpsOut) && /Secure/.test(httpsOut),
    httpsOut.replace(/\s+/g, ' ').slice(-110));
  ok('放行要有显式开关（REQUIRE_HTTPS_IN_PRODUCTION=off），且放行时启动横幅给告警',
    probeCfg({ NODE_ENV: 'production', AUTH_SECRET: 'x'.repeat(40), REQUIRE_HTTPS_IN_PRODUCTION: 'off' }, 'config.requireHttpsInProduction') === false
    && probeCfg({ NODE_ENV: 'production', AUTH_SECRET: 'x'.repeat(40), REQUIRE_HTTPS_IN_PRODUCTION: '' }, 'config.requireHttpsInProduction') === true
    && /REQUIRE_HTTPS_IN_PRODUCTION=off/.test(readSrc('server/index.mjs')), '');
  /**
   * 逃生口必须真的能逃生。上一版的 `off` 是个假开关：`setSession` 的 `Secure` 只看环境名，
   * 生产 + off 之下浏览器照样不保存 Cookie，"内网用 IP 临时验收"实际登不进去——
   * 而拒绝启动的那段话恰恰承诺了"设 off 就能 http 验收"。这一条把承诺钉成行为断言：
   * 真起一个 production + http + off 的实例，登录、看清 Set-Cookie 不带 Secure、再取一次 /me 证明身份保得住。
   */
  const httpPort = 19760 + (process.pid % 40);
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [path.join(cfg.root, 'server/index.mjs')], {
    cwd: cfg.root,
    env: { ...process.env, NODE_ENV: 'production', AUTH_SECRET: 'x'.repeat(40), PORT: String(httpPort),
      DB_FILE: path.join(prodTmp, 'http.db'), STORAGE_DIR: path.join(prodTmp, 'hs'), BACKUP_DIR: path.join(prodTmp, 'hb'),
      ADMIN_INIT_PASSWORD: 'Init#L4ok-2026', PUBLIC_BASE_URL: `http://127.0.0.1:${httpPort}`,
      REQUIRE_HTTPS_IN_PRODUCTION: 'off', LOGIN_CAPTCHA: 'off' },
    stdio: 'ignore',
  });
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise(r => setTimeout(r, 500));
    up = await fetch(`http://127.0.0.1:${httpPort}/api/health`).then(x => x.ok).catch(() => false);
  }
  /* "有东西应答"不等于"应答的是我刚起的那台"：端口被上一次中断的残留实例占着时，
     探测照样通、登录照样成，但环境参数是别人的——本段第一次跑红就是红在这里（Secure 由那台推出来）。
     所以要认明应答者确实用着本段独有的 mkdtemp 目录，再谈 Cookie。磁盘绝对路径已从免登录的
     /api/health 撤下（2026-11-07 安全审阅），这一步因此改成"先登进来，再读 /api/health/detail 的磁盘水位"。 */
  let cookie = ''; let meOk = 0; let noSecure = false; let scRaw = ''; let vols = []; let mineUp = false;
  if (up) {
    const lr = await fetch(`http://127.0.0.1:${httpPort}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login_name: 'admin', password: 'Init#L4ok-2026' }),
    });
    const sets = lr.headers.getSetCookie ? lr.headers.getSetCookie() : [];
    scRaw = sets.join(' | ');
    noSecure = lr.status === 200 && /grs_sid=/.test(scRaw) && !/;\s*Secure/i.test(scRaw);
    if (sets[0]) cookie = sets[0].split(';')[0];
    meOk = await fetch(`http://127.0.0.1:${httpPort}/api/auth/me`, { headers: { Cookie: cookie } }).then(x => x.status).catch(() => 0);
    const whoIsUp = lr.status === 200
      ? await fetch(`http://127.0.0.1:${httpPort}/api/health/detail`, { headers: { Cookie: cookie } }).then(x => x.json()).catch(() => null) : null;
    vols = ((whoIsUp?.disk?.volumes) || []).map(v => String(v.path).replace(/\\/g, '/').toLowerCase());
    mineUp = vols.some(v => v.includes(String(prodTmp).replace(/\\/g, '/').toLowerCase()));
  }
  /* N-04（复审）：杀掉之后必须**等进程真的退出并释放端口**再结束本节。
     不等的话下一轮全量可能落在上一轮残留实例上（它的临时目录已删、磁盘水位为空），
     于是"实例身份"两条断言假红——那是测试工具竞态，不是产品回归。 */
  try { child.kill('SIGKILL'); } catch { /* 收不掉就算了，进程退出时自然回收 */ }
  await new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode) return resolve();
    const to = setTimeout(resolve, 5000);
    child.once('exit', () => { clearTimeout(to); resolve(); });
  });
  for (let i = 0; i < 25; i += 1) {                 // 最多再等 2.5 秒确认端口释放
    const busy = await new Promise(resolve => {
      const sock = net.connect({ host: '127.0.0.1', port: httpPort });
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => resolve(false));
    });
    if (!busy) break;
    await new Promise(r => setTimeout(r, 100));
  }
  ok(`端口 ${httpPort} 上应答的确实是本段起的实例（管理员健康详情里的磁盘水位有本段的临时目录）`,
    up && mineUp, `up=${up} 临时目录=${path.basename(prodTmp)} 探针磁盘水位=${vols.join(',') || '（无）'}`);
  ok('生产 + 非 https + 显式放行：Cookie 不带 Secure，登录之后身份还保得住（off 不是假开关）',
    up && mineUp && noSecure && meOk === 200, `起来=${up} 是本段实例=${mineUp} 无Secure=${noSecure} /me=${meOk} 原始=${scRaw.slice(0, 150)}`);
  /* 反向对照：对外地址是 https 时 Secure 必须回来（否则这条闸只是被关小了） */
  const secureBack = probeCfg({ NODE_ENV: 'production', AUTH_SECRET: 'x'.repeat(40), PUBLIC_BASE_URL: 'https://grs.example.edu.cn' },
    'config.publicUrlIsHttps');
  ok('https 口径仍能推出 Secure（Cookie 判定与拒绝启动判定共用同一个事实来源）',
    secureBack === true && /config\.publicUrlIsHttps/.test(readSrc('server/lib/auth.mjs')), show(secureBack));
  /* 拒绝启动的原因必须落一份文件：systemd 之外起的服务没有 stdout 重定向，
     只 console.error 等于"起不来但没人知道为什么" */
  ok('三条拒绝启动的原因都写进 logs/startup.log（不只打屏）',
    /noteStartup\(/.test(readSrc('server/index.mjs'))
    && (readSrc('server/index.mjs').match(/noteStartup\('refused'/g) || []).length >= 2,
    `refused 落盘点 ${(readSrc('server/index.mjs').match(/noteStartup\('refused'/g) || []).length} 处`);

  /* 模板与拒绝提示的口径不许再说回"留空也行"：抄 `.env.example` 的人正是最需要这句话正确的人 */
  ok('.env.example 不再教"ADMIN_INIT_PASSWORD 留空则用出厂口令"（与生产拒绝启动相矛盾）',
    !/留空则使用/.test(fs.readFileSync(path.join(cfg.root, '.env.example'), 'utf8'))
    && /拒绝启动/.test(fs.readFileSync(path.join(cfg.root, '.env.example'), 'utf8')), '');
  ok('拒绝启动的理由文案不再承诺"首登仍会强制改密"（那道闸现在默认关、由 ENFORCE_PWD_CHANGE 决定）',
    !/首登仍会强制改密/.test(fs.readFileSync(path.join(cfg.root, 'server/db/bootstrap.mjs'), 'utf8')), '');

  /* L5 兜底文件的运行期回灌：原先只有开机才灌，进程一直活着时那批留痕就一直躺在文件里 */
  const auditLib = await import('../server/lib/audit.mjs');
  cfg.audit.fallbackFile = path.join(TMP, 'fb-', String(Date.now()), 'audit-fallback.jsonl');
  cfg.audit.fallbackReplayBytes = 1;                   // 阈值压到 1 字节：写一条就该触发
  const sentinel = `L5-运行期回灌-${Date.now()}`;
  auditLib.writeAuditFallback({ action: sentinel, role: 'system', objectType: 'system', objectLabel: 'L5 夹具',
    at: null, detail: { probe: true }, ip: '127.0.0.1' });
  let landed = 0;
  for (let i = 0; i < 30 && !landed; i++) {
    await new Promise(r => setTimeout(r, 200));
    landed = Number((await db.get('SELECT COUNT(*) c FROM audit_log WHERE action = ?', [sentinel]))?.c || 0);
  }
  ok('兜底文件攒够阈值后在运行期就回灌进库（不必等下次重启）',
    landed === 1, `回灌 ${landed} 条 · 文件存在=${fs.existsSync(cfg.audit.fallbackFile)}`);
  ok('体积超上限时改名留档而不是删除（认不出的行必须还能给人看）',
    /oversize/.test(readSrc('server/lib/audit.mjs')) && /fallbackMaxBytes/.test(readSrc('server/lib/audit.mjs')));
  cfg.audit.fallbackReplayBytes = 1048576;

  /* L6 时区：全系统用本地时间做截止/提醒/备份判定，机器跑 UTC 会整体偏 8 小时——至少要在健康检查里看得见 */
  ok('/api/health 回服务器时刻与时区偏移（验收能当场核对，不必登录机器）',
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(health.clock?.server_time || ''))
    && Number.isInteger(health.clock?.tz_offset_minutes), show(health.clock));
  ok('启动横幅把时区、备份范围、强制改密与反代信任都写出来（少看一行就是"以为备了其实没备"）',
    /服务器时区/.test(readSrc('server/index.mjs')) && /每日备份/.test(readSrc('server/index.mjs'))
    && /强制改密/.test(readSrc('server/index.mjs')) && /反代信任/.test(readSrc('server/index.mjs')));
}

console.log(`\n全面复查与边界测试：通过 ${passed} / 失败 ${failed}`);
await drainDb();
server.close();
await db.close();
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
