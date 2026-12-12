/**
 * 批量导入按评审阶段分流专项自检（任务 #74 / #82）
 *
 * 这一轮改的是一个"改错了就没有退路"的行为，所以每条断言都直接查库，不看界面文案：
 *   1) 评审未开始：包内同名文件经确认后【就地替换当前版，不记录历史版本】——
 *      版本行数一条不多、ver_no 不变、当前版指纹换成新内容；没表态或表态不覆盖时一份也不写；
 *      想留历史必须回到材料页单份上传（那条通道仍然只增不删、只增不改）。
 *   2) 评审已开始（整届进入评审中，或该项评审对象已派发/已评分）：批量导入【一律不碰已有文件】，
 *      只把缺的那份补挂上；专家正在看的那一份字节与 storage_key 都不变，也不触发重评。
 *   3) 三条通道（单次请求的小包、分片续传的作业、表+材料合并导入）用同一套判定，
 *      判定只有一处来源（package-import.mjs 的 materialActionOf + states.mjs 的 REVIEW_STARTED_STATUSES），
 *      界面不再自己数 reviewing/summarized/archived。
 *
 * 用法：node scripts/check-import-by-stage.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-stage-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'stage.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'stage-test-secret';
process.env.PORT = String(19800 + (process.pid % 180));

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
const XLSX = await import('xlsx');
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { digest } = await import('../server/lib/storage.mjs');
const { IMPORT_COLUMNS } = await import('../server/services/xlsx-import.mjs');
const { REVIEW_STARTED_STATUSES, reviewStartedByStatus } = await import('../server/services/states.mjs');
const { materialActionOf, importStageOf } = await import('../server/services/package-import.mjs');
const { IMPORT_ITEM_STATUS, IMPORT_ACTIONS, OVERWRITE_MODE_LABEL } = await import('../server/services/import-job.mjs');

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
const show = v => JSON.stringify(v ?? null).slice(0, 200);

function client() {
  let cookie = '';
  const call = async (method, p, body, opt = {}) => {
    const headers = { ...opt.headers };
    if (cookie) headers.Cookie = cookie;
    const init = { method, headers };
    if (opt.form) init.body = opt.form;
    else if (opt.raw !== undefined) init.body = opt.raw;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, init);
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  return {
    get: (p, q) => call('GET', p + (q ? '?' + new URLSearchParams(q).toString() : '')),
    post: (p, b) => call('POST', p, b),
    put: (p, b) => call('PUT', p, b),
    putRaw: (p, buf, o = {}) => call('PUT', p, undefined, { ...o, raw: buf }),
    form: (p, fd) => call('POST', p, undefined, { form: fd }),
    login: (u, pw) => call('POST', '/api/auth/login', { login_name: u, password: pw }),
  };
}
const admin = client();
await admin.login('admin', 'Admin@2026');

/* ---------------- 造数据的小工具 ---------------- */
const pdfOf = tag => Buffer.from(simplePdf({ title: 'STAGE ' + tag, lines: ['阶段分流材料 ' + tag] }));
const UNIT = '某某大学人工智能学院';
const CHUNK_MIN = 64 * 1024;

/** 建一个"两项评审对象"的届次（材料另用 zip 挂，方便控制每一份的内容） */
async function buildBatch({ code, year, seqs = [1, 2] }) {
  const b = await admin.post('/api/batches', {
    year, code, name: year + '年教学成果奖（导入阶段分流）', level: '校级',
    review_start: '2020-01-05T09:00', review_end: year + '-12-31T18:00',
  });
  const batchId = b.data.id;
  await admin.put('/api/batches/' + batchId + '/params', { params: { group_min_projects: 1, group_max_projects: 10 } });

  const HEADER = IMPORT_COLUMNS.map(c => c.header);
  const putCell = (row, key, v) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = v; };
  const rows = seqs.map((seq, i) => {
    const row = HEADER.map(() => '');
    putCell(row, 'recommend_seq', seq); putCell(row, 'title', code + ' 评审对象 ' + seq + ' 号');
    putCell(row, 'member_total', 1); putCell(row, 'member1_name', code + '完成人' + (i + 1)); putCell(row, 'member1_no', code + '77' + i);
    putCell(row, 'recommend_unit', UNIT); putCell(row, 'is_joint', '否');
    putCell(row, 'member_units', UNIT); putCell(row, 'category_code', '05');
    putCell(row, 'practice_years', 3); putCell(row, 'group_name', code + '组');
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADER, ...rows]), '成果信息汇总表');
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }))]), code + '表.xlsx');
  fd.append('batch_id', batchId); fd.append('dry_run', '0');
  const im = await admin.form('/api/projects/import', fd);
  if (im.status !== 200) throw new Error('导入汇总表失败：' + show(im.data));

  const list = await admin.get('/api/projects?batch_id=' + batchId + '&size=50');
  const bySeq = Object.fromEntries(list.data.projects.map(p => [p.recommend_seq, p.id]));
  return { batchId, code, bySeq, seqs };
}

/** 目录名「推荐单位-第一完成人姓名」；包内可只放其中几项、每项只放一份 */
function packOf(parts) {
  const entries = [];
  for (const p of parts) {
    const name = UNIT + '-' + p.code + '完成人' + p.seq;
    if (p.app) entries.push({ name: name + '/' + name + '-申报书.pdf', data: p.app });
    if (p.annex) entries.push({ name: name + '/' + name + '-附件.pdf', data: p.annex });
  }
  return zip(entries);
}
function zipForm(buf, batchId, extra = {}, name = 'stage.zip') {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/zip' }), name);
  fd.append('batch_id', batchId);
  for (const [k, v] of Object.entries(extra)) fd.append(k, String(v));
  return fd;
}
const materialsPreview = (buf, batchId) => admin.form('/api/projects/import-materials/preview', zipForm(buf, batchId));
const materialsCommit = (buf, batchId, extra = {}) => admin.form('/api/projects/import-materials/commit', zipForm(buf, batchId, extra));
const packagePreview = (buf, batchId) => admin.form('/api/projects/import-package/preview', zipForm(buf, batchId, {}, 'stage-pkg.zip'));
const packageCommit = (buf, batchId, extra = {}) => admin.form('/api/projects/import-package/commit', zipForm(buf, batchId, extra, 'stage-pkg.zip'));

/** 直接查库：某项评审对象某类材料的当前版 / 全部版本 / 本届版本总数 */
const currentOf = (projectId, kind) => db.get(
  'SELECT v.* FROM material_version v JOIN material m ON m.id = v.material_id WHERE v.is_current = 1 AND v.project_id = ? AND m.kind = ?',
  [projectId, kind]);
const versionRowsOf = (projectId, kind) => db.all(
  'SELECT v.* FROM material_version v JOIN material m ON m.id = v.material_id WHERE v.project_id = ? AND m.kind = ? ORDER BY v.ver_no',
  [projectId, kind]);
const totalVersions = async batchId => Number((await db.get(
  'SELECT COUNT(*) AS c FROM material_version v JOIN project p ON p.id = v.project_id WHERE p.batch_id = ?', [batchId])).c);
const matOf = async (projectId, kind) => (await admin.get('/api/projects/' + projectId)).data.materials.find(m => m.kind === kind);
/** 走分片通道把整包传上去并合并（作业通道要的是 upload_session，不是表单文件） */
async function uploadAndMerge(batchId, buf, fileName) {
  const chunk = Math.max(CHUNK_MIN, buf.length);
  const s = await admin.post('/api/uploads', {
    batch_id: batchId, mode: 'materials_package', file_name: fileName, size_bytes: buf.length, chunk_size: chunk,
  });
  const total = Math.ceil(buf.length / chunk);
  for (let i = 0; i < total; i++) {
    const put = await admin.putRaw('/api/uploads/' + s.data.id + '/parts/' + (i + 1), buf.subarray(i * chunk, (i + 1) * chunk),
      { headers: { 'Content-Type': 'application/octet-stream' } });
    if (put.status !== 200) throw new Error('分片 ' + (i + 1) + ' 上传失败：' + show(put.data));
  }
  const merged = await admin.post('/api/uploads/' + s.data.id + '/complete', {});
  return { id: s.data.id, merged: merged.data?.status };
}

/* ================= 1. 判定本身 ================= */
head('1. 阶段判定与四种类别：判定只有一处来源');
{
  const A1 = materialActionOf({ hasCurrent: false, sameAsCurrent: false, reviewStarted: false });
  const B1 = materialActionOf({ hasCurrent: true, sameAsCurrent: true, reviewStarted: false });
  const C1 = materialActionOf({ hasCurrent: true, sameAsCurrent: false, reviewStarted: false });
  const D1 = materialActionOf({ hasCurrent: true, sameAsCurrent: false, reviewStarted: true });
  const E1 = materialActionOf({ hasCurrent: true, sameAsCurrent: true, reviewStarted: true });
  ok('库里没有 → initial（直接挂上）', A1 === 'initial', A1);
  ok('内容一致 → unchanged（开始与否都不写）', B1 === 'unchanged' && E1 === 'unchanged', B1 + '/' + E1);
  ok('评审未开始且内容不同 → replace（同名覆盖）', C1 === 'replace', C1);
  ok('评审已开始且内容不同 → kept（不碰已有文件）', D1 === 'kept', D1);
  ok('已开始的届次状态集合就是服务端那三份', REVIEW_STARTED_STATUSES.join(',') === 'reviewing,summarized,archived', REVIEW_STARTED_STATUSES.join(','));
  ok('reviewStartedByStatus 对每个届次状态给出不含糊的是非',
    ['draft', 'importing'].every(s => reviewStartedByStatus(s) === false)
    && ['reviewing', 'summarized', 'archived'].every(s => reviewStartedByStatus(s) === true)
    && reviewStartedByStatus('') === false && reviewStartedByStatus(undefined) === false);

  const b0 = await admin.post('/api/batches', { year: 2041, code: 'STG0', name: '判定用届次', level: '校级',
    review_start: '2020-01-05T09:00', review_end: '2041-03-05T18:00' });
  const st1 = await importStageOf(b0.data.id, []);
  ok('新建届次（draft）整届未开始', st1.batch_started === false && st1.batch_status === 'draft', show(st1));
  await db.run("UPDATE batch SET status = 'summarized' WHERE id = ?", [b0.data.id]);
  const st2 = await importStageOf(b0.data.id, ['任意项目 id']);
  ok('已汇总届次：不看逐项，整届一律已开始', st2.batch_started === true && st2.started.has('任意项目 id'), show({ started: st2.started.size }));
  const err = await importStageOf('查无此届', []).then(() => null, e => e.message);
  ok('届次查不到时直说，不默认"未开始"继续写', /届次不存在/.test(String(err)), String(err).slice(0, 44));
  /* b0 留在沙箱库里即可（整个临时库用完就删）：删届次要三轮确认，那是另一条链路的验收 */
}

/* ================= 2. 评审未开始：覆盖不留历史 ================= */
head('2. 评审未开始的批量导入：确认后同名覆盖，且不记录历史版本');
const A = await buildBatch({ code: 'STA', year: 2042 });
{
  const p1 = A.bySeq[1], p2 = A.bySeq[2];
  const first = await materialsCommit(packOf([
    { seq: 1, code: 'STA', app: pdfOf('A1'), annex: pdfOf('A2') },
    { seq: 2, code: 'STA', app: pdfOf('A3'), annex: pdfOf('A4') },
  ]), A.batchId);
  ok('首轮导入：四份材料各建一个版本', first.status === 200 && Number(first.data.versions) === 4, first.status + ' ' + show(first.data && first.data.stats));
  const vBefore = await totalVersions(A.batchId);
  const cur1 = await currentOf(p1, 'application');
  ok('首轮当前版是 v1 且指纹就是包内那份', cur1.ver_no === 1 && String(cur1.sha256) === digest(pdfOf('A1')), 'ver_no=' + cur1.ver_no);

  /* 换内容的包：两项评审对象的四份文件都改了 */
  const newBuf = packOf([
    { seq: 1, code: 'STA', app: pdfOf('A1-v2'), annex: pdfOf('A2-v2') },
    { seq: 2, code: 'STA', app: pdfOf('A3-v2'), annex: pdfOf('A4-v2') },
  ]);
  const pv = await materialsPreview(newBuf, A.batchId);
  const s = pv.data.summary || {};
  ok('预览：四份都判为同名覆盖，且需要表态', s.will_replace === 4 && s.replace_projects === 2 && s.review_started === false,
    'will_replace=' + s.will_replace + ' 涉及=' + s.replace_projects + ' 阶段=' + s.batch_status);
  const slot = (pv.data.rows.find(r => r.project_id === p1) || {}).materials?.find(m => m.kind === 'application') || {};
  /* 文件名判的是 legacy 材料包里的实际文件名（夹具按「…-申报书.pdf」打包，匹配词表也是这一词）；
     通用称谓改词不影响包内文件名，这里必须按包内真实名断言。 */
  ok('预览带出库中当前版号与包内文件名', slot.action === 'replace' && slot.current_ver === 1 && /申报书/.test(String(slot.file)),
    show({ action: slot.action, current_ver: slot.current_ver, file: slot.file }));

  const noDec = await materialsCommit(newBuf, A.batchId);
  ok('不表态：一份也不写，只点名待确认', noDec.status === 200 && Number(noDec.data.replaced) === 0
    && Number(noDec.data.versions) === 0 && (noDec.data.needs_confirm || []).length === 4,
    'replaced=' + noDec.data.replaced + ' needs_confirm=' + (noDec.data.needs_confirm || []).length);
  ok('不表态后库里字节没变', String((await currentOf(p1, 'application')).sha256) === String(cur1.sha256));
  ok('未表态的措辞是"覆盖前需确认"', /覆盖前需确认/.test(String((noDec.data.needs_confirm || [])[0]?.reason || '')),
    show((noDec.data.needs_confirm || [])[0]?.reason));

  const none = await materialsCommit(newBuf, A.batchId, { file_overwrite: 'none' });
  ok('明确选了不覆盖：仍是一份不写', none.status === 200 && Number(none.data.replaced) === 0 && Number(none.data.versions) === 0,
    'replaced=' + none.data.replaced);
  ok('选了不覆盖的措辞是"保持库中当前版"', /已选择不覆盖|保持库中当前版/.test(String((none.data.needs_confirm || [])[0]?.reason || '')),
    show((none.data.needs_confirm || [])[0]?.reason));
  ok('两种"没写"之间库里字节仍一致、版本行数没变',
    String((await currentOf(p1, 'application')).sha256) === String(cur1.sha256) && await totalVersions(A.batchId) === vBefore,
    vBefore + ' → ' + await totalVersions(A.batchId));

  /* 逐条表态：只覆盖 1 号评审对象 */
  const ids = await materialsCommit(newBuf, A.batchId, { file_overwrite: p1 });
  ok('逐条表态只覆盖勾选那一项', ids.status === 200 && Number(ids.data.replaced) === 2 && Number(ids.data.versions) === 0,
    'replaced=' + ids.data.replaced + ' versions=' + ids.data.versions);
  const after1 = await currentOf(p1, 'application');
  ok('被覆盖的项：当前版换成新内容，版本号仍是 v1',
    String(after1.sha256) === digest(pdfOf('A1-v2')) && after1.ver_no === 1, 'ver_no=' + after1.ver_no);
  ok('覆盖不留历史：该项仍只有 1 条版本记录', (await versionRowsOf(p1, 'application')).length === 1,
    (await versionRowsOf(p1, 'application')).length + ' 条');
  ok('覆盖留痕写明不记录历史', /不记录历史版本/.test(String(after1.change_note)), String(after1.change_note).slice(0, 46));
  ok('未勾选的项原样保留', String((await currentOf(p2, 'application')).sha256) === digest(pdfOf('A3')),
    '仍是首轮那份=' + (String((await currentOf(p2, 'application')).sha256) === digest(pdfOf('A3'))));
  ok('未勾选的项照样点名', Number((ids.data.needs_confirm || []).length) === 2
    && (ids.data.needs_confirm || []).every(x => x.project_id === p2), show((ids.data.needs_confirm || []).map(x => x.recommend_seq)));

  /* 全部覆盖 */
  const all = await materialsCommit(newBuf, A.batchId, { file_overwrite: 'all' });
  ok('全部覆盖：剩下的两份就地替换', all.status === 200 && Number(all.data.replaced) === 2 && Number(all.data.versions) === 0,
    'replaced=' + all.data.replaced);
  ok('整个届次的版本行数仍是首轮的 4 条', await totalVersions(A.batchId) === vBefore, vBefore + ' → ' + await totalVersions(A.batchId));
  ok('结果里没有"追加版本"这一档', (all.data.rows || []).every(r => (r.materials || []).every(m => m.status !== 'ok')),
    show((all.data.rows || []).map(r => (r.materials || []).map(m => m.status))));

  /* 幂等：再传同一个包 → 全部 unchanged，一份也不写 */
  const same = await materialsCommit(newBuf, A.batchId, { file_overwrite: 'all' });
  ok('重复传同一个包：内容一致，什么都不做', same.status === 200 && Number(same.data.replaced) === 0
    && Number(same.data.versions) === 0 && Number(same.data.attached) === 0 && Number(same.data.unchanged) === 2,
    'replaced=' + same.data.replaced + ' attached=' + same.data.attached + ' unchanged=' + same.data.unchanged);

  /* 想留历史就回单份通道 */
  const mat1 = await matOf(p1, 'application');
  const upFd = new FormData();
  upFd.append('file', new Blob([pdfOf('A1-v3-单份')], { type: 'application/pdf' }), '申报书-v3.pdf');
  upFd.append('change_type', 'substantive'); upFd.append('note', '单份上传新版本（要留历史）');
  const single = await admin.form('/api/materials/' + mat1.id + '/versions', upFd);
  ok('单份上传走"追加版本"，历史链完整', single.status === 200 && Number(single.data.ver_no) === 2
    && (await versionRowsOf(p1, 'application')).length === 2, single.status + ' ver_no=' + single.data.ver_no);
  ok('批量覆盖没污染这条历史：v1 的字节仍可查',
    (await versionRowsOf(p1, 'application')).some(v => v.ver_no === 1 && String(v.sha256) === digest(pdfOf('A1-v2'))));
}

/* ================= 3. 派发之后：一律不碰已有文件 ================= */
head('3. 评审已开始：批量导入不改动已有文件，只补挂缺失的那份');
const B = await buildBatch({ code: 'STB', year: 2043 });
let expertClient = null, taskOf = {};
{
  const p1 = B.bySeq[1], p2 = B.bySeq[2];
  await materialsCommit(packOf([
    { seq: 1, code: 'STB', app: pdfOf('B1'), annex: pdfOf('B2') },
    { seq: 2, code: 'STB', app: pdfOf('B3'), annex: pdfOf('B4') },
  ]), B.batchId);
  ok('派发前四份材料齐备（这是派发闸门的前置条件）', await totalVersions(B.batchId) === 4, '版本=' + await totalVersions(B.batchId));

  const gid = (await admin.get('/api/groups?batch_id=' + B.batchId)).data.groups[0].id;
  const mk = await admin.post('/api/experts/batch', { experts: [{ login_name: 'stb_e1', name: '丙评委', org_name: '甲大学' }] });
  const e = mk.data.created[0];
  await admin.put('/api/assign/groups/' + gid + '/experts', { expert_ids: [e.id] });
  const tpl = (await admin.get('/api/batches/' + B.batchId + '/templates')).data.templates[0];
  await admin.post('/api/batches/' + B.batchId + '/templates/' + tpl.id + '/activate');
  await admin.post('/api/batches/' + B.batchId + '/status', { to: 'reviewing' });
  const dispatched = await admin.post('/api/assign/by-group', { batch_id: B.batchId });
  ok('已进入评审并派发到位', dispatched.status === 200 && Number(dispatched.data?.assigned) >= 2, show(dispatched.data));

  expertClient = client();
  await expertClient.login('stb_e1', e.initial_password);
  await expertClient.post('/api/auth/password', { old_password: e.initial_password, new_password: 'Stb@2043x', confirm_password: 'Stb@2043x' });
  await expertClient.login('stb_e1', 'Stb@2043x');
  const ts = await expertClient.get('/api/review/tasks');
  taskOf = Object.fromEntries((ts.data.tasks || []).map(t => [t.recommend_seq, t.task_id]));

  /* 派发之后撤掉 2 号评审对象的附件：模拟"评审中途才发现附件漏挂" */
  const annexMat = await matOf(p2, 'annex');
  const rm = await admin.post('/api/materials/' + annexMat.id + '/remove', { reason: '阶段分流自检：撤销附件以验证补挂' });
  const hist = await versionRowsOf(p2, 'annex');
  ok('撤销附件后该材料没有当前版（历史记录仍在）', rm.status === 200 && !(await currentOf(p2, 'annex')) && hist.length === 1,
    '历史 ' + hist.length + ' 条');

  const vBefore = await totalVersions(B.batchId);
  const app1 = await currentOf(p1, 'application');
  const keyBefore = app1.storage_key;
  const newBuf = packOf([
    { seq: 1, code: 'STB', app: pdfOf('B1-new'), annex: pdfOf('B2-new') },
    { seq: 2, code: 'STB', app: pdfOf('B3-new'), annex: pdfOf('B4-new') },
  ]);
  const pv = await materialsPreview(newBuf, B.batchId);
  const s = pv.data.summary || {};
  ok('评审已开始：包内已有文件全部判为不改动', s.will_keep === 3 && s.will_replace === 0 && s.review_started === true,
    'will_keep=' + s.will_keep + ' will_replace=' + s.will_replace + ' 阶段=' + s.batch_status);
  ok('被撤掉的那份判为可补挂（不受评审已开始影响）',
    (pv.data.rows.find(r => r.project_id === p2) || {}).materials?.find(m => m.kind === 'annex')?.action === 'initial');

  const cm = await materialsCommit(newBuf, B.batchId, { file_overwrite: 'all' });
  ok('已开始的评审对象：管理员想覆盖也不许覆盖（kept 优先于表态）',
    cm.status === 200 && Number(cm.data.replaced) === 0 && Number(cm.data.kept) === 3,
    'replaced=' + cm.data.replaced + ' kept=' + cm.data.kept);
  const app1After = await currentOf(p1, 'application');
  ok('专家正在看的那一份：字节与存储位置都没变', String(app1After.sha256) === String(app1.sha256) && app1After.storage_key === keyBefore,
    String(app1After.storage_key).slice(-26));
  ok('版本行数只多补挂那 1 份', await totalVersions(B.batchId) === vBefore + 1, vBefore + ' → ' + await totalVersions(B.batchId));
  const back = await currentOf(p2, 'annex');
  ok('缺失那份补挂成功并接上原来的版本链', Number(back?.ver_no) === 2 && Number(back?.is_current) === 1, 'ver_no=' + back?.ver_no);
  const keptRow = (cm.data.rows || []).find(r => Number(r.recommend_seq) === 1) || {};
  ok('结果行说明写清"评审已开始不改动"', /评审已开始|不改动/.test(String(keptRow.reason || '')), String(keptRow.reason || '').slice(0, 58));

  /* 逐项判定：整届退回导入中，只要派发过就仍算已开始 */
  await db.run("UPDATE batch SET status = 'importing' WHERE id = ?", [B.batchId]);
  const st = await importStageOf(B.batchId, [p1, p2]);
  ok('届次退回导入中也不影响逐项判定：派发过的仍算已开始',
    st.batch_started === false && st.started.has(p1) && st.started.has(p2),
    show({ batch_started: st.batch_started, started: st.started.size }));
  await db.run("UPDATE batch SET status = 'reviewing' WHERE id = ?", [B.batchId]);
}

/* ================= 4. 提交评分之后：两条通道的差别 ================= */
head('4. 专家已提交评分：批量导入不触发重评，单份上传才触发');
{
  const sub = await expertClient.post('/api/review/task/' + taskOf[1] + '/submit',
    { total_score: 88, overall_opinion: '阶段分流自检打分', acknowledged: true });
  ok('专家提交评分成功', sub.status === 200, sub.status + ' ' + show(sub.data?.message));
  ok('提交后任务是已提交', (await db.get('SELECT status FROM assign_task WHERE id = ?', [taskOf[1]])).status === 'submitted');

  const kept = await materialsCommit(packOf([{ seq: 1, code: 'STB', app: pdfOf('B1-again') }]), B.batchId, { file_overwrite: 'all' });
  ok('再批量导入：已提交评分的评审对象文件仍不改动',
    kept.status === 200 && Number(kept.data.kept) >= 1 && Number(kept.data.replaced) === 0,
    'kept=' + kept.data.kept + ' replaced=' + kept.data.replaced);
  ok('批量导入不触发重评（任务状态不变）',
    (await db.get('SELECT status FROM assign_task WHERE id = ?', [taskOf[1]])).status === 'submitted');

  const mat = await matOf(B.bySeq[1], 'application');
  const upFd = new FormData();
  upFd.append('file', new Blob([pdfOf('B1-single')], { type: 'application/pdf' }), '主材料-换新版.pdf');
  upFd.append('change_type', 'substantive'); upFd.append('note', '评审中换版');
  const single = await admin.form('/api/materials/' + mat.id + '/versions', upFd);
  ok('单份上传新版本会追加版本并触发重评', single.status === 200 && Number(single.data.ver_no) === 2
    && Number(single.data.recheck?.count) >= 1,
    single.status + ' ver_no=' + single.data.ver_no + ' 重评=' + show(single.data.recheck?.count));
  ok('已提交的专家被置为需重评',
    (await db.get('SELECT status FROM assign_task WHERE id = ?', [taskOf[1]])).status === 'needs_recheck');
  const chain = await versionRowsOf(B.bySeq[1], 'application');
  ok('单份通道只增不删：v1 仍在历史里且字节是当初那一份',
    chain.length === 2 && chain.some(v => v.ver_no === 1 && String(v.sha256) === digest(pdfOf('B1'))),
    chain.map(v => 'v' + v.ver_no).join(','));
  ok('批量导入没往这条历史里插版本', !chain.some(v => /B1-new|B1-again/.test(String(v.change_note))),
    chain.map(v => String(v.change_note || '').slice(0, 14)).join(' | '));
}

/* ================= 5. 合并导入通道按同一口径 ================= */
head('5. 表+材料合并导入：评审已开始的已有评审对象只补挂缺失材料，结构化信息一字不改');
{
  const HEADER = IMPORT_COLUMNS.map(c => c.header);
  const cell = (row, key, v) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = v; };
  const mkRow = (seq, title) => {
    const row = HEADER.map(() => '');
    cell(row, 'recommend_seq', seq); cell(row, 'title', title);
    cell(row, 'member_total', 1); cell(row, 'member1_name', 'STB完成人' + seq); cell(row, 'member1_no', 'STB9' + seq);
    cell(row, 'recommend_unit', UNIT); cell(row, 'is_joint', '否'); cell(row, 'member_units', UNIT);
    cell(row, 'category_code', '05'); cell(row, 'practice_years', 3); cell(row, 'group_name', 'STB组');
    return row;
  };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADER, mkRow(1, '被改写过的标题'), mkRow(2, '混合式教学设计')]), '成果信息汇总表');
  const buf = zip([
    { name: '成果信息汇总表.xlsx', data: Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' })) },
    { name: UNIT + '-STB完成人1/' + UNIT + '-STB完成人1-申报书.pdf', data: pdfOf('M1') },
    { name: UNIT + '-STB完成人1/' + UNIT + '-STB完成人1-附件.pdf', data: pdfOf('M2') },
  ]);
  const pv = await packagePreview(buf, B.batchId);
  const r1 = (pv.data.rows || []).find(r => Number(r.recommend_seq) === 1) || {};
  ok('评审已开始的已有行：决定标为"只补挂材料"', r1.decision === 'attach_only' && r1.review_started === true,
    'decision=' + r1.decision + ' review_started=' + show(r1.review_started));
  ok('汇总计划单列"只补挂"行数且不统计同名覆盖', Number(pv.data.summary.will_supplement) >= 1 && Number(pv.data.summary.will_replace) === 0,
    'will_supplement=' + pv.data.summary.will_supplement + ' will_replace=' + pv.data.summary.will_replace);
  const titleBefore = String((await admin.get('/api/projects/' + B.bySeq[1])).data.project.title);
  const appBefore = await currentOf(B.bySeq[1], 'application');
  const cm = await packageCommit(buf, B.batchId, { overwrite: 'all', allow_missing_materials: 1 });
  const rowOut = (cm.data.rows || []).find(r => Number(r.recommend_seq) === 1) || {};
  ok('执行时不改结构化信息（标题仍是库中那一份）',
    String((await admin.get('/api/projects/' + B.bySeq[1])).data.project.title) === titleBefore,
    titleBefore + ' vs ' + String((await admin.get('/api/projects/' + B.bySeq[1])).data.project.title));
  ok('已有文件全部不改动', Number(cm.data.replaced) === 0 && Number(cm.data.kept) >= 2,
    'replaced=' + cm.data.replaced + ' kept=' + cm.data.kept);
  ok('该行的主材料字节仍是评审中那一份', String((await currentOf(B.bySeq[1], 'application')).sha256) === String(appBefore.sha256));
  ok('该行结果标为"仅补挂"并说明原因', rowOut.action === 'supplemented' && /不改动|已有文件/.test(String(rowOut.reason || '')),
    rowOut.action + ' · ' + String(rowOut.reason || '').slice(0, 42));
}

/* ================= 6. 作业通道：表态闸门 + 不误伤补挂 ================= */
head('6. 分片作业通道：replace 必须先表态，补挂(initial) 不受表态闸门误伤');
{
  /* 库里先只有三份材料：2 号的附件留空，让作业里同时出现同名覆盖与待补挂两种条目 */
  const C = await buildBatch({ code: 'STC', year: 2044 });
  await materialsCommit(packOf([
    { seq: 1, code: 'STC', app: pdfOf('C1'), annex: pdfOf('C2') },
    { seq: 2, code: 'STC', app: pdfOf('C3') },
  ]), C.batchId);
  const buf = packOf([
    { seq: 1, code: 'STC', app: pdfOf('C1-x'), annex: pdfOf('C2-x') },
    { seq: 2, code: 'STC', app: pdfOf('C3-x'), annex: pdfOf('C4-x') },
  ]);
  const up = await uploadAndMerge(C.batchId, buf, '阶段作业.zip');
  ok('分片合并成整包', up.merged === 'merged', String(up.merged));
  const job = await admin.post('/api/import/jobs', { batch_id: C.batchId, upload_id: up.id });
  const jd = job.data || {};
  ok('计划：三份同名覆盖 + 一份待补挂，四条都要推进',
    Number(jd.stats.will_replace) === 3 && Number(jd.total_items) === 4 && Number(jd.by_status.kept || 0) === 0,
    'will_replace=' + show(jd.stats.will_replace) + ' 待推进=' + show(jd.total_items) + ' by_status=' + show(jd.by_status));
  ok('待表态条数只数同名覆盖那三份', Number(jd.needs_overwrite_decision) === 3 && jd.overwrite === null,
    'needs=' + show(jd.needs_overwrite_decision));

  const v0 = await totalVersions(C.batchId);
  const blocked = await admin.post('/api/import/jobs/' + jd.id + '/advance', { limit: 20 });
  ok('没表态时推进被拒，一条也不写（含那条补挂）',
    blocked.status === 409 && Number(blocked.data?.needs_overwrite_decision) === 3 && await totalVersions(C.batchId) === v0,
    blocked.status + ' ' + show(blocked.data?.message));

  const dec = await admin.post('/api/import/jobs/' + jd.id + '/overwrite', { file_overwrite: 'none' });
  ok('选了保留当前版：三条同名覆盖当场落定为未写入，补挂那条仍待推进',
    dec.status === 200 && Number(dec.data.declined) === 3 && Number(dec.data.needs_overwrite_decision) === 0,
    'declined=' + show(dec.data.declined) + ' 待表态=' + show(dec.data.needs_overwrite_decision));
  ok('表态只记决定，不写材料', await totalVersions(C.batchId) === v0, '版本仍 ' + v0 + ' 条');
  const decTwice = await admin.post('/api/import/jobs/' + jd.id + '/overwrite', { file_overwrite: 'all' });
  ok('同一个作业不许改换已记的决定', decTwice.status === 409 && /不能中途改换|已确认/.test(String(decTwice.data?.message)),
    decTwice.status + ' ' + show(decTwice.data?.message));

  const adv = await admin.post('/api/import/jobs/' + jd.id + '/advance', { limit: 20 });
  ok('补挂那份照常入库（覆盖闸门不误伤新增）',
    adv.status === 200 && Number(adv.data.attached) === 1 && Number(adv.data.replaced) === 0,
    '处理=' + show(adv.data.processed) + ' 补挂=' + show(adv.data.attached) + ' 覆盖=' + show(adv.data.replaced));
  const items = await admin.get('/api/import/jobs/' + jd.id + '/items', { status: 'declined' });
  ok('未写入的三条能按状态筛出来，原因写的是保留当前版',
    (items.data.items || []).length === 3 && (items.data.items || []).every(x => /保留库中当前版/.test(String(x.error))),
    'n=' + (items.data.items || []).length);

  const fin = await admin.post('/api/import/jobs/' + jd.id + '/finish', {});
  ok('收尾结论把"写入/未写入"分开记账',
    fin.status === 200 && Number(fin.data.written?.attached) === 1 && Number(fin.data.untouched?.declined) === 3,
    'written=' + show(fin.data.written) + ' untouched=' + show(fin.data.untouched));
  const cur = await currentOf(C.bySeq[1], 'application');
  const annex2 = await currentOf(C.bySeq[2], 'annex');
  ok('未确认覆盖的项字节没变、补挂的项已可评审',
    String(cur?.sha256) === digest(pdfOf('C1')) && String(annex2?.sha256) === digest(pdfOf('C4-x')),
    'v1 未变=' + (String(cur?.sha256) === digest(pdfOf('C1'))));
  const aud = await admin.get('/api/audit', { batch_id: C.batchId, action: 'import.overwrite', size: 10 });
  ok('覆盖表态单独留痕（选了哪种写在详情里）', (aud.data.logs || []).length >= 1
    && (aud.data.logs || []).some(x => JSON.stringify(x.detail || {}).includes('none')), 'n=' + (aud.data.logs || []).length);

  /* 已开始的届次走同一条作业通道：计划阶段就把条目全落成 kept，压根不该问"要不要覆盖" */
  const bBuf = packOf([
    { seq: 1, code: 'STB', app: pdfOf('B1-later'), annex: pdfOf('B2-later') },
    { seq: 2, code: 'STB', app: pdfOf('B3-later'), annex: pdfOf('B4-later') },
  ]);
  const upB = await uploadAndMerge(B.batchId, bBuf, '已开始届次.zip');
  const jb = await admin.post('/api/import/jobs', { batch_id: B.batchId, upload_id: upB.id });
  const jbd = jb.data || {};
  const vb = await totalVersions(B.batchId);
  ok('已开始的届次建作业：四条全部直接落定为不改动，无需表态',
    jb.status === 200 && Number(jbd.total_items) === 0 && Number(jbd.stats.will_keep) === 4
    && Number(jbd.needs_overwrite_decision) === 0,
    '待推进=' + show(jbd.total_items) + ' will_keep=' + show(jbd.stats.will_keep) + ' 待表态=' + show(jbd.needs_overwrite_decision));
  const advB = await admin.post('/api/import/jobs/' + jbd.id + '/advance', { limit: 20 });
  ok('对它推进也是零写入（既不被覆盖闸门卡住，也不会偷偷写）',
    advB.status === 200 && Number(advB.data.processed) === 0 && await totalVersions(B.batchId) === vb,
    'processed=' + show(advB.data.processed) + ' 版本 ' + vb + ' → ' + await totalVersions(B.batchId));
  const cancelB = await admin.post('/api/import/jobs/' + jbd.id + '/cancel', { reason: '阶段分流自检：这批本就不该写' });
  ok('这种作业可以直接放弃（不留下半个暂存包）', cancelB.status === 200 && cancelB.data.status === 'cancelled', String(cancelB.status));
}

/* ================= 7. 汇总锁定：三条通道都拒 ================= */
head('7. 汇总快照锁定后停止一切批量导入（409 + 中文原因）');
{
  for (const [seq, tid] of Object.entries(taskOf)) {
    const r = await expertClient.post('/api/review/task/' + tid + '/submit',
      { total_score: 80 + Number(seq), overall_opinion: '锁定前补齐', acknowledged: true });
    if (r.status !== 200) ok('专家补交 ' + seq + ' 号', false, r.status + ' ' + show(r.data?.message));
  }
  ok('两项评审对象都已有分', (await admin.get('/api/summary/live', { batch_id: B.batchId })).status === 200);
  const run = await admin.post('/api/summary/run', { batch_id: B.batchId });
  ok('能生成汇总快照', run.status === 200 && !!run.data?.snapshot_id,
    run.status + ' ' + show(run.data?.snapshot_id || run.data?.message));
  const lock = run.data?.snapshot_id ? await admin.post('/api/summary/snapshot/' + run.data.snapshot_id + '/lock', {}) : { status: 0 };
  ok('快照已锁定（进入"停止改动"状态）', lock.status === 200, String(lock.status));

  const v = await totalVersions(B.batchId);
  const pv = await materialsPreview(packOf([{ seq: 2, code: 'STB', app: pdfOf('锁后预览') }]), B.batchId);
  ok('锁定期间预览仍然只读放行，但把 frozen 如实带出（界面才不会让人撞 409）',
    pv.status === 200 && pv.data.summary.frozen === true && await totalVersions(B.batchId) === v,
    pv.status + ' frozen=' + show(pv.data.summary?.frozen) + ' 版本 ' + v + ' → ' + await totalVersions(B.batchId));
  const r1 = await materialsCommit(packOf([{ seq: 2, code: 'STB', app: pdfOf('锁后'), annex: pdfOf('锁后2') }]), B.batchId, { file_overwrite: 'all' });
  ok('只导材料通道：锁定后直接 409', r1.status === 409 && /锁定/.test(String(r1.data?.message)),
    r1.status + ' ' + show(r1.data?.message));
  const r2 = await packageCommit(packOf([{ seq: 2, code: 'STB', app: pdfOf('锁后包') }]), B.batchId, { overwrite: 'all', allow_missing_materials: 1 });
  ok('合并导入通道同样 409', r2.status === 409 && /锁定/.test(String(r2.data?.message)), r2.status + ' ' + show(r2.data?.message));
  const r3 = await uploadAndMerge(B.batchId, packOf([{ seq: 2, code: 'STB', app: pdfOf('锁后作业') }]), '锁后作业.zip');
  const r4 = await admin.post('/api/import/jobs', { batch_id: B.batchId, upload_id: r3.id });
  ok('作业通道建计划就被挡（不是推进时才拦）', r4.status === 409 && /锁定/.test(String(r4.data?.message)),
    r4.status + ' ' + show(r4.data?.message));
  ok('四次被拒的导入没留下任何版本', await totalVersions(B.batchId) === v, v + ' → ' + await totalVersions(B.batchId));
}

/* ================= 8. 口径唯一：字典下发 + 界面不自己判 ================= */
head('8. 阶段口径只有一份：字典下发新键，界面不再自己数状态');
{
  const d = await admin.get('/api/meta/domain');
  const dom = d.data.domain || {};
  ok('字典下发同名文件的三种处理方式', Object.keys(dom.overwrite_mode?.values || {}).join(',') === 'all,none,ids',
    show(dom.overwrite_mode?.values));
  ok('字典下发"哪些届次状态算评审已开始"', Array.isArray(dom.review_started_statuses)
    && dom.review_started_statuses.join(',') === REVIEW_STARTED_STATUSES.join(','), show(dom.review_started_statuses));
  ok('条目状态字典含 replaced / kept / declined', ['replaced', 'kept', 'declined'].every(k => dom.import_item_status?.values?.[k]),
    show(Object.keys(dom.import_item_status?.values || {})));
  ok('处理方式字典含 replace / kept', ['replace', 'kept'].every(k => dom.import_action?.values?.[k]),
    show(Object.keys(dom.import_action?.values || {})));
  ok('服务端三份中文口径齐全且互不混用', Object.keys(IMPORT_ITEM_STATUS).length >= 10
    && Object.keys(OVERWRITE_MODE_LABEL).length === 3 && IMPORT_ACTIONS.replace !== IMPORT_ACTIONS.kept,
    Object.keys(IMPORT_ACTIONS).join(','));

  const root = path.resolve(import.meta.dirname, '..');
  const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
  const projSrc = read('web', 'js', 'views', 'projects.js') + read('web', 'js', 'flows', 'projects-import.js');
  const bigSrc = read('web', 'js', 'big-import.js');
  const domSrc = read('web', 'js', 'domain.js');
  const hardCode = /['"]reviewing['"]\s*,\s*['"]summarized['"]\s*,\s*['"]archived['"]/;
  ok('导入界面不再自己写死"评审已开始"的状态清单', !hardCode.test(projSrc) && !hardCode.test(bigSrc));
  ok('导入界面用服务端下发的阶段结论渲染（batch_status / review_started）',
    /s\.batch_status/.test(projSrc) && /st\.plan\.stats/.test(bigSrc) && /review_started/.test(projSrc));
  ok('小包通道的覆盖表态是硬闸：没选就不给点正式导入', /will_replace/.test(projSrc) && /fileDecision/.test(projSrc));
  ok('作业通道回读服务端记下的覆盖方式', /plan\.overwrite/.test(bigSrc) && /needs_overwrite_decision/.test(bigSrc));
  ok('前端兜底字典与服务端新增键一致', /replaced:/.test(domSrc) && /declined:/.test(domSrc) && /overwrite_mode:/.test(domSrc));
  const svc = read('server', 'services', 'package-import.mjs');
  const jobSrc = read('server', 'services', 'import-job.mjs');
  const matSrc = read('server', 'services', 'material.mjs');
  ok('阶段判定只有一个出口（作业通道照抄计划结论）',
    /materialActionOf\(/.test(svc) && !/materialActionOf\(/.test(jobSrc) && /绝不在作业里另判一次/.test(jobSrc));
  ok('就地替换的实现只有一处，两条通道都调它',
    (svc.match(/replaceCurrentVersion\(/g) || []).length >= 2 && /export async function replaceCurrentVersion/.test(matSrc)
    && /replaceCurrentVersion\(/.test(jobSrc));
  ok('就地替换前会再挡一道已派发的评审对象', /已进入评审派发/.test(matSrc));
}

console.log('\n导入阶段分流专项：通过 ' + passed + ' / 失败 ' + failed);
await drainDb();
server.close();
await db.close();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 句柄未放时留待系统回收 */ }
process.exit(failed ? 1 : 0);
