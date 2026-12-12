/**
 * 分组级评审时间（2026-10-24 新增）专项回归。
 *
 * 这一支只测"每组可以有自己的评审窗口"这件事本身，以及与它直接相连的四处判定：
 *   ① 建组默认继承届次当时的时间（抄一份值，不是留空跟随）；
 *   ② 按组调整互不影响；
 *   ③ 开始不得晚于结束（只改一端时按库里/届次补出另一端再比）；
 *   ④ 本组结束晚于届次结束时先 409 说明，确认后届次与这一组一并推后、其他分组不动；
 *   ⑤ 专家端草稿/提交按本组截止关闸，待评列表的"逾期"按本组截止计数；
 *   ⑥ 汇总的逾期判定按"提交那一刻落库的本组截止"（事后把窗口改早不追溯作废按期分；老数据回落现算）；
 *   ⑦ 届次改期（延期/提前）要传导给"没单独调过时间"的组，单独调过的与留空跟随的都不动。
 *
 * 自带临时库与临时存储（与 check-concurrency 同一套安全闸）：不碰演示库、不占既有实例。
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-groupwin-'));
const PORT = await new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'groupwin.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'groupwin-test-secret';
/* 自己的临时库里由 bootstrap 按这个出厂口令建管理员；外部 shell 的 ADMIN_PW 是给演示副本用的，不能拿来登这里 */
process.env.ADMIN_INIT_PASSWORD = 'GroupWin#2026';
process.env.PORT = String(PORT);

const { createApp } = await import('../server/app.mjs');
const { db, migrate, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const config = (await import('../server/config.mjs')).default;
const { syncAllGroups } = await import('../server/services/assign.mjs');
/* 生效截止的判据不自己再写一遍：第 9 步要证的正是"届次改期之后组上实际被卡在哪一刻"，
   用系统那份 effectiveEnd 才算数（读侧与闸门用的是同一处）。 */
const { effectiveEnd } = await import('../server/lib/review-time.mjs');

const outside = p => !path.resolve(p).startsWith(path.resolve(TMP));
if (outside(config.db.file) || outside(config.storage.dir)) {
  console.error(`\n\x1b[31m✗ 安全闸：本测试的库或存储不在临时目录内，已中止（db=${config.db.file}）\x1b[0m`);
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0, fail = 0;
const ok = (name, cond, info = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✔\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 170) : ''}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 220) : ''}`); }
};
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function client() {
  const jar = new Map();
  const send = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const hd = { ...headers };
    if (jar.size) hd.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined) hd['Content-Type'] = 'application/json';
    const res = await fetch(BASE + p, { method, headers: hd, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const s of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = s.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON */ }
    return { status: res.status, data };
  };
  return {
    get: (p, q) => send(p + (q ? '?' + new URLSearchParams(Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined && v !== '' && v !== null))) : '')),
    post: (p, body) => send(p, { method: 'POST', body }),
    put: (p, body) => send(p, { method: 'PUT', body }),
    patch: (p, body) => send(p, { method: 'PATCH', body }),
  };
}

const admin = client();
const TAG = String(Date.now()).slice(-6);
/* 日期一律相对当天生成：固定日历日期会在那一天之后变成"过去"，
   于是"延后到未来"的用例必然失败（2026-11-24 10:00 之后就红过一轮）。 */
const pad2 = n => String(n).padStart(2, '0');
const dayAt = (offset, hms) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
};
const START = dayAt(-30, '09:00');
const END = dayAt(10, '18:00');
const G_B_END = dayAt(-1, '12:00');
const PUSH_START = dayAt(12, '09:00');
const AFTER_END_START = dayAt(11, '09:00');
const AFTER_END_DATE = dayAt(11, '00:00').slice(0, 10);
const PUSH_END = dayAt(15, '18:00');
const SHRINK = dayAt(8, '10:00');
const PAST_START = dayAt(-40, '09:00');
const PAST_END = dayAt(-20, '18:00');
const REOPEN = dayAt(5, '10:00');
const SHUT_END = dayAt(-21, '18:00');
const SHORT_END = dayAt(-5, '18:00');
const EXTEND_END = dayAt(30, '18:00');
const INV_START = dayAt(-10, '09:00');

try {
  head('0. 准备：管理员登录 + 一个带评审窗口的届次 + 两个组 + 两项评审对象 + 一位专家');
  const lg = await admin.post('/api/auth/login', { login_name: 'admin', password: 'GroupWin#2026' });
  const adminId = lg.data?.user?.id;
  ok('管理员登录', lg.status === 200 && !!adminId, `status=${lg.status}`);
  const b = await admin.post('/api/batches', { year: 2096, code: `GW${TAG}`, name: `分组窗口验收 ${TAG}`, level: '校级', review_start: START, review_end: END });
  const batchId = b.data?.id;
  ok('建届次（带评审窗口）', b.status === 200 && !!batchId, `status=${b.status} ${b.data?.message || ''}`);
  /* 开启评审要求有启用中的评分表模板：新建届次默认建一张，但没有启用时先启用 */
  const tpls = await admin.get(`/api/batches/${batchId}/templates`);
  const tpl = (tpls.data?.templates || []).find(x => x.status === 'active') || (tpls.data?.templates || [])[0];
  if (tpl && tpl.status !== 'active') await admin.post(`/api/batches/${batchId}/templates/${tpl.id}/activate`);

  const gA = (await admin.post('/api/groups', { batch_id: batchId, name: '窗口组甲' })).data?.id;
  const gB = (await admin.post('/api/groups', { batch_id: batchId, name: '窗口组乙' })).data?.id;
  ok('建两个评审组', !!gA && !!gB, `${gA} / ${gB}`);

  head('1. 建组默认继承届次当时的时间（抄一份值）');
  let gl = await admin.get('/api/groups', { batch_id: batchId });
  let A = (gl.data?.groups || []).find(x => x.id === gA);
  let B = (gl.data?.groups || []).find(x => x.id === gB);
  ok('两个组的开始/结束都等于届次', A?.review_start === START && A?.review_end === END && B?.review_start === START && B?.review_end === END,
    `甲=${A?.review_start}~${A?.review_end} 乙=${B?.review_start}~${B?.review_end}`);
  ok('响应同时带回届次窗口（编辑弹层显示"留空沿用"的当前值）', gl.data?.batch?.review_start === START && gl.data?.batch?.review_end === END);

  head('2. 按组调整：只动这一组');
  const pB = await admin.patch(`/api/groups/${gB}`, { review_end: G_B_END });
  ok('改组乙结束时间 → 200', pB.status === 200, `status=${pB.status} ${pB.data?.message || ''}`);
  gl = await admin.get('/api/groups', { batch_id: batchId });
  A = gl.data.groups.find(x => x.id === gA); B = gl.data.groups.find(x => x.id === gB);
  const batchRow = (await admin.get(`/api/batches/${batchId}`)).data?.batch;
  ok('组甲与届次都没被连带改动', A.review_end === END && batchRow?.review_end === END, `甲=${A.review_end} 届次=${batchRow?.review_end}`);

  head('3. 校验：开始不得晚于结束（只改一端也要比）');
  const bad1 = await admin.patch(`/api/groups/${gA}`, { review_start: PUSH_START, review_end: END });
  ok('开始晚于结束 → 400 且给中文原因', bad1.status === 400 && /截止时间必须晚于开始时间/.test(String(bad1.data?.message || '')),
    `${bad1.status} ${bad1.data?.message}`);
  const bad2 = await admin.patch(`/api/groups/${gA}`, { review_start: AFTER_END_START });
  ok('只改开始时间、越过库里已有的结束 → 同样被拦（不是"只传一个字段就跳过校验"）',
    bad2.status === 400 && /截止时间必须晚于开始时间/.test(String(bad2.data?.message || '')), `${bad2.status} ${bad2.data?.message}`);
  const bad3 = await admin.patch(`/api/groups/${gA}`, { review_end: AFTER_END_DATE });
  ok('只写日期 → 400 并要求填到时分（不会被当成当天 00:00）', bad3.status === 400 && /要填到"时:分"/.test(String(bad3.data?.message || '')),
    `${bad3.status} ${bad3.data?.message}`);
  const bad4 = await admin.patch(`/api/groups/${gA}`, { review_end: '2026-13-45 99:99' });
  ok('非法历日/钟点 → 400 中文原因', bad4.status === 400 && /不是有效日期|不合法/.test(String(bad4.data?.message || '')),
    `${bad4.status} ${bad4.data?.message}`);

  head('4. 本组结束晚于届次：先说明影响，确认后才一并推后');
  const beyond = await admin.patch(`/api/groups/${gA}`, { review_end: PUSH_END });
  ok('未表态 → 409 GROUP_END_AFTER_BATCH', beyond.status === 409 && beyond.data?.error === 'GROUP_END_AFTER_BATCH',
    `${beyond.status} ${beyond.data?.error || ''}`);
  ok('提示里同时给出两个时间和"其他分组不变"',
    String(beyond.data?.message).includes(PUSH_END) && String(beyond.data?.message).includes(END)
    && /其他分组/.test(String(beyond.data?.message)), String(beyond.data?.message).slice(0, 90));
  gl = await admin.get('/api/groups', { batch_id: batchId });
  A = gl.data.groups.find(x => x.id === gA);
  const batchAfterReject = (await admin.get(`/api/batches/${batchId}`)).data?.batch;
  ok('被拒时一行都没写：组甲与届次仍是原值', A.review_end === END && batchAfterReject?.review_end === END,
    `甲=${A.review_end} 届次=${batchAfterReject?.review_end}`);

  const pushed = await admin.patch(`/api/groups/${gA}`, { review_end: PUSH_END, push_batch_end: true });
  ok('带 push_batch_end 重发 → 200', pushed.status === 200, `${pushed.status} ${pushed.data?.message || ''}`);
  gl = await admin.get('/api/groups', { batch_id: batchId });
  A = gl.data.groups.find(x => x.id === gA); B = gl.data.groups.find(x => x.id === gB);
  const batchPushed = (await admin.get(`/api/batches/${batchId}`)).data?.batch;
  ok('届次结束与本组结束一并推后到同一个未来时刻', A.review_end === PUSH_END && batchPushed?.review_end === PUSH_END,
    `甲=${A.review_end} 届次=${batchPushed?.review_end}`);
  ok('其他分组（组乙的独立截止）保持不变', B.review_end === G_B_END, `乙=${B.review_end}`);

  const equalEnd = await admin.patch(`/api/groups/${gB}`, { review_end: PUSH_END });
  ok('组结束"等于"届次结束不算晚于 → 直接 200，不再弹确认', equalEnd.status === 200, `${equalEnd.status} ${equalEnd.data?.message || ''}`);
  const shrink = await admin.patch(`/api/groups/${gA}`, { review_end: SHRINK });
  gl = await admin.get('/api/groups', { batch_id: batchId });
  const batchStill = (await admin.get(`/api/batches/${batchId}`)).data?.batch;
  ok('把本组改回届次之前 → 届次结束不被反向缩回（只许推后）',
    shrink.status === 200 && batchStill?.review_end === PUSH_END, `届次=${batchStill?.review_end}`);

  head('5. 清空 = 沿用届次');
  const cleared = await admin.patch(`/api/groups/${gB}`, { review_start: '', review_end: '' });
  gl = await admin.get('/api/groups', { batch_id: batchId });
  B = gl.data.groups.find(x => x.id === gB);
  ok('清空后落库为空（读取侧回落到届次）', cleared.status === 200 && !B.review_start && !B.review_end,
    `${cleared.status} 乙=${B.review_start}~${B.review_end}`);

  head('6. 专家闸门与待评列表按"本组截止"');
  /* 组甲改到过去（早于届次 11-25），届次本身仍是未来 */
  const toPast = await admin.patch(`/api/groups/${gA}`, { review_start: PAST_START, review_end: PAST_END });
  ok('把组甲窗口改到过去 → 200（早于届次是允许的）', toPast.status === 200, `${toPast.status} ${toPast.data?.message || ''}`);

  const p1 = (await admin.post('/api/projects', { batch_id: batchId, title: '窗口测试评审对象一', recommend_seq: 1,
    category_code: '01', members_text: '张三、李四', recommend_unit: '测试学院', member_units: '测试学院' })).data?.id;
  const p2 = (await admin.post('/api/projects', { batch_id: batchId, title: '窗口测试评审对象二', recommend_seq: 2,
    category_code: '01', members_text: '王五', recommend_unit: '测试学院', member_units: '测试学院' })).data?.id;
  ok('两项评审对象建好', !!p1 && !!p2, `${p1} / ${p2}`);
  const ex = await admin.post('/api/experts', { login_name: `gw_${TAG}`, name: '窗口测试专家' });
  const expertId = ex.data?.id, expertPwd = ex.data?.initial_password;
  ok('建一位专家并拿到初始口令', ex.status === 200 && !!expertId && !!expertPwd, `status=${ex.status}`);
  ok('把专家配进组甲', (await admin.put(`/api/assign/groups/${gA}/experts`, { expert_ids: [expertId] })).status === 200);
  const put1 = await admin.post(`/api/groups/${gA}/projects`, { project_ids: [p1, p2] });
  ok('两项评审对象归入组甲', put1.status === 200, `${put1.status} ${put1.data?.message || ''}`);
  ok('届次推进到评审中', (await admin.post(`/api/batches/${batchId}/status`, { to: 'reviewing', force: true })).status === 200);
  /* 派发前校验要求"每项评审对象两份材料齐备、每个组都配评委"，那是另一条链；本支只验证窗口闸门，
     直接走服务层（gate:false）建任务，避免为了材料去造 PDF 把这条测试的重心带偏。 */
  const dis = await syncAllGroups({ batchId, actorId: adminId, gate: false });
  ok('按组派发（跳过派发前校验，本支只测窗口）', Number(dis.assigned) >= 2, `assigned=${dis.assigned}`);

  const expert = client();
  const el = await expert.post('/api/auth/login', { login_name: `gw_${TAG}`, password: expertPwd });
  ok('专家登录', el.status === 200, `status=${el.status}`);
  const tasks = await expert.get('/api/review/tasks', { batch_id: batchId });
  const t1 = (tasks.data?.tasks || []).find(x => x.project_id === p1);
  const t2 = (tasks.data?.tasks || []).find(x => x.project_id === p2);
  ok('列表每行带"本组截止"与已过期标记', t1?.deadline === PAST_END && t1?.expired === true && t1?.deadline_from_group === true,
    `deadline=${t1?.deadline} expired=${t1?.expired}`);
  ok('逾期计数按本组截止算（两条都该算逾期）', Number(tasks.data?.overdue) === 2, `overdue=${tasks.data?.overdue}`);

  const draftBlocked = await expert.put(`/api/review/task/${t1.task_id}/draft`, { draft: { total_score: 80, overall_opinion: '窗口草稿' } });
  ok('本组已截止：草稿被拒且文案点明"本组"', draftBlocked.status === 409 && new RegExp(`本组评审已于 ${PAST_END} 截止`).test(String(draftBlocked.data?.message || '')),
    `${draftBlocked.status} ${draftBlocked.data?.message}`);
  const submitBlocked = await expert.post(`/api/review/task/${t1.task_id}/submit`, { total_score: 80, overall_opinion: '窗口提交' });
  ok('本组已截止：提交被拒且文案点明"本组"', submitBlocked.status === 409 && new RegExp(`本组评审已于 ${PAST_END} 截止`).test(String(submitBlocked.data?.message || '')),
    `${submitBlocked.status} ${submitBlocked.data?.message}`);

  const futureStart = dayAt(1, '09:00'), futureEnd = dayAt(2, '18:00');
  await admin.patch(`/api/groups/${gA}`, { review_start: futureStart, review_end: futureEnd });
  const notStarted = await expert.put(`/api/review/task/${t2.task_id}/draft`, { draft: { total_score: 80 } });
  ok('届次已评审但本组尚未开始：草稿被拒并给出开始时间', notStarted.status === 409 && /评审尚未开始/.test(String(notStarted.data?.message || '')),
    `${notStarted.status} ${notStarted.data?.message}`);
  await admin.patch(`/api/groups/${gA}`, { review_start: PAST_START, review_end: PAST_END });

  const reopen = await admin.patch(`/api/groups/${gA}`, { review_end: REOPEN });
  ok('把组甲截止延到未来（仍早于届次）→ 200', reopen.status === 200, `${reopen.status} ${reopen.data?.message || ''}`);
  const draftOk = await expert.put(`/api/review/task/${t1.task_id}/draft`, { draft: { total_score: 86, overall_opinion: '延后之后可以正常草稿' } });
  ok('延后之后草稿可以保存', draftOk.status === 200, `${draftOk.status} ${draftOk.data?.message || ''}`);
  const submitOk = await expert.post(`/api/review/task/${t1.task_id}/submit`, { total_score: 86, overall_opinion: '延后之后正常提交' });
  ok('延后之后可以提交', submitOk.status === 200, `${submitOk.status} ${submitOk.data?.message || ''}`);
  const afterOpen = await expert.get('/api/review/tasks', { batch_id: batchId });
  ok('重新打开后逾期计数归零', Number(afterOpen.data?.overdue) === 0, `overdue=${afterOpen.data?.overdue}`);

  head('7. 逾期判定按"提交那一刻的截止"：事后把窗口改早不追溯作废按期交的分');
  /* 上一步是在本组窗口还开着（截止 11-24）的时候提交的。这里把组截止收回 10-20：
     若按"现在的截止"判，这份当时按期交上来的分会被追溯成逾期分，在 exclude 策略下直接从均分里消失，
     而专家端没有任何申辩入口——分数什么时候交的、当时窗口开到几点，是提交那一刻的事实（2026-11-07 产品决策）。 */
  await admin.patch(`/api/groups/${gA}`, { review_end: PAST_END });
  const dryKept = await admin.post('/api/summary/dry-run', { batch_id: batchId, strategy: 'plain_avg', overdue_policy: 'exclude' });
  const kept = ((dryKept.data?.rows || []).find(r => r.project_id === p1)?.detail?.experts || []).find(x => x.expert_id === expertId);
  ok('提交时窗口开着 → 事后把组截止收回过去，该分仍按期计入',
    dryKept.status === 200 && kept?.used === true && !/逾期/.test(String(kept?.note ?? '')),
    kept ? `used=${kept.used} note=${kept.note}` : `status=${dryKept.status} 明细里没找到这位专家`);
  /* 反向对照（证明判据真的在读这一格，而不是恰好都绿）：把提交时落库的截止清空，
     模拟该列上线之前的老数据——没有"那一刻"可认，回落到现算，于是仍按本组截止判逾期并写明截止值。 */
  await db.run("UPDATE review_submission SET deadline_at_submit = NULL WHERE project_id = ? AND status = 'current'", [p1]);
  const dryOld = await admin.post('/api/summary/dry-run', { batch_id: batchId, strategy: 'plain_avg', overdue_policy: 'exclude' });
  const back = ((dryOld.data?.rows || []).find(r => r.project_id === p1)?.detail?.experts || []).find(x => x.expert_id === expertId);
  ok('反向：老数据（无提交时截止）回落现算 → 标"不计入"并写明逾期与本组截止',
    dryOld.status === 200 && back?.used === false && /逾期提交/.test(String(back?.note ?? '')) && String(back?.note ?? '').includes(PAST_END),
    back ? String(back.note).slice(0, 60) : `status=${dryOld.status}`);
  ok('另一项（组内未提交）不受这条影响，仍按缺失处理', !!dryOld.data?.rows?.find(r => r.project_id === p1)
    && dryOld.data.rows.find(r => r.project_id === p1).used_count === 0,
    `used_count=${dryOld.data?.rows?.find(r => r.project_id === p1)?.used_count}`);

  head('8. 届次提前收口：外层窗口把组一起关掉（本组截止不能超过届次）');
  const shut = await admin.patch(`/api/batches/${batchId}`, { review_start: PAST_START, review_end: SHUT_END });
  ok('把届次窗口改到过去 → 200', shut.status === 200, `${shut.status} ${shut.data?.message || ''}`);
  const shutTasks = await expert.get('/api/review/tasks', { batch_id: batchId });
  const shutRow = (shutTasks.data?.tasks || []).find(x => x.project_id === p2);
  ok('待评列表的生效截止取两者较早的那个（届次更早）', shutRow?.deadline === SHUT_END && shutRow?.expired === true,
    `deadline=${shutRow?.deadline} expired=${shutRow?.expired}`);
  const shutDraft = await expert.put(`/api/review/task/${t2.task_id}/draft`, { draft: { total_score: 70 } });
  ok('届次提前收口后草稿同样被关（文案不再说"本组"）',
    shutDraft.status === 409 && new RegExp(`评审已于 ${SHUT_END} 截止`).test(String(shutDraft.data?.message || '')) && !/本组/.test(String(shutDraft.data?.message || '')),
    `${shutDraft.status} ${shutDraft.data?.message}`);

  head('9. 届次改期要能传导到"没单独调过时间"的组（延期是原有动作，不能因为分组窗口而静默失效）');
  /* 建组抄值之后，"届次延期"这条老动作面对的是一屋子抄下来的旧值：生效截止取两者较早，
     于是届次推到 12-05、组仍按抄下来的 10-19 收口，管理员看着保存成功而专家端根本没变（实测踩过）。
     判据是"组上的值 == 届次改前的值"才带走，所以这里要一个现造的新组当"跟随者"：
     甲在 6/7 步被单独调过（不该动），乙是空值（读取侧动态跟随，不该写值），丙是刚抄的（该跟着走）。 */
  const gC = (await admin.post('/api/groups', { batch_id: batchId, name: `窗口验收丙 ${TAG}` })).data?.id;
  gl = await admin.get('/api/groups', { batch_id: batchId });
  const C0 = (gl.data.groups || []).find(x => x.id === gC);
  ok('新建组丙继承届次当前窗口（此刻是过去的窗口）',
    !!gC && C0?.review_start === PAST_START && C0?.review_end === SHUT_END,
    `丙=${C0?.review_start}~${C0?.review_end}`);
  const extend = await admin.patch(`/api/batches/${batchId}`, { review_end: EXTEND_END });
  ok('届次延期 → 200 且回执点名被带走的组', extend.status === 200
    && Array.isArray(extend.data?.carried_groups) && extend.data.carried_groups.includes(C0.name),
    `${extend.status} carried=${JSON.stringify(extend.data?.carried_groups)}`);
  gl = await admin.get('/api/groups', { batch_id: batchId });
  const A9 = (gl.data.groups || []).find(x => x.id === gA), B9 = (gl.data.groups || []).find(x => x.id === gB), C9 = (gl.data.groups || []).find(x => x.id === gC);
  ok('跟随届次的丙被一起推到延期后的届次截止', C9?.review_end === EXTEND_END, `丙=${C9?.review_end}`);
  ok('单独调过的甲一行不动（仍是本组自己的截止）', A9?.review_end === PAST_END, `甲=${A9?.review_end}`);
  ok('留空跟随的乙不被动写值（保持空，读取侧动态回落）', B9 && !B9.review_end, `乙=${B9?.review_end}`);
  ok('丙的生效截止确实跟着届次走（effectiveEnd 口径）', effectiveEnd(C9?.review_end, gl.data.batch?.review_end) === EXTEND_END,
    `生效=${effectiveEnd(C9?.review_end, gl.data.batch?.review_end)}`);
  ok('甲的生效截止仍按本组自己那个较早的值', effectiveEnd(A9?.review_end, gl.data.batch?.review_end) === PAST_END,
    `生效=${effectiveEnd(A9?.review_end, gl.data.batch?.review_end)}`);
  const shorten = await admin.patch(`/api/batches/${batchId}`, { review_end: SHORT_END });
  gl = await admin.get('/api/groups', { batch_id: batchId });
  const C10 = (gl.data.groups || []).find(x => x.id === gC), A10 = (gl.data.groups || []).find(x => x.id === gA);
  ok('反向也成立：届次改早，跟随的丙再被带走、单独调过的甲仍不动',
    shorten.status === 200 && C10?.review_end === SHORT_END && A10?.review_end === PAST_END,
    `丙=${C10?.review_end} 甲=${A10?.review_end}`);
  const noMove = await admin.patch(`/api/batches/${batchId}`, { review_end: SHORT_END });
  ok('届次改成同一个值 → 不产生任何带动（回执为空数组）',
    noMove.status === 200 && Array.isArray(noMove.data?.carried_groups) && noMove.data.carried_groups.length === 0,
    `carried=${JSON.stringify(noMove.data?.carried_groups)}`);

  head('10. 传导不得把某个组的窗口弄成起止倒挂（倒挂的组点名跳过）');
  /* 此刻届次 start=10-01、end=11-10；甲的 start 抄的是 10-01 但 end 单独设成 10-20。
     把届次 start 推到 11-01：丙（start 也抄 10-01、end=11-10）可以搬；甲搬过去就 start>end，必须跳过。 */
  const inv = await admin.patch(`/api/batches/${batchId}`, { review_start: INV_START });
  gl = await admin.get('/api/groups', { batch_id: batchId });
  const A11 = (gl.data.groups || []).find(x => x.id === gA), C11 = (gl.data.groups || []).find(x => x.id === gC);
  ok('届次改开始时间 → 200，且回执点名跳过了会倒挂的甲',
    inv.status === 200 && Array.isArray(inv.data?.skipped_groups) && inv.data.skipped_groups.includes(A10.name),
    `skipped=${JSON.stringify(inv.data?.skipped_groups)}`);
  ok('甲保持原窗口（原来的起止时间），没有被搬成倒挂',
    A11?.review_start === PAST_START && A11?.review_end === PAST_END,
    `甲=${A11?.review_start}~${A11?.review_end}`);
  ok('不会倒挂的丙照常被带到新开始时间', C11?.review_start === INV_START, `丙 start=${C11?.review_start}`);
} catch (e) {
  fail++;
  console.log(`  \x1b[31m✗ 执行中断\x1b[0m ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`);
} finally {
  await sleep(100);
  server.close();
  try { await drainDb(); } catch { /* 收尾失败不影响结论 */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { console.log('（临时目录未清掉：EPERM，系统重启后自动回收）' + TMP); }
  console.log(`\n分组评审时间专项：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}
