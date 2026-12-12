/**
 * 回避跳过的闭环专项自检（任务 #104 / 产品审视第 1 条）
 *
 * 原来的样子：派发时命中回避规则的「专家 × 评审对象」被静默跳过，任务数少一条，
 * 谁都不知道少了、为什么少、要不要补——直到汇总时才发现某项评审对象只有 2 个人评。
 * 现在要求走完这四步：
 *   ① 跳过就登记缺口（带原因），看板数得出待处理条数；
 *   ② 准备度与实时表把"评委数少于本组名单"单独说清楚（与"没人评"分开）；
 *   ③ 管理员二选一：补派别的评委，或签收"就不补派"并写明原因（理由进留痕）；
 *   ④ 回避原因消失后自动销账（换到任务了就转"已补派"，不用手工找）。
 * 另测届次参数 few_experts_policy 的三档（提示 mark / 不进排名 single / 拦派发 block）
 * 与导出里的「评委数」「评委不足」标注。
 *
 * 用法：node scripts/check-avoidance-gap.mjs        （默认 127.0.0.1:8788）
 */
import * as XLSX from 'xlsx';
import { ADMIN_PW } from './acceptance-cred.mjs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { zip } from '../server/lib/zip.mjs';

/* 夹具库：默认是开发实例那份；想完全不动演示数据，就设 FIXTURE_DB=<VACUUM INTO 出的副本> 并配同名实例的 PORT。
   为什么必须支持副本：这一支专测"回避跳过的闭环"——建一次性届次、导入评审对象与材料、配名单、派发，
   派发时真实写 `avoid_check_log` / `assign_gap`，签收"就不补派"要把原因写进留痕，补派要真改任务状态，
   收尾再由这里的 dropBatch/dropAccounts **直接开库连接级联删夹具**。
   默认那份就是本机演示库：跑一次就在演示数据里长出几十行回避判定与缺口待办，
   而这些行恰恰是"待处理条数"看板的计数对象——下一位看板上多出来的待办是谁写的没人知道。
   副本 = `VACUUM INTO` 一份库 + 拷一份 storage/，实例进程导 DB_FILE、脚本进程导 FIXTURE_DB，两边同一个 PORT。 */
const DB_FILE = process.env.FIXTURE_DB || fileURLToPath(new URL('../data/review.db', import.meta.url));
/* 本脚本会写库（接口写 + 收尾级联删夹具），两条路都跟着上面的 FIXTURE_DB 走：
   副本环境里必须给实例进程与脚本进程**同一份**副本路径，否则"脚本对着副本核对、实例还在写演示库"。
   材料落哪、备份落哪由实例进程的 STORAGE_DIR / BACKUP_DIR 决定（副本实例指到副本目录）。 */
if (!process.env.FIXTURE_DB) {
  console.warn('⚠ 未设 FIXTURE_DB，本脚本正在写真实演示库 data/review.db（影子副本跑法见 docs/05-开发与质量.md）');
  console.warn('  建议先 `node scripts/preflight.mjs --provision` 建副本并起独立端口实例，再按它给的 FIXTURE_DB / PORT / ADMIN_PW 跑本脚本。');
}
const sql = fn => {
  const raw = new DatabaseSync(DB_FILE);
  raw.exec('PRAGMA foreign_keys = ON');
  try { return fn(raw); } finally { raw.close(); }
};
const dropBatch = id => { try { return sql(r => r.prepare('DELETE FROM batch WHERE id = ?').run(id).changes); } catch { return 0; } };
const dropAccounts = ids => {
  try {
    return sql(r => {
      for (const id of (ids || []).filter(Boolean)) {
        r.prepare('DELETE FROM expert_profile WHERE account_id = ?').run(id);
        r.prepare('DELETE FROM avoid_check_log WHERE expert_id = ?').run(id);
        r.prepare('DELETE FROM assign_gap WHERE expert_id = ?').run(id);
        r.prepare('DELETE FROM account WHERE id = ?').run(id);
      }
      return (ids || []).length;
    });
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
const show = v => JSON.stringify(v ?? null).slice(0, 260);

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
      const r = await send(p, { ...opt, body: opt.body ? JSON.stringify(opt.body) : undefined,
        headers: { ...(opt.body ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) } });
      return { status: r.status, data: await r.json().catch(() => null) };
    },
    form: async (p, fd) => { const r = await send(p, { method: 'POST', body: fd }); return { status: r.status, data: await r.json().catch(() => null) }; },
    bytes: async p => { const r = await send(p); return r.ok ? Buffer.from(await r.arrayBuffer()) : null; },
  };
}

const pdf = label => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R%% ${label}>>\n%%EOF\n`, 'utf8');
const HDR = ['单位推荐序号', '推荐成果名称', '成果完成人总人数', '第一完成人姓名', '推荐单位', '类别代码', '评审组'];
const wbOf = rows => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HDR, ...rows]), '成果信息汇总表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
};
const zipOf = list => zip(list.flatMap(([u, n, t]) => [
  { name: `${u}-${n}/${u}-${n}-申报书.pdf`, data: pdf(`${t}-app`) },
  { name: `${u}-${n}/${u}-${n}-附件.pdf`, data: pdf(`${t}-annex`) },
]));
const fdOf = (buf, type, name, extra = {}) => {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type }), name);
  fd.append('batch_id', batchId);
  for (const [k, v] of Object.entries(extra)) fd.append(k, String(v));
  return fd;
};

const admin = client();
const login = await admin.json('/api/auth/login', { method: 'POST', body: { login_name: 'admin', password: ADMIN_PW } });
ok('管理员登录', login.status === 200, String(login.status));

const created = await admin.json('/api/batches', { method: 'POST', body: {
  year: 2097, code: `GAP${TAG}`, name: `回避缺口验收 ${TAG}`, level: '校级',
  review_start: '2020-01-05T09:00', review_end: '2097-12-05T18:00' } });
const batchId = created.data?.id || '';
ok('创建一次性届次', !!batchId, batchId);
if (!batchId) { console.log('无法继续：届次创建失败'); process.exit(1); }
process.on('exit', () => { dropBatch(batchId); });

await admin.json(`/api/batches/${batchId}/params`, { method: 'PUT', body: { params: {
  group_min_projects: 1, group_max_projects: 20, member_max: 10, unit_max: 5, title_max_chars: 60,
  practice_years_min: 1, summary_strategy: 'plain_avg', disc_min_samples: 4 } } });
const tpls = await admin.json(`/api/batches/${batchId}/templates`);
const tplId = (tpls.data.templates || [])[0]?.id;
await admin.json(`/api/batches/${batchId}/templates/${tplId}/activate`, { method: 'POST', body: {} });

/* ---------- ① 两项评审对象同组，第三个人必须回避其中一项 ---------- */
head('① 导入两项评审对象并配好 3 人评委名单（其中一位是该评审对象的完成单位的人）');
const G = '回避缺口组';
const U1 = '某某大学电子工程学院', N1 = `甲${TAG}`;
const U2 = '某某大学空间科学与技术学院', N2 = `乙${TAG}`;
const imp = await admin.form('/api/projects/import', fdOf(wbOf([
  [301, `${TAG}面向卓越工程师的协同培养`, 2, N1, U1, '05', G],
  [302, `${TAG}空天领域实践育人平台`, 2, N2, U2, '02', G],
]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '表.xlsx', { dry_run: '0' }));
ok('两项评审对象导入并自动归组', imp.status === 200 && imp.data?.imported === 2, show(imp.data?.imported ?? imp.data));
const projList = await admin.json(`/api/projects?batch_id=${batchId}`);
const bySeq = Object.fromEntries((projList.data.projects || []).map(p => [p.recommend_seq, p]));
ok('评审组已建好', !!bySeq[301] && !!bySeq[302], Object.keys(bySeq).join(','));

const expertPwds = {};
const mkExpert = async (loginName, name, org, avoid) => {
  const r = await admin.json('/api/experts', { method: 'POST',
    body: { login_name: loginName, name, org_name: org, discipline: '新工科', avoid_orgs: avoid } });
  expertPwds[loginName] = r.data?.initial_password;
  return r.data?.id;
};
const eA = await mkExpert(`gap_a_${TAG}`, '评委甲', '清华大学', []);
const eB = await mkExpert(`gap_b_${TAG}`, '评委乙', '哈尔滨工业大学', []);
/* 丙的所在单位正是 302 的推荐单位 → 派发 302 时必须回避她 */
const eC = await mkExpert(`gap_c_${TAG}`, '评委丙', U2, []);
ok('建 3 位评委（丙所在单位与评审对象 302 相同）', !!eA && !!eB && !!eC);
process.on('exit', () => { dropAccounts([eA, eB, eC]); });

const gid = (await admin.json(`/api/groups?batch_id=${batchId}`)).data.groups.find(g => g.name === G)?.id;
ok('读到本组 id', !!gid, String(gid).slice(0, 8));
const panel = await admin.json(`/api/assign/groups/${gid}/experts`, { method: 'PUT', body: { expert_ids: [eA, eB, eC] } });
ok('3 人名单设置成功', panel.status === 200, show(panel.data?.added ?? panel.status));
const matImp = await admin.form('/api/projects/import-materials/commit',
  fdOf(zipOf([[U1, N1, 'm1'], [U2, N2, 'm2']]), 'application/zip', '材料.zip'));
ok('两项评审对象的材料齐备', matImp.status === 200 && matImp.data?.attached === 2, `attached=${matImp.data?.attached}`);

/* ---------- ② 派发：命中回避自动跳过并登记缺口 ---------- */
head('② 一键派发：被回避的那一对自动跳过，并当场登记缺口');
const sync = await admin.json('/api/assign/by-group', { method: 'POST', body: { batch_id: batchId } });
ok('派发通过闸门并执行', sync.status === 200, `${sync.status} ${String(sync.data?.message || '').slice(0, 50)}`);
const skip = (sync.data?.results || []).flatMap(r => r.skipped || []);
ok('跳过项带评审对象序号与专家名（不是一句"跳过 1 条"）', skip.length >= 1
  && skip.every(x => x.expert && x.reason), show(skip[0]));
const skipRow = skip.find(x => Number(x.project_id) && /302|空天/.test(String(x.title || ''))) || skip[0];
ok('被跳过的这一对当场带上"需要处理"与缺口状态（不是一个静默的计数）',
  skipRow?.need_action === true && skipRow?.gap_status === 'pending',
  show(skipRow && { need: skipRow.need_action, gap: skipRow.gap_status }));

const gaps0 = await admin.json(`/api/assign/gaps?batch_id=${batchId}&status=pending`);
const g0 = (gaps0.data?.gaps || [])[0];
ok('缺口清单有这一条（默认只看待处理）', gaps0.status === 200 && (gaps0.data?.gaps || []).length >= 1, `n=${gaps0.data?.gaps?.length}`);
ok('缺口带上"谁×哪项、为什么跳过、什么时候登记的"', !!g0 && g0.expert_name === '评委丙'
  && Number(g0.recommend_seq) === 302 && /回避/.test(String(g0.reason || '')) && !!g0.created_at && g0.status === 'pending',
  show(g0 && { e: g0.expert_name, s: g0.recommend_seq, r: String(g0.reason).slice(0, 26), st: g0.status }));
ok('缺口归属写清楚（组名与评审对象 id 都带着，界面才能一键跳到该组）', !!g0 && g0.group_name === G && !!g0.project_id && !!g0.group_id,
  show(g0 && { g: g0.group_name, p: String(g0.project_id).slice(0, 6) }));

/* ---------- ③ 准备度与实时表把"评委不足"单独说清楚 ---------- */
head('③ 准备度与实时评分：评委数少于本组名单要单独说');
const rd = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const c = Object.fromEntries((rd.data.checks || []).map(x => [x.key, x]));
ok('出现"评委数不足"这一项校验', !!c.expert_shortage, Object.keys(c).join(','));
ok('默认口径是"提示"（不拦派发）并点名是哪一项评审对象',
  c.expert_shortage?.level === 'warn' && (c.expert_shortage.problems || []).some(p => Number(p.recommend_seq) === 302),
  show(c.expert_shortage && { lv: c.expert_shortage.level, n: c.expert_shortage.note }));
ok('这一项的提示语指向看板缺口台账（不是让人去猜）', /缺口/.test(String(c.expert_shortage?.hint || '')), String(c.expert_shortage?.hint || '').slice(0, 60));
ok('校验统计里带出当前口径', rd.data.stats?.few_experts_policy === 'mark', show(rd.data.stats?.few_experts_policy));
ok('校验统计把评委不足项数单独给出', Number(rd.data.stats?.expert_shortage) >= 1, `expert_shortage=${rd.data.stats?.expert_shortage}`);

const live = await admin.json(`/api/summary/live?batch_id=${batchId}`);
const row302 = (live.data.rows || []).find(r => r.recommend_seq === 302);
const row301 = (live.data.rows || []).find(r => r.recommend_seq === 301);
ok('实时表：302 应交 2、本组名单 3 → 标为评委不足', row302?.assigned === 2 && row302?.expected_experts === 3 && row302?.short_panel === true,
  show(row302 && { a: row302.assigned, e: row302.expected_experts, s: row302.short_panel }));
ok('实时表：301 三位评委齐 → 不算评委不足', row301?.assigned === 3 && row301?.expected_experts === 3 && row301?.short_panel === false,
  show(row301 && { a: row301.assigned, e: row301.expected_experts, s: row301.short_panel }));
const liveXls = await admin.bytes(`/api/export/live-scores?batch_id=${batchId}`);
const lw = liveXls && XLSX.read(liveXls, { type: 'buffer' });
const lsheet = lw ? XLSX.utils.sheet_to_json(lw.Sheets['实时评分'], { header: 1, raw: false, defval: '' }) : [];
ok('导出的实时表也有"评委数"列并写明缺几位',
  lsheet[0]?.includes('评委数') && String(lsheet.map(r => r.join('|')).find(x => /缺 1 位/.test(x)) || '').includes('缺 1 位'),
  show(lsheet[0]));

/* ---------- ④ 签收不补派：必须写原因，写了就留痕 ---------- */
head('④ 二选一出口：签收"就不补派"必须有理由并进留痕');
const noNote = await admin.json(`/api/assign/gaps/${g0.id}/accept`, { method: 'POST', body: { note: '  ' } });
ok('不写原因不给签收（不做这件事要在账上留下一句话）', noNote.status === 400 && /原因/.test(String(noNote.data?.message)), `${noNote.status} ${String(noNote.data?.message).slice(0, 40)}`);
const accept = await admin.json(`/api/assign/gaps/${g0.id}/accept`, { method: 'POST', body: { note: '本组只剩两位可评该评审对象，均分样本 2 份可接受' } });
ok('写明原因后签收成功', accept.status === 200 && accept.data?.status === 'accepted', show(accept.data));
const again = await admin.json(`/api/assign/gaps/${g0.id}/accept`, { method: 'POST', body: { note: '重复签收' } });
ok('同一缺口不能重复签收（409 并说明现状态）', again.status === 409 && /已/.test(String(again.data?.message)), `${again.status} ${String(again.data?.message).slice(0, 40)}`);
const auditGap = await admin.json(`/api/audit?batch_id=${batchId}&action=assign.gap_accept&size=5`);
const gLog = (auditGap.data.logs || [])[0];
ok('签收动作有留痕且带着理由', !!gLog && /本组只剩两位/.test(JSON.stringify(gLog.detail)), show(gLog?.summary));
ok('留痕摘要是一句人话（不是键值对）', /确认这条回避缺口不补派/.test(String(gLog?.summary || '')), String(gLog?.summary || '').slice(0, 60));

const counts1 = (await admin.json(`/api/assign/gaps?batch_id=${batchId}&status=pending`)).data.counts;
ok('待处理清零，但计数仍按整届次给出（不跟着筛选变成"全 0"）',
  counts1?.pending === 0 && counts1?.accepted >= 1, show(counts1));
const acceptedList = (await admin.json(`/api/assign/gaps?batch_id=${batchId}&status=accepted`)).data.gaps;
ok('能单独查看已签收的缺口（含理由与签收时间）',
  acceptedList.some(x => x.id === g0.id && /本组只剩两位/.test(String(x.accept_note)) && !!x.accepted_at), show(acceptedList[0]?.accept_note));

/* ---------- ⑤ 口径切换：提示 / 不进排名 / 拦派发 ---------- */
head('⑤ 届次参数 few_experts_policy 三档真的改变行为');
await admin.json(`/api/batches/${batchId}/params`, { method: 'PUT', body: { params: { few_experts_policy: 'block' } } });
const rdBlock = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const cBlock = Object.fromEntries((rdBlock.data.checks || []).map(x => [x.key, x]));
ok('block 档：该项升为阻断并让 ok=false',
  cBlock.expert_shortage?.level === 'block' && rdBlock.data.ok === false, show(cBlock.expert_shortage?.level));
/* 再派发一次：新缺口出现时闸门应因 block 档拒绝对该组放行 */
const blockedSync = await admin.json('/api/assign/by-group', { method: 'POST', body: { batch_id: batchId } });
ok('block 档下派发被闸门拦下并带回校验报告',
  blockedSync.status === 409 && blockedSync.data?.error === 'DISPATCH_NOT_READY' && !!blockedSync.data?.readiness,
  `${blockedSync.status} ${String(blockedSync.data?.message || '').slice(0, 46)}`);

/* 命中回避用的是"专家所在单位 = 评审对象推荐单位"这条自动判定，手工回避清单帮不上忙；
   真实场景就是当初单位录错了——纠正 org_name 之后再看这一对能不能派发出去 */
const fixOrg = await admin.json(`/api/experts/${eC}`, { method: 'PATCH', body: { org_name: '北京大学', avoid_orgs: [] } });
ok('纠正丙的所在单位（回避是自动按单位判的，改档案才是真纠正）', fixOrg.status === 200, `${fixOrg.status} ${show(fixOrg.data?.message)}`);
await admin.json(`/api/batches/${batchId}/params`, { method: 'PUT', body: { params: { few_experts_policy: 'mark' } } });
const rdFix = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const cFix = Object.fromEntries((rdFix.data.checks || []).map(x => [x.key, x]));
ok('改回避原因前该评审对象仍报评委不足', Number(cFix.expert_shortage?.count || 0) >= 1, show(cFix.expert_shortage?.count));
const sync2 = await admin.json('/api/assign/by-group', { method: 'POST', body: { batch_id: batchId } });
ok('纠正回避信息后再次派发成功', sync2.status === 200, `${sync2.status} ${String(sync2.data?.message || '').slice(0, 40)}`);
const gapsAfter = (await admin.json(`/api/assign/gaps?batch_id=${batchId}&status=all`)).data;
const myGap = (gapsAfter.gaps || []).find(x => x.id === g0.id);
ok('补派成功后缺口自动转"已补派"（不用手工销账，记录仍留着）',
  myGap?.status === 'resolved' && !!myGap?.resolved_at, show(myGap && { st: myGap.status, at: myGap.resolved_at }));
const live2 = await admin.json(`/api/summary/live?batch_id=${batchId}`);
const r302b = (live2.data.rows || []).find(r => r.recommend_seq === 302);
ok('该评审对象应交数升到 3、评委不足标记消失', r302b?.assigned === 3 && r302b?.short_panel === false,
  show(r302b && { a: r302b.assigned, s: r302b.short_panel }));
const rdDone = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const cDone = Object.fromEntries((rdDone.data.checks || []).map(x => [x.key, x]));
ok('准备度里评委不足项归零', Number(cDone.expert_shortage?.count || 0) === 0 && rdDone.data.ok === true,
  show({ short: cDone.expert_shortage?.count, ok: rdDone.data.ok }));

/* ---------- ⑥ single 档：评委不足的评审对象不进排名 ---------- */
head('⑥ single 档：评委样本不足的评审对象不进名次');
/* 汇总要求届次已进入评审：状态没推进就想汇总，应当被中文拦下而不是给出空表 */
const tooEarly = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: batchId, strategy: 'plain_avg' } });
ok('届次还没进入评审时不能汇总（409 并说清当前状态）',
  tooEarly.status === 409 && /draft|评审尚未开始/.test(String(tooEarly.data?.message || '')), `${tooEarly.status} ${String(tooEarly.data?.message || '').slice(0, 46)}`);
const adv = await admin.json(`/api/batches/${batchId}/status`, { method: 'POST', body: { to: 'reviewing' } });
ok('推进届次到「评审中」', adv.status === 200, `${adv.status} ${String(adv.data?.message || '').slice(0, 40)}`);
/* 先造出一个真实的样本差：301 三位都交分，302 交分的只有当时派发到的那几位 */
await admin.json(`/api/batches/${batchId}/params`, { method: 'PUT', body: { params: { few_experts_policy: 'single' } } });
const tasksOf = async seq => (await admin.json(`/api/assign/tasks?batch_id=${batchId}&project_id=${bySeq[seq].id}`)).data.tasks || [];
/* 每人三项分数拉开足够极差，避免撞区分度提示；按任务上带的登录名直接登录，不靠姓名猜账号 */
const SCORE = { 评委甲: 62, 评委乙: 81, 评委丙: 94 };
/* 先造出真实的样本差：让丙重新回避 302，并把她在 302 上那条还没交分的任务收回 →
   该评审对象应交 2 位而名单 3 位，这才是要被 single 档挑出来的那种评审对象 */
const backOrg = await admin.json(`/api/experts/${eC}`, { method: 'PATCH', body: { org_name: U2 } });
ok('把丙的单位改回评审对象 302 的推荐单位（重新构成回避）', backOrg.status === 200, String(backOrg.status));
const tasks302 = await tasksOf(302);
const cTask = tasks302.find(t => t.expert_id === eC);
ok('读到丙在 302 上的生效任务', !!cTask, `n=${tasks302.length}`);
const recall = await admin.json('/api/assign/recall', { method: 'POST',
  body: { project_id: bySeq[302].id, task_ids: [cTask.id], reason: '单档验收：收回未评分任务' } });
ok('收回该条未评分任务成功', recall.status === 200 && (recall.data?.recalled || []).length === 1,
  show(recall.data && { r: recall.data.recalled?.length, kept: recall.data.scored?.length }));
const rdShort = await admin.json(`/api/projects/readiness?batch_id=${batchId}`);
const cShort = Object.fromEntries((rdShort.data.checks || []).map(x => [x.key, x]));
ok('评委不足重新出现（收回任务造成的样本差，准备度一样看得见）',
  Number(cShort.expert_shortage?.count || 0) >= 1, show(cShort.expert_shortage?.count));
const liveShort = await admin.json(`/api/summary/live?batch_id=${batchId}`);
const r302s = (liveShort.data.rows || []).find(r => r.recommend_seq === 302);
ok('实时表：302 应交 2、名单 3 → 再次标为评委不足', r302s?.assigned === 2 && r302s?.short_panel === true,
  show(r302s && { a: r302s.assigned, e: r302s.expected_experts }));

const seen = new Set();
let subErr = null;
for (const seq of [301, 302]) {
  for (const t of await tasksOf(seq)) {
    const key = `${t.project_id}:${t.expert_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ec = client();
    const lg = await ec.json('/api/auth/login', { method: 'POST', body: { login_name: t.login_name, password: expertPwds[t.login_name] } });
    if (lg.status !== 200) { subErr = { t: t.login_name, step: 'login', status: lg.status }; break; }
    const r = await ec.json(`/api/review/task/${t.id}/submit`, { method: 'POST',
      body: { total_score: SCORE[t.expert_name] ?? 75, overall_opinion: `${t.expert_name}对第 ${seq} 项的意见` }, headers: { 'X-Request-Id': `g-${key}` } });
    if (r.status !== 200) { subErr = { t: t.expert_name, seq, status: r.status, message: r.data?.message }; break; }
  }
  if (subErr) break;
}
const taskTotal = (await admin.json(`/api/assign/tasks?batch_id=${batchId}`)).data.tasks?.length || 0;
ok(`${taskTotal} 条任务逐条交分成功（301 三份、302 两份）`, subErr === null && taskTotal === 5, show(subErr));
const run = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: batchId, strategy: 'plain_avg' } });
ok('汇总可生成', run.status === 200, `${run.status} ${String(run.data?.message || '').slice(0, 40)}`);
const snapRows = (await admin.json(`/api/summary/snapshot/${run.data?.snapshot_id}`)).data.rows || [];
const s302 = snapRows.find(r => r.recommend_seq === 302);
const s301 = snapRows.find(r => r.recommend_seq === 301);
ok('single 档：评委数达标的评审对象照常有名次', !!s301 && Number(s301.rank_no) >= 1, show(s301 && { rank: s301.rank_no, ec: s301.expert_count }));
ok('single 档：评委不足的评审对象不给名次并写明原因（不进排名比给个假名次诚实）',
  !!s302 && (s302.rank_no === null || s302.rank_no === undefined) && /评委不足|单份|不单独|样本|排序/.test(String(s302.rank_note || '')),
  show(s302 && { rank: s302.rank_no, note: String(s302.rank_note || '').slice(0, 46) }));
const rankXls = await admin.bytes(`/api/export/ranking?batch_id=${batchId}&snapshot_id=${run.data?.snapshot_id}`);
const rw = rankXls && XLSX.read(rankXls, { type: 'buffer' });
const rsheet = rw ? XLSX.utils.sheet_to_json(rw.Sheets['排名与等级'] || rw.Sheets[rw.SheetNames[0]], { header: 1, raw: false, defval: '' }) : [];
const body = rsheet.slice(1).map(r => r.join('|'));
ok('排名表导出把"缺几位"与不排名的那句说明写在纸面上（与快照里存的是同一句话）',
  body.some(x => /评委不足（本组 3 位，本项 2 位）/.test(x)) && body.some(x => /（缺 1 位）/.test(x)),
  show(body.filter(x => /评委不足|缺 1 位/.test(x)).slice(0, 2)));
ok('不排名的行沉在表尾（不会顶在第 1 行让人误读）',
  /评委不足/.test(String(rsheet[rsheet.length - 1]?.join('|') || '')), String(rsheet[rsheet.length - 1]?.join('|') || '').slice(0, 40));

console.log(`\n回避缺口闭环验收：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
