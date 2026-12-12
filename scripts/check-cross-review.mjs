/**
 * 交叉检查报告（另一模型出的 26 条）的验收与回归锁 —— 任务 #112 / #113
 *
 * 这份脚本里每条断言都对应报告的一条编号。**先让它红，再改成绿**：
 * 严重级三条（S1 截止形态、S2 完成人双源、S3 幂等 scope）都是"接口全绿而行为是错的"那一类，
 * 只测状态码测不出来，必须看库里的行与真正执行没执行。
 *
 * 用法：npm run test:cross   （需要本机服务在 8788 上跑着，与其它验收脚本同口径）
 */
import * as XLSX from 'xlsx';
import { ADMIN_PW } from './acceptance-cred.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import config from '../server/config.mjs';
import { zip } from '../server/lib/zip.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
/* 夹具库：默认是开发实例那份；想完全不动演示数据，就设 FIXTURE_DB=<VACUUM INTO 出的副本> 并配同名实例的 PORT */
const DB_FILE = process.env.FIXTURE_DB || path.join(ROOT, 'data', 'review.db');
let pass = 0, fail = 0;
const ok = (name, cond, info = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✔\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 150) : ''}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 200) : ''}`); }
};
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const sql = fn => { const raw = new DatabaseSync(DB_FILE); raw.exec('PRAGMA foreign_keys = ON'); try { return fn(raw); } finally { raw.close(); } };
const dropBatch = id => { try { return sql(r => r.prepare('DELETE FROM batch WHERE id = ?').run(id).changes); } catch { return 0; } };
const dropAccounts = ids => { try { return sql(r => { for (const id of (ids || []).filter(Boolean)) {
  r.prepare('DELETE FROM expert_profile WHERE account_id = ?').run(id);
  r.prepare('DELETE FROM avoid_check_log WHERE expert_id = ?').run(id);
  r.prepare('DELETE FROM assign_gap WHERE expert_id = ?').run(id);
  r.prepare('DELETE FROM account WHERE id = ?').run(id);
} return (ids || []).length; }); } catch { return 0; } };

/* =====================================================================
 * A. 纯函数与静态口径（不起服务，先钉住"判据本身"）
 * ===================================================================== */
const { dropExtreme } = await import('../server/services/scoring.mjs');
const { normTime, deadlinePassed, nowStr } = await import('../server/lib/util.mjs');
const authz = await import('../server/lib/authz-cache.mjs');
const { handleError } = await import('../server/lib/errors.mjs');

head('A. 判据本身：时间形态、去极值、失效计数、500 编号');
{
  /* S1 的根因就是这两个字符：' '(0x20) < 'T'(0x54)，日期相同时"永远还没到点" */
  ok('normTime 把 T 形态换成空格形态（比较前一律归一）',
    normTime('2026-10-18T18:00') === '2026-10-18 18:00' && normTime(null) === '');
  ok('截止当天、已过点 → 判为已截止（这条在修复前恒为 false）',
    deadlinePassed('2026-10-18T18:00', '2026-10-18 18:00:01') === true);
  ok('截止当天、未到点 → 不判截止（防止修过头把闸门焊死）',
    deadlinePassed('2026-10-18T18:00', '2026-10-18 17:59:59') === false);
  ok('恰好等于截止时刻 → 仍未过期（边界只允许有一处解释）',
    deadlinePassed('2026-10-18 18:00', '2026-10-18 18:00') === false);
  ok('没设截止时间 → 一律不算截止', deadlinePassed('', nowStr()) === false && deadlinePassed(null) === false);

  /* G8：值比较会把"被剔掉的重复分"吞掉 */
  const d1 = dropExtreme([90, 80, 80], 1, 0);
  ok('去极值按位置剔除：[90,80,80] 去最高 → kept=[80,80]、dropped=[90]',
    JSON.stringify(d1.kept) === '[80,80]' && JSON.stringify(d1.dropped) === '[90]', JSON.stringify(d1));
  const d2 = dropExtreme([90, 80, 80, 70], 1, 1);
  ok('去最高最低各一个：重复值各算各的，dropped 数量与剔除个数一致',
    JSON.stringify(d2.kept) === '[80,80]' && JSON.stringify(d2.dropped) === '[70,90]', JSON.stringify(d2));
  const d3 = dropExtreme([88], 1, 1);
  ok('样本不足以裁剪时原样返回且不虚报剔除', JSON.stringify(d3.kept) === '[88]' && d3.dropped.length === 0);

  /* G6：stats.invalidated 挂在函数对象上，counters 永远是 0 */
  authz.set('view:probe-x', { ok: true }, 60000);
  const before = authz.stats().invalidated;
  const n = authz.invalidate('view:probe-');
  ok('invalidate() 真的计入 counters（健康检查的 authz.invalidated 不再恒为 0）',
    n >= 1 && authz.stats().invalidated === before + n, `${before} → ${authz.stats().invalidated}`);

  /* G5：走路由的 500 必须带编号，否则管理员报障与日志对不上 */
  const e5 = handleError(new Error('boom'), { method: 'POST', originalUrl: '/api/x' });
  ok('非 ApiError 一律回带 8 位编号的中文（与 app 级兜底同口径）',
    e5.status === 500 && /编号 [0-9a-f]{8}/.test(e5.message) && !/boom|at .*\.mjs/.test(e5.message), e5.message);
  const { conflict: mkConflict } = await import('../server/lib/errors.mjs');
  ok('业务错误仍原样透出，不被编号文案盖掉', handleError(mkConflict('冲突')).message === '冲突');

  /* S3 的静态锁：scope 必须是完整路径。注意不能简单 grep "req.baseUrl"——注释里正写着旧写法 */
  const scopeLine = (read('server/lib/http.mjs').match(/const scope = .*/) || [''])[0];
  ok('幂等 scope 取完整 originalUrl（不再是 baseUrl 前缀）',
    /req\.originalUrl/.test(scopeLine) && !/req\.baseUrl/.test(scopeLine), scopeLine.trim());
  /* 2026-10-22 #4 的另一半：路径相同但**请求体不同**也不是同一个操作。
     少了这一半，"改完分数拿同一个请求号再交一次"会被回放成第一次的结果——界面绿、库里是旧值。 */
  ok('幂等 scope 还带请求体指纹（同路径换参数不许回放）', /bodyDigest\(req\)/.test(scopeLine), scopeLine.trim());

  /* O7：死代码已清 */
  ok('分项打分的 validateItems 与第二套档位一致性判定已删除',
    !/function validateItems/.test(read('server/services/review.mjs'))
    && !/checkBandConsistency/.test(read('server/services/discrimination.mjs')));
  ok('range 的注释与行为一致（多区间是 400 拒绝，不是"按普通请求处理"）',
    /多区间.*400/.test(read('server/lib/range.mjs')) && !/按普通请求处理/.test(read('server/lib/range.mjs')));
  /* O2：姓名与账号不再进 URL */
  ok('预览地址不再携带水印文字（姓名/账号不进 URL）',
    !/wm: watermark/.test(read('server/modules/material.routes.mjs')) && !/q\.get\(\x27wm\x27\)/.test(read('web/js/preview.js')));
  /* O1：内嵌预览时 Esc 不许把评分页一起退掉 */
  ok('Esc 只在独立窗口 history.back()，内嵌时改为通知父页关闭',
    /window\.top === window\.self/.test(read('web/js/preview.js')) && /grs-preview-close/.test(read('web/js/ui.js')));
  /* G11：锁定文案跟配置走 */
  ok('锁定提示的分钟数取自 config，不再写死 15',
    /config\.auth\.lockMinutes/.test(read('server/modules/auth.routes.mjs')) && !/已锁定 15 分钟/.test(read('server/modules/auth.routes.mjs')));
  /* G9：两个"能改但没人用"的参数已退役 */
  const paramsSrc = read('server/lib/params.mjs');
  ok('附件字数上限 / 特等奖年限下限已从参数表退役并登记待清理',
    !/key: \x27annex_report_max_chars\x27/.test(paramsSrc) && !/key: \x27practice_years_min_high\x27/.test(paramsSrc)
    && /RETIRED_PARAM_KEYS[\s\S]*annex_report_max_chars[\s\S]*practice_years_min_high/.test(paramsSrc));
  /* O8：建表脚本的备份保留默认值与 config 一致 */
  ok('schema 里 backup_plan.keep 的默认值与出厂默认（3 份）对齐',
    /keep\s+INTEGER NOT NULL DEFAULT 3/.test(read('db/schema.sqlite.sql')));
  /* #118：新建届次的单材料默认上限提到 300MB。真正容易做错的是"只改届次参数"——
     multer 的 fileSize 取的是 config.storage.maxBytes，它仍是 50MB 的话，300MB 的文件
     在传输层就被挡下，届次参数那道判断根本轮不到执行，而且报错文案还指向材料通道上限，看不出来差在哪。 */
  const { PARAM_PRESETS } = await import('../server/lib/params.mjs');
  const presetMb = Number(PARAM_PRESETS['校级'].material_max_mb);
  const transportMb = config.storage.maxBytes / 1048576;
  ok('新建届次写入的单材料默认上限是 300MB（且仍是"按模板落库"的唯一出处）', presetMb === 300, `${presetMb}MB`);
  ok('传输层 UPLOAD_MAX_BYTES 不低于届次默认上限，两个数一起才决定"能不能传上来"',
    transportMb >= presetMb, `UPLOAD_MAX_BYTES ${transportMb}MB vs 届次默认 ${presetMb}MB`);
  ok('两处默认值在文档里也是同一个口径（运行与部署 / .env.example 不再写 52428800）',
    !/52428800/.test(read('.env.example')) && !/52428800/.test(read('docs/04-运行与部署.md'))
    && /300MB/.test(read('docs/04-运行与部署.md')));
}

/* =====================================================================
 * B. 端到端：截止闸、完成人双源、幂等回放、锁定明细、删除清理、参数校验
 * ===================================================================== */
const BASE = `http://127.0.0.1:${process.env.PORT || 8788}`;
const TAG = String(Date.now()).slice(-6);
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

const admin = client();
const expert = client();
const expert2 = client();
const login = await admin.json('/api/auth/login', { method: 'POST', body: { login_name: 'admin', password: ADMIN_PW } });
ok('管理员登录', login.status === 200, String(login.status));

/* 开始时间放在过去：B1 要把截止时刻挪到"今天一分钟前"，若开始时间在 2098 年，
   届次自身的"截止必须晚于开始"会先把这次改动挡掉，测试就跑不到要跑的那一步。 */
const created = await admin.json('/api/batches', { method: 'POST', body: {
  year: 2098, code: `XCHK${TAG}`, name: `交叉检查验收 ${TAG}`, level: '校级',
  review_start: '2026-01-05T09:00', review_end: '2098-12-05T18:00' } });
const batchId = created.data?.id || '';
ok('创建一次性届次', !!batchId, batchId);
if (!batchId) { console.log('无法继续：届次创建失败'); process.exit(1); }
process.on('exit', () => { dropBatch(batchId); });

head('B0. 写入侧形态：界面交来 T 形态，落库必须是空格形态（S1 的源头）');
{
  const b = sql(r => r.prepare('SELECT review_start, review_end FROM batch WHERE id = ?').get(batchId));
  ok('落库的 review_start/review_end 不含 T（与 nowStr 同族，字典序即时间序）',
    !String(b.review_start).includes('T') && !String(b.review_end).includes('T'), `${b.review_start} / ${b.review_end}`);
  const patch = await admin.json(`/api/batches/${batchId}`, { method: 'PATCH', body: { review_end: '2098-12-06T20:30' } });
  const b2 = sql(r => r.prepare('SELECT review_end FROM batch WHERE id = ?').get(batchId));
  ok('PATCH 同样归一（2098-12-06 20:30）', patch.status === 200 && b2.review_end === '2098-12-06 20:30', b2.review_end);
  await admin.json(`/api/batches/${batchId}`, { method: 'PATCH', body: { review_end: '2098-12-05T18:00' } });
}

await admin.json(`/api/batches/${batchId}/params`, { method: 'PUT', body: { params: {
  group_min_projects: 1, group_max_projects: 20, member_max: 10, unit_max: 5, title_max_chars: 60,
  practice_years_min: 1, summary_strategy: 'plain_avg', disc_min_samples: 4 } } });
const tpls = await admin.json(`/api/batches/${batchId}/templates`);
const tplId = (tpls.data.templates || [])[0]?.id;
await admin.json(`/api/batches/${batchId}/templates/${tplId}/activate`, { method: 'POST', body: {} });

const G = `交叉检查组${TAG}`;
const U1 = '某某大学电子工程学院', U2 = '某某大学空间科学与技术学院';
const imp = await admin.form('/api/projects/import', (() => {
  const fd = new FormData();
  fd.append('file', new Blob([wbOf([
    [401, `${TAG}面向卓越工程师的协同培养`, 1, '张三', U1, '05', G],
    [402, `${TAG}空天领域实践育人平台`, 1, '李四', U2, '02', G],
  ])], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'x.xlsx');
  fd.append('batch_id', batchId);
  return fd;
})());
ok('导入两项评审对象并自动建组归组', imp.status === 200 && Number(imp.data?.imported) === 2, `imported=${imp.data?.imported} skipped=${imp.data?.skipped}`);
const projList = await admin.json(`/api/projects?batch_id=${batchId}`);
const bySeq = Object.fromEntries((projList.data.projects || []).map(p => [p.recommend_seq, p]));
const gid = (await admin.json(`/api/groups?batch_id=${batchId}`)).data.groups.find(g => g.name === G)?.id;

const expertPwds = {};
const mkExpert = async (loginName, name, org) => {
  const r = await admin.json('/api/experts', { method: 'POST', body: { login_name: loginName, name, org_name: org } });
  expertPwds[loginName] = r.data?.initial_password;
  return r.data?.id || null;
};
const e1 = await mkExpert(`xc_e1_${TAG}`, '王建国', '清华大学教务处');
const e2 = await mkExpert(`xc_e2_${TAG}`, '赵文华', '北京航空航天大学教务处');
/* e3 / e4 不在评委名单里：B2 要测"刚被写进完成人名单的那位专家"、B3 要测"从没被派发过的一对"，
   复用名单内的专家会被「已被分配到该评审对象」抢先 409，测不到真正要验的那一步。 */
const e3 = await mkExpert(`xc_e3_${TAG}`, '孙文华', '南京大学');
const e4 = await mkExpert(`xc_e4_${TAG}`, '专家丁', '哈尔滨工业大学');
process.on('exit', () => { dropAccounts([e1, e2, e3, e4]); });
ok('建四位专家', !!e1 && !!e2 && !!e3 && !!e4);
const panel = await admin.json(`/api/assign/groups/${gid}/experts`, { method: 'PUT', body: { expert_ids: [e1, e2] } });
ok('配好本组评委名单', panel.status === 200, String(panel.status));
const cm = await admin.form('/api/projects/import-materials/commit', (() => {
  const fd = new FormData();
  fd.append('file', new Blob([zipOf([[U1, String(401), 'a'], [U2, String(402), 'b']])], { type: 'application/zip' }), 'm.zip');
  fd.append('batch_id', batchId);
  return fd;
})());
ok('两份材料挂接齐备', cm.status === 200 && Number(cm.data?.stats?.versions_added ?? cm.data?.versions_added ?? 0) >= 4, `versions=${JSON.stringify(cm.data?.stats ?? cm.data)}`);
const sync = await admin.json('/api/assign/by-group', { method: 'POST', body: { batch_id: batchId } });
ok('按组派发成功', sync.status === 200 && sync.data.assigned >= 2, `assigned=${sync.data?.assigned} skipped=${sync.data?.skipped}`);
const tasks = (await admin.json(`/api/assign/tasks?batch_id=${batchId}`)).data.tasks || [];
const tid = t => t?.id || t?.task_id;   /* /api/assign/tasks 的行主键叫 id，收回接口返回的才叫 task_id */
  const taskE1 = tasks.find(t => t.expert_id === e1 && Number(t.recommend_seq) === 401);
const el = await expert.json('/api/auth/login', { method: 'POST', body: { login_name: `xc_e1_${TAG}`, password: expertPwds[`xc_e1_${TAG}`] } });
ok('专家登录（首登改密前即可用）', el.status === 200 && el.data?.user?.must_change_pwd === true, String(el.status));
const el2 = await expert2.json('/api/auth/login', { method: 'POST', body: { login_name: `xc_e2_${TAG}`, password: expertPwds[`xc_e2_${TAG}`] } });
ok('第二位专家登录', el2.status === 200, String(el2.status));

head('B1. 截止当天：三道闸必须当场拦下（S1）');
{
  const mins = s => { const d = new Date(Date.now() + s * 60000); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`; };
  const setEnd = async v => admin.json(`/api/batches/${batchId}`, { method: 'PATCH', body: { review_end: v } });

  const draft = await expert.json(`/api/review/task/${tid(taskE1)}/draft`, { method: 'PUT', body: { draft: { total_score: 88 } } });
  ok('未到期：草稿可存', draft.status === 200, String(draft.status));
  const sub = await expert.json(`/api/review/task/${tid(taskE1)}/submit`, { method: 'POST', body: { total_score: 88, overall_opinion: '交叉检查' } });
  ok('未到期：可正式提交', sub.status === 200, String(sub.status));
  const okBefore = await setEnd(mins(-1));
  const stored = sql(r => r.prepare('SELECT review_end FROM batch WHERE id = ?').get(batchId)).review_end;
  ok('把截止挪到"今天、一分钟前"确实写进去了（否则下面全在测另一件事）',
    okBefore.status === 200 && !String(stored).includes('T') && deadlinePassed(stored), `${okBefore.status} ${stored} ${okBefore.data?.message || ''}`);

  const task2 = tasks.find(t => t.expert_id === e2 && Number(t.recommend_seq) === 402);
  const expiredDraft = await expert2.json(`/api/review/task/${tid(task2)}/draft`, { method: 'PUT', body: { draft: { total_score: 90 } } });
  ok('截止已过 1 分钟：存草稿 409（不是顺延到当天 23:59）',
    expiredDraft.status === 409 && /截止/.test(String(expiredDraft.data?.message || '')), `${expiredDraft.status} ${expiredDraft.data?.message || ''}`);
  const expiredSub = await expert2.json(`/api/review/task/${tid(task2)}/submit`, { method: 'POST', body: { total_score: 77, overall_opinion: 'x' } });
  ok('截止已过 1 分钟：提交 409', expiredSub.status === 409 && /截止/.test(String(expiredSub.data?.message || '')), `${expiredSub.status} ${expiredSub.data?.message || ''}`);
  const expiredNote = await expert.json(`/api/review/task/${tid(taskE1)}/note`, { method: 'PUT', body: { note: '截止后不该还能写' } });
  ok('截止已过 1 分钟：便签 409（便签走独立接口，同样受截止约束）',
    expiredNote.status === 409 && /截止/.test(String(expiredNote.data?.message || '')), `${expiredNote.status} ${expiredNote.data?.message || ''}`);
  const expiredWd = await expert.json(`/api/review/task/${tid(taskE1)}/withdraw`, { method: 'POST', body: { reason: '截止后想撤回' } });
  ok('截止已过 1 分钟：撤回 409', expiredWd.status === 409 && /截止/.test(String(expiredWd.data?.message || '')), `${expiredWd.status} ${expiredWd.data?.message || ''}`);
  const list = await expert2.json(`/api/review/tasks?batch_id=${batchId}`);
  ok('待评列表把逾期算出来了（overdue ≥ 1）', Number(list.data?.overdue || 0) >= 1, `overdue=${list.data?.overdue}`);
  const dash = await admin.json(`/api/dashboard?batch_id=${batchId}`);
  ok('看板"已逾期"判定同步生效', dash.data?.late?.expired === true, JSON.stringify(dash.data?.late?.expired));

  await setEnd(mins(30));
  const back = await expert2.json(`/api/review/task/${tid(task2)}/draft`, { method: 'PUT', body: { draft: { total_score: 88 } } });
  ok('把截止挪回 30 分钟后：草稿照样能存（闸门没有被焊死）', back.status === 200, `${back.status} ${back.data?.message || ''}`);
  const list2 = await expert2.json(`/api/review/tasks?batch_id=${batchId}`);
  ok('未到期时逾期数为 0', Number(list2.data?.overdue || 0) === 0, `overdue=${list2.data?.overdue}`);
}

head('B2. 完成人改了，回避判定必须跟着改（S2）');
{
  /* 402 的完成人原本是「李四」；把 401 的完成人改成含专家赵文华，再把赵派给 401 —— 必须被 A 类挡下 */
  const patch = await admin.json(`/api/projects/${bySeq[401].id}`, { method: 'PATCH', body: { members_text: '张三、孙文华' } });
  ok('PATCH 基本信息：完成人改为「张三、孙文华」', patch.status === 200, String(patch.status));
  const rows = sql(r => r.prepare('SELECT ordinal, name FROM project_member WHERE project_id = ? ORDER BY ordinal').all(bySeq[401].id));
  ok('project_member 明细行按姓名串对齐（母表改一次，子表不再留旧名单）',
    rows.map(x => x.name).join('、') === '张三、孙文华', JSON.stringify(rows));
  const assign = await admin.json('/api/assign/one', { method: 'POST', body: { batch_id: batchId, project_id: bySeq[401].id, expert_id: e3 } });
  ok('把「刚被写进完成人名单」的专家派给该评审对象 → 409 回避（修复前这一步会成功）',
    assign.status === 409 && /完成人之一|回避/.test(String(assign.data?.message || '')), `${assign.status} ${assign.data?.message || ''}`);
  const shrink = await admin.json(`/api/projects/${bySeq[401].id}`, { method: 'PATCH', body: { members_text: '张三' } });
  const rows2 = sql(r => r.prepare('SELECT name FROM project_member WHERE project_id = ? ORDER BY ordinal').all(bySeq[401].id));
  ok('名单缩短时多出来的明细行一并删掉（不留幽灵完成人）',
    shrink.status === 200 && rows2.map(x => x.name).join('、') === '张三', JSON.stringify(rows2));
}

head('B3. 同一个 X-Request-Id 打不同接口必须明确冲突，不能覆盖原请求（S3）');
{
  const rid = `cross-${TAG}`;
  const one = await admin.json('/api/assign/one', { method: 'POST',
    body: { batch_id: batchId, project_id: bySeq[402].id, expert_id: e4 }, headers: { 'X-Request-Id': rid } });
  ok('① 用该请求号做一次单条分配', one.status === 200 && !!one.data?.task_id, `${one.status} ${one.data?.message || ''}`);
  const newTaskId = one.data?.task_id || '';
  const conflict = await admin.json('/api/assign/recall', { method: 'POST',
    body: { project_id: bySeq[402].id, task_ids: [newTaskId], reason: '交叉检查：验证 scope 冲突' }, headers: { 'X-Request-Id': rid } });
  ok('② 同一请求号换接口 → 409，不回放也不覆盖原记录',
    conflict.status === 409 && conflict.data?.error === 'IDEMPOTENCY_SCOPE_CONFLICT', `${conflict.status} ${conflict.data?.error || ''}`);
  const still = sql(r => r.prepare('SELECT active_key FROM assign_task WHERE id = ?').get(newTaskId));
  ok('③ 冲突请求没有改动原任务', !!still && !!still.active_key, JSON.stringify(still));
  const recall = await admin.json('/api/assign/recall', { method: 'POST',
    body: { project_id: bySeq[402].id, task_ids: [newTaskId], reason: '交叉检查：用新请求号真正收回' }, headers: { 'X-Request-Id': `${rid}-recall` } });
  ok('④ 换新请求号后收回真的执行', recall.status === 200 && (recall.data?.recalled || []).length === 1,
    `${recall.status} ${JSON.stringify(recall.data?.recalled || recall.data?.message)}`);
  /* ⑤ 幂等本身没被改坏：另一个请求号、同一路径连打两次 → 第二次回放。 */
  const rid2 = `cross2-${TAG}`;
  const first = await admin.json('/api/assign/one', { method: 'POST',
    body: { batch_id: batchId, project_id: bySeq[401].id, expert_id: e4 }, headers: { 'X-Request-Id': rid2 } });
  const replay = await admin.json('/api/assign/one', { method: 'POST',
    body: { batch_id: batchId, project_id: bySeq[401].id, expert_id: e4 }, headers: { 'X-Request-Id': rid2 } });
  ok('⑤ 同请求号 + 同路径仍回放（幂等本身没被改坏）',
    first.status === 200 && replay.status === 200 && replay.data?.replayed === true && replay.data?.task_id === first.data?.task_id,
    `${first.status}/${replay.status} replayed=${replay.data?.replayed}`);
}

head('B4. 汇总锁定后不得再改完成人/完成单位明细（G2）');
{
  sql(r => r.prepare("UPDATE project SET status = 'summarized' WHERE id = ?").run(bySeq[401].id));
  const m = await admin.json(`/api/projects/${bySeq[401].id}/members`, { method: 'PUT', body: { members: [{ name: '张三' }] } });
  ok('PUT /:id/members 在锁定态被拒并给中文原因', m.status === 409 && /锁定/.test(String(m.data?.message || '')), `${m.status} ${m.data?.message || ''}`);
  const u = await admin.json(`/api/projects/${bySeq[401].id}/units`, { method: 'PUT', body: { units: [{ name: U1 }] } });
  ok('PUT /:id/units 同口径被拒', u.status === 409, `${u.status} ${u.data?.message || ''}`);
  const p = await admin.json(`/api/projects/${bySeq[401].id}`, { method: 'PATCH', body: { title: '锁定后改名' } });
  ok('基本信息同口径仍被拒（三条路一致）', p.status === 409, `${p.status}`);
  sql(r => r.prepare("UPDATE project SET status = 'imported' WHERE id = ?").run(bySeq[401].id));
}

head('B5. 删除评审对象要连存储对象一起收（G3）');
{
  /* 新建一项"没派发过、没任务"的评审对象并挂一份材料：删除接口只允许这种状态，
     而本段要验的是删完之后盘上不留孤儿文件。 */
  const mk = await admin.json('/api/projects', { method: 'POST', body: {
    batch_id: batchId, recommend_seq: 403, title: `${TAG}待删除的一项`, category_code: '05',
    members_text: '王五', first_member_name: '王五', recommend_unit: '东南大学', member_units: '东南大学',
    practice_years: 3, is_reform_outcome: 0 } });
  const pid = mk.data?.id;
  ok('手工新建一项可删除的评审对象', mk.status === 200 && !!pid, `${mk.status} ${mk.data?.message || ''}`);
  const mat = await admin.json('/api/materials', { method: 'POST', body: { project_id: pid, kind: 'application', name: '教学成果奖申报书' } });
  const mid = mat.data?.material?.id;
  const up = await admin.form(`/api/materials/${mid}/versions`, (() => {
    const fd = new FormData(); fd.append('file', new Blob([pdf('todelete')], { type: 'application/pdf' }), '申报书.pdf'); return fd;
  })());
  const keys = sql(r => r.prepare('SELECT storage_key, preview_key FROM material_version WHERE project_id = ?').all(pid));
  const paths = keys.map(v => v.storage_key).filter(Boolean).map(k => path.join(config.storage.dir, k));
  ok('上传成功且文件确实在盘上', up.status === 200 && paths.length > 0 && paths.every(p => fs.existsSync(p)), `${paths.length} 个文件`);
  const del = await admin.json(`/api/projects/${pid}`, { method: 'DELETE' });
  ok('未派发评分的评审对象可删除', del.status === 200, `${del.status} ${del.data?.message || ''}`);
  ok('响应回报清理了几个对象', Number(del.data?.files_removed || 0) >= paths.length, `files_removed=${del.data?.files_removed} / 期望≥${paths.length}`);
  ok('存储目录里不再留下无人引用的孤儿文件', paths.every(p => !fs.existsSync(p)), paths.filter(p => fs.existsSync(p)).join(','));
}

head('B6. 参数页与上传上限的诚实性（G9 / O10）');
{
  const defs = await admin.json('/api/batches/param-defs');
  const keys = (defs.data.groups || []).flatMap(g => g.items.map(i => i.key));
  ok('退役参数不再出现在界面上要填的清单里',
    !keys.includes('annex_report_max_chars') && !keys.includes('practice_years_min_high'), keys.length + ' 项');
  const mat2 = await admin.json('/api/materials', { method: 'POST', body: { project_id: bySeq[401].id, kind: 'annex', name: '教学成果奖申报书附件' } });
  const mid2 = mat2.data?.material?.id;
  const uploadOnce = () => admin.form(`/api/materials/${mid2}/versions`, (() => {
    const fd = new FormData(); fd.append('file', new Blob([pdf('lim')], { type: 'application/pdf' }), '附件.pdf'); return fd;
  })());
  /* 直接写一个 0 进库，模拟"管理员把上限填成 0（想表达不限制）"或老库里存着 0 */
  sql(r => r.prepare("INSERT INTO batch_param (batch_id, param_key, value_type, param_value) VALUES (?, 'material_max_mb', 'int', '0') ON CONFLICT(batch_id, param_key) DO UPDATE SET param_value = '0'").run(batchId));
  const up0 = await uploadOnce();
  ok('上限填 0 时不再静默按出厂默认放行，而是当场给可操作的中文原因',
    up0.status === 400 && /material_max_mb|单材料大小上限/.test(String(up0.data?.message || '')), `${up0.status} ${up0.data?.message || ''}`);
  sql(r => r.prepare("UPDATE batch_param SET param_value = '50' WHERE batch_id = ? AND param_key = 'material_max_mb'").run(batchId));
  const upOk = await uploadOnce();
  ok('改回正常值后上传照常成功（没有把闸门焊死）', upOk.status === 200, `${upOk.status} ${upOk.data?.message || ''}`);
}

head('B7. 2026-10-22 交叉复核：幂等要认请求体、缓存要认内容、RAR 不许留逃生口');
{
  /* ---- #4 同请求号 + 同路径 + **不同请求体** → 明确 409，原请求仍可重试 ---- */
  const e5 = await mkExpert(`xc_e5_${TAG}`, '专家戊', '复旦大学');
  process.on('exit', () => { dropAccounts([e5]); });
  const ridBody = `cross-body-${TAG}`;
  const b1 = await admin.json('/api/assign/one', { method: 'POST',
    body: { batch_id: batchId, project_id: bySeq[402].id, expert_id: e4 }, headers: { 'X-Request-Id': ridBody } });
  ok('B7① 先用该请求号把 402 派给 e4', b1.status === 200 && !!b1.data?.task_id, `${b1.status} ${b1.data?.message || ''}`);
  const b2 = await admin.json('/api/assign/one', { method: 'POST',
    body: { batch_id: batchId, project_id: bySeq[402].id, expert_id: e5 }, headers: { 'X-Request-Id': ridBody } });
  const e5Task = sql(r => r.prepare('SELECT id FROM assign_task WHERE project_id = ? AND expert_id = ? AND active_key IS NOT NULL')
    .get(bySeq[402].id, e5));
  ok('B7② 同一请求号换了请求体 → 明确 409，且没有派出第二位专家',
    b2.status === 409 && b2.data?.error === 'IDEMPOTENCY_SCOPE_CONFLICT' && !e5Task,
    `${b2.status} 库里有任务=${!!e5Task}`);
  const b3 = await admin.json('/api/assign/one', { method: 'POST',
    body: { batch_id: batchId, project_id: bySeq[402].id, expert_id: e4 }, headers: { 'X-Request-Id': ridBody } });
  ok('B7③ 同请求号 + 原请求体仍可回放',
    b3.status === 200 && b3.data?.replayed === true && b3.data?.task_id === b1.data?.task_id,
    `${b3.status} replayed=${b3.data?.replayed}`);

  /* ---- #3 等长替换之后，缓存用的内容指纹必须跟着变 ----
     `replaceCurrentVersion`（批量导入的同名覆盖）复用的是同一行 material_version：
     version_id 不变、字节数只要恰好相同，旧缓存键（查看人+版本+字节数）就一模一样，
     浏览器会一直端出旧那份文件。这里按覆盖动作的真实效果改 storage_key 再取一次票据。 */
  const ver = sql(r => r.prepare('SELECT id, storage_key FROM material_version WHERE project_id = ? ORDER BY created_at LIMIT 1')
    .get(bySeq[401].id));
  const tagOf = async () => (await admin.json(`/api/materials/versions/${ver.id}/preview-token`)).data?.content_tag;
  const t1 = await tagOf();
  sql(r => r.prepare("UPDATE material_version SET storage_key = storage_key || '-replaced' WHERE id = ?").run(ver.id));
  const t2 = await tagOf();
  sql(r => r.prepare('UPDATE material_version SET storage_key = ? WHERE id = ?').run(ver.storage_key, ver.id));
  const t3 = await tagOf();
  ok('B7④ 同一版本换了存储键（等长覆盖的真实效果）→ 内容指纹跟着变',
    !!t1 && !!t2 && t1 !== t2, `${t1} → ${t2}`);
  ok('B7⑤ 键还原后指纹回到原值：它是内容的函数，不是每次随机（否则缓存永远命中不了）',
    t3 === t1, `${t3}`);
  const cacheSrc = read('web/js/material-cache.js');
  ok('B7⑥ 前端缓存键改用内容指纹，不再拿字节数当内容标识',
    /keyOf[^)]*hash/.test(cacheSrc.replace(/\n/g, ' ')) && /\$\{viewer \|\| \x27\x27\}/.test(cacheSrc)
    && /h\$\{hash\}/.test(cacheSrc), '');
  ok('B7⑦ 预览页把服务端下发的 content_tag 传进缓存键（两侧必须同时改，缺一边等于没改）',
    /content_tag/.test(read('web/js/preview.js')) && /hash: cache\?\.hash/.test(read('web/js/preview.js')), '');

  /* ---- #1 RAR 外部命令逃生口已撤除：既有代码里，也在启动判据里 ---- */
  const arch = read('server/lib/archive.mjs');
  ok('B7⑧ 解压入口不再有任何"改调系统命令"的分支（rarCmd 已从配置与代码里一并撤掉）',
    !/\brarCmd\b/.test(arch) && !/\brarCmd\b/.test(read('server/config.mjs')), '');
  ok('B7⑨ 开源版本已整体移除 RAR 解压链路：依赖与子进程解压器都不在了，入口只保留"识别即拒"',
    !/from 'node-unrar-js'/.test(read('server/lib/archive.mjs'))
    && !fs.existsSync(path.join(ROOT, 'server/lib/rar-extract-child.mjs'))
    && !/node-unrar-js/.test(read('package.json'))
    && /rarUnsupported/.test(read('server/lib/archive.mjs')), '');
  ok('B7⑩ 自解压包（MZ 头）有专门的中文提示，不再与"包坏了"混成一句',
    /自解压/.test(arch), '');
  const probe = path.join(os.tmpdir(), `grs-rarcmd-probe-${TAG}.mjs`);
  fs.writeFileSync(probe, `await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'server', 'config.mjs')).href)});\nconsole.log('ALLOWED');\n`);
  const spawnCfg = value => spawnSync(process.execPath, [probe],
    { encoding: 'utf8', env: { ...process.env, ...(value === null ? {} : { RAR_EXTRACT_CMD: value }) } });
  const rejected = spawnCfg('7z');
  ok('B7⑪ 老 .env 里还留着 RAR_EXTRACT_CMD 时**拒绝启动**并说明原因（不静默忽略）',
    rejected.status !== 0 && /已移除/.test(String(rejected.stderr)) && !/ALLOWED/.test(String(rejected.stdout)),
    String(rejected.stderr || '').split(/\r?\n/).slice(-2).join(' '));
  const accepted = spawnCfg(null);
  ok('B7⑫ 没设这一行时配置照常加载（撤的是逃生口，不是 RAR 支持）',
    accepted.status === 0 && /ALLOWED/.test(String(accepted.stdout)), String(accepted.stderr || '').slice(0, 120));
  fs.rmSync(probe, { force: true });

  /* ---- #12 结果写不回不许把已成功的业务变成 500 ---- */
  const http = read('server/lib/http.mjs');
  ok('B7⑬ saveResult 失败时撤占位 + 记日志，但仍把成功答复返回给客户端',
    /try \{\s*\n?\s*await saveResult/.test(http.replace(/\r/g, ''))
    && /catch \(e\) \{\s*\n?\s*await db\.run\('DELETE FROM idempotency_key/.test(http.replace(/\r/g, '')), '');
}

/* =====================================================================
 * B8. 2026-10-22 第四份外部报告 T1：前端发请求号的每一条写接口，后端必须真的消费
 *     T1 报的是 grid/submit 一条，顺着 api.idem 的调用点全查之后发现这是一类问题，
 *     所以这里的锁不是"某一条路由包了没包"，而是**把两侧对齐关系本身钉住**：
 *     以后新增一条 api.idem 调用而忘记包装，或者把包装删掉，这条立刻红。
 * ===================================================================== */
head('B8. 前端 api.idem 的每条路径都必须命中一条带 idempotent() 的后端路由（T1 的对称性锁）');
{
  /* ① 采集前端调用点（注释先去掉，免得文档里的例子被当成真调用） */
  const stripJs = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const idemCalls = [];
  const walk = d => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) { if (f.name !== 'vendor') walk(p); continue; }
      if (!p.endsWith('.js')) continue;
      const src = stripJs(fs.readFileSync(p, 'utf8'));
      for (const m of src.matchAll(/api\.idem\(\s*(['"`])([^'"`]+)\1/g)) {
        idemCalls.push({ file: path.relative(ROOT, p).replace(/\\/g, '/'), raw: m[2] });
      }
    }
  };
  walk(path.join(ROOT, 'web/js'));
  /* 模板插值的那一段（id）归一成 * ，与后端 :param 同一口径比 */
  const norm = s => s.replace(/\$\{[^}]*\}/g, '*').replace(/[?].*$/, '');
  const calls = new Map();
  for (const c of idemCalls) if (!calls.has(norm(c.raw))) calls.set(norm(c.raw), c);
  ok('B8① 前端调用点采集到了（判据不许退化成空集）', calls.size >= 12, `采集到 ${calls.size} 条不同路径`);

  /* ② 服务端写路由表：挂载前缀从 app.mjs 现读，handler 取"括号配平"那一段 */
  const mounts = [...stripJs(read('server/app.mjs')).matchAll(
    /app\.use\('([^']+)',\s*\(await import\('([^']+)'\)\)\.default\)/g)]
    .map(([, prefix, rel]) => ({ prefix, file: rel.replace(/^\.\//, 'server/') }));
  const balanced = (src, openIdx) => {
    let depth = 0, q = null;
    for (let i = openIdx; i < src.length; i++) {
      const ch = src[i];
      if (q) { if (ch === '\\') { i++; continue; } if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') { depth -= 1; if (depth === 0) return src.slice(openIdx, i + 1); }
    }
    return src.slice(openIdx);
  };
  const routes = [];
  for (const m of mounts) {
    const src = stripJs(read(m.file));
    for (const d of src.matchAll(/\br\.(post|put|patch|delete)\(\s*(['"`])([^'"`]+)\2/g)) {
      routes.push({
        full: `${m.prefix}${d[3] === '/' ? '' : d[3]}`.replace(/:[A-Za-z0-9_]+/g, '*'),
        method: d[1], wrapped: /idempotent\(\s*req/.test(balanced(src, src.indexOf('(', d.index))), file: m.file,
      });
    }
  }
  ok('B8② 后端写路由表采集到了（同一份判据要能扫出两侧，扫不出就等于没测）', routes.length >= 40, `采集到 ${routes.length} 条写路由`);

  /* ③ 探针自证：同一套扫描喂给它一段"前一条包了、后一条没包"的假源码，必须逐条分辨出来。
        没有这一条，④ 有可能只是"整个文件里出现过 idempotent"带来的假绿。 */
  const fake = "r.post('/a', h(async (req, res) => { const o = await idempotent(req, async () => 1); ok(res, o); }));\n"
    + "r.post('/b', h(async (req, res) => { ok(res, { n: 1 }); }));\n";
  const probe = [...fake.matchAll(/\br\.(post)\(\s*(['"`])([^'"`]+)\2/g)]
    .map(d => ({ p: d[3], w: /idempotent\(\s*req/.test(balanced(fake, fake.indexOf('(', d.index))) }));
  ok('B8③ 判据能逐条分辨"这条包了 / 那条没包"（不是按文件一刀切）',
    probe.length === 2 && probe[0].p === '/a' && probe[0].w === true && probe[1].p === '/b' && probe[1].w === false,
    probe.map(x => `${x.p}=${x.w}`).join(' '));

  /* ④ 正题：每一条 api.idem 调用都得命中一条被包装的路由；豁免只允许"只读试算"那类，
        且豁免项必须现在真的存在（前端撤掉调用之后，豁免清单留着也算红）。
        /api/summary/dry-run 刻意不包：它明确"试算不生成快照、不写库"，与三条导入 preview 同一口径
        ——预览类接口的价值就是反映**当下**数据，缓存一份旧试算比"重算一遍"更坏。 */
  const EXEMPT = new Map([['/api/summary/dry-run', '只读试算，与三条导入 preview 同一口径：不包，免得回放一份旧试算']]);
  const matched = [...calls.keys()].map(p => ({ call: p, hits: routes.filter(rt => rt.full === p && rt.method === 'post') }))
    .filter(x => x.hits.length);
  ok('B8④ 每条 api.idem 都能在后端找到对应的 POST 路由（前端不许打不存在的接口）',
    matched.length === calls.size,
    [...calls.keys()].filter(k => !matched.find(m => m.call === k)).join(' | ') || `${matched.length} 条全部命中`);
  const uncovered = matched.filter(x => !x.hits.some(h => h.wrapped) && !EXEMPT.has(x.call));
  ok('B8⑤ 每条命中的路由都真的消费 X-Request-Id（除豁免清单里的只读试算）',
    uncovered.length === 0, uncovered.map(x => x.call).join(' | ') || `已包 ${matched.filter(x => x.hits.some(h => h.wrapped)).length} 条 / 豁免 ${EXEMPT.size} 条`);
  ok('B8⑥ 豁免清单不陈旧（每条豁免现在仍被前端调用着）',
    [...EXEMPT.keys()].every(p => calls.has(p)), [...EXEMPT.keys()].filter(p => !calls.has(p)).join(' | ') || [...EXEMPT.keys()].join(' '));

  /* ⑤ 行为侧的正反对照（T1 本体）：同一请求号交同一批必须回放，改完分再交必须真执行 —— 见 robust K5b。
        这里补一条管理侧的：同一个请求号建两次届次，第二次必须是回放而不是"编号已存在"。 */
  const ridDup = `cross-dup-${TAG}`;
  const d1 = await admin.json('/api/batches', { method: 'POST', headers: { 'X-Request-Id': ridDup },
    body: { year: 2097, code: `XCDUP${TAG}`, name: `交叉检查：重放不重复建号 ${TAG}`, level: '校级' } });
  const d2 = await admin.json('/api/batches', { method: 'POST', headers: { 'X-Request-Id': ridDup },
    body: { year: 2097, code: `XCDUP${TAG}`, name: `交叉检查：重放不重复建号 ${TAG}`, level: '校级' } });
  const dupRows = sql(r => r.prepare('SELECT COUNT(*) AS c FROM batch WHERE code = ?').get(`XCDUP${TAG}`)).c;
  ok('B8⑦ 同一请求号 + 同一请求体重放：拿到同一个 id、库里只有一条（不是"编号已存在"那种假失败）',
    d1.status === 200 && d2.status === 200 && d2.data?.replayed === true
    && d1.data?.id === d2.data?.id && Number(dupRows) === 1,
    `第二次=${d2.status} 回放=${d2.data?.replayed} 同 id=${d1.data?.id === d2.data?.id} 库里有 ${dupRows} 条`);
  const d3 = await admin.json('/api/batches', { method: 'POST', headers: { 'X-Request-Id': ridDup },
    body: { year: 2097, code: `XCDUP${TAG}`, name: `交叉检查：换个请求体就是新请求 ${TAG}`, level: '校级' } });
  ok('B8⑧ 同一请求号换了请求体 → 明确幂等冲突，不覆盖原请求',
    d3.status === 409 && d3.data?.error === 'IDEMPOTENCY_SCOPE_CONFLICT',
    `${d3.status} ${d3.data?.error || ''}`);
  const dupIds = sql(r => r.prepare('SELECT id FROM batch WHERE code = ?').all(`XCDUP${TAG}`).map(x => x.id));
  process.on('exit', () => { for (const id of dupIds) dropBatch(id); });
  /* 幂等 scope 必须绑发起者账号：请求号是客户端给的、可被旁人获知，不绑账号就能跨账号回放他人结果
     （含建专家返回的初始口令）。静态锁住"scope 里有 account.id"，删掉即红。 */
  ok('B8⑨ 幂等 scope 并入发起者账号（跨账号同请求号不得回放他人结果）',
    /@\$\{req\.account\?\.id \|\| 'anon'\}/.test(read('server/lib/http.mjs')));
}

head('C. 2026-12-01 第三方交叉复核：写入截断、留痕分页、停用口径、域字典补全');
{
  /* C1 名称超长必须报错，不能静默裁到 120 字（表 CHECK 限 120，导入通道按同一口径判行）。
     先把本届次「名称字数上限」抬到 120：否则 35 字的届次参数闸门会先挡下来，测不到真正要测的那一刀。 */
  await admin.json(`/api/batches/${batchId}/params`, { method: 'PUT', body: { title_max_chars: 120 } });
  const long = '长'.repeat(130);
  const p1 = await admin.json('/api/projects', { method: 'POST', body: { batch_id: batchId, title: '术语回归探针', recommend_seq: 991, category_code: '14' } });
  const pid = p1.data?.id || '';
  ok('C1① 建一项评审对象用于回归', p1.status === 200 && !!pid, String(p1.status));
  const tooLong = await admin.json(`/api/projects/${pid}`, { method: 'PATCH', body: { title: long } });
  ok('C1② 名称超过 120 字被明确拒绝（原先静默截断）', tooLong.status === 400, `${tooLong.status} ${(tooLong.data?.message || '').slice(0, 40)}`);
  const still = await admin.json(`/api/projects/${pid}`);
  ok('C1③ 被拒后原名称一字未改', still.data?.project?.title === '术语回归探针', String(still.data?.project?.title).slice(0, 30));
  const okRename = await admin.json(`/api/projects/${pid}`, { method: 'PATCH', body: { title: '长'.repeat(120) } });
  const back = await admin.json(`/api/projects/${pid}`);
  ok('C1④ 恰好 120 字可保存', okRename.status === 200 && (back.data?.project?.title || '').length === 120,
    `${okRename.status} ${(back.data?.project?.title || '').length} 字 ${(okRename.data?.message || '').slice(0, 40)}`);

  /* C2 单对象留痕分页：total 必须是全量，page/size 必须真的切片（界面靠 total 显示"共 N 条"）。 */
  await admin.json(`/api/projects/${pid}`, { method: 'PATCH', body: { members_text: '张三、李四' } });
  await admin.json(`/api/projects/${pid}`, { method: 'PATCH', body: { members_text: '张三、李四、王五' } });
  const t1 = await admin.json(`/api/audit/trace/project/${pid}?page=1&size=1`);
  const t2 = await admin.json(`/api/audit/trace/project/${pid}?page=2&size=1`);
  const total = Number(t1.data?.total || 0);
  ok('C2① 留痕接口回读 total 与分页', t1.status === 200 && total >= 3 && (t1.data.trace || []).length === 1, `total=${total} 页内 ${(t1.data?.trace || []).length}`);
  ok('C2② 第二页与第一页不是同一条（前端才能"加载更早"）',
    (t2.data?.trace || []).length === 1 && t2.data.trace[0].id !== t1.data.trace[0].id,
    `${t1.data?.trace?.[0]?.id || '—'} / ${t2.data?.trace?.[0]?.id || '—'}`);

  /* C3 停用闸门的口径：列表要下发全局未完成任务数，否则选了届次时界面给不出"强制停用"，用户卡死。 */
  const experts = await admin.json('/api/experts?page=1&size=5');
  const row = (experts.data?.experts || [])[0] || {};
  ok('C3① 专家列表带 open_count（全局未完成任务数）', experts.status === 200 && Object.prototype.hasOwnProperty.call(row, 'open_count'),
    `字段=${Object.keys(row).includes('open_count') ? 'open_count' : '无'}`);

  /* C4 域字典补全：阶段类型/评分方式/材料大类 other 必须由服务端一处下发，界面不再各写一份。 */
  const dom = await admin.json('/api/meta/domain');
  const d = dom.data?.domain || {};
  ok('C4① 域字典含 stage_kind', Object.keys(d.stage_kind?.values || {}).join(',') === 'qualification,review,vote,confirmation,other',
    Object.keys(d.stage_kind?.values || {}).join(','));
  ok('C4② 域字典含 response_mode', Object.keys(d.response_mode?.values || {}).join(',') === 'total_only,indicator,qualitative',
    Object.keys(d.response_mode?.values || {}).join(','));
  ok('C4③ material_kind 补齐 other（通用类型的自定义要求落这一类）',
    d.material_kind?.values?.other === '其他材料', JSON.stringify(d.material_kind?.values || {}));

  /* C5 术语统一：服务端字典与界面兜底不得再出现"成果/申报书"作为通用称谓（legacy 成果奖通道的文件与列名除外）。 */
  const values = read('server/lib/value-sets.mjs');
  ok('C5① 材料大类文案已通用化', /application: '主材料'/.test(values) && /annex: '附件材料'/.test(values), '');
  const ui = read('web/js/domain.js');
  ok('C5② 界面兜底字典与服务端同一套材料称谓', /application: '主材料', annex: '附件材料', other: '其他材料'/.test(ui), '');
  const auditLabels = read('server/lib/audit.mjs');
  ok('C5③ 留痕对象名用「评审对象」', /project: '评审对象'/.test(auditLabels) && !/project: '成果项目'/.test(auditLabels), '');
  ok('C5④ 值域只有一份出处（界面视图不再自写枚举）',
    !/^\s*const (MATERIAL_KINDS|STAGE_KINDS|RESPONSE_MODES|SUMMARY_STRATEGIES)\s*=\s*[{[]/m.test(read('web/js/views/review-types.js')));
}

console.log(`\n交叉检查回归：${passed()} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
function passed() { return pass; }
