/**
 * 「评审组名近似拦下」专项自检（任务 #106 / 产品审视第 5 条）
 *
 * 要守住的是一件很具体的事故：汇总表最后一列「评审组」是"填了就自动建组"，
 * 于是「电子信息类」与「电子信息类组」这种笔误会被建成两个组，
 * 一个组的评审对象与评委被拆成两半，派发时才显现，且拆完很难并回去。
 * 口径（用户拍定）：判为需修正，**整份文件拦下**——只跳坏行等于放行拆组。
 *
 * 覆盖：
 *   A 单元 findNearGroup 的判与不判（含 2 字并列名不能误判）
 *   B 服务层 parseSummaryWorkbook：blocked / block_reason / 行级明细
 *   C HTTP：预览带出 blocked；正式导入 400 且零残数据；修正后放行且只建一个组
 *   D 压缩包通道：summary.group_blocked + commit 拒绝
 *   E 最后一道闸：绕过预览直接 resolveGroupId 也建不出近似组
 *   F 界面契约：预览为 blocked 时「② 正式导入」保持禁用
 *   J 导入不受本组评审对象数上限限制：超了按实际条数把上限抬上去（只抬不降、不动下限，两条导入通道同口径）
 *   K 分组上下限默认 1 / 50（需求方 2026-10-20 定）：导入建的 1 项小组派得出任务；
 *     手工归组超过上限从"硬拒"改成"要表态"（409 下发 cap_adjust → 勾选后带 group_cap_ack 重发才抬），
 *     抬上限的判据与 SQL 只在 services/group-cap.mjs 一份，撤回未分组不再把"只剩 1 项"当成低于下限
 *
 * 用法：node scripts/check-group-name-clash.mjs      （自带一次性临时库，不碰演示数据）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-clash-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'clash.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'clash-test-secret';
process.env.LOGIN_CAPTCHA = 'off';
process.env.PORT = String(19900 + (process.pid % 200));

const XLSX = await import('xlsx');
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { db, migrate, initDb, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
const { findNearGroup, resolveGroupId } = await import('../server/services/xlsx-import.mjs');

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(cfg.db.file) || !inside(cfg.storage.dir)) {
  console.error('\n\x1b[31m✗ 安全闸：库或存储不在临时目录内，已中止（db=' + cfg.db.file + '）\x1b[0m');
  process.exit(1);
}

let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log('  \x1b[32m✔\x1b[0m ' + n + (x ? ' ' + x : ''))) : (failed++, console.log('  \x1b[31m✗\x1b[0m ' + n + (x ? ' ' + x : ''))); };
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const show = v => JSON.stringify(v ?? null).slice(0, 300);
/** 剥注释再匹配源码：注释里出现的"应然写法"不算实现（与架构体检同一口径） */
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/* ================= A. 判定规则本身 ================= */
head('A. findNearGroup：什么算"像但不是同一个组"');
{
  const G = ['电子信息类', '一组', '二组', '机械类', 'A组', 'B组', '基础课部', 'A组一'];
  const hit = n => findNearGroup(n, G);
  ok('完全同名不算（那是归组，不是拆组）', hit('电子信息类') === null);
  ok('只差空白不算', findNearGroup('电子信息 类', ['电子信息类']) === null, '按去空白同键处理');
  ok('互为包含算：「电子信息类」↔「电子信息类组」', hit('电子信息类组') === '电子信息类', String(hit('电子信息类组')));
  ok('包含且带后缀算：「基础课」↔「基础课部」', findNearGroup('基础课', G) === '基础课部', String(findNearGroup('基础课', G)));
  ok('一字之差算（连 3 字名也管）：「机械类」↔「机核类」', findNearGroup('机核类', ['机械类']) === '机械类');
  ok('漏一个字算：「电子信息类」↔「电子信类」', findNearGroup('电子信类', ['电子信息类']) === '电子信息类');
  ok('多一个字算：「电子信息」↔「电子信息类」', findNearGroup('电子信息', ['电子信息类']) === '电子信息类');
  ok('两字并列不算：「一组」↔「二组」', hit('二组') === null && findNearGroup('二组', ['一组']) === null);
  ok('两字并列不算：「A组」↔「B组」', findNearGroup('B组', ['A组']) === null);
  ok('编号并列不算：「A组二」↔「A组一」是有意排的两个组', findNearGroup('A组二', ['A组一']) === null, String(findNearGroup('A组二', ['A组一'])));
  ok('编号并列不算：「信息一组」↔「信息二组」', findNearGroup('信息一组', ['信息二组']) === null);
  ok('编号并列不算：「第1组」↔「第2组」', findNearGroup('第1组', ['第2组']) === null);
  /* 用户点名的两种写法：中文序号并列与"某类+序号"并列，都必须当成两个组，不许拦 */
  ok('「第一组」↔「第二组」是两个组（用户明确要求）',
    findNearGroup('第二组', ['第一组']) === null && findNearGroup('第一组', ['第二组', '第三组']) === null,
    String(findNearGroup('第二组', ['第一组'])));
  ok('「新工科一组」↔「新工科二组」是两个组（用户明确要求）',
    findNearGroup('新工科一组', ['新工科二组', '新工科三组']) === null);
  ok('后缀是编号不算：「机械类」↔「机械类1」当作分组而不是笔误', findNearGroup('机械类1', ['机械类']) === null);
  ok('后缀是"组"字就算：「机械类」↔「机械类组」', findNearGroup('机械类组', ['机械类']) === '机械类');
  ok('编辑距离 2 不算：「电子信息类」↔「电子工程类」是两个组', findNearGroup('电子工程类', ['电子信息类']) === null);
  ok('一字之差按"宁可多问一句"处理：「机械类」↔「机电类」先拦，界面上给确认出口',
    findNearGroup('机电类', ['机械类']) === '机械类', '勾选"确实是两个组"后即可分别建组');
  ok('空名与空候选集都不判', findNearGroup('', G) === null && findNearGroup('电子信息类', []) === null && findNearGroup('电子信息类', null) === null);
  ok('命中时返回的是已有组名原文（报错要说得出改哪个）', hit('电子信息类组') === '电子信息类');
  ok('判定不受候选顺序影响（取第一个命中）', findNearGroup('电子信息类组', ['机械类', '电子信息类']) === '电子信息类');
}

/* ================= 起服务 ================= */
await initDb();
await migrate();
await bootstrap();
const { createApp } = await import('../server/app.mjs');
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
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, data: ct.includes('json') ? await res.json().catch(() => null) : await res.text().catch(() => null) };
}
const adminPost = async (p, b) => {
  const r = await api('POST', p, b);
  if (r.status !== 200) throw new Error(`${p} 失败：${r.status} ${show(r.data)}`);
  return r.data;
};
const adminPut = async (p, b) => {
  const r = await api('PUT', p, b);
  if (r.status !== 200) throw new Error(`${p} 失败：${r.status} ${show(r.data)}`);
  return r.data;
};
await adminPost('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });

/* 造表：表头与模板一致（按列名匹配，缺列即留空） */
const HEADERS = ['单位推荐序号', '推荐成果名称', '成果完成人总人数', '第一完成人姓名',
  '推荐单位（一般为成果第一完成人所在单位）', '成果参与单位', '类别代码', '实践检验期（年）', '是否为教改项目转化成果', '评审组'];
const row = (seq, title, group, extra = {}) => [seq, title, 1, extra.name || `完成人${seq}`,
  extra.unit || '某某大学电子工程学院', extra.unit || '某某大学电子工程学院', '05', 3, '否', group];
const wbOf = rows => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, ...rows]), '表格视图');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
};
const asForm = (buf, batchId, name = '表.xlsx', dryRun = '1', ack = false) => {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
  fd.append('batch_id', batchId);
  fd.append('dry_run', dryRun);
  if (ack) fd.append('group_ack', '1');
  return fd;
};

const { id: batchId } = await adminPost('/api/batches', { year: 2041, code: 'CLASH41',
  name: '2041年教学成果奖（组名近似拦下自检）', level: '校级',
  review_start: '2041-01-05T09:00', review_end: '2041-12-31T18:00' });
await adminPut(`/api/batches/${batchId}/params`, { params: { group_min_projects: 1, group_max_projects: 20,
  member_max: 10, unit_max: 5, title_max_chars: 60, practice_years_min: 1 } });
const tpls = (await api('GET', `/api/batches/${batchId}/templates`)).data.templates;
await api('POST', `/api/batches/${batchId}/templates/${tpls[0].id}/activate`, {});

const countOf = async sql => Number((await db.get(sql, [batchId]))?.c ?? -1);
const groupsNow = async () => (await db.all('SELECT name FROM review_group WHERE batch_id = ? ORDER BY created_at', [batchId])).map(r => r.name);

/* ================= B+C. 先正常导一批，库里就有了「电子信息类」 ================= */
head('B. 正常导入：同名归组与建组照旧放行');
{
  const good = wbOf([row(1, '评审对象一', '电子信息类'), row(2, '评审对象二', '电子信息类'), row(3, '评审对象三', '机械类')]);
  const pv = await api('POST', '/api/projects/import/preview', undefined, { form: asForm(good, batchId) });
  ok('干净表预览：blocked=false', pv.status === 200 && pv.data?.blocked === false, show({ b: pv.data?.blocked, n: pv.data?.near_groups }));
  const imp = await api('POST', '/api/projects/import', undefined, { form: asForm(good, batchId, '表.xlsx', '0') });
  ok('三行入库、两个组', imp.status === 200 && imp.data?.imported === 3, `imported=${imp.data?.imported} skipped=${imp.data?.skipped}`);
  const gs = await groupsNow();
  ok('按组名建出「电子信息类」「机械类」，同名两行没有建出第二个组', gs.length === 2 && gs.includes('电子信息类') && gs.includes('机械类'), gs.join(' | '));
}

head('C. 与库内已有组近似：判为需修正并整体拦下');
const clashWb = wbOf([row(10, '评审对象十', '电子信息类组'), row(11, '评审对象十一', '电子信息类组'), row(12, '评审对象十二', '电子信息类')]);
{
  const pv = await api('POST', '/api/projects/import/preview', undefined, { form: asForm(clashWb, batchId) });
  const d = pv.data || {};
  ok('预览 blocked=true', pv.status === 200 && d.blocked === true, show({ blocked: d.blocked }));
  ok('拦下原因点名两个组名，说得出"像但不是同一个"', /电子信息类组/.test(d.block_reason || '') && /电子信息类」/.test(d.block_reason || '')
    && /高度相似/.test(d.block_reason || '') && /整体拦下/.test(d.block_reason || ''), String(d.block_reason).slice(0, 90));
  ok('拦下原因给出行号，管理员知道改哪几行', /第 2、3 行|第 2 行/.test(d.block_reason || ''), String(d.block_reason).match(/第 [\d、]+ 行/)?.[0] || '');
  ok('near_groups 结构化给出对照（新名/已有名/来源/行号）',
    d.near_groups?.length === 1 && d.near_groups[0].group_name === '电子信息类组' && d.near_groups[0].similar_to === '电子信息类'
    && /本届次已有评审组/.test(d.near_groups[0].where) && d.near_groups[0].rows.join(',') === '2,3', show(d.near_groups));
  const bad = (d.rows || []).filter(r => (r.issues || []).some(x => x.field === 'group_name'));
  ok('近似行逐行标出问题字段与可执行的修改建议', bad.length === 2 && bad.every(r => r.status === 'invalid'
    && /逐字一致/.test(r.issues.find(x => x.field === 'group_name').reason)), show(bad.map(r => [r.row_no, r.status])));
  const sameRow = (d.rows || []).find(r => r.row_no === 4);
  ok('逐字相同的那一行不受牵连（只说近似行）', !!sameRow && !(sameRow.issues || []).some(x => x.field === 'group_name'),
    show(sameRow?.issues));
  ok('预览绝不写库', await countOf('SELECT COUNT(*) c FROM project WHERE batch_id = ?') === 3
    && (await groupsNow()).slice().sort().join() === ['电子信息类', '机械类'].sort().join(), (await groupsNow()).join(' | '));

  const cm = await api('POST', '/api/projects/import', undefined, { form: asForm(clashWb, batchId, '表.xlsx', '0') });
  ok('正式导入被 400 拒绝，且带中文原因', cm.status === 400 && /导入未执行|整体拦下/.test(String(cm.data?.message)), `${cm.status} ${String(cm.data?.message).slice(0, 60)}`);
  ok('拒绝响应把对照一并带回，界面能直接列明细', cm.data?.blocked === true && Array.isArray(cm.data?.near_groups) && cm.data.near_groups.length === 1, show(cm.data?.near_groups));
  ok('拒绝后零残数据：没多一条评审对象、也没建出近似组',
    await countOf('SELECT COUNT(*) c FROM project WHERE batch_id = ?') === 3
    && await countOf('SELECT COUNT(*) c FROM review_group WHERE batch_id = ?') === 2
    && !(await groupsNow()).includes('电子信息类组'), (await groupsNow()).join(' | '));

  const dry = await api('POST', '/api/projects/import', undefined, { form: asForm(clashWb, batchId, '表.xlsx', '1') });
  ok('试运行照旧返回逐行结果并带出 blocked（不抛错，界面才显示得出明细）',
    dry.status === 200 && dry.data?.blocked === true && dry.data?.rows?.length === 3, `${dry.status} blocked=${dry.data?.blocked}`);

  const fixed = wbOf([row(10, '评审对象十', '电子信息类'), row(11, '评审对象十一', '电子信息类'), row(12, '评审对象十二', '电子信息类')]);
  const pv2 = await api('POST', '/api/projects/import/preview', undefined, { form: asForm(fixed, batchId) });
  ok('把组名改成逐字一致后放行', pv2.status === 200 && pv2.data?.blocked === false, show(pv2.data?.block_reason));
  const cm2 = await api('POST', '/api/projects/import', undefined, { form: asForm(fixed, batchId, '表.xlsx', '0') });
  ok('修正后正式导入成功，仍然只有一个「电子信息类」', cm2.status === 200 && cm2.data?.imported === 3
    && await countOf('SELECT COUNT(*) c FROM review_group WHERE batch_id = ?') === 2, `imported=${cm2.data?.imported} 组=${(await groupsNow()).join('、')}`);
}

head('D. 不误伤：本文件内自己撞、以及差别明显的并列组名');
{
  const self = wbOf([row(20, '评审对象二十', '集成电路类'), row(21, '评审对象二十一', '集成电路类组')]);
  const pv = await api('POST', '/api/projects/import/preview', undefined, { form: asForm(self, batchId) });
  const ng = pv.data?.near_groups || [];
  ok('库里没有、文件内两行互相近似也拦（后出现的行被判为偏离）', pv.data?.blocked === true && ng.length === 1
    && ng[0].group_name === '集成电路类组' && ng[0].similar_to === '集成电路类' && /本表第 2 行/.test(ng[0].where), show(ng));
  const cm = await api('POST', '/api/projects/import', undefined, { form: asForm(self, batchId, '表.xlsx', '0') });
  ok('文件内互撞同样零残数据', cm.status === 400 && await countOf('SELECT COUNT(*) c FROM project WHERE batch_id = ?') === 6
    && !(await groupsNow()).includes('集成电路类'), `评审对象 ${await countOf('SELECT COUNT(*) c FROM project WHERE batch_id = ?')} 组 ${(await groupsNow()).join('、')}`);

  const far = wbOf([row(30, '评审对象三十', '一组'), row(31, '评审对象三十一', '二组'), row(32, '评审对象三十二', '外语类'), row(33, '评审对象三十三', '')]);
  const pv2 = await api('POST', '/api/projects/import/preview', undefined, { form: asForm(far, batchId) });
  ok('两字并列组名不误判（一组/二组是两个合法组）', pv2.data?.blocked === false && (pv2.data?.near_groups || []).length === 0, show(pv2.data?.block_reason));
  ok('组名留空＝未分组，不参与近似判定', pv2.data?.blocked === false);
  const cm2 = await api('POST', '/api/projects/import', undefined, { form: asForm(far, batchId, '表.xlsx', '0') });
  ok('并列组名照常各建一个组', cm2.status === 200 && cm2.data?.imported === 4
    && (await groupsNow()).includes('一组') && (await groupsNow()).includes('二组') && (await groupsNow()).includes('外语类'), (await groupsNow()).join('、'));
}

/* ================= E. 显式确认出口（ack） ================= */
head('E. 出口只有一条：管理员显式确认"确实是两个组"才放行');
{
  const ackWb = wbOf([row(50, '评审对象五十', '建筑类'), row(51, '评审对象五十一', '建筑类组'), row(52, '评审对象五十二', '建筑类组')]);
  const pvNo = await api('POST', '/api/projects/import/preview', undefined, { form: asForm(ackWb, batchId) });
  ok('未确认：预览 blocked=true，并给出 needs_group_ack 让界面摆出勾选项',
    pvNo.data?.blocked === true && pvNo.data?.needs_group_ack === true && pvNo.data?.group_ack === false,
    show({ b: pvNo.data?.blocked, n: pvNo.data?.needs_group_ack }));
  const cmNo = await api('POST', '/api/projects/import', undefined, { form: asForm(ackWb, batchId, '表.xlsx', '0') });
  ok('未确认就提交：400 且响应里点名要确认（不做记忆式放行）',
    cmNo.status === 400 && cmNo.data?.needs_group_ack === true && /勾选/.test(String(cmNo.data?.message)), `${cmNo.status} ${String(cmNo.data?.message).slice(-40)}`);
  ok('未确认时一个组也没多建', !(await groupsNow()).some(n => /^建筑类/.test(n)), (await groupsNow()).join('、'));

  const pvAck = await api('POST', '/api/projects/import/preview', undefined, { form: asForm(ackWb, batchId, '表.xlsx', '1', true) });
  ok('带确认的预览：放行（blocked=false）但对照照样列出来，管理员看得见自己确认了什么',
    pvAck.data?.blocked === false && pvAck.data?.group_ack === true && (pvAck.data?.near_groups || []).length === 1,
    show({ b: pvAck.data?.blocked, ack: pvAck.data?.group_ack, n: pvAck.data?.near_groups?.length }));
  ok('带确认的预览里近似行不再算"数据有误"', (pvAck.data?.rows || []).every(r => r.status === 'ok'),
    show((pvAck.data?.rows || []).map(r => [r.row_no, r.status])));
  const cmAck = await api('POST', '/api/projects/import', undefined, { form: asForm(ackWb, batchId, '表.xlsx', '0', true) });
  ok('带确认提交：三种写法各自入库', cmAck.status === 200 && cmAck.data?.imported === 3, `${cmAck.status} imported=${cmAck.data?.imported}`);
  ok('确认后确实按两种写法各建一个组（该拦的拦、该放的放）',
    (await groupsNow()).includes('建筑类') && (await groupsNow()).includes('建筑类组'), (await groupsNow()).join('、'));
  ok('确认是一次请求一次的：C 段那张表再按未确认预览，依旧被拦（没有把 ack 记在服务端）',
    (await api('POST', '/api/projects/import/preview', undefined, { form: asForm(clashWb, batchId) })).data?.blocked === true);
}

/* ================= F. 压缩包通道同一口径 ================= */
head('F. 压缩包批量导入：同一口径整体拦下');
{
  const U = '机械工程学院';
  const mk = (seq, title, name, group) => ({ seq, title, name, group, unit: U });
  const items = [mk(40, '评审对象四十', '赵某', '电子信息类组'), mk(41, '评审对象四十一', '钱某', '机械类')];
  const sheet = (() => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS,
      ...items.map(p => row(p.seq, p.title, p.group, { unit: p.unit, name: p.name }))]), '成果信息汇总表');
    return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
  })();
  const entries = [{ name: '材料包/成果信息汇总表.xlsx', data: sheet }];
  for (const p of items) {
    const dir = `材料包/申报书文件夹/${p.unit}-${p.name}`;
    entries.push({ name: `${dir}/${p.unit}-${p.name}-申报书.pdf`, data: simplePdf({ title: p.title, lines: ['申报书正文'] }) });
    entries.push({ name: `${dir}/${p.unit}-${p.name}-附件.pdf`, data: simplePdf({ title: p.title, lines: ['附件正文'] }) });
  }
  const pkg = zip(entries);
  const fd = new FormData();
  fd.append('file', new Blob([pkg], { type: 'application/zip' }), 'pkg.zip');
  fd.append('batch_id', batchId);
  const pv = await api('POST', '/api/projects/import-package/preview', undefined, { form: fd });
  ok('包内汇总表组名近似：预览 summary.group_blocked=true 并带原因',
    pv.status === 200 && pv.data?.summary?.group_blocked === true && /高度相似/.test(String(pv.data?.summary?.block_reason)),
    `${pv.status} ${show(pv.data?.summary?.near_groups)}`);
  ok('近似行在逐行结果里也是 blocked（界面同一张表看得到）',
    (pv.data?.rows || []).some(r => r.decision === 'blocked' && (r.issues || []).some(x => x.field === 'group_name')),
    show((pv.data?.rows || []).map(r => [r.row_no, r.decision])));
  const before = { proj: await countOf('SELECT COUNT(*) c FROM project WHERE batch_id = ?'), grp: await countOf('SELECT COUNT(*) c FROM review_group WHERE batch_id = ?') };
  const fd2 = new FormData();
  fd2.append('file', new Blob([pkg], { type: 'application/zip' }), 'pkg.zip');
  fd2.append('batch_id', batchId);
  fd2.append('overwrite', 'none');
  fd2.append('allow_missing_materials', '1');
  const cm = await api('POST', '/api/projects/import-package/commit', undefined, { form: fd2 });
  ok('正式导入被拒（400）', cm.status === 400 && /拦下|未执行/.test(String(cm.data?.message)), `${cm.status} ${String(cm.data?.message).slice(0, 60)}`);
  ok('被拒后评审对象数与组数都没变',
    await countOf('SELECT COUNT(*) c FROM project WHERE batch_id = ?') === before.proj
    && await countOf('SELECT COUNT(*) c FROM review_group WHERE batch_id = ?') === before.grp
    && !(await groupsNow()).includes('电子信息类组'), `评审对象 ${before.proj}→${await countOf('SELECT COUNT(*) c FROM project WHERE batch_id = ?')} 组 ${(await groupsNow()).join('、')}`);
}

/* ================= G. 最后一道闸：绕过预览直接建组 ================= */
head('G. 最后一道闸：绕过预览调用建组，也建不出近似组');
{
  let errText = '';
  let gid = null;
  try { gid = await db.tx(async t => resolveGroupId(t, batchId, '电子信息类 组', {})); } catch (e) { errText = String(e.message); }
  ok('近似名直接建组被拒绝，且是中文可执行提示', gid === null && /高度相似|逐字一致/.test(errText), errText.slice(0, 80));
  ok('拒绝后库里没有该组（近似名一个都没落地）',
    (await groupsNow()).filter(n => /^电子信息类\s*组$/.test(n)).length === 0, (await groupsNow()).join('、'));
  const before = await countOf('SELECT COUNT(*) c FROM review_group WHERE batch_id = ?');
  const same = await db.tx(async t => resolveGroupId(t, batchId, '电子信息类', {}));
  ok('逐字同名照旧复用既有组（不新建）', !!same && await countOf('SELECT COUNT(*) c FROM review_group WHERE batch_id = ?') === before, `组数 ${before}`);
  const fresh = await db.tx(async t => resolveGroupId(t, batchId, '新建实验组', {}));
  ok('名字差别明显时仍能自动建组（闸门没有变成一律禁止）', !!fresh && (await groupsNow()).includes('新建实验组'), (await groupsNow()).join('、'));
  /* 带了管理员确认的写库路径：近似名允许建，但仍然不重复建同名组 */
  const acked = await db.tx(async t => resolveGroupId(t, batchId, '电子与信息类', {}, { allowNear: true }));
  ok('allowNear（管理员已确认是两组）时近似名允许建组', !!acked && (await groupsNow()).includes('电子与信息类'), (await groupsNow()).join('、'));
  const stillExact = await db.tx(async t => resolveGroupId(t, batchId, '电子与信息类', {}, { allowNear: true }));
  ok('确认也不等于重复建组：同名依旧复用同一个组', stillExact === acked, `${String(acked).slice(0, 8)} / ${String(stillExact).slice(0, 8)}`);
}

/* ================= H. 界面契约 ================= */
head('H. 界面：预览拦下时「② 正式导入」不给点，勾了确认才给');
{
  const src = fs.readFileSync(path.join(ROOT, 'web/js/views/projects.js'), 'utf8')
    + fs.readFileSync(path.join(ROOT, 'web/js/flows/projects-import.js'), 'utf8');
  ok('汇总表向导：未确认时禁用正式导入并说明怎么办', /canCommit\(d\)[\s\S]{0,120}okBtn\.disabled = true/.test(src)
    && /我确认这些是不同的评审组/.test(src));
  ok('向导把对照摊开成红条（near_groups 逐条列出）', /near_groups/.test(src) && /d\.block_reason/.test(src));
  ok('勾选项把 group_ack 一起发给服务端', /group_ack/.test(src));
  ok('材料包向导：近似组名未确认时禁用正式导入', /near_groups[\s\S]{0,160}commitBtn\.disabled = true/.test(src));
  ok('材料包向导同样有确认勾选与提交守卫', /groupAck[\s\S]{0,80}fd\.append\('group_ack', '1'\)/.test(src)
    && /plan\.summary\.near_groups[\s\S]{0,60}&& !groupAck/.test(src));
  const svc = fs.readFileSync(path.join(ROOT, 'server/services/xlsx-import.mjs'), 'utf8');
  ok('两道闸都在：预览整体拦下 + 写库前再拦一次', /if \(!dryRun && parsed\.blocked\)/.test(svc) && /parsed\.block_reason/.test(svc));
  ok('近似判定与建组用的是同一个规范化键（不会出现校验放行、写库另建一组）',
    /const key = groupKey\(gname\)/.test(svc) && /findNearGroup\(gname, groups\.map/.test(svc));
  ok('确认只在"这一次请求"里生效：没有把 ack 记进库或进程状态',
    !/groupAck\s*=\s*true/.test(svc) && /groupAck === true/.test(svc));
}

/* ================= I. 一整表都是"有意编号并列"的组名：不得误伤 ================= */
head('I. 一次导入八个有意编号的组名（第一组/第二组/新工科一组…）全部照常建组');
{
  /* 单独开一个届次：本文件前面已经建了「一组」「二组」等组，
     混在一起测就分不清"拦下来"是误伤还是被前面的组名牵连（第一组 与 一组 确实互为包含）。 */
  const { id: numBatch } = await adminPost('/api/batches', { year: 2042, code: 'CLASHNUM42',
    name: '2042年教学成果奖（编号并列不误伤自检）', level: '校级',
    review_start: '2042-01-05T09:00', review_end: '2042-12-31T18:00' });
  await adminPut(`/api/batches/${numBatch}/params`, { params: { group_min_projects: 1, group_max_projects: 20,
    member_max: 10, unit_max: 5, title_max_chars: 60, practice_years_min: 1 } });
  const nt = (await api('GET', `/api/batches/${numBatch}/templates`)).data.templates;
  await api('POST', `/api/batches/${numBatch}/templates/${nt[0].id}/activate`, {});
  const names = ['第一组', '第二组', '新工科一组', '新工科二组', 'A组', '甲组', '第1组', '综合一组'];
  const buf = wbOf(names.map((g, i) => row(500 + i, `编号并列评审对象${i + 1}`, g)));
  const pv = await api('POST', '/api/projects/import/preview', undefined, { form: asForm(buf, numBatch) });
  ok('预览不拦：needs_group_ack=false、blocked=false、八行全部可导入',
    pv.data?.blocked === false && pv.data?.needs_group_ack !== true
    && (pv.data?.rows || []).filter(r => r.status === 'ok').length === 8,
    `blocked=${pv.data?.blocked} ack=${pv.data?.needs_group_ack} 近似的组=${show(pv.data?.near_groups)}`);
  const cm = await api('POST', '/api/projects/import', undefined, { form: asForm(buf, numBatch, '编号并列.xlsx', '0') });
  const made = (await db.all('SELECT name FROM review_group WHERE batch_id = ? ORDER BY name', [numBatch])).map(r => r.name);
  ok('正式导入不要求任何确认，八个组名各建一个组（一个都没被合并或拆错）',
    cm.status === 200 && cm.data?.imported === 8 && made.length === 8 && names.every(n => made.includes(n)), made.join('、'));
}

/* ================= H. 导入自动建组不受本组上限限制（需求方 2026-10-20 定） ================= */
head('J. 导入按名建组/归组：评审对象数超过本组上限时，按实际条数把上限抬上去');
{
  const nb = (await adminPost('/api/batches', { year: 2042, code: 'CAP42', name: '2042年教学成果奖（导入上限自检）',
    level: '校级', review_start: '2042-01-05T09:00', review_end: '2042-12-31T18:00' })).id;
  await adminPut(`/api/batches/${nb}/params`, { params: { group_min_projects: 1, group_max_projects: 5,
    member_max: 10, unit_max: 5, title_max_chars: 60, practice_years_min: 1 } });
  const nt = (await api('GET', `/api/batches/${nb}/templates`)).data.templates;
  await api('POST', `/api/batches/${nb}/templates/${nt[0].id}/activate`, {});
  const U = '机械工程学院';
  const rowsOf = (from, n, group) => Array.from({ length: n }, (_, i) =>
    row(from + i, `评审对象${from + i}`, group, { unit: U, name: `完成人${from + i}` }));
  const grp = async name => db.get('SELECT id, max_projects mx, min_projects mn FROM review_group WHERE batch_id = ? AND name = ?', [nb, name]);
  const inGrp = async name => Number((await db.get(
    `SELECT COUNT(*) c FROM project_group_link l JOIN review_group g ON g.id = l.group_id WHERE g.batch_id = ? AND g.name = ?`,
    [nb, name]))?.c ?? -1);
  const limitsOk = async () => {
    const r = await api('GET', `/api/projects/readiness?batch_id=${nb}`);
    const c = (r.data?.checks || []).find(x => x.key === 'group_limits');
    return { status: r.status, ok: c?.ok, problems: (c?.problems || []).map(p => `${p.group}:${p.why}`) };
  };

  const eight = wbOf(rowsOf(50, 8, '超上限验收组'));
  const pv = await api('POST', '/api/projects/import/preview', undefined, { form: asForm(eight, nb, '八项.xlsx', '1') });
  ok('预览就把上限预告给出来（新建组按届次参数初值 5 → 8），不等导完再去分组页找红',
    (pv.data?.group_caps || []).length === 1 && pv.data.group_caps[0].name === '超上限验收组'
    && Number(pv.data.group_caps[0].from) === 5 && Number(pv.data.group_caps[0].to) === 8
    && pv.data.group_caps[0].exists === false, show(pv.data?.group_caps));

  const dr = await api('POST', '/api/projects/import', undefined, { form: asForm(eight, nb, '八项.xlsx', '1') });
  ok('试运行只预告不动手：一条评审对象没落库、一个组没建、上限没改',
    dr.status === 200 && dr.data?.imported === 8 && (dr.data?.groups_adjusted || []).length === 0
    && (await db.get('SELECT COUNT(*) c FROM project WHERE batch_id = ?', [nb]))?.c === 0
    && !(await grp('超上限验收组')), `评审对象=${(await db.get('SELECT COUNT(*) c FROM project WHERE batch_id = ?', [nb]))?.c}`);

  /* 导入前上限 5 会挡住派发（那是给人工挑评审对象设的护栏）；导入通道按"表里写了几项就是几项"走 */
  const cm = await api('POST', '/api/projects/import', undefined, { form: asForm(eight, nb, '八项.xlsx', '0') });
  const g1 = await grp('超上限验收组');
  ok('正式导入不因本组上限被拦：8 项全进，上限按实际条数抬到 8，下限没被顺手动',
    cm.status === 200 && cm.data?.imported === 8 && Number(g1?.mx) === 8 && Number(g1?.mn) === 1
    && (cm.data?.groups_adjusted || []).some(x => x.name === '超上限验收组' && Number(x.from) === 5 && Number(x.to) === 8),
    `上限=${g1?.mx} 下限=${g1?.mn} 组内=${await inGrp('超上限验收组')}`);
  ok('抬完上限，派发前校验的「组内评审对象数在上下限内」当场转绿',
    (await limitsOk()).ok === true, show(await limitsOk()));

  const two = wbOf(rowsOf(58, 2, '超上限验收组'));
  const cm2 = await api('POST', '/api/projects/import', undefined, { form: asForm(two, nb, '追加两项.xlsx', '0') });
  const g2 = await grp('超上限验收组');
  ok('第二次导入同一个组：上限跟着实际条数走到 10（归组进已有组也照抬，不是只在新建那一次）',
    cm2.status === 200 && cm2.data?.imported === 2 && Number(g2?.mx) === 10 && (await inGrp('超上限验收组')) === 10
    && (cm2.data?.groups_adjusted || []).length === 1, `上限=${g2?.mx} 组内=${await inGrp('超上限验收组')}`);

  /* 只抬不降：管理员手工设过的更宽口径不许被导入改窄，下限也不归导入决定 */
  const wide = await adminPost('/api/groups', { batch_id: nb, name: '宽口径手工组', min_projects: 1, max_projects: 30 });
  const few = wbOf(rowsOf(70, 3, '宽口径手工组'));
  const cm3 = await api('POST', '/api/projects/import', undefined, { form: asForm(few, nb, '三项进宽组.xlsx', '0') });
  const g3 = await db.get('SELECT max_projects mx, min_projects mn FROM review_group WHERE id = ?', [wide.id]);
  ok('只抬不降：手工建的组上限 30、只进 3 项，导入后仍是 30 且回报里没有这一组',
    cm3.status === 200 && Number(g3?.mx) === 30 && (cm3.data?.groups_adjusted || []).length === 0,
    `上限=${g3?.mx} 调整=${show(cm3.data?.groups_adjusted)}`);

  /* 压缩包那条通道走的是同一个 insertProjectGraph，口径必须一起改，否则同一个包在两个入口两种结果 */
  const pkgRows = rowsOf(60, 6, '包导入超上限组');
  const sheet = wbOf(pkgRows);
  const entries = [{ name: '包导入表.xlsx', data: sheet }];
  for (const r of pkgRows) {
    const dir = `${U}-${r[3]}`;
    entries.push({ name: `${dir}/${U}-${r[3]}-申报书.pdf`, data: simplePdf({ title: r[1], lines: ['申报书正文'] }) });
    entries.push({ name: `${dir}/${U}-${r[3]}-附件.pdf`, data: simplePdf({ title: r[1], lines: ['附件正文'] }) });
  }
  const pfd = new FormData();
  pfd.append('file', new Blob([zip(entries)], { type: 'application/zip' }), 'cap-pkg.zip');
  pfd.append('batch_id', nb);
  pfd.append('overwrite', 'none');
  pfd.append('allow_missing_materials', '1');
  const pcm = await api('POST', '/api/projects/import-package/commit', undefined, { form: pfd });
  const g4 = await grp('包导入超上限组');
  ok('表+材料合并导入同口径：6 项进一个初值 5 的新组，上限抬到 6 并在结果里报出来',
    pcm.status === 200 && Number(pcm.data?.created) === 6 && Number(g4?.mx) === 6
    && (pcm.data?.groups_adjusted || []).some(x => x.name === '包导入超上限组' && Number(x.to) === 6),
    `created=${pcm.data?.created} 上限=${g4?.mx} 调整=${show(pcm.data?.groups_adjusted)}`);
}

/* ================= K. 分组上下限默认 1/50 与手工归组的"表态"（需求方 2026-10-20 定） ================= */
head('K. 默认上下限 1/50：导入建的 1 项小组派得出任务；手工归组超过上限改成"要表态"');
{
  const U = '机械工程学院';
  /* 本段的届次一个参数都不改：K0 要验的就是"不填也落库成 1 / 50"（建届次按出厂预设） */
  const { id: kb } = await adminPost('/api/batches', { year: 2043, code: 'ACK43',
    name: '2043年教学成果奖（上下限默认与表态自检）', level: '校级',
    review_start: '2043-01-05T09:00', review_end: '2043-12-31T18:00' });
  const ktl = (await api('GET', `/api/batches/${kb}/templates`)).data.templates;
  await api('POST', `/api/batches/${kb}/templates/${ktl[0].id}/activate`, {});
  const inGrp = async name => Number((await db.get(
    `SELECT COUNT(*) c FROM project_group_link l JOIN review_group g ON g.id = l.group_id WHERE g.batch_id = ? AND g.name = ?`,
    [kb, name]))?.c ?? -1);
  const grpRow = async name => db.get(
    'SELECT id, min_projects mn, max_projects mx FROM review_group WHERE batch_id = ? AND name = ?', [kb, name]);
  const limitsCheck = async () => {
    const r = await api('GET', `/api/projects/readiness?batch_id=${kb}`);
    const c = (r.data?.checks || []).find(x => x.key === 'group_limits');
    return { ok: c?.ok, problems: (c?.problems || []).map(p => `${p.group}:${p.why}`) };
  };

  /* ---- K0 默认值：起一个子进程真读一次（PARAM_PRESETS + 新建届次落库的 batch_param），不匹配源码文本 ---- */
  const mod = rel => pathToFileURL(path.join(ROOT, rel)).href;
  const childSrc = [
    `import { PARAM_PRESETS } from ${JSON.stringify(mod('server/lib/params.mjs'))};`,
    `import { initDb, db, drainDb } from ${JSON.stringify(mod('server/db/index.mjs'))};`,
    `await initDb();`,
    `const b = await db.get('SELECT id FROM batch WHERE code = ?', ['ACK43']);`,
    `const rows = await db.all("SELECT param_key, param_value FROM batch_param WHERE batch_id = ? AND param_key IN ('group_min_projects','group_max_projects')", [b.id]);`,
    `const p = Object.fromEntries(rows.map(x => [x.param_key, x.param_value]));`,
    `console.log(JSON.stringify({ preset_min: PARAM_PRESETS['校级'].group_min_projects, preset_max: PARAM_PRESETS['校级'].group_max_projects, stored_min: p.group_min_projects, stored_max: p.group_max_projects }));`,
    `await drainDb();`,
  ].join('\n');
  let preset = null;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', childSrc],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env }, stdio: ['ignore', 'pipe', 'ignore'] });
    preset = JSON.parse(out.trim().split('\n').pop());
  } catch (e) { preset = null; }
  ok('出厂预设的每组评审对象数上下限是 1 / 50（子进程读 PARAM_PRESETS 拿到的实际值）',
    Number(preset?.preset_min) === 1 && Number(preset?.preset_max) === 50, show(preset));
  ok('新建届次不填参数时落库的就是 1 / 50（子进程从 batch_param 读回来的）',
    Number(preset?.stored_min) === 1 && Number(preset?.stored_max) === 50, show(preset));

  /* ---- K1 导入建的 1 项小组：派发前校验为绿，且真能派出任务（原缺陷被下限拦住） ---- */
  const singleRow = row(800, '单项成组验收评审对象', '单项成组派发组', { unit: U, name: '完成人800' });
  const singleWb = wbOf([singleRow]);
  const pkgEntries = [{ name: '单项验收表.xlsx', data: singleWb }];
  const sdir = `${U}-完成人800`;
  pkgEntries.push({ name: `${sdir}/${U}-完成人800-申报书.pdf`, data: simplePdf({ title: '单项成组验收成果', lines: ['申报书正文'] }) });
  pkgEntries.push({ name: `${sdir}/${U}-完成人800-附件.pdf`, data: simplePdf({ title: '单项成组验收评审对象', lines: ['附件正文'] }) });
  const pfd = new FormData();
  pfd.append('file', new Blob([zip(pkgEntries)], { type: 'application/zip' }), 'one-item-group.zip');
  pfd.append('batch_id', kb);
  pfd.append('overwrite', 'none');
  pfd.append('allow_missing_materials', '1');
  const pcr = await api('POST', '/api/projects/import-package/commit', undefined, { form: pfd });
  const gOne = await grpRow('单项成组派发组');
  ok('导入建的 1 项小组：下限写 1（不取届次下限那个"意图"），上限取本届次默认 50',
    pcr.status === 200 && Number(gOne?.mn) === 1 && Number(gOne?.mx) === 50 && (await inGrp('单项成组派发组')) === 1,
    `下限=${gOne?.mn} 上限=${gOne?.mx} 组内=${await inGrp('单项成组派发组')} ${String(pcr.data?.message || '').slice(0, 40)}`);
  ok('派发前校验「组内评审对象数在上下限内」当场为真（1 项不再算低于下限）',
    (await limitsCheck()).ok === true, show(await limitsCheck()));

  const ex = await api('POST', '/api/experts', { login_name: 'capack_exp1', name: '评测专家甲',
    org_name: '外单位研究院', discipline: '综合', avoid_orgs: [] });
  ok('备好 1 位启用状态的专家账号（验收派发用）', ex.status === 200 && !!ex.data?.id, `${ex.status} ${String(ex.data?.message || '')}`.slice(0, 60));
  const panel1 = await api('PUT', `/api/assign/groups/${gOne.id}/experts`, { expert_ids: [ex.data.id] });
  ok('1 项的组能设定固定评委名单', panel1.status === 200 && (panel1.data?.added || []).length === 1, show(panel1.data?.rejected || panel1.data?.message));
  const sync1 = await api('POST', `/api/assign/groups/${gOne.id}/sync`, {});
  ok('1 项的组真派出了任务（下限默认 1 之后派发不再被拦）',
    sync1.status === 200 && (sync1.data?.assigned || []).length === 1,
    `${sync1.status} 派出=${(sync1.data?.assigned || []).length} ${String(sync1.data?.message || '').slice(0, 60)}`);
  const liveTasks = Number((await db.get('SELECT COUNT(*) c FROM assign_task WHERE group_id = ? AND active_key IS NOT NULL', [gOne.id]))?.c ?? -1);
  ok('库里生效任务数=1（不是界面显示了个成功而已）', liveTasks === 1, `生效任务=${liveTasks}`);

  /* ---- K2 手工归组超过上限：不表态照旧拒，但把"抬到几"算给界面；表态后真的抬 ---- */
  const eightWb = wbOf(Array.from({ length: 8 }, (_, i) => row(810 + i, `表态验收评审对象${i + 1}`, '', { unit: U, name: `完成人${810 + i}` })));
  const imp8 = await api('POST', '/api/projects/import', undefined, { form: asForm(eightWb, kb, '八项未分组.xlsx', '0') });
  const eightIds = (await db.all(
    'SELECT id FROM project WHERE batch_id = ? AND recommend_seq BETWEEN 810 AND 817 ORDER BY recommend_seq', [kb])).map(x => x.id);
  ok('另导 8 项且评审组留空：全部落在未分组，供手工归组试验',
    imp8.status === 200 && imp8.data?.imported === 8 && eightIds.length === 8, `imported=${imp8.data?.imported} 取到=${eightIds.length}`);

  const g5 = await adminPost('/api/groups', { batch_id: kb, name: '上限表态组', min_projects: 1, max_projects: 5 });
  const add5 = await api('POST', `/api/groups/${g5.id}/projects`, { project_ids: eightIds.slice(0, 5) });
  ok('手工分入前 5 项（不超上限）：不表态也照做，响应里没有 cap_adjust',
    add5.status === 200 && (add5.data?.added || []).length === 5 && !add5.data?.cap_adjust && (await inGrp('上限表态组')) === 5,
    `${add5.status} added=${(add5.data?.added || []).length} cap=${show(add5.data?.cap_adjust)}`);

  const noAck = await api('POST', `/api/groups/${g5.id}/projects`, { project_ids: [eightIds[5]] });
  const ca = noAck.data?.cap_adjust;
  const afterNoAck = await grpRow('上限表态组');
  ok('第 6 项不带表态：照旧 409 拒绝，一条都没写进库、上限仍是 5',
    noAck.status === 409 && (await inGrp('上限表态组')) === 5 && Number(afterNoAck?.mx) === 5 && Number(afterNoAck?.mn) === 1,
    `${noAck.status} 组内=${await inGrp('上限表态组')} 上限=${afterNoAck?.mx}`);
  ok('拒绝响应下发可操作的 cap_adjust = { group, from, to }（界面才问得出那句"调到 6"）',
    !!ca && Number(ca.from) === 5 && Number(ca.to) === 6 && Number(ca.projects) === 6
    && ca.group?.name === '上限表态组' && Number(ca.group?.min_projects) === 1, show(ca));
  ok('cap_adjust 与导入的 groups_adjusted 同一个形状（group_id/name/from/to/projects 五键都在）',
    ['group_id', 'name', 'from', 'to', 'projects'].every(k => ca && k in ca), show(Object.keys(ca || {})));
  ok('报错给出下一步而不是只说"不行"：勾选哪一句、只抬不降、导入通道不受此限',
    /勾选|重新提交/.test(String(noAck.data?.message || '')) && /只抬不降/.test(String(noAck.data?.message || ''))
    && /下限/.test(String(noAck.data?.message || '')), String(noAck.data?.message || '').slice(0, 70));

  const withAck = await api('POST', `/api/groups/${g5.id}/projects`, { project_ids: [eightIds[5]], group_cap_ack: '1' });
  const afterAck = await grpRow('上限表态组');
  ok('勾选表态后重发：第 6 项进组，上限被抬到 6，下限不动（仍是 1）',
    withAck.status === 200 && (withAck.data?.added || []).length === 1 && Number(afterAck?.mx) === 6
    && Number(afterAck?.mn) === 1 && (await inGrp('上限表态组')) === 6,
    `${withAck.status} 上限=${afterAck?.mx} 下限=${afterAck?.mn} 组内=${await inGrp('上限表态组')}`);
  ok('成功响应也回报这次把上限从几抬到几（界面说得出改了什么，留痕也拿得到）',
    Number(withAck.data?.cap_adjust?.from) === 5 && Number(withAck.data?.cap_adjust?.to) === 6, show(withAck.data?.cap_adjust));
  const capAudit = await db.get(
    `SELECT COUNT(*) AS c FROM audit_log WHERE action = 'group.assign_projects' AND object_id = ? AND detail_json LIKE '%"to":6%'`, [g5.id]);
  ok('抬上限这件事进了操作留痕（详情 JSON 里查得到抬到 6）',
    Number(capAudit?.c) >= 1, `留痕 ${capAudit?.c} 条`);

  /* ---- K3 只抬不降：上限 30 的组加 1 项，不该被顺手动成 1 ---- */
  const wide = await adminPost('/api/groups', { batch_id: kb, name: '表态宽口径组', min_projects: 1, max_projects: 30 });
  const addOne = await api('POST', `/api/groups/${wide.id}/projects`, { project_ids: [eightIds[6]] });
  const gWide = await grpRow('表态宽口径组');
  ok('只抬不降：上限 30 的组加进 1 项后仍是 30，且没有 cap_adjust（压根不需要表态）',
    addOne.status === 200 && Number(gWide?.mx) === 30 && !addOne.data?.cap_adjust && (await inGrp('表态宽口径组')) === 1,
    `上限=${gWide?.mx} cap=${show(addOne.data?.cap_adjust)}`);

  /* ---- K4 撤回未分组与下限 0/1 的边界：只剩 1 项不算低于下限 ---- */
  const w5 = await api('POST', `/api/groups/${g5.id}/withdraw`, { project_ids: eightIds.slice(0, 5), reason: '只留 1 项验收下限边界' });
  ok('从 6 项的组撤回 5 项：只剩 1 项是正常状态，不算低于默认下限 1',
    w5.status === 200 && (w5.data?.withdrawn || []).length === 5 && w5.data?.group_after === 1
    && w5.data?.under_min === false && !/低于下限/.test(String(w5.data?.message || '')),
    `剩=${w5.data?.group_after} under_min=${w5.data?.under_min} ${String(w5.data?.message || '').slice(0, 50)}`);

  const wEmpty = await api('POST', `/api/groups/${wide.id}/withdraw`, { project_ids: [eightIds[6]], reason: '撤成空组' });
  ok('撤成空组也不拦：如实说"本组已空、补入评审对象即可"，不误导管理员去改下限',
    wEmpty.status === 200 && wEmpty.data?.group_after === 0 && wEmpty.data?.group_empty === true
    && /已没有评审对象|本组已空/.test(String(wEmpty.data?.message || '')) && !/低于下限/.test(String(wEmpty.data?.message || '')),
    `剩=${wEmpty.data?.group_after} ${String(wEmpty.data?.message || '').slice(0, 50)}`);

  const gZero = await adminPost('/api/groups', { batch_id: kb, name: '零下限组', min_projects: 0, max_projects: 10 });
  await adminPost(`/api/groups/${gZero.id}/projects`, { project_ids: [eightIds[6]] });
  const wZero = await api('POST', `/api/groups/${gZero.id}/withdraw`, { project_ids: [eightIds[6]], reason: '零下限组的边界' });
  ok('下限填 0 的组撤到空也不算越界（under_min=false，0/1 两个边界都不误拦）',
    wZero.status === 200 && wZero.data?.group_after === 0 && wZero.data?.under_min === false
    && !/低于下限/.test(String(wZero.data?.message || '')),
    `剩=${wZero.data?.group_after} under_min=${wZero.data?.under_min}`);

  /* ---- K5 判据只有一处（两条路不许各写一份 SQL） ---- */
  const capSrc = fs.readFileSync(path.join(ROOT, 'server/services/group-cap.mjs'), 'utf8');
  const routesSrc = fs.readFileSync(path.join(ROOT, 'server/modules/group.routes.mjs'), 'utf8');
  const groupingSrc = stripComments(fs.readFileSync(path.join(ROOT, 'server/services/grouping.mjs'), 'utf8'));
  const xlsxSrc = stripComments(fs.readFileSync(path.join(ROOT, 'server/services/xlsx-import.mjs'), 'utf8'));
  ok('抬上限的 UPDATE 全仓只有 services/group-cap.mjs 一处',
    (capSrc.match(/UPDATE review_group SET max_projects/g) || []).length === 1
    && !/UPDATE review_group SET max_projects/.test(routesSrc) && !/UPDATE review_group SET max_projects/.test(groupingSrc)
    && !/UPDATE review_group SET max_projects/.test(xlsxSrc));
  ok('手工归组与跨组调剂都从同一处取判据（不在两条路上各比一次 max_projects）',
    /from '\.\.\/services\/group-cap\.mjs'/.test(routesSrc) && /from '\.\/group-cap\.mjs'/.test(groupingSrc)
    && /raiseGroupCaps as |raiseGroupCaps\b/.test(xlsxSrc));
  ok('导入新建组的下限不取届次参数（写的是共用的那个 1，不再是 group_min_projects）',
    /IMPORT_GROUP_MIN_PROJECTS/.test(xlsxSrc) && !/params\?\.group_min_projects/.test(xlsxSrc));
  const uiSrc = fs.readFileSync(path.join(ROOT, 'web/js/views/panel.js'), 'utf8');
  ok('分组与评委页：409 里带 cap_adjust 时先问一次，勾上才带 group_cap_ack 重发',
    /cap_adjust/.test(uiSrc) && /group_cap_ack/.test(uiSrc) && /同时把「/.test(uiSrc)
    && /disabled: true/.test(uiSrc.slice(uiSrc.indexOf('function askCapAck'), uiSrc.indexOf('function askCapAck') + 1600)));
  ok('手工归组与跨组调剂共用同一个表态弹层（判据一份、界面也只一份）',
    (uiSrc.match(/askCapAck\(/g) || []).length >= 3);
}

console.log(`\n组名近似拦下自检：${passed} 通过 / ${failed} 失败`);
await drainDb();
server.close();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用，留着临时目录不影响结论 */ }
process.exit(failed ? 1 : 0);
