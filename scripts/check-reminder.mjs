/**
 * 通知与定时提醒专项自检（任务 #105 / 产品审视第 2 条）
 *
 * 口径（用户拍定）：
 *   · 默认只在**评审结束前 48 小时**发一次，提前量是届次参数，填 0 就不发；
 *   · 管理员可另加任意多个自定义时间点，每个点各发一次；
 *   · 默认那一条与手动多条**互不冲突**：同一轮里命中多条计划的人只收一条，
 *     而"发没发过"各记在各的计划行上（互不抑制）；
 *   · 只发给**还没评完的人**（待评/进行中/需重评），已交分的不打扰；
 *   · 通道：站内一定发；短信是预留的腾讯云通道，没配齐就在界面上写明"短信未发送（缺哪几项）"，
 *     绝不出现"以为发了"的静默失败。
 *
 * 测法：自带一次性临时库 + 起服务，时间由 tickReminderPlans({ now }) 喂进去（不靠 sleep 等心跳）。
 *
 * 用法：npm run test:reminder
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-remind-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'remind.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUDIT_FALLBACK_FILE = path.join(TMP, 'audit-fallback.jsonl');
process.env.AUTH_SECRET = 'remind-test-secret-0123456789';
process.env.LOGIN_CAPTCHA = 'off';
process.env.PORT = String(19700 + (process.pid % 180));

const XLSX = await import('xlsx');
const { zip } = await import('../server/lib/zip.mjs');
const { db, migrate, initDb, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
const { createApp } = await import('../server/app.mjs');
const rp = await import('../server/services/reminder-plan.mjs');
const notify = await import('../server/services/notify.mjs');
const { nowStr, addMinutes } = await import('../server/lib/util.mjs');

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(cfg.db.file) || !inside(cfg.storage.dir)) {
  console.error('\n\x1b[31m✗ 安全闸：库或存储不在临时目录内，已中止\x1b[0m');
  process.exit(1);
}

let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log(`  \x1b[32m✔\x1b[0m ${n}${x ? ' ' + x : ''}`)) : (failed++, console.log(`  \x1b[31m✗\x1b[0m ${n}${x ? ' — ' + x : ''}`)); };
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const show = v => JSON.stringify(v ?? null).slice(0, 260);

/* ================= A. 短信通道预留：TC3 签名与"没配齐"的诚实反馈 ================= */
head('A. 短信通道：没配齐就说没配齐，配齐了签名要能复现');
{
  ok('未配置密钥时判为"不可用"并指出缺哪几项', notify.smsConfigured() === false, show(notify.smsStatus()));
  const st = notify.smsStatus();
  ok('状态里带 reason 且点名的确是缺的变量', st.configured === false && /SMS_SECRET_ID|SMS_SDK_APP_ID/.test(st.reason || ''), st.reason);
  const a = notify.tc3Authorization({ secretId: 'AKIDtest', secretKey: 'key-test', host: 'sms.tencentcloudapi.com',
    payload: '{"PhoneNumberSet":[]}', timestamp: 1700000000, region: 'ap-guangzhou' });
  const b = notify.tc3Authorization({ secretId: 'AKIDtest', secretKey: 'key-test', host: 'sms.tencentcloudapi.com',
    payload: '{"PhoneNumberSet":[]}', timestamp: 1700000000, region: 'ap-guangzhou' });
  ok('同一输入签名可复现（腾讯云 TC3-HMAC-SHA256 是确定性算法）', a === b && a.includes('TC3-HMAC-SHA256'), a.slice(0, 40));
  const c = notify.tc3Authorization({ ...JSON.parse('{"secretId":"AKIDtest","secretKey":"key-test","host":"sms.tencentcloudapi.com","payload":"{\\"PhoneNumberSet\\":[]}","timestamp":1700000000,"region":"ap-guangzhou"}'), payload: 'other' });
  ok('换个正文就是另一个签名（签名覆盖请求体）', c !== a);
  ok('Authorization 头带齐 Credential / SignedHeaders / Signature 三段',
    /Credential=.*\/.*\/sms\/tc3_request/.test(a) && /SignedHeaders=/.test(a) && /Signature=[0-9a-f]{64}/.test(a), a.slice(-60));
  const miss = await notify.sendSms({ expertIds: ['nobody'], content: '测试' });
  ok('通道不可用时 sendSms 不抛错，返回 skipped 并带原因（提醒主流程不能被短信拖崩）',
    miss && miss.sent === 0 && miss.skipped === 1 && /未配置|缺/.test(String(miss.reason)), show(miss));
  ok('发送入口不吞异常：函数内部一律 try 住外部调用（源码守卫）',
    /try \{[\s\S]*?\} catch[\s\S]*?return \{ sent: 0/.test(fs.readFileSync(path.join(ROOT, 'server/services/notify.mjs'), 'utf8')));
}

/* ================= 起服务与铺数据 ================= */
await initDb();
await migrate();
await bootstrap();
const app = await createApp();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = 'http://127.0.0.1:' + process.env.PORT;

let COOKIE = '';
async function api(method, p, body, opt = {}) {
  const headers = { ...opt.headers };
  if (COOKIE) headers.Cookie = COOKIE;
  const init = { method, headers };
  if (opt.form) init.body = opt.form;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(BASE + p, init);
  for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) COOKIE = c.split(';')[0];
  return { status: res.status, data: await res.json().catch(() => null) };
}
await api('POST', '/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });

const HDR = ['单位推荐序号', '推荐成果名称', '成果完成人总人数', '第一完成人姓名', '推荐单位', '类别代码', '评审组'];
const wbOf = rows => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HDR, ...rows]), '成果信息汇总表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
};
const U = '某某大学电子工程学院';
/** 截止放在未来 10 天：默认那条应在"截止前 48 小时"，也就是 8 天后，好让"到点/没到点"都能测 */
const reviewEnd = nowStr(new Date(Date.now() + 10 * 86400000));
const created = await api('POST', '/api/batches', { year: 2042, code: 'REM42', name: '2042年教学成果奖（定时提醒自检）',
  level: '校级', review_start: nowStr(), review_end: reviewEnd });
const batchId = created.data?.id;
ok('建一次性届次（截止 10 天后）', !!batchId, show(created.data?.code));
/* 期望值一律按库里真正存下来的截止时间算：datetime 输入会把秒丢掉，
   拿本地的 reviewEnd 去减会差出几十秒，那是测试自己造的假缺陷 */
const END = (await db.get('SELECT review_end FROM batch WHERE id = ?', [batchId])).review_end;
await api('PUT', `/api/batches/${batchId}/params`, { params: { group_min_projects: 1, group_max_projects: 20,
  member_max: 10, unit_max: 5, title_max_chars: 60, practice_years_min: 1, deadline_reminder_hours: 48 } });
const tpls = (await api('GET', `/api/batches/${batchId}/templates`)).data.templates;
await api('POST', `/api/batches/${batchId}/templates/${tpls[0].id}/activate`, {});

const fd = new FormData();
fd.append('file', new Blob([wbOf([[401, '定时提醒验收评审对象', 1, '张三', U, '05', '提醒验收组']])],
  { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), '表.xlsx');
fd.append('batch_id', batchId);
fd.append('dry_run', '0');
const imp = await api('POST', '/api/projects/import', undefined, { form: fd });
ok('导入一项评审对象并自动归组', imp.status === 200 && imp.data?.imported === 1, `imported=${imp.data?.imported}`);
const gid = (await api('GET', `/api/groups?batch_id=${batchId}`)).data.groups.find(g => g.name === '提醒验收组')?.id;
/* 派发闸门要求两份材料齐备：先把材料挂上，才谈得上"有任务可提醒" */
const pdfBytes = label => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R%% ${label}>>\n%%EOF\n`, 'utf8');
const fd2 = new FormData();
fd2.append('file', new Blob([zip([{ name: `${U}-张三/${U}-张三-申报书.pdf`, data: pdfBytes('app') },
  { name: `${U}-张三/${U}-张三-附件.pdf`, data: pdfBytes('annex') }])], { type: 'application/zip' }), '材料.zip');
fd2.append('batch_id', batchId);
const mats = await api('POST', '/api/projects/import-materials/commit', undefined, { form: fd2 });
ok('两份材料挂接成功', mats.status === 200 && mats.data?.attached === 1, `${mats.status} ${show(mats.data?.summary ?? mats.data?.message)}`);
const expertPwds = {};
const mkExpert = async (loginName, name) => {
  const r = await api('POST', '/api/experts', { login_name: loginName, name, org_name: '外单位', discipline: '新工科',
    avoid_orgs: [], phone: '' });
  expertPwds[loginName] = r.data?.initial_password;
  return r.data?.id;
};
const e1 = await mkExpert('rem_e1', '待评甲');
const e2 = await mkExpert('rem_e2', '待评乙');
const e3 = await mkExpert('rem_e3', '已交丙');
ok('建 3 位评委', !!e1 && !!e2 && !!e3);
await api('PUT', `/api/assign/groups/${gid}/experts`, { expert_ids: [e1, e2, e3] });
const sync = await api('POST', '/api/assign/by-group', { batch_id: batchId });
const taskRows = (await api('GET', `/api/assign/tasks?batch_id=${batchId}`)).data.tasks || [];
ok('派发出 3 条任务', taskRows.length === 3, `${sync.status} assigned=${show(sync.data?.assigned)} tasks=${taskRows.length} ${String(sync.data?.message || '').slice(0, 50)}`);
/* 让"已交丙"真的交一分：他之后不该再收到提醒 */
const tasks = taskRows;
const t3 = tasks.find(t => t.expert_id === e3);
COOKIE = '';
await api('POST', '/api/auth/login', { login_name: 'rem_e3', password: expertPwds.rem_e3 });
const sub = await api('POST', `/api/review/task/${t3.id}/submit`, { total_score: 88, overall_opinion: '已评完' },
  { headers: { 'X-Request-Id': 'rem-submit-1' } });
ok('丙提交成功（他之后不该被提醒打扰）', sub.status === 200, `${sub.status} ${show(sub.data?.message)}`);
COOKIE = '';
await api('POST', '/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });

/* ================= B. 默认那条：截止前 48 小时 ================= */
head('B. 内置的「截止前自动提醒」：时间由届次参数算，改参数它就跟着动');
{
  const plans0 = await rp.listPlans(batchId);
  ok('心跳前计划清单可读', Array.isArray(plans0.plans), show(plans0.plans));
  const tick0 = await rp.tickReminderPlans({ now: nowStr() });
  ok('现在离截止还有 10 天 → 到点的计划为 0 条，一条都不发', tick0.sent === 0, show(tick0));
  const d0 = (await rp.listPlans(batchId)).plans.find(p => p.kind === 'default');
  ok('内置计划已落库，应发时刻 = 截止 − 48 小时', !!d0 && d0.at_time === addMinutes(END, -48 * 60),
    show(d0 && { at: d0.at_time, want: addMinutes(END, -2880) }));
  ok('未到时点时状态是"待发"且计划已启用', d0.state === 'waiting' && d0.enabled === true,
    show(d0 && { st: d0.state, en: d0.enabled }));
  const list = await rp.listPlans(batchId);
  ok('listPlans 一并给出短信通道状态（界面不用自己猜短信通不通）',
    !!list.channel && typeof list.channel.configured === 'boolean', show(list.channel));

  /* 提前量改成 12 小时：还没发送的内置行应随之移动 */
  await api('PUT', `/api/batches/${batchId}/params`, { params: { deadline_reminder_hours: 12 } });
  await rp.tickReminderPlans({ now: nowStr() });
  const d1 = (await rp.listPlans(batchId)).plans.find(p => p.kind === 'default');
  ok('改提前量为 12 小时后，内置那条跟着挪到"截止 − 12 小时"', d1.at_time === addMinutes(END, -12 * 60), d1.at_time);

  /* 填 0 = 关掉：还没发的内置行应撤掉 */
  await api('PUT', `/api/batches/${batchId}/params`, { params: { deadline_reminder_hours: 0 } });
  await rp.tickReminderPlans({ now: nowStr() });
  const d2 = (await rp.listPlans(batchId)).plans.find(p => p.kind === 'default');
  ok('提前量填 0 → 这一条被撤下（界面上不再挂着一条永远不发的事务）', !d2 || d2.state === 'off', show(d2));

  await api('PUT', `/api/batches/${batchId}/params`, { params: { deadline_reminder_hours: 48 } });
  await rp.tickReminderPlans({ now: nowStr() });
  const d3 = (await rp.listPlans(batchId)).plans.find(p => p.kind === 'default');
  ok('再把提前量填回来 → 内置那条自动补回（不需要手工重建）', !!d3 && d3.at_time === addMinutes(END, -48 * 60), show(d3?.at_time));
}

/* ================= C. 到点发送：只发给没评完的人，一轮一人一条 ================= */
head('C. 到点发送：只打扰没评完的人，多条同时到点也只收一条');
{
  const dueAt = addMinutes(END, -48 * 60);
  /* 两条自定义与内置同点到：同一个人本轮只能收到一条 */
  const p1 = await rp.addPlan({ batchId, atTime: dueAt.replace(' ', 'T'), label: '自定义同点到', actorId: 'test' });
  const p2 = await rp.addPlan({ batchId, atTime: dueAt.replace(' ', 'T'), label: '又一条同点到', actorId: 'test' });
  ok('自定义时间点可加入（两条同时刻也允许）', !!p1.id && !!p2.id, show([p1.at_time, p2.at_time]));
  const badTime = await rp.addPlan({ batchId, atTime: '2042-13-45 99:99', label: '乱填', actorId: 'test' }).catch(e => e);
  ok('时间格式不对直接中文拦下（不静默建成一条永远不会发的计划）', /时间/.test(String(badTime?.message || '')), String(badTime?.message).slice(0, 50));

  const r = await rp.tickReminderPlans({ now: addMinutes(dueAt, 1) });
  ok('到点后一次心跳把该发的都发掉', r.sent >= 3, show(r.plans?.map(x => [x.kind, x.sent_to])));
  const sent = await db.all('SELECT expert_id, COUNT(*) c FROM reminder WHERE batch_id = ? GROUP BY expert_id', [batchId]);
  const byExpert = Object.fromEntries(sent.map(x => [x.expert_id, Number(x.c)]));
  ok('待评的两位各收到 1 条（三条计划同时到点也不轰炸）', byExpert[e1] === 1 && byExpert[e2] === 1, show(byExpert));
  ok('已交分的丙一条都不收（提醒只找没评完的人）', !byExpert[e3], show(byExpert));
  const row = await db.get('SELECT content FROM reminder WHERE batch_id = ? LIMIT 1', [batchId]);
  ok('提醒正文写清届次、截止时间与"还剩几小时"', /2042年教学成果奖/.test(row.content) && /还剩 \d+ 小时/.test(row.content), row.content.slice(0, 60));
  const after = (await rp.listPlans(batchId)).plans;
  ok('三条计划各自记"已发"（互不抑制，也不会互相顶掉）',
    after.filter(p => p.state === 'sent').length === 3, show(after.map(p => [p.kind, p.state, p.sent_to])));
  const d = after.find(p => p.kind === 'default');
  ok('计划行上留了回执（站内几条、短信为什么没发）', /站内 \d+ 条/.test(d.note) && /短信/.test(d.note), d.note);

  const again = await rp.tickReminderPlans({ now: addMinutes(dueAt, 2) });
  ok('再跑一次心跳不会重复发（sent_at 是抢占锁）', again.sent === 0, show(again));
  const dup = await db.get('SELECT COUNT(*) c FROM reminder WHERE batch_id = ?', [batchId]);
  ok('站内提醒仍只有 2 条', Number(dup.c) === 2, `c=${dup.c}`);

  /* 多实例并发：同一条计划只有一台抢得到 */
  await db.run('UPDATE reminder_plan SET sent_at = NULL, sent_to = 0, note = NULL WHERE kind = ?', ['custom']);
  const [a, b] = await Promise.all([rp.tickReminderPlans({ now: addMinutes(dueAt, 3) }), rp.tickReminderPlans({ now: addMinutes(dueAt, 3) })]);
  ok('两条自定义并发跑，只有真抢到锁的那次才发（合计发出 2 人份）',
    (a.plans.length + b.plans.length) === 2, show([a.plans.length, b.plans.length]));
}

/* ================= D. 删除与停用 ================= */
head('D. 删除与停用：内置那条不给删，已发出的要显式确认');
{
  const def = (await rp.listPlans(batchId)).plans.find(p => p.kind === 'default');
  const delDefault = await rp.removePlan(def.id, { confirm: true }).catch(e => e);
  ok('内置那条不能删（要关请去届次参数把提前量设 0）', /提前小时数|不能删除/.test(String(delDefault?.message || '')), String(delDefault?.message).slice(0, 60));
  const one = (await rp.listPlans(batchId)).plans.find(p => p.kind === 'custom' && p.state === 'sent');
  const noConfirm = await rp.removePlan(one.id).catch(e => e);
  ok('已发出的一条不给直接删（撤不回已发出去的提醒，要先说清楚）',
    noConfirm?.status === 409 && /撤不回|已发出/.test(String(noConfirm.data?.message || noConfirm.message)), String(noConfirm.message).slice(0, 60));
  const del = await rp.removePlan(one.id, { confirm: true });
  ok('显式确认后删除成功', del.removed === true, show(del));
  const tog = await rp.togglePlan(def.id, false);
  ok('内置那条可以停用（不删行，历史与"发过没有"都留着）', tog.enabled === false, show(tog));
  /* 已经发过的那条停用后状态仍是"已发送"：发没发是历史事实，不该被"停用"掩盖；
     "已停用"这个状态要在一条还没发的计划上看 */
  const offList = (await rp.listPlans(batchId)).plans.find(p => p.kind === 'default');
  ok('已发出的一条停用后仍显示"已发送"（历史不被状态掩盖）',
    offList.state === 'sent' && offList.enabled === false, show(offList && { st: offList.state, en: offList.enabled }));
  const fresh = await rp.addPlan({ batchId, atTime: addMinutes(END, -6 * 60).replace(' ', 'T'), label: '停用测试', actorId: 'test' });
  await rp.togglePlan(fresh.id, false);
  const offFresh = (await rp.listPlans(batchId)).plans.find(p => p.id === fresh.id);
  ok('没发过的一条停用后显示"已停用"', offFresh.state === 'off', show(offFresh && { st: offFresh.state, en: offFresh.enabled }));
  const r2 = await rp.tickReminderPlans({ now: addMinutes(END, -60) });
  ok('停用的那条即使到点也不发（停用是真的有效，不是界面装饰）',
    !r2.plans.some(x => x.plan_id === def.id), show(r2.plans.map(x => x.plan_id === def.id)));
  await rp.togglePlan(def.id, true);
}

/* ================= E. 错过时点补发一次；界面与心跳的接线 ================= */
head('E. 错过就补发一次，且心跳不打断评审');
{
  /* 把内置那条改回"未发"并把时间挪到过去：下一次心跳应补发一次（届次建得晚、停机几小时的常见情形） */
  const def = (await rp.listPlans(batchId)).plans.find(p => p.kind === 'default');
  await db.run('UPDATE reminder_plan SET sent_at = NULL, sent_to = 0, note = NULL, at_time = ? WHERE id = ?',
    [addMinutes(END, -48 * 60), def.id]);
  const r3 = await rp.tickReminderPlans({ now: nowStr(new Date(Date.now() + 9 * 86400000)) });
  ok('错过时点的内置提醒在下一次心跳补发一次', r3.plans.some(x => x.kind === 'default' && x.sent_to >= 1), show(r3.plans));
  const r4 = await rp.tickReminderPlans({ now: nowStr(new Date(Date.now() + 9 * 86400000 + 60000)) });
  ok('补发只补一次（不会每轮心跳都轰炸）', !r4.plans.some(x => x.kind === 'default'), show(r4.plans?.length));

  const idx = fs.readFileSync(path.join(ROOT, 'server/index.mjs'), 'utf8');
  ok('心跳确实接在进程里（60 秒一次 + 开机后先跑一次）',
    /setInterval\(runReminderTick, 60000\)/.test(idx) && /setTimeout\(runReminderTick, 8000\)/.test(idx));
  ok('心跳失败只记日志，绝不让服务崩掉或打断评审', /reminder\] 定时提醒心跳失败/.test(idx));
  const routes = fs.readFileSync(path.join(ROOT, 'server/modules/dashboard.routes.mjs'), 'utf8');
  ok('计划的新增/删除/启停都留痕（走 auditPlan 一个出口）',
    /auditPlan\(req, 'reminder\.plan_add'/.test(routes) && /auditPlan\(req, 'reminder\.plan_remove'/.test(routes)
    && /auditPlan\(req, 'reminder\.plan_toggle'/.test(routes));
  ok('自动发送也留痕（"那天到底提醒过没有"要查得到）',
    /action: 'reminder\.auto_send'/.test(fs.readFileSync(path.join(ROOT, 'server/services/reminder-plan.mjs'), 'utf8')));
  const view = fs.readFileSync(path.join(ROOT, 'web/js/views/dashboard.js'), 'utf8');
  ok('界面上催办名单可复制、可下载 csv，计划可读可改',
    /navigator\.clipboard\.writeText/.test(view) && /text\/csv/.test(view) && /\/api\/dashboard\/plans/.test(view));
  ok('界面不自带第二套默认值（48 小时这类数字只在服务端有一份）',
    !/48/.test(view.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ')), '看板里不出现裸的 48');
  const params = fs.readFileSync(path.join(ROOT, 'server/lib/params.mjs'), 'utf8');
  ok('提前小时数是届次参数（数值不写死，符合"改参数不改代码"的约定）',
    /key: 'deadline_reminder_hours'/.test(params) && /截止/.test(params));
  ok('0 的含义写在参数提示里（填 0 就不发这一条）', /填 0/.test(params));
}

console.log(`\n定时提醒与短信预留自检：${passed} 通过 / ${failed} 失败`);
server.close();
try { await drainDb(); } catch { /* 已关 */ }
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
process.exit(failed ? 1 : 0);
