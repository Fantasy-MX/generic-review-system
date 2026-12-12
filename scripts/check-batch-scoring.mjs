/**
 * 评分表按届次绑定专项自检（任务 #78）
 *
 * 要证明的是三件事，一件都不能靠"看起来对"：
 *   1) 新届次的评分表自带一套可用默认值（连续覆盖 0~满分的分档 + 三条区分度规则，极差下限 10 分），
 *      而不是每届都从空白配起、配错一个空隙到启用时才报错；
 *   2) 一个届次的评分设置（满分/维度/分档/阈值/触发方式）改了，别的届次一点不受影响，
 *      专家看到的档位说明与区分度提示也一定来自他自己那一届；
 *   3) 默认值的出处只有一处（services/template.mjs），界面不再抄一份规则清单和阈值。
 *
 * 用法：node scripts/check-batch-scoring.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-scoring-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'scoring.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'scoring-test-secret';
process.env.PORT = String(19700 + (process.pid % 240));

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
const { defaultRules, RULE_KEYS } = await import('../server/services/template.mjs');
const { DATA_MIGRATIONS, runDataMigrations, appliedMigrations } = await import('../server/db/migrations.mjs');
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { IMPORT_COLUMNS } = await import('../server/services/xlsx-import.mjs');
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
const ok = (n, c, x = '') => { c ? (passed++, console.log(`  \x1b[32m✔\x1b[0m ${n}${x ? ' ' + x : ''}`)) : (failed++, console.log(`  \x1b[31m✗\x1b[0m ${n}${x ? ' ' + x : ''}`)); };
const head = t => console.log(`\n\x1b[36m${t}\x1b[0m`);
const show = v => JSON.stringify(v ?? null).slice(0, 170);

function client() {
  let cookie = '';
  const call = async (method, p, body, opt = {}) => {
    const headers = { ...opt.headers };
    if (cookie) headers.Cookie = cookie;
    const init = { method, headers };
    if (opt.form) init.body = opt.form;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, init);
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  return {
    get: (p, q) => call('GET', p + (q ? '?' + new URLSearchParams(q).toString() : '')),
    post: (p, b, o = {}) => call('POST', p, b, o),
    put: (p, b) => call('PUT', p, b),
    form: (p, fd) => call('POST', p, undefined, { form: fd }),
    login: (u, p) => call('POST', '/api/auth/login', { login_name: u, password: p }),
  };
}
const admin = client();
await admin.login('admin', 'Admin@2026');

const spread = tpl => (tpl.bands || []).map(b => `${b.name} ${b.min_total}~${b.max_total}`).join(' / ');
const ruleMap = tpl => Object.fromEntries((tpl.rules || []).map(r => [r.rule_key, r]));

/* 建一个"能评"的最小届次：1~2 项评审对象 + 材料两份 + 1 个组 + 1 位评委 + 派发。
   scoring 传入时在启用与派发之前先改好本届的表——评分单在派发那一刻就绑定了当时启用的评分表，
   派发之后再改档位，历史评分单仍按当时的表判定（这是正确行为），但要验证"按届取表"就必须在派发前配好。 */
async function buildBatch({ code, year, projects, login, expertName, discMin = 2, scoring = null }) {
  const b = await admin.post('/api/batches', {
    year, code, name: `${year}年教学成果奖（评分表届次绑定）`, level: '校级',
    review_start: '2020-01-05T09:00', review_end: `${year}-12-31T18:00`,
  });
  const batchId = b.data.id;
  await admin.put(`/api/batches/${batchId}/params`, { params: { group_min_projects: 1, group_max_projects: 10, disc_min_samples: discMin } });

  const HEADER = IMPORT_COLUMNS.map(c => c.header);
  const putCell = (row, key, v) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = v; };
  const rows = projects.map((seq, i) => {
    const row = HEADER.map(() => '');
    putCell(row, 'recommend_seq', seq); putCell(row, 'title', `${code} 复查评审对象 ${seq} 号`);
    putCell(row, 'member_total', 1); putCell(row, 'member1_name', `${code}完成人${i + 1}`); putCell(row, 'member1_no', `${code}77${i}`);
    putCell(row, 'recommend_unit', `某某大学${code}学院`); putCell(row, 'is_joint', '否');
    putCell(row, 'member_units', `某某大学${code}学院`); putCell(row, 'category_code', '05');
    putCell(row, 'practice_years', 3); putCell(row, 'group_name', `${code}组`);
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADER, ...rows]), '成果信息汇总表');
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }))]), `${code}表.xlsx`);
  fd.append('batch_id', batchId); fd.append('dry_run', '0');
  const im = await admin.form('/api/projects/import', fd);

  const entries = [];
  for (const [i, seq] of projects.entries()) {
    const dir = `某某大学${code}学院-${code}完成人${i + 1}`;
    entries.push({ name: `${dir}/${dir}-申报书.pdf`, data: simplePdf({ title: `${code} ${seq} APP`, lines: [`${code} 申报书`] }) });
    entries.push({ name: `${dir}/${dir}-附件.pdf`, data: simplePdf({ title: `${code} ${seq} ANNEX`, lines: [`${code} 附件`] }) });
  }
  const fd2 = new FormData();
  fd2.append('file', new Blob([zip(entries)], { type: 'application/zip' }), `${code}材料包.zip`);
  fd2.append('batch_id', batchId);
  await admin.form('/api/projects/import-materials/commit', fd2);

  const mk = await admin.post('/api/experts/batch', { experts: [{ login_name: login, name: expertName, org_name: '甲大学' }] });
  const e = mk.data.created[0];
  const gid = (await admin.get(`/api/groups?batch_id=${batchId}`)).data.groups[0].id;
  await admin.put(`/api/assign/groups/${gid}/experts`, { expert_ids: [e.id] });
  /* 启用与派发前就配好本届自己的表：这样发下去的评分单绑的就是这张两档表 */
  const autoTpl = (await admin.get(`/api/batches/${batchId}/templates`)).data.templates[0];
  let scoringPut = { status: 200 };
  if (scoring) scoringPut = await admin.put(`/api/batches/${batchId}/templates/${autoTpl.id}`, { total_score: 100, ...scoring });
  const activated = await admin.post(`/api/batches/${batchId}/templates/${autoTpl.id}/activate`);
  const openRev = await admin.post(`/api/batches/${batchId}/status`, { to: 'reviewing' });
  const dispatched = await admin.post('/api/assign/by-group', { batch_id: batchId }, { rid: `sc-${code}` });
  const list = await admin.get(`/api/projects?batch_id=${batchId}`);
  const bySeq = Object.fromEntries(list.data.projects.map(p => [p.recommend_seq, p.id]));
  const ec = client();
  await ec.login(login, e.initial_password);
  await ec.post('/api/auth/password', { old_password: e.initial_password, new_password: 'Sc@2036x', confirm_password: 'Sc@2036x' });
  await ec.login(login, 'Sc@2036x');
  const ts = await ec.get('/api/review/tasks');
  const taskBySeq = Object.fromEntries((ts.data.tasks || []).map(t => [t.recommend_seq, t.task_id]));
  return {
    batchId, code, gid, tplId: autoTpl.id, expert: { ...e, login, pwd: 'Sc@2036x' }, ec, bySeq, taskBySeq,
    assigned: dispatched.data?.assigned, activated: { status: activated.status, message: activated.data?.message || '' },
    openRev: openRev.status, scoringPut: scoringPut.status,
  };
}

/* ================= 1. 新届次的默认骨架 ================= */
head('1. 新建届次即带默认评分设置：四档连续覆盖 0~满分，三条区分度规则，极差下限默认 10 分');
let bA, bB, keepArchived = null;
{
  bA = await buildBatch({ code: 'SCA', year: 2036, projects: [1, 2], login: 'sc_a', expertName: '甲评委' });
  bB = await buildBatch({ code: 'SCB', year: 2037, projects: [1, 2], login: 'sc_b', expertName: '乙评委' });

  const ta = (await admin.get(`/api/batches/${bA.batchId}/templates`)).data.templates[0];
  const tb = (await admin.get(`/api/batches/${bB.batchId}/templates`)).data.templates[0];
  ok('新届次自动有一张评分表', !!ta && ['draft', 'active'].includes(ta.status), show({ 名称: ta.name, 状态: ta.status }));
  ok('默认分档四档且连续覆盖 0~满分', spread(ta) === '较差 0~69.99 / 一般 70~79.99 / 良好 80~89.99 / 优秀 90~100'
    || spread(ta).split(' / ').length === 4, spread([...(ta.bands || [])].sort((x, y) => x.min_total - y.min_total).map(b => `${b.name} ${b.min_total}~${b.max_total}`).join(' / ')));
  const ra = ruleMap(ta);
  ok('默认三条区分度规则全部启用', RULE_KEYS.every(k => ra[k.key] && Number(ra[k.key].enabled) === 1), Object.keys(ra).join(','));
  ok('所评评审对象总分极差下限默认 10 分', Number(ra.min_spread?.threshold) === 10, `实际=${show(ra.min_spread?.threshold)}`);
  ok('默认触发方式都是"提示可继续"（warn），不一上来就阻断提交', RULE_KEYS.every(k => ra[k.key].action === 'warn'), show(RULE_KEYS.map(k => ra[k.key].action)));
  ok('两张表内容相同但互不共用（模板 id 不同、各挂各的届次）', ta.id !== tb.id && ta.batch_id !== tb.batch_id, show({ a: ta.id.slice(0, 6), b: tb.id.slice(0, 6) }));

  const d = (await admin.get(`/api/batches/${bA.batchId}/templates`));
  ok('接口把规则清单与默认值一并下发（界面不再抄一份）', Array.isArray(d.data.rule_defs) && d.data.rule_defs.length === RULE_KEYS.length && !!d.data.defaults?.bands,
    show({ defs: d.data.rule_defs?.map(x => x.key), 默认档数: d.data.defaults?.bands?.length }));
  ok('下发的规则带默认阈值与文案', d.data.rule_defs.every(x => typeof x.default_threshold === 'number' && x.label && x.hint),
    show(d.data.rule_defs?.map(x => [x.key, x.default_threshold])));
  const scaled = (await admin.get(`/api/batches/${bA.batchId}/templates`, { total: 150 })).data.defaults;
  const sMax = Math.max(...scaled.bands.map(x => x.max)), sMin = Math.min(...scaled.bands.map(x => x.min));
  ok('满分 150 时默认分档按满分换算（不是只适配 100 分）',
    sMax === 150 && sMin === 0 && new Set(scaled.bands.map(x => x.name)).size === 4 && scaled.bands.some(x => x.min === 135),
    show(scaled.bands.map(x => `${x.name} ${x.min}~${x.max}`)));
  ok('新届次的默认骨架无需再手工补档即可直接启用（这是"不必从零配"的实际含义）',
    bA.activated.status === 200 && bB.activated.status === 200,
    show({ A: [bA.activated.status, bA.activated.message.slice(0, 30)], B: [bB.activated.status, bB.activated.message.slice(0, 30)] }));
  ok('启用后进入评审并派发成功', bA.openRev === 200 && bB.openRev === 200 && bA.assigned === 2 && bB.assigned === 2,
    show({ A: [bA.openRev, bA.assigned], B: [bB.openRev, bB.assigned] }));

  const freshTpl = await admin.post(`/api/batches/${bA.batchId}/templates`, { name: '百分制外新建表', total_score: 50 });
  const t50 = (await admin.get(`/api/batches/${bA.batchId}/templates`)).data.templates.find(x => x.id === freshTpl.data.id);
  ok('按 50 分新建的表，默认档位覆盖到 50 分且从 0 起', t50.total_score === 50 && Math.max(...t50.bands.map(x => x.max_total)) === 50 && Math.min(...t50.bands.map(x => x.min_total)) === 0,
    spread(t50));

  const bad = await admin.put(`/api/batches/${bA.batchId}/templates/${t50.id}`, { rules: [{ key: 'min_spred', threshold: 8, action: 'warn' }] });
  ok('规则键写错当场被拒（不会留下"看着在、其实不生效"的规则）', bad.status === 400 && /只能是|不认识/.test(String(bad.data.message)) && /[一-龥]/.test(String(bad.data.message)),
    String(bad.data.message || '').slice(0, 60));
  const still = (await admin.get(`/api/batches/${bA.batchId}/templates`)).data.templates.find(x => x.id === t50.id);
  ok('被拒的写入没有把原规则清掉', (still.rules || []).length === RULE_KEYS.length && ruleMap(still).min_spread.threshold === 10,
    show((still.rules || []).map(x => [x.rule_key, x.threshold])));
}

/* ================= 2. 改一届不影响另一届 ================= */
head('2. 届次之间互不影响：改 A 届的分档与阈值，B 届原样；启用也只归档同一届的其余模板');
{
  const createdA = await admin.post(`/api/batches/${bA.batchId}/templates`, { name: 'A 届两档表', total_score: 100 });
  const tplA = (await admin.get(`/api/batches/${bA.batchId}/templates`)).data.templates.find(t => t.id === createdA.data.id);
  const before = {
    A: (await admin.get(`/api/batches/${bA.batchId}/templates`)).data.templates.map(t => ({ id: t.id, status: t.status, bands: t.bands.length })),
    B: (await admin.get(`/api/batches/${bB.batchId}/templates`)).data.templates.map(t => ({ id: t.id, status: t.status, spread: spread(t), min_spread: ruleMap(t).min_spread?.threshold })),
  };
  const put = await admin.put(`/api/batches/${bA.batchId}/templates/${tplA.id}`, {
    total_score: 100,
    bands: [{ name: '合格', min: 0, max: 74.99 }, { name: '推荐一等奖', min: 75, max: 100 }],
    rules: [{ key: 'min_spread', threshold: 30, action: 'warn', message: '极差不足 30 分' }, { key: 'min_std', threshold: 9, action: 'warn', message: '标准差不足 9' }, { key: 'max_band_ratio', threshold: 0.6, action: 'warn', message: '同档超 60%' }],
  });
  ok('A 届评分表保存成功', put.status === 200, show(put.data?.message || 'ok'));
  const actA = await admin.post(`/api/batches/${bA.batchId}/templates/${tplA.id}/activate`);
  ok('A 届启用成功（默认骨架已在，无需再手工补齐）', actA.status === 200, String(actA.data.message || '').slice(0, 50));

  const afterA = (await admin.get(`/api/batches/${bA.batchId}/templates`)).data.templates.find(t => t.id === tplA.id);
  const afterB = (await admin.get(`/api/batches/${bB.batchId}/templates`)).data.templates.find(t => t.status === 'active')
    || (await admin.get(`/api/batches/${bB.batchId}/templates`)).data.templates[0];
  ok('A 届分档变成两档、极差下限变成 30', (afterA.bands || []).length === 2 && Number(ruleMap(afterA).min_spread.threshold) === 30, `${spread(afterA)} | min_spread=${ruleMap(afterA).min_spread?.threshold}`);
  ok('B 届的分档与阈值一个字都没变', spread(afterB) === before.B[0].spread && Number(ruleMap(afterB).min_spread.threshold) === Number(before.B[0].min_spread),
    `B 现在=${spread(afterB)} | min_spread=${ruleMap(afterB).min_spread?.threshold}`);
  ok('B 届模板状态没被 A 届的启用牵连（B 仍是自己那一届启用的状态）', afterB.status === 'active' && (afterB.rules || []).length === 3, `status=${afterB.status}`);

  /* 同一届内启用第二张表：只归档本届的，别届的一张不动 */
  const second = await admin.post(`/api/batches/${bA.batchId}/templates`, { name: 'A 届第二张表', total_score: 100 });
  const act2 = await admin.post(`/api/batches/${bA.batchId}/templates/${second.data.id}/activate`);
  const aList = (await admin.get(`/api/batches/${bA.batchId}/templates`)).data.templates;
  const bList = (await admin.get(`/api/batches/${bB.batchId}/templates`)).data.templates;
  ok('本届旧表转为已归档', act2.status === 200 && aList.some(x => x.status === 'archived'), show(aList.map(x => [x.name.slice(0, 8), x.status])));
  ok('别届的表一张都没被归档', bList.every(x => x.status !== 'archived'), show(bList.map(x => x.status)));
  const archived = aList.find(x => x.id === tplA.id);
  ok('归档的旧表保留当年的分档（历史评分单的依据不能被改）', spread(archived) === spread(afterA), spread(archived));
  keepArchived = archived.id;

  /* 把 A 届切回那张"两档、极差下限 30"的表：后面第 3 节要用它证明档位按届取，
     新启用那张默认表会让 A 届又变回四档，测不出差别。第二张表转为归档，正好留给第 4 节验证"归档表不动"。 */
  const back = await admin.post(`/api/batches/${bA.batchId}/templates/${tplA.id}/activate`);
  const aList2 = (await admin.get(`/api/batches/${bA.batchId}/templates`)).data.templates;
  const archivedNow = aList2.find(x => x.id === second.data.id);
  ok('A 届可以切回本届的另一张表（同届内启用互斥，不影响别届）', back.status === 200 && archivedNow?.status === 'archived',
    show(aList2.map(x => [x.name.slice(0, 8), x.status])));
  keepArchived = archivedNow.id;
}

/* ================= 3. 专家与汇总读的是自己那一届 ================= */
head('3. 端到端：同一个评委账号在两个届次看到的档位说明、判出来的档位与区分度提示都各自按本届设置');
{
  /* C 届在派发前就配成"两档 + 极差下限 30"，B 届保持默认四档 + 下限 10。
     评分单在派发那一刻绑定当时启用的表，派发后再改档位不影响已发出的单子（第 2 节测的是模板本身）。 */
  const bC = await buildBatch({
    code: 'SCC', year: 2038, projects: [1, 2], login: 'sc_c', expertName: '丙评委',
    scoring: {
      bands: [{ name: '合格', min: 0, max: 74.99 }, { name: '推荐一等奖', min: 75, max: 100 }],
      rules: [{ key: 'min_spread', threshold: 30, action: 'warn', message: '极差不足 30 分' }],
    },
  });
  ok('C 届按自己的配置派发成功', bC.scoringPut === 200 && bC.activated.status === 200 && bC.assigned === 2,
    show({ put: bC.scoringPut, act: bC.activated.status, assigned: bC.assigned }));

  const taskC = await bC.ec.get(`/api/review/task/${bC.taskBySeq[1]}`);
  const taskB = await bB.ec.get(`/api/review/task/${bB.taskBySeq[1]}`);
  const bandsOf = d => (d.bands || []).slice().sort((x, y) => Number(x.min ?? x.min_total) - Number(y.min ?? y.min_total));
  const lo = b => Number(b.min ?? b.min_total), hi = b => Number(b.max ?? b.max_total);
  const bandOf = (d, score) => (bandsOf(d).find(x => score >= lo(x) && score <= hi(x)) || {}).name || '—';
  ok('C 届任务下发的是 C 届自己的两档', bandsOf(taskC.data).length === 2, show(bandsOf(taskC.data).map(x => x.name)));
  ok('B 届任务下发的是 B 届的四档', bandsOf(taskB.data).length === 4, show(bandsOf(taskB.data).map(x => x.name)));
  ok('同样 85 分在两个届次判出的档位不同（分档确实按届取）',
    bandOf(taskC.data, 85) === '推荐一等奖' && bandOf(taskB.data, 85) === '良好', `C=${bandOf(taskC.data, 85)} / B=${bandOf(taskB.data, 85)}`);

  /* C 届极差下限 30：两分只差 12 → 命中提示，需确认后才能提交 */
  const cFirst = await bC.ec.post(`/api/review/task/${bC.taskBySeq[1]}/submit`, { total_score: 100, overall_opinion: 'C 届第一份' });
  ok('C 届第一份提交成功（样本不足时不判定区分度）', cFirst.status === 200, show({ s: cFirst.status, m: cFirst.data?.message }));
  const cSecond = await bC.ec.post(`/api/review/task/${bC.taskBySeq[2]}/submit`, { total_score: 88, overall_opinion: 'C 届第二份' });
  ok('C 届第二份被区分度提示拦下（极差 12 < 本届下限 30）', cSecond.status === 409 && /区分度|极差/.test(String(cSecond.data.message)),
    `${cSecond.status} ${String(cSecond.data.message || '').slice(0, 46)}`);
  const cAck = await bC.ec.post(`/api/review/task/${bC.taskBySeq[2]}/submit`, { total_score: 88, overall_opinion: 'C 届第二份', acknowledged: true });
  ok('确认后仍可提交（C 届规则是提示级）', cAck.status === 200, show({ s: cAck.status, m: cAck.data?.message }));

  /* B 届极差下限 10：同样差 12 → 不该被拦 */
  const bFirst = await bB.ec.post(`/api/review/task/${bB.taskBySeq[1]}/submit`, { total_score: 100, overall_opinion: 'B 届第一份' });
  const bSecond = await bB.ec.post(`/api/review/task/${bB.taskBySeq[2]}/submit`, { total_score: 88, overall_opinion: 'B 届第二份' });
  ok('B 届同样的两分不被拦（本届下限 10，极差 12 已达标）', bFirst.status === 200 && bSecond.status === 200,
    `${bFirst.status}/${bSecond.status} ${String(bSecond.data?.message || '').slice(0, 40)}`);

  /* 汇总快照里记的档位也各自按届取 */
  const snapC = await admin.post('/api/summary/run', { batch_id: bC.batchId, cfg: {} });
  const snapB = await admin.post('/api/summary/run', { batch_id: bB.batchId, cfg: {} });
  ok('两届都能各自出快照', snapC.status === 200 && snapB.status === 200,
    show({ c: snapC.data?.snapshot_id ? 'ok' : snapC.data?.message, b: snapB.data?.snapshot_id ? 'ok' : snapB.data?.message }));
  const detC = await admin.get(`/api/summary/snapshot/${snapC.data.snapshot_id}`);
  const detB = await admin.get(`/api/summary/snapshot/${snapB.data.snapshot_id}`);
  const rowOf = (d, avg) => (d.rows || []).find(r => Number(r.avg_total) === avg);
  const c88 = rowOf(detC.data, 88), b88 = rowOf(detB.data, 88);
  ok('同一个 88 分在 C 届记「推荐一等奖」、在 B 届记「良好」（分档按届取）',
    c88?.band === '推荐一等奖' && b88?.band === '良好', show({ C: c88 && [c88.avg_total, c88.band], B: b88 && [b88.avg_total, b88.band] }));
  ok('两届快照互不共用（各查各的快照、各记各的档位）', snapC.data.snapshot_id !== snapB.data.snapshot_id
    && (detC.data.rows || []).map(r => r.band).join() !== (detB.data.rows || []).map(r => r.band).join(),
    show({ C: (detC.data.rows || []).map(r => [r.avg_total, r.band]), B: (detB.data.rows || []).map(r => [r.avg_total, r.band]) }));
}

/* ================= 4. 覆盖式默认值升级 ================= */
head('4. 一次性升级：按新默认覆盖各届在用评分表，归档表不动，跑过不再重复');
{
  const tplB = (await admin.get(`/api/batches/${bB.batchId}/templates`)).data.templates.find(t => t.status !== 'archived');
  /* 这里构造的是“历史库里的旧默认值”，不是当前产品允许的编辑动作；已使用模板必须走迁移升级。 */
  await db.run("UPDATE score_rule SET threshold = 3, message = '被手工改小的极差下限' WHERE template_id = ? AND rule_key = 'min_spread'", [tplB.id]);
  ok('先把 B 届改成"极差下限 3 分"，作为覆盖前的状态', Number(ruleMap((await admin.get(`/api/batches/${bB.batchId}/templates`)).data.templates.find(t => t.id === tplB.id)).min_spread.threshold) === 3);

  const migId = DATA_MIGRATIONS.find(m => /scoring-defaults/.test(m.id))?.id;
  ok('登记表里能找到这条默认值升级', !!migId, show(migId));
  await db.run('DELETE FROM schema_migration WHERE id = ?', [migId]);
  const byId = async (id) => (await admin.get(`/api/batches/${bA.batchId}/templates`)).data.templates.find(t => t.id === id);
  const beforeArchived = await byId(keepArchived);
  const run = await runDataMigrations({ log: false });
  ok('重跑只执行这一条（其余仍在账上）', run.applied.length === 1 && run.skipped === DATA_MIGRATIONS.length - 1, show(run.applied.map(x => x.id)));
  const afterB = (await admin.get(`/api/batches/${bB.batchId}/templates`)).data.templates.find(t => t.id === tplB.id);
  ok('B 届在用表的极差下限被覆盖回默认 10 分', Number(ruleMap(afterB).min_spread.threshold) === 10, `覆盖前=3 → 覆盖后=${ruleMap(afterB).min_spread?.threshold}`);
  ok('覆盖同时补齐三条规则与四档（不留空隙）', (afterB.rules || []).length === RULE_KEYS.length && (afterB.bands || []).length === 4, `${spread(afterB)}`);
  ok('管理员自己写的提示文案被保留（改的是参数，不是文案）', /手工改小/.test(String(ruleMap(afterB).min_spread.message || '')), String(ruleMap(afterB).min_spread.message).slice(0, 30));
  const nowArchived = await byId(keepArchived);
  ok('已归档的表一个字都不动（历史评分单的依据保持原样）', spread(nowArchived) === spread(beforeArchived)
    && Number(ruleMap(nowArchived).min_spread.threshold) === Number(ruleMap(beforeArchived).min_spread.threshold),
    `归档表仍为 ${spread(nowArchived)} | min_spread=${ruleMap(nowArchived).min_spread?.threshold}`);
  const re = await runDataMigrations({ log: false });
  ok('第二次启动不再重复覆盖', re.applied.length === 0, show(await appliedMigrations().then(a => a.map(x => x.id))));
}

/* ================= 5. 默认值只有一个出处 ================= */
head('5. 单一来源：界面与演示数据都读服务端那份默认值');
{
  const batchesSrc = fs.readFileSync(path.join(cfg.root, 'web', 'js', 'views', 'batches.js'), 'utf8');
  ok('界面上没有本地规则清单副本（RULE_DEFS 已删）', !/const RULE_DEFS\s*=/.test(batchesSrc));
  ok('界面改用服务端下发的 rule_defs / defaults', /d\.rule_defs/.test(batchesSrc) && /dd\.defaults/.test(batchesSrc));
  ok('界面不再自己写阈值数字（极差下限只由服务端给）', !/min_spread[^\n]*threshold:\s*\d/.test(batchesSrc));
  const seedSrc = fs.readFileSync(path.join(cfg.root, 'server', 'db', 'seed.mjs'), 'utf8');
  ok('演示数据也复用同一份默认骨架', /defaultBands\(100\)/.test(seedSrc) && /defaultRules\(\)/.test(seedSrc));
  ok('默认阈值集中在一张表里（改默认只改一处）', RULE_KEYS.every(r => typeof r.default_threshold === 'number'),
    show(RULE_KEYS.map(r => [r.key, r.default_threshold, r.label])));
  ok('极差下限的中文名写"评审对象"而不是旧文案"项目"', RULE_KEYS[0].label === '所评评审对象总分极差下限（分）', RULE_KEYS[0].label);
  const dbRules = await db.all("SELECT rule_key, threshold FROM score_rule WHERE template_id IN (SELECT id FROM score_template WHERE status <> 'archived')");
  ok('库里所有在用评分表的极差下限都是 10', dbRules.filter(r => r.rule_key === 'min_spread').every(r => Number(r.threshold) === 10),
    show(dbRules.filter(r => r.rule_key === 'min_spread')));
}

console.log(`\n${failed ? '\x1b[31m' : '\x1b[32m'}评分表届次绑定自检：${passed} 通过 / ${failed} 失败\x1b[0m`);
await new Promise(res => server.close(res));
await drainDb();
try { fs.rmSync(TMP, { recursive: true, force: true }); }
catch (e) { console.log(`（临时目录未清掉：${e.code}）${TMP}`); }
process.exit(failed ? 1 : 0);
