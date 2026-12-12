/**
 * 分组与评委的下发改动闸门专项自检（任务 #75 / #83 / #84）
 *
 * 验收的是"任务下发之后，改分组这件事就不再由管理员单方面决定"这条口径，三条通道一起测：
 *   1) 页面接口：撤回未分组 / 跨组调剂 / 收回任务；
 *   2) 按组派发：调整固定评委名单后再派发，未评分的收回、已提交评分的保留不动；
 *   3) 批量导入建组：表内换组的代价在预览里就算清，正式导入必须带明确确认。
 * 断言一律直接查库或读接口返回，不看界面文案，因为这一轮的失败模式是"悄悄少了一个人的分数"。
 *
 * 用法：node scripts/check-group-withdraw.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-withdraw-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'withdraw.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'withdraw-test-secret';
process.env.PORT = String(19300 + (process.pid % 220));

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
const XLSX = await import('xlsx');
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const states = await import('../server/services/states.mjs');
const { RECALLABLE_STATES, SCORED_STATES, SCORED_SQL,
  dispatchLoadOf, recallTasks, recallTasksIn, withdrawFromGroup, moveToGroup } = await import('../server/services/grouping.mjs');
const { IMPORT_COLUMNS } = await import('../server/services/xlsx-import.mjs');

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(cfg.db.file) || !inside(cfg.storage.dir)) {
  console.error('\n\x1b[31m✗ 安全闸：库或存储不在临时目录内，已中止（db=' + cfg.db.file + '）\x1b[0m');
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = 'http://127.0.0.1:' + process.env.PORT;

let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log('  \x1b[32m✔\x1b[0m ' + n + (x ? ' ' + x : ''))) : (failed++, console.log('  \x1b[31m✗\x1b[0m ' + n + (x ? ' ' + x : ''))); };
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const show = v => JSON.stringify(v ?? null).slice(0, 240);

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
    post: (p, b) => call('POST', p, b),
    put: (p, b) => call('PUT', p, b),
    del: p => call('DELETE', p),
    form: (p, fd) => call('POST', p, undefined, { form: fd }),
    login: (u, pw) => call('POST', '/api/auth/login', { login_name: u, password: pw }),
  };
}
const admin = client();
await admin.login('admin', 'Admin@2026');

/* ---------------- 造数据 ---------------- */
const UNIT = '某某大学人工智能学院';
const pdfOf = tag => Buffer.from(simplePdf({ title: 'WD ' + tag, lines: ['下发闸门材料 ' + tag] }));

/** 目录名「推荐单位-第一完成人姓名」，每人两份 PDF */
function packOf(list) {
  const entries = [];
  for (const it of list) {
    const name = UNIT + '-' + it.who;
    entries.push({ name: name + '/' + name + '-申报书.pdf', data: pdfOf(it.who + 'A') });
    entries.push({ name: name + '/' + name + '-附件.pdf', data: pdfOf(it.who + 'B') });
  }
  return zip(entries);
}
function zipForm(buf, batchId, name = 'wd.zip') {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/zip' }), name);
  fd.append('batch_id', batchId);
  return fd;
}

/**
 * 建一个"可直接派发"的届次：汇总表按组名自动建组 + 启用评分表 + 两份材料齐备。
 * @param plan [{ seq, who, group }]
 */
async function buildBatch({ code, year, plan }) {
  const b = await admin.post('/api/batches', {
    year, code, name: year + '年教学成果奖（下发闸门）', level: '校级',
    review_start: year + '-01-05T09:00', review_end: year + '-12-31T18:00',
  });
  const batchId = b.data.id;
  await admin.put('/api/batches/' + batchId + '/params', { params: { group_min_projects: 1, group_max_projects: 10 } });
  const tpls = await admin.get(`/api/batches/${batchId}/templates`);
  await admin.post(`/api/batches/${batchId}/templates/${tpls.data.templates[0].id}/activate`, {});

  const HEADER = IMPORT_COLUMNS.map(c => c.header);
  const putCell = (row, key, v) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = v; };
  const rows = plan.map(it => {
    const row = HEADER.map(() => '');
    putCell(row, 'recommend_seq', it.seq); putCell(row, 'title', `${code} 评审对象 ${it.seq} 号`);
    putCell(row, 'member_total', 1); putCell(row, 'member1_name', it.who); putCell(row, 'member1_no', code + '77' + it.seq);
    putCell(row, 'recommend_unit', UNIT); putCell(row, 'is_joint', '否');
    putCell(row, 'member_units', UNIT); putCell(row, 'category_code', '05');
    putCell(row, 'practice_years', 3); putCell(row, 'group_name', it.group);
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADER, ...rows]), '成果信息汇总表');
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }))]), code + '表.xlsx');
  fd.append('batch_id', batchId); fd.append('dry_run', '0');
  const im = await admin.form('/api/projects/import', fd);
  if (im.status !== 200) throw new Error('导入汇总表失败：' + show(im.data));

  const mat = await admin.form('/api/projects/import-materials/commit', zipForm(packOf(plan), batchId));
  if (mat.status !== 200) throw new Error('导入材料失败：' + show(mat.data));

  const list = await admin.get('/api/projects?batch_id=' + batchId + '&size=50');
  const bySeq = Object.fromEntries(list.data.projects.map(p => [p.recommend_seq, p]));
  const groups = await admin.get('/api/groups', { batch_id: batchId });
  const gByName = Object.fromEntries((groups.data.groups || []).map(g => [g.name, g]));
  return { batchId, bySeq, gByName, code };
}
async function setPanel(groupId, ids) {
  const r = await admin.put(`/api/assign/groups/${groupId}/experts`, { expert_ids: ids });
  if (r.status !== 200) throw new Error('设名单失败：' + show(r.data));
  return r.data;
}
const sync = groupId => admin.post(`/api/assign/groups/${groupId}/sync`, {});
const tasksOf = async batchId => (await admin.get('/api/assign/tasks', { batch_id: batchId })).data.tasks || [];
const countActive = async projectId => Number((await db.get(
  'SELECT COUNT(*) AS c FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL', [projectId])).c);
const taskRow = async taskId => db.get('SELECT * FROM assign_task WHERE id = ?', [taskId]);
const linkOf = async projectId => db.get('SELECT * FROM project_group_link WHERE project_id = ?', [projectId]);
const projRow = async projectId => db.get('SELECT id, status, title FROM project WHERE id = ?', [projectId]);

/* ================= 1. 状态机与两份清单 ================= */
head('1. 状态机与"可收回 / 已带分"清单：判定只有一份来源');
{
  const nx = states.projectNext('reviewing');
  ok('新增合法边 reviewing→grouped（任务收回后退回已分组）', nx.includes('grouped'), nx.join(','));
  ok('原有撤回分组边 grouped→imported 仍在', states.projectNext('grouped').includes('imported'));
  ok('不允许跳状态：reviewing→imported 直接拒绝', (() => {
    try { states.assertProjectMove('reviewing', 'imported'); return false; } catch { return true; }
  })());
  ok('两条回退边都在 PROJECT_ROLLBACK 里（必须带原因）',
    states.isProjectRollback('reviewing', 'grouped') && states.isProjectRollback('grouped', 'imported'));
  ok('回退边全都存在于 PROJECT_NEXT（不声明走不通的边）',
    states.DOMAIN_STATE.project_status.rollback.every(e => {
      const [f, t] = e.split('→');
      return (states.DOMAIN_STATE.project_status.next[f] || []).includes(t);
    }), show(states.DOMAIN_STATE.project_status.rollback));

  const all = Object.keys(states.TASK_STATUS);
  ok('可收回 = 全部状态 − 已提交 − 历史', RECALLABLE_STATES.join(',') === 'pending,in_progress', RECALLABLE_STATES.join(','));
  ok('已提交清单含"需重评"（它留着上一轮的分数）', SCORED_STATES.includes('needs_recheck') && SCORED_STATES.includes('submitted'), SCORED_STATES.join(','));
  ok('两份清单不重叠、加起来覆盖除 replaced 外的全部状态',
    !RECALLABLE_STATES.some(s => SCORED_STATES.includes(s))
    && [...RECALLABLE_STATES, ...SCORED_STATES, 'replaced'].sort().join() === [...all].sort().join());
  ok('SQL 片段由清单生成，不会与判定脱节',
    SCORED_STATES.every(s => SCORED_SQL.includes(`'${s}'`)) && !SCORED_SQL.includes("'pending'"), SCORED_SQL);

  const dom = await admin.get('/api/meta/domain');
  const tr = dom.data.domain.task_recall;
  ok('/api/meta/domain 下发同一份 task_recall', tr && tr.recallable.join() === RECALLABLE_STATES.join() && tr.scored.join() === SCORED_STATES.join(), show(tr));
  ok('字典补上 replaced 派发方式（界面不再自己写一份）',
    dom.data.domain.assign_method.values.replaced === states.ASSIGN_METHOD.replaced, show(dom.data.domain.assign_method.values));
  ok('留痕动作字典含撤回/收回',
    dom.data.domain.audit_action.values['group.withdraw'] === '撤回未分组' && /收回/.test(dom.data.domain.audit_action.values['assign.recall']));
}

/* ================= 2. 未下发：随便调 ================= */
head('2. 任务尚未下发：撤回未分组与跨组调剂都应放行');
const B1 = await buildBatch({ code: 'WDA', year: 2051, plan: [
  { seq: 1, who: '甲一', group: 'A组一' }, { seq: 2, who: '甲二', group: 'A组一' },
  { seq: 3, who: '甲三', group: 'A组二' }, { seq: 4, who: '甲四', group: 'A组二' }] });
{
  const p1 = B1.bySeq[1], g1 = B1.gByName['A组一'], g2 = B1.gByName['A组二'];
  ok('建组即归组（导入表「评审组」列自动建组）', !!g1 && !!g2 && (await linkOf(p1.id)).group_id === g1.id);
  ok('撤回未分组缺原因直接拒', (await admin.post(`/api/groups/${g1.id}/withdraw`, { project_ids: [p1.id] })).status === 400);
  const w = await admin.post(`/api/groups/${g1.id}/withdraw`, { project_ids: [p1.id], reason: '归组有误，退回重分' });
  ok('未派发时撤回成功', w.status === 200 && w.data.withdrawn.length === 1 && w.data.recalled === 0, show(w.data));
  ok('撤回后评审对象状态回到「已导入」', (await projRow(p1.id)).status === 'imported');
  ok('撤回后归组关系已删除', !(await linkOf(p1.id)));
  ok('撤回结果报出组内剩余与下限提示', w.data.group_after === 1 && w.data.under_min === false, `剩 ${w.data.group_after} 项`);
  const w2 = await admin.post(`/api/groups/${g1.id}/withdraw`, { project_ids: [p1.id], reason: '再撤一次' });
  ok('重复撤回不再制造第二条留痕式变更，明确告知已是未分组', w2.data.blocked.length === 1 && /未分组/.test(w2.data.blocked[0].reason), show(w2.data.blocked));
  const mv = await admin.post(`/api/groups/${g2.id}/move`, { project_id: B1.bySeq[4].id, to_group_id: g1.id, reason: '补回 A组一 数量' });
  ok('未派发时跨组调剂成功', mv.status === 200 && mv.data.recalled === 0, show(mv.data));
  ok('调剂写回 moved_from 留痕', (await linkOf(B1.bySeq[4].id)).moved_from === g2.id);
  const other = await admin.post(`/api/groups/${g2.id}/withdraw`, { project_ids: [B1.bySeq[4].id], reason: '在别人组里撤' });
  ok('不能在非所属组撤回他人的评审对象', /请在对应组内操作/.test(String(other.data?.blocked?.[0]?.reason || '')), show(other.data?.blocked));
}

/* ================= 2b. 组内序号：归组/撤回/调剂/手工排序 ================= */
head('2b. 组内序号：归组 1..N、撤回重排、调剂落末尾、手工排序与非法提交');
const B0 = await buildBatch({ code: 'WDQ', year: 2050, plan: [
  { seq: 1, who: '序一', group: '序组一' }, { seq: 2, who: '序二', group: '序组一' },
  { seq: 3, who: '序三', group: '序组一' }, { seq: 4, who: '序四', group: '序组二' }] });
{
  const g1 = B0.gByName['序组一'], g2 = B0.gByName['序组二'];
  const p1 = B0.bySeq[1], p2 = B0.bySeq[2], p3 = B0.bySeq[3], p4 = B0.bySeq[4];
  const groupSeq = async gid => (await admin.get('/api/projects', { batch_id: B0.batchId, group_id: gid, size: 200, sort: 'l.ordinal', dir: 'asc' }))
    .data.projects.map(p => [p.id, p.group_seq]);
  const seqOf = rows => rows.map(x => x[1]).join(',');
  ok('归组后组内序号为连续 1..N', seqOf(await groupSeq(g1.id)) === '1,2,3', show(await groupSeq(g1.id)));
  ok('组内序号没有 NULL 行', Number((await db.get('SELECT COUNT(*) AS c FROM project_group_link WHERE ordinal IS NULL')).c) === 0);

  const w = await admin.post(`/api/groups/${g1.id}/withdraw`, { project_ids: [p2.id], reason: '序号重排验证' });
  ok('撤回中间一项后本组仍连续 1..N（无空洞）', w.status === 200 && seqOf(await groupSeq(g1.id)) === '1,2', show(await groupSeq(g1.id)));

  const mv = await admin.post(`/api/groups/${g2.id}/move`, { project_id: p4.id, to_group_id: g1.id, reason: '序号落末尾验证' });
  const afterMove = await groupSeq(g1.id);
  ok('跨组调剂落到目标组末尾（组内序号 3）', mv.status === 200 && afterMove.length === 3
    && afterMove[2][0] === p4.id && Number(afterMove[2][1]) === 3, show(afterMove));
  ok('调出后原组重排无空洞', (await groupSeq(g2.id)).length === 0, show(await groupSeq(g2.id)));

  const rev = [p4.id, p3.id, p1.id];
  const put = await admin.put(`/api/groups/${g1.id}/order`, { project_ids: rev });
  const ordered = await groupSeq(g1.id);
  ok('手工排序成功且返回顺序与提交数组一致', put.status === 200 && ordered.map(x => x[0]).join() === rev.join()
    && seqOf(ordered) === '1,2,3', show(ordered));

  const badSubset = await admin.put(`/api/groups/${g1.id}/order`, { project_ids: [p4.id] });
  ok('只提交子集被拒且点明本组数量', badSubset.status === 400 && /当前 1 项/.test(String(badSubset.data?.message || '')), String(badSubset.data?.message || ''));
  const badForeign = await admin.put(`/api/groups/${g1.id}/order`, { project_ids: [p4.id, p3.id, 'not-a-member'] });
  ok('含非本组评审对象被拒', badForeign.status === 400 && /不属于该组/.test(String(badForeign.data?.message || '')), String(badForeign.data?.message || ''));
  const badDup = await admin.put(`/api/groups/${g1.id}/order`, { project_ids: [p4.id, p3.id, p4.id] });
  ok('去重后数量不足被拒（重复 id 不能凑数）', badDup.status === 400, String(badDup.data?.message || ''));
  const badEmpty = await admin.put(`/api/groups/${g1.id}/order`, { project_ids: [] });
  ok('空数组被拒', badEmpty.status === 400, String(badEmpty.data?.message || ''));

  const audit = await db.get("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'group.reorder' AND object_id = ?", [g1.id]);
  ok('手工排序写审计 group.reorder', Number(audit.c) === 1, `audit=${audit.c}`);
}

/* ================= 3. 下发后未评分：先收回再改 ================= */
head('3. 已下发但无人提交评分：改动要先明确同意收回任务');
const B2 = await buildBatch({ code: 'WDB', year: 2052, plan: [
  { seq: 1, who: '乙一', group: 'B组一' }, { seq: 2, who: '乙二', group: 'B组一' },
  { seq: 3, who: '乙三', group: 'B组二' }] });
const e1 = (await admin.post('/api/experts/batch', { experts: [
  { login_name: 'w_e1', name: '评委甲', org_name: '清华大学教务处', discipline: '新工科', avoid_orgs: [] },
  { login_name: 'w_e2', name: '评委乙', org_name: '浙江大学教师教学发展中心', discipline: '课程体系和教学内容', avoid_orgs: [] },
  { login_name: 'w_e3', name: '评委丙', org_name: '哈尔滨工业大学高等教育研究所', discipline: '大思政', avoid_orgs: [] }] })).data.created
  .reduce((a, c) => (a[c.login_name] = { id: c.id, name: c.name, pwd: c.initial_password }, a), {});
const ec = {};
for (const k of ['w_e1', 'w_e2', 'w_e3']) { ec[k] = client(); await ec[k].login(k, e1[k].pwd); }
{
  const g1 = B2.gByName['B组一'], g2 = B2.gByName['B组二'];
  await setPanel(g1.id, [e1.w_e1.id, e1.w_e2.id]);
  const s1 = await sync(g1.id);
  ok('按组派发：2 项 × 2 人 = 4 条任务', s1.status === 200 && (s1.data.assigned || []).length === 4, show({ a: s1.data.assigned?.length, sk: s1.data.skipped }));
  await setPanel(g2.id, [e1.w_e2.id]);
  await sync(g2.id);
  const p1 = B2.bySeq[1], p2 = B2.bySeq[2];
  ok('派发后评审对象进入「评审中」', (await projRow(p1.id)).status === 'reviewing');
  ok('未勾选收回时拒绝撤回，且库中一条任务都没动', await (async () => {
    const r = await admin.post(`/api/groups/${g1.id}/withdraw`, { project_ids: [p1.id], reason: '想撤一项' });
    const b = r.data?.blocked?.[0] || {};
    return r.status === 200 && b.needs_recall === 2 && /收回未评分任务/.test(b.reason || '')
      && (await countActive(p1.id)) === 2 && !!(await linkOf(p1.id));
  })());
  const mv = await admin.post(`/api/groups/${g1.id}/move`, { project_id: p2.id, to_group_id: g2.id, reason: '方向不符' });
  ok('未勾选收回时跨组调剂返回 NEEDS_RECALL', mv.status === 409 && mv.data.error === 'NEEDS_RECALL', `${mv.status} ${mv.data.error}`);

  const w = await admin.post(`/api/groups/${g1.id}/withdraw`, { project_ids: [p1.id], reason: '归组有误，退回重分', allow_recall_unscored: true });
  ok('勾选收回后撤回成功', w.status === 200 && w.data.withdrawn.length === 1 && w.data.recalled === 2, show({ wd: w.data.withdrawn.length, rc: w.data.recalled }));
  ok('撤回时两步回退（评审中 → 已分组 → 已导入）不留中间态', (await projRow(p1.id)).status === 'imported');
  const his = await db.all('SELECT * FROM assign_task WHERE project_id = ? AND status = ? ORDER BY replaced_at', [p1.id, 'replaced']);
  ok('收回的任务转历史且不删除', his.length === 2 && his.every(x => !x.active_key), `历史 ${his.length} 条`);
  ok('收回留痕写明"管理员收回任务"与原因', his.every(x => /管理员收回任务/.test(x.replace_reason || '') && /归组有误/.test(x.replace_reason || '')), show(his[0]?.replace_reason));
  ok('收回原因写进 project 状态回退留痕（updated_at 之后可查审计）',
    (await db.get("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'group.withdraw' AND object_id = ?", [g1.id])).c >= 1);

  const t1 = (await tasksOf(B2.batchId)).find(x => x.project_id === p2.id);
  const taskIds = (await db.all('SELECT id FROM assign_task WHERE project_id = ? AND active_key IS NOT NULL', [p2.id])).map(x => x.id);
  const rec = await admin.post('/api/assign/recall', { task_ids: taskIds, reason: '经沟通改由他人评' });
  ok('收回接口按任务号收回并回报数量', rec.status === 200 && rec.data.recalled.length === taskIds.length, show(rec.data?.recalled?.length));
  ok('收回后库中该项目无生效任务', (await countActive(p2.id)) === 0);
  ok('收回接口必须填原因', (await admin.post('/api/assign/recall', { task_ids: taskIds })).status === 400);
  const noop = await admin.post('/api/assign/recall', { task_ids: taskIds, reason: '再收一次' });
  ok('已收回的任务再调用不产生二次变更', noop.status === 409 || /没有可收回/.test(String(noop.data?.message || '')), `${noop.status} ${show(noop.data)}`);
  void t1;
}

/* ================= 4. 权限收紧不留窗口 ================= */
head('4. 收回任务后专家侧立即看不到该评审对象（权限缓存同批作废）');
{
  const g1 = B2.gByName['B组一'];
  const p3 = B2.bySeq[1];               // 第 3 节里已撤回未分成的评审对象
  const mine = (await ec.w_e1.get('/api/review/tasks', { batch_id: B2.batchId })).data;
  ok('被收回的专家待评列表里不再有该评审对象', !mine.tasks.some(t => t.project_id === p3.id), `仍剩 ${mine.tasks.length} 条`);
  const ver = await db.get(
    `SELECT v.id FROM material_version v JOIN material m ON m.id = v.material_id
     WHERE v.is_current = 1 AND v.project_id = ? LIMIT 1`, [p3.id]);
  const tok = await ec.w_e1.get(`/api/materials/versions/${ver.id}/preview-token`);
  ok('对该评审材料的预览票据申请被拒（403）', tok.status === 403, `${tok.status} ${show(tok.data)}`);
  const still = (await ec.w_e2.get('/api/review/tasks', { batch_id: B2.batchId })).data;
  ok('同组另一位评委的任务不受影响', still.tasks.length >= 1, `${still.tasks.length} 条`);
  void g1;
}

/* ================= 5. 已提交评分：硬闸 ================= */
head('5. 已有评委提交评分：撤回/换组/改名单都不能让分数消失');
const B3 = await buildBatch({ code: 'WDC', year: 2053, plan: [
  { seq: 1, who: '丙一', group: 'C组一' }, { seq: 2, who: '丙二', group: 'C组一' }] });
const C = {};
{
  const g1 = B3.gByName['C组一'];
  await setPanel(g1.id, [e1.w_e1.id, e1.w_e2.id]);
  const s = await sync(g1.id);
  ok('派发 2 项 × 2 人成功', s.status === 200 && (s.data.assigned || []).length === 4, show(s.data?.assigned?.length));
  const ct = await db.all('SELECT id, project_id, expert_id FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL', [B3.batchId]);
  C.p1task = ct.find(x => x.project_id === B3.bySeq[1].id && x.expert_id === e1.w_e1.id);
  C.p1other = ct.find(x => x.project_id === B3.bySeq[1].id && x.expert_id === e1.w_e2.id);
  const sub = await ec.w_e1.post(`/api/review/task/${C.p1task.id}/submit`, { total_score: 88, overall_opinion: '成效显著，建议推广', acknowledged: true });
  ok('专家提交总分成功（后续作为"已交分"样本）', sub.status === 200, `${sub.status} ${show(sub.data)}`);
  const ld = await dispatchLoadOf([B3.bySeq[1].id]);
  const one = ld.get(B3.bySeq[1].id);
  ok('派发负担算得清：2 条生效、1 条已交分、1 条待评',
    one.active === 2 && one.scored === 1 && one.unscored === 1, show(one));

  const w = await admin.post(`/api/groups/${g1.id}/withdraw`, { project_ids: [B3.bySeq[1].id], reason: '想撤回', allow_recall_unscored: true });
  const blk = w.data?.blocked?.[0] || {};
  ok('已交分的评审对象拒绝撤回（连勾选收回也不放行）', blk.scored === true && /提交评分/.test(blk.reason || ''), show(blk));
  ok('拒绝后生效任务与分数一条不少', (await countActive(B3.bySeq[1].id)) === 2
    && (await db.get('SELECT COUNT(*) AS c FROM review_submission')).c >= 1);
  const g2 = await admin.post('/api/groups', { batch_id: B3.batchId, name: 'C组二', min_projects: 1, max_projects: 10 });
  const mv = await admin.post(`/api/groups/${g1.id}/move`, { project_id: B3.bySeq[1].id, to_group_id: g2.data.id, reason: '换组', allow_recall_unscored: true });
  ok('已交分的评审对象拒绝跨组调剂（SCORED_LOCK）', mv.status === 409 && mv.data.error === 'SCORED_LOCK', `${mv.status} ${mv.data.error}`);
  const rc = await admin.post('/api/assign/recall', { task_ids: [C.p1task.id], reason: '想把已交分的收回' });
  ok('收回接口对已交分的任务不动它，并指路「替换评委／改名单」', rc.status === 200 && rc.data.recalled.length === 0 && rc.data.scored.length === 1
    && /替换评委/.test(rc.data.message || ''), show(rc.data?.message));
  ok('已交分任务仍在生效集里', !!(await taskRow(C.p1task.id)).active_key);

  /* 名单里把已交分的评委移出：按需求 §7 第 6 条，下轮派发时其任务一律收回、分数转"不计入"（留痕可查） */
  await setPanel(g1.id, [e1.w_e2.id, e1.w_e3.id]);
  const mid = await admin.get(`/api/assign/groups/${g1.id}/off-panel`);
  ok('改完名单还没派发：名单外两条任务都能查出来，并标明哪条已带分数',
    mid.data.tasks.length === 2 && mid.data.scored === 1 && mid.data.unscored === 1
    && mid.data.tasks.filter(x => x.recallable === false).length === 1, show({ n: mid.data.tasks?.length, sc: mid.data.scored }));
  const ovMid = await admin.get(`/api/assign/groups-overview?batch_id=${B3.batchId}`);
  const gMid = (ovMid.data.groups || []).find(x => x.id === g1.id);
  ok('名单外任务不冒充当前名单已派：task_count 仍记全部生效任务，panel_task_count 与 gap 只按当前名单算',
    gMid?.task_count === 4 && gMid?.off_panel === 2 && gMid?.panel_task_count === 2
    && gMid?.tasks_expected === 4 && gMid?.gap === 2,
    show({ task_count: gMid?.task_count, off_panel: gMid?.off_panel, panel_task_count: gMid?.panel_task_count, gap: gMid?.gap }));
  const s2 = await sync(g1.id);
  ok('派发时收回名单外专家的全部任务，并单独报出其中有分数的条数',
    (s2.data.recalled || []).length === 2 && s2.data.recalled_scored === 1
    && (s2.data.recalled || []).filter(x => x.had_submitted).length === 1,
    show({ rc: s2.data.recalled?.length, sc: s2.data.recalled_scored }));
  ok('补派新名单的评委', (s2.data.assigned || []).length === 2, show(s2.data.assigned?.length));
  const kept = await taskRow(C.p1task.id);
  ok('已交分任务转历史且不删除', kept.status === 'replaced' && !kept.active_key, `${kept.status}/${kept.active_key}`);
  ok('原提交分数记录仍在库里（只是不再计入）',
    Number((await db.get('SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ?', [C.p1task.id])).c) === 1);
  ok('收回后名单外不再有生效任务', (await admin.get(`/api/assign/groups/${g1.id}/off-panel`)).data.tasks.length === 0);
  const ovAfter = await admin.get(`/api/assign/groups-overview?batch_id=${B3.batchId}`);
  const gAfter = (ovAfter.data.groups || []).find(x => x.id === g1.id);
  ok('派发后当前名单任务补齐：panel_task_count=应派、off_panel=0、gap=0',
    gAfter?.panel_task_count === gAfter?.tasks_expected && gAfter?.off_panel === 0 && gAfter?.gap === 0,
    show({ panel_task_count: gAfter?.panel_task_count, expected: gAfter?.tasks_expected, off_panel: gAfter?.off_panel, gap: gAfter?.gap }));
  const newPanel = await admin.get(`/api/groups/${g1.id}/check`);
  ok('组内校验接口不受影响仍可派发', newPanel.status === 200 && newPanel.data.projects === 2, show(newPanel.data));

  /* 汇总表口径：分数以 off_panel 留痕、不计入均分 */
  const grid = await admin.get('/api/summary/live', { batch_id: B3.batchId });
  const row = (grid.data.rows || []).find(r => r.project_id === B3.bySeq[1].id);
  const cell = (row?.cells || []).find(c => c.expert === e1.w_e1.name);
  ok('实时表仍露出这位评委的分数（不是凭空少一列）', !!cell && Number(cell.total) === 88, show(row?.cells?.map(c => [c.expert, c.state, c.total])));
  ok('该格标为 off_panel 且计入=否', cell?.state === 'off_panel' && (row.off_panel_experts || []).includes(e1.w_e1.name), show(cell?.state));
  ok('均分不再包含这份 88 分', Number(row.submitted) === 0 && Number(row.used_count) === 0, show({ sub: row.submitted, used: row.used_count }));
  ok('留痕里写清这份分数为什么不在汇总里', /移出本组评委名单|追溯/.test(String(cell?.reason || '')), String(cell?.reason || '').slice(0, 46));
}

/* ================= 6. 批量导入通道同口径 ================= */
head('6. 「建组·评委·派发」批量导入：换组代价在预览里算清，正式导入需明确确认');
const wbOf = sheets => {
  const wb = XLSX.utils.book_new();
  for (const [n, aoa] of sheets) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), n);
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
};
const asForm = (buf, batchId, extra = {}, name = 'panel.xlsx') => {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
  fd.append('batch_id', batchId);
  for (const [k, v] of Object.entries(extra)) fd.append(k, String(v));
  return fd;
};
{
  const g1 = B3.gByName['C组一'], g2 = (await admin.get('/api/groups', { batch_id: B3.batchId })).data.groups.find(x => x.name === 'C组二');
  /* 上一节改过名单，甲专家那条已交分的任务被收回了；这里让仍在名单内的乙专家重新交一份，
     重新构造出"名单内、已提交评分"的评审对象——批量导入要挡的就是这种。 */
  const b2task = await db.get(
    'SELECT id FROM assign_task WHERE project_id = ? AND expert_id = ? AND active_key IS NOT NULL',
    [B3.bySeq[1].id, e1.w_e2.id]);
  const sub2 = await ec.w_e2.post(`/api/review/task/${b2task.id}/submit`, { total_score: 91, overall_opinion: '成效显著', acknowledged: true });
  ok('名单内评委重新提交一份分数（构造导入要挡的场景）', sub2.status === 200, `${sub2.status} ${show(sub2.data?.total)}`);
  /* 评审对象2 号上有 2 条待评任务（评委乙、评委丙），换组时两条都要收回；评审对象1 号已交分 → 阻塞 */
  const p1Before = await countActive(B3.bySeq[1].id);
  const buf = wbOf([
    ['评审组', [['评审组名称', '学科方向', '评审对象数下限', '评审对象数上限'], ['C组二', '综合', 1, 10]]],
    ['组内评审对象', [['评审组名称', '单位推荐序号', '评审对象名称'], ['C组二', 1, ''], ['C组二', 2, '']]],
    ['组评委', [['评审组名称', '登录账号', '专家姓名'], ['C组二', 'w_e3', '评委丙']]],
  ]);
  const pv = await admin.form('/api/groups/import-panel/preview', asForm(buf, B3.batchId));
  const d = pv.data || {};
  ok('预览：已交分的换组被判为需修正问题', d.summary?.blocked === true
    && (d.issues || []).some(x => /提交评分/.test(x.reason || '')), show(d.issues));
  ok('预览：待评换组的收回代价算进 summary', d.summary?.recall_required === true && d.summary?.tasks_recall === 2
    && d.summary?.projects_recall === 1, show({ rr: d.summary?.recall_required, tr: d.summary?.tasks_recall, pr: d.summary?.projects_recall }));
  const cm = await admin.form('/api/groups/import-panel/commit', asForm(buf, B3.batchId));
  ok('存在需修正问题时拒绝执行', cm.status >= 400 && /未执行/.test(String(cm.data?.message || '')), show(cm.data?.message));

  /* 只换那项待评的评审对象：预览给出确认要求，不带确认参数就 409 */
  const buf2 = wbOf([
    ['评审组', [['评审组名称', '学科方向', '评审对象数下限', '评审对象数上限'], ['C组二', '综合', 1, 10]]],
    ['组内评审对象', [['评审组名称', '单位推荐序号', '评审对象名称'], ['C组二', 2, '']]],
    ['组评委', [['评审组名称', '登录账号', '专家姓名'], ['C组二', 'w_e3', '评委丙']]],
  ]);
  const pv2 = await admin.form('/api/groups/import-panel/preview', asForm(buf2, B3.batchId));
  ok('只换待评评审对象时预览可执行但仍需确认', pv2.data.summary?.blocked === false && pv2.data.summary?.recall_required === true, show(pv2.data.summary));
  const cm2 = await admin.form('/api/groups/import-panel/commit', asForm(buf2, B3.batchId));
  ok('未带收回确认参数时正式导入返回 NEEDS_RECALL', cm2.status === 409 && cm2.data.error === 'NEEDS_RECALL', `${cm2.status} ${cm2.data?.error}`);
  ok('拒绝执行时归组关系没被改动', (await linkOf(B3.bySeq[2].id)).group_id === g1.id);
  const cm3 = await admin.form('/api/groups/import-panel/commit', asForm(buf2, B3.batchId, { allow_recall_unscored: 'true' }));
  ok('确认后导入执行成功', cm3.status === 200 && cm3.data.stats?.groups_failed === 0, show(cm3.data?.stats));
  ok('导入先收回原组任务再改归组，随后按新组名单补派',
    cm3.data.stats?.tasks_recalled_by_move === 2 && (await linkOf(B3.bySeq[2].id)).group_id === g2.id
    && (await projRow(B3.bySeq[2].id)).status === 'reviewing' && cm3.data.stats?.tasks_assigned === 1,
    show({ mv: cm3.data.stats?.tasks_recalled_by_move, as: cm3.data.stats?.tasks_assigned, st: (await projRow(B3.bySeq[2].id)).status }));
  ok('导入后该评审对象在新组有 1 条生效任务（名单只有评委丙）', (await countActive(B3.bySeq[2].id)) === 1);
  ok('已交分那条评审对象没被导入动过', (await countActive(B3.bySeq[1].id)) === p1Before, `${p1Before} → ${await countActive(B3.bySeq[1].id)}`);
}

/* ================= 7. 直接调用服务函数：闸门不受界面约束 ================= */
head('7. 绕过界面直接调服务函数，闸门与状态机同样成立');
{
  const g1 = B2.gByName['B组一'];
  const p = B2.bySeq[3];                       // 在 B组二，已派给 w_e2
  const before = await countActive(p.id);
  const r = await withdrawFromGroup({ groupId: g1.id, projectIds: [p.id], reason: '在别人组里撤', actorId: null });
  ok('服务层同样拒绝跨组撤回', r.blocked.length === 1 && /请在对应组内操作/.test(r.blocked[0].reason), show(r.blocked));
  ok('拒绝后任务数量不变', (await countActive(p.id)) === before, `${before} → ${await countActive(p.id)}`);
  const r2 = await moveToGroup({ fromGroupId: B2.gByName['B组二'].id, toGroupId: g1.id, projectId: p.id, reason: '换组', actorId: null })
    .then(() => 'ok', e => e.message);
  ok('未勾选收回时服务层抛中文原因', /未评分任务/.test(String(r2)), String(r2).slice(0, 60));
  const r3 = await withdrawFromGroup({ groupId: B2.gByName['B组二'].id, projectIds: [p.id], reason: '退回重分', actorId: null, allowRecallUnscored: true });
  ok('勾选后服务层撤回成功且状态回到已导入', r3.withdrawn.length === 1 && (await projRow(p.id)).status === 'imported', show(r3.message));
  const r4 = await recallTasks({ projectId: p.id, reason: '再收一次', actorId: null });
  ok('对已无生效任务的评审对象收回：如实回报 nothing', r4.nothing === true && r4.recalled.length === 0, show(r4));
  const bogus = await recallTasksIn(db, [{ id: '库里没有的任务号', project_id: p.id, expert_id: e1.w_e1.id, status: 'pending', active_key: 'x', name: '评委甲' }],
    { reason: '探针', actorId: null }).then(() => 'ok', e => e.message);
  ok('收回打空时如实报错，绝不"返回清单但库里一条没改"', /收回失败|请刷新/.test(String(bogus)), String(bogus).slice(0, 60));
  ok('收回缺任务号时直接拒绝，不拼一个错的 WHERE', await recallTasksIn(db,
    [{ project_id: p.id, expert_id: e1.w_e1.id, status: 'pending', active_key: 'x' }], { reason: '探针', actorId: null })
    .then(() => false, e => /缺少任务号/.test(e.message)));
  ok('缺原因的收回调用一律拒绝', await recallTasks({ projectId: p.id, actorId: null }).then(() => false, e => /原因/.test(e.message)));
}

/* ================= 8. 静态约束：口径不许在界面里再写一遍 ================= */
head('8. 静态约束：界面不再自派分类、旧「强制调剂」通道已封死');
{
  const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
  const panel = read('web/js/views/panel.js');
  const dom = read('web/js/domain.js');
  const grp = read('server/services/grouping.mjs');
  const asn = read('server/services/assign.mjs');
  const pim = read('server/services/panel-import.mjs');
  ok('panel.js 不再自带派发方式字典', !/METHOD_LABEL\s*=/.test(panel));
  ok('panel.js 收回/调剂一律走 allow_recall_unscored，没有 force 开关', !/\bforce\b/.test(panel) && /allow_recall_unscored/.test(panel));
  ok('panel.js 用字典判断"可收回/已带分"，不自己列状态名',
    /taskIsRecallable\(/.test(panel) && /taskHasScore\(/.test(panel) && !/['"]pending['"]\s*,\s*['"]in_progress['"]/.test(panel));
  ok('domain.js 兜底与下发键一致', /task_recall:\s*{/.test(dom) && /recallableStates\s*=/.test(dom));
  /* 全仓扫一遍：这两份清单只许在 grouping.mjs 定义一次，别处只能 import */
  const serverFiles = [];
  const walk = d => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else if (p.endsWith('.mjs')) serverFiles.push(p); } };
  walk(path.join(ROOT, 'server'));
  const defs = serverFiles.filter(f => /export const (RECALLABLE_STATES|SCORED_STATES)/.test(fs.readFileSync(f, 'utf8')));
  ok('可收回 / 已带分清单只在 grouping.mjs 定义一处',
    defs.length === 1 && defs[0].endsWith('grouping.mjs'), defs.map(f => path.basename(f)).join(','));
  ok('派发服务从 grouping 取清单，不自写状态名', /from '.\/grouping.mjs'/.test(asn) && !/status IN \('submitted'/.test(asn));
  ok('按组派发收回名单外任务时区分有没有分数（had_submitted / recalled_scored）',
    /had_submitted/.test(asn) && /recalled_scored/.test(asn) && !/held/.test(asn));
  ok('收回/调剂的闸门只在 grouping.mjs 判定，派发服务不参与', !/withdrawFromGroup|moveToGroup/.test(asn));
  ok('批量导入换组前先收回任务，且复用同一函数', /recallTasksIn/.test(pim) && /dispatchLoadOf/.test(pim));
  ok('跨组调剂的组号不再改写历史任务', !/UPDATE assign_task SET group_id/.test(grp));
  ok('撤回未分组走状态机（不裸 UPDATE project SET status）', !/UPDATE project SET status/.test(grp));
  const routes = read('server/modules/group.routes.mjs');
  ok('/move 路由已改为服务函数调用，不再有 force 断言', /moveToGroup\(/.test(routes) && !/req\.body\.force/.test(routes));
  ok('撤回未分组有独立路由与留痕', /:id\/withdraw/.test(routes) && /'group\.withdraw'/.test(routes));
}

console.log(`\n分组与评委下发闸门自检：${passed} 通过 / ${failed} 失败`);
await drainDb();
server.close();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用，留着临时目录不影响结论 */ }
process.exit(failed ? 1 : 0);
