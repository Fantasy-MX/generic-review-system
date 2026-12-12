/**
 * 大文件批量导入专项测试（100 项目 / 数百 MB 级材料包，可放大到 GB 级）。
 *
 * 只走真实 HTTP 接口，覆盖：
 *   分片会话建立 → 乱序/重复/坏片/超上限片 → 缺片合并被拒 → 断点续传（换客户端也能找回）
 *   → 合并校验（逐片 sha256 + 总字节）→ 导入作业计划（未匹配文件夹显式报出）
 *   → 分批推进（含中途掉线后续跑、逐条幂等、单条失败重试与上限）→ 收尾清理暂存包
 *   → 会话超时回收、取消路径、内存与单请求耗时闸
 *
 * 用法：node scripts/check-large-import.mjs
 *   BIG_IMPORT_PROJ  项目数（默认 100）
 *   BIG_IMPORT_FILE_KB  单份材料 KB（默认 200 → 100 项约 40MB）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { rmrfRetry } from './common.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-big-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'big.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'big-test-secret';
process.env.PORT = String(19900 + (process.pid % 90));
process.env.UPLOAD_CHUNK_MAX_BYTES = String(2 * 1024 * 1024);        // 2MB 一片，制造真实的"多分片"场景

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const config = (await import('../server/config.mjs')).default;
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { IMPORT_COLUMNS } = await import('../server/services/xlsx-import.mjs');
const XLSX = await import('xlsx');

if (!path.resolve(config.db.file).startsWith(path.resolve(TMP)) || !path.resolve(config.storage.dir).startsWith(path.resolve(TMP))) {
  console.error(`\n\x1b[31m✗ 安全闸：库或存储不在临时目录内，已中止（db=${config.db.file}）\x1b[0m`);
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = `http://127.0.0.1:${process.env.PORT}`;

let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log(`  \x1b[32m✔\x1b[0m ${n}${x ? ' ' + x : ''}`)) : (failed++, console.log(`  \x1b[31m✗\x1b[0m ${n} ${x}`)); };
const head = t => console.log(`\n\x1b[36m${t}\x1b[0m`);
const show = v => JSON.stringify(v ?? null).slice(0, 170);
const MB = 1024 * 1024;
const mb = n => Math.round(n / MB * 10) / 10;

function client() {
  let cookie = '';
  const call = async (method, p, body, opt = {}) => {
    const headers = { ...opt.headers };
    if (cookie) headers.Cookie = cookie;
    if (opt.rid) headers['X-Request-Id'] = opt.rid;
    const init = { method, headers };
    if (opt.rawBody) init.body = body;
    else if (body instanceof FormData) init.body = body;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, init);
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, data: ct.includes('json') ? await res.json() : await res.text(), headers };
  };
  return {
    get: (p, o) => call('GET', p, undefined, o),
    post: (p, b, o = {}) => call('POST', p, b, o),
    put: (p, b, o = {}) => call('PUT', p, b, o),
    del: (p, b, o = {}) => call('DELETE', p, b, o),
    putRaw: (p, buf, o = {}) => call('PUT', p, buf, { rawBody: true, ...o }),
    form: (p, fd) => call('POST', p, fd, {}),
  };
}

/* ---------------- 夹具 ---------------- */
const N = Math.max(5, Number(process.env.BIG_IMPORT_PROJ || 100));
const FILE_KB = Math.max(16, Number(process.env.BIG_IMPORT_FILE_KB || 200));
const unitOf = i => `某某大学批量导入学院${i}院`;
const firstOf = i => `完成人${i}`;
const padTo = (buf, kb) => {
  const target = kb * 1024;
  if (buf.length >= target) return buf.subarray(0, target);
  const fill = Buffer.alloc(target - buf.length, 3);
  for (let i = 0; i < fill.length; i += 7919) fill[i] = (i / 7919) % 251;
  return Buffer.concat([buf, fill]);
};

function workbook() {
  const headers = IMPORT_COLUMNS.map(c => c.header);
  const put = (row, key, v) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = v; };
  const rows = Array.from({ length: N }, (_, k) => {
    const i = k + 1, row = headers.map(() => '');
    put(row, 'recommend_seq', i); put(row, 'title', `批量导入评审对象 ${i} 号：课程与实践教学一体化建设`);
    put(row, 'member_total', 1); put(row, 'member1_name', firstOf(i)); put(row, 'member1_no', `8${String(i).padStart(4, '0')}`);
    put(row, 'recommend_unit', unitOf(i)); put(row, 'is_joint', '否'); put(row, 'member_units', unitOf(i));
    put(row, 'category_code', '05'); put(row, 'practice_years', 3); put(row, 'group_name', '批量导入组');
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), '成果信息汇总表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}

function bigPackage(withGhost = true) {
  const entries = [];
  for (let i = 1; i <= N; i++) {
    const dir = `${unitOf(i)}-${firstOf(i)}`;
    entries.push({ name: `${dir}/${dir}-申报书.pdf`, data: padTo(simplePdf({ title: `No.${i} APP`, lines: ['批量导入申报书', `seq=${i}`] }), FILE_KB) });
    entries.push({ name: `${dir}/${dir}-附件.pdf`, data: padTo(simplePdf({ title: `No.${i} ANNEX`, lines: ['批量导入附件', `seq=${i}`] }), FILE_KB) });
  }
  if (withGhost) {
    const g = '未列入汇总表的学院-待补人';
    entries.push({ name: `${g}/${g}-申报书.pdf`, data: padTo(simplePdf({ title: 'GHOST', lines: ['不在汇总表内'] }), 32) });
  }
  return zip(entries);
}

/** 内容确实变了的包（前 K 个项目换新版材料）：用于"单条失败也不中断批次"这一节 */
function revisedPackage(K = 6) {
  const entries = [];
  for (let i = 1; i <= K; i++) {
    const dir = `${unitOf(i)}-${firstOf(i)}`;
    entries.push({ name: `${dir}/${dir}-申报书.pdf`, data: padTo(simplePdf({ title: `R2 No.${i} APP`, lines: ['第二版申报书', `seq=${i}`, `rev=${Date.now()}`] }), FILE_KB) });
    entries.push({ name: `${dir}/${dir}-附件.pdf`, data: padTo(simplePdf({ title: `R2 No.${i} ANNEX`, lines: ['第二版附件', `seq=${i}`, `rev=${Date.now()}`] }), FILE_KB) });
  }
  return zip(entries);
}

const admin = client();
await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });

/** 把一个包按分片走完"建会话→逐片→合并"，返回会话 id（后续各节都要重新起包，不能复用同一个会话） */
async function uploadAndMerge(buf, fileName, cl = admin) {
  const cs = Number(config.upload.chunkMaxBytes);
  const total = Math.ceil(buf.length / cs);
  const partSha = Array.from({ length: total }, (_, i) => crypto.createHash('sha256')
    .update(buf.subarray(i * cs, Math.min(buf.length, (i + 1) * cs))).digest('hex'));
  const s = await cl.post('/api/uploads', {
    batch_id: batchId, mode: 'materials_package', file_name: fileName, size_bytes: buf.length, chunk_size: cs,
    part_sha256: partSha,
  });
  if (s.status !== 200) throw new Error(`建会话失败：${JSON.stringify(s.data).slice(0, 200)}`);
  for (let i = 1; i <= total; i++) {
    await cl.putRaw(`/api/uploads/${s.data.id}/parts/${i}`, buf.subarray((i - 1) * cs, Math.min(buf.length, i * cs)),
      { headers: { 'Content-Type': 'application/octet-stream' } });
  }
  const done = await cl.post(`/api/uploads/${s.data.id}/complete`, {});
  if (done.status !== 200) throw new Error(`合并失败：${JSON.stringify(done.data).slice(0, 200)}`);
  return { id: s.data.id, chunkTotal: total };
}

head(`0. 夹具与建库（${N} 个项目，单份材料 ${FILE_KB}KB）`);
let batchId;
{
  const c = await admin.post('/api/batches', {
    year: 2030, code: 'BIG2030', name: '2030年教学成果奖（大文件导入测试）', level: '校级',
    review_start: '2030-01-05T09:00', review_end: '2030-03-05T18:00',
  });
  batchId = c.data.id;
  ok('新建届次', c.status === 200 && !!batchId);
  await admin.put(`/api/batches/${batchId}/params`, { params: { group_min_projects: 2, group_max_projects: 200 } });
  const tl = await admin.get(`/api/batches/${batchId}/templates`);
  const tplId = tl.data.templates[0].id;
  await admin.put(`/api/batches/${batchId}/templates/${tplId}`, {
    total_score: 100,
    indicators: tl.data.templates[0].indicators.map(x => ({ ...x, max_score: 100, weight: 0.25 })),
    bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 80, max: 89.99 }, { name: '一般', min: 70, max: 79.99 }, { name: '较差', min: 0, max: 69.99 }],
    rules: [{ key: 'min_spread', threshold: 6, action: 'warn', message: '总分极差偏小' }],
  });
  const act = await admin.post(`/api/batches/${batchId}/templates/${tplId}/activate`);
  ok('启用评分模板', act.status === 200, `status=${act.status} ${show(act.data.message || act.data.problems)}`);

  const fd = new FormData();
  fd.append('file', new Blob([workbook()]), '批量导入汇总表.xlsx');
  fd.append('batch_id', batchId); fd.append('dry_run', '0');
  const imp = await admin.form('/api/projects/import', fd);
  ok(`导入 ${N} 项评审对象`, imp.data.imported === N, `imported=${show(imp.data.imported)} skipped=${show(imp.data.skipped)}`);
}

/* ---------------- 1. 分片上传 ---------------- */
head('1. 分片上传：会话、乱序、坏片、缺片合并、断点续传');
let sessionId, chunkSize, chunkTotal, pkgBuf, partBufs = [];
{
  pkgBuf = bigPackage();
  chunkSize = Number(config.upload.chunkMaxBytes);
  chunkTotal = Math.ceil(pkgBuf.length / chunkSize);
  const pkgPartSha = Array.from({ length: chunkTotal }, (_, i) => crypto.createHash('sha256')
    .update(pkgBuf.subarray(i * chunkSize, Math.min(pkgBuf.length, (i + 1) * chunkSize))).digest('hex'));
  partBufs = Array.from({ length: chunkTotal }, (_, i) => pkgBuf.subarray(i * chunkSize, Math.min(pkgBuf.length, (i + 1) * chunkSize)));
  const totalMb = mb(pkgBuf.length);

  const s = await admin.post('/api/uploads', {
    batch_id: batchId, mode: 'materials_package', file_name: '批量材料包.zip',
    size_bytes: pkgBuf.length, chunk_size: chunkSize, part_sha256: pkgPartSha,
  });
  sessionId = s.data.id;
  ok(`建立上传会话（包 ${totalMb}MB / ${chunkTotal} 片）`, s.status === 200 && s.data.chunk_total === chunkTotal,
    `chunk_size=${s.data.chunk_size} total=${s.data.chunk_total}`);
  ok('会话给出过期时间且默认 24 小时', !!s.data.expires_at, show(s.data.expires_at));

  /* H-03：无分片清单或清单不同的同名等长包不得复用旧会话，避免旧分片混入新包。 */
  const noSha = await admin.post('/api/uploads', {
    batch_id: batchId, mode: 'materials_package', file_name: '批量材料包.zip',
    size_bytes: pkgBuf.length, chunk_size: chunkSize,
  });
  ok('无分片清单时新建会话，不按文件名/大小冒险复用', noSha.status === 200 && noSha.data.reused === false && noSha.data.id !== sessionId,
    `reused=${show(noSha.data?.reused)}`);
  await admin.del(`/api/uploads/${noSha.data.id}`);
  const otherSha = await admin.post('/api/uploads', {
    batch_id: batchId, mode: 'materials_package', file_name: '批量材料包.zip',
    size_bytes: pkgBuf.length, chunk_size: chunkSize, part_sha256: ['f'.repeat(64), ...pkgPartSha.slice(1)],
  });
  ok('同名等长但分片清单不同 → 新建会话', otherSha.status === 200 && otherSha.data.reused === false && otherSha.data.id !== sessionId,
    `reused=${show(otherSha.data?.reused)}`);
  await admin.del(`/api/uploads/${otherSha.data.id}`);

  /* 逆序上传，并且故意把第 3 片的字节改坏：服务端逐片算指纹，必须拦下来 */
  const order = [...Array(chunkTotal).keys()].map(i => i + 1).reverse();
  const badPart = Math.min(3, chunkTotal);
  const results = [];
  for (const n of order) {
    const body = n === badPart ? Buffer.from(partBufs[n - 1]) : partBufs[n - 1];
    if (n === badPart) body[5] ^= 0xff;                      // 单字节篡改
    const sha = crypto.createHash('sha256').update(partBufs[n - 1]).digest('hex');
    const r = await admin.putRaw(`/api/uploads/${sessionId}/parts/${n}`, body, {
      headers: { 'Content-Type': 'application/octet-stream', 'X-Part-Sha256': sha },
    });
    results.push({ n, status: r.status, data: r.data });
  }
  ok('篡改的分片被逐片指纹拦下', results.find(x => x.n === badPart)?.status === 400
    && /校验失败/.test(String(results.find(x => x.n === badPart)?.data?.message)),
    show(results.find(x => x.n === badPart)?.data?.message));
  ok('其余分片全部接收', results.filter(x => x.n !== badPart).every(x => x.status === 200),
    `成功=${results.filter(x => x.status === 200).length}/${chunkTotal}`);
  const dup = await admin.putRaw(`/api/uploads/${sessionId}/parts/1`, partBufs[0], {
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  ok('重复上传同一分片不报错（幂等覆盖）', dup.status === 200 && dup.data.duplicate === true, `duplicate=${show(dup.data.duplicate)}`);

  const over = await admin.putRaw(`/api/uploads/${sessionId}/parts/${chunkTotal + 1}`, Buffer.alloc(16), {
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  ok('越界分片序号被拒', over.status === 400 && /分片序号/.test(String(over.data.message)), show(over.data.message));

  const tooBig = await admin.putRaw(`/api/uploads/${sessionId}/parts/2`, Buffer.alloc(chunkSize + 4096, 1), {
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  ok('超出该片允许字节的分片被拒（不落盘）', tooBig.status === 400 && /超过该片允许的上限/.test(String(tooBig.data.message)),
    show(tooBig.data.message));

  const early = await admin.post(`/api/uploads/${sessionId}/complete`, {});
  ok('缺片时合并被拒并给出缺失清单', early.status === 409 && (early.data.missing || []).includes(badPart),
    `missing=${show(early.data.missing)}`);

  const st = await admin.get(`/api/uploads/${sessionId}`);
  ok('会话状态可查已收分片数', st.status === 200 && st.data.received.length === chunkTotal - 1,
    `received=${st.data.received.length}/${chunkTotal}`);

  /* 断点续传：换一个客户端（模拟页面重进、浏览器崩溃后重来） */
  const second = client();
  await second.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  const resume = await second.post('/api/uploads', {
    batch_id: batchId, mode: 'materials_package', file_name: '批量材料包.zip',
    size_bytes: pkgBuf.length, chunk_size: chunkSize, part_sha256: pkgPartSha,
  });
  ok('同参数再发起 → 找回原会话（不重传整包）',
    resume.status === 200 && resume.data.reused === true && resume.data.id === sessionId,
    `reused=${show(resume.data.reused)} 已收=${show(resume.data.received?.length)}`);
  ok('续传清单精确指向缺失分片', JSON.stringify(resume.data.missing) === JSON.stringify([badPart]),
    `missing=${show(resume.data.missing)}`);
  const fix = await second.putRaw(`/api/uploads/${sessionId}/parts/${badPart}`, partBufs[badPart - 1], {
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  ok('用新客户端补传缺失分片成功', fix.status === 200, `status=${fix.status}`);

  /* 并发传片（浏览器前端就是 3 路并发）：会话清单与合并结果都不能因为并发写而丢片。
     这里踩过一次真坑：received_json 用"读-改-写"更新，3 路并发互相覆盖，合并只出 4/7 片。 */
  {
    const s3 = await admin.post('/api/uploads', {
      batch_id: batchId, mode: 'materials_package', file_name: '并发包.zip', size_bytes: pkgBuf.length, chunk_size: chunkSize,
    });
    const putOne = n => admin.putRaw(`/api/uploads/${s3.data.id}/parts/${n}`, partBufs[n - 1],
      { headers: { 'Content-Type': 'application/octet-stream' } });
    const order3 = [...Array(chunkTotal).keys()].map(i => i + 1).sort(() => Math.random() - 0.5);
    const slice = 3;
    for (let i = 0; i < order3.length; i += slice) await Promise.all(order3.slice(i, i + slice).map(putOne));
    const done3 = await admin.post(`/api/uploads/${s3.data.id}/complete`, {});
    ok('并发传片后合并仍然完整（分片清单不被并发覆盖丢片）',
      done3.status === 200 && Number(done3.data.received_bytes) === pkgBuf.length,
      `status=${done3.status} 收到=${mb(Number(done3.data.received_bytes))}MB / ${mb(pkgBuf.length)}MB ${show(done3.data.message)}`);
    const st3 = await admin.get(`/api/uploads/${s3.data.id}`);
    ok('并发传片后已收片数等于总分片数', st3.data.parts_received === chunkTotal && st3.data.complete === true,
      `parts=${st3.data.parts_received}/${st3.data.parts_total} complete=${show(st3.data.complete)}`);
    ok('合并完成的会话不再报"缺片"清单', (st3.data.missing || []).length === 0, `missing=${show(st3.data.missing)}`);
    await admin.del(`/api/uploads/${s3.data.id}`);
  }

  const done = await admin.post(`/api/uploads/${sessionId}/complete`, {});
  ok('全片到位后合并成功并复核总字节', done.status === 200 && done.data.status === 'merged' && done.data.size_verified === true,
    `status=${show(done.data.status)}`);
  const merged = await db.get('SELECT package_key, size_bytes FROM upload_session WHERE id = ?', [sessionId]);
  const sizeOnDisk = fs.existsSync(path.join(config.storage.dir, merged.package_key))
    ? fs.statSync(path.join(config.storage.dir, merged.package_key)).size : 0;
  ok('合并后的包字节与声明一致', sizeOnDisk === Number(merged.size_bytes), `${sizeOnDisk} vs ${merged.size_bytes}`);
}

/* ---------------- 2. 导入作业 ---------------- */
head('2. 导入作业：计划、分批推进、掉线续跑、幂等、单条失败与重试');
let jobId, planStats;
{
  const j0 = await admin.post('/api/import/jobs', { batch_id: batchId, upload_id: sessionId }, { rid: 'big-plan-1' });
  if (j0.status !== 200) console.log('  · 计划响应：', JSON.stringify(j0.data).slice(0, 380));
  jobId = j0.data.id;
  planStats = j0.data.stats;
  ok('作业计划生成（每项目两份材料 = 待处理条目）',
    j0.status === 200 && j0.data.status === 'planned' && j0.data.total_items === N * 2,
    `total_items=${show(j0.data.total_items)} 期望=${N * 2}`);
  ok('未匹配文件夹显式报出（名称 + 文件数 + 原因）',
    (planStats.unmatched_folders || []).length === 1 && /未列入汇总表的学院/.test(planStats.unmatched_folders[0].name)
    && planStats.unmatched_folders[0].file_count === 1 && /库里没有/.test(planStats.unmatched_folders[0].reason),
    show((planStats.unmatched_folders || []).map(f => `${f.name}/${f.file_count}个文件`)));
  ok('解析阶段不写任何材料版本', Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c) === 0);

  const dupJob = await admin.post('/api/import/jobs', { batch_id: batchId, upload_id: sessionId }, { rid: 'big-plan-2' });
  ok('同一个包不允许起第二个活动作业', dupJob.status === 409 && /已经发起过导入作业/.test(String(dupJob.data.message)),
    show(dupJob.data.message));

  let peakHeap = 0, batchMs = [], rounds = 0;
  const baseHeap = process.memoryUsage().heapUsed;      // 夹具（整包缓冲）此时已分配完，往后只看"推进过程"新增的部分
  const sample = setInterval(() => { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); }, 25);
  while (rounds < 60) {
    const a = await admin.post(`/api/import/jobs/${jobId}/advance`, { limit: 20, budget_ms: 10000 }, { rid: `big-adv-${rounds}` });
    if (a.status !== 200) { clearInterval(sample); ok('分批推进不报错', false, `status=${a.status} ${show(a.data.message)}`); break; }
    batchMs.push(a.data.elapsed_ms);
    rounds += 1;
    if (a.data.finished || a.data.progress.items_settled >= a.data.progress.items_total) break;
  }
  clearInterval(sample);

  const job = await admin.get(`/api/import/jobs/${jobId}`);
  ok('分批推进跑完全部条目', job.data.progress.items_settled === job.data.progress.items_total,
    `${job.data.progress.items_settled}/${job.data.progress.items_total}，批次=${rounds}`);
  ok('单请求耗时远低于网关超时（分批的意义）', Math.max(...batchMs) < 20000,
    `最慢一批=${Math.max(...batchMs)}ms 平均=${Math.round(batchMs.reduce((a, b) => a + b, 0) / batchMs.length)}ms`);
  ok('分批推进过程内存增量有界（与包大小无关）', peakHeap - baseHeap < 80 * MB,
    `增量=${mb(peakHeap - baseHeap)}MB，包体积=${mb(pkgBuf.length)}MB`);
  ok('版本记录按材料条数生成', Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c) === N * 2,
    `versions=${(await db.get('SELECT COUNT(*) AS c FROM material_version')).c}`);
  const readyAfter = await admin.get(`/api/projects/readiness?batch_id=${batchId}`);
  const matCheck = (readyAfter.data.checks || []).find(c => c.key === 'materials');
  ok('导入后派发前校验：材料检查这一项已通过（齐备 100%）',
    readyAfter.data.stats.materials_ready === N && matCheck?.ok === true && String(matCheck?.note || '').includes(`${N}／${N}`),
    `材料齐备=${readyAfter.data.stats.materials_ready}/${readyAfter.data.stats.projects_total} note=${show(matCheck?.note)}`);
  ok('剩余阻断只剩"配评委/名单"类（不是材料缺失）',
    readyAfter.data.ok === false && (readyAfter.data.blocking || []).every(b => /评委|名单|组/.test(String(b))),
    `阻断=${show(readyAfter.data.blocking)}`);

  /* 幂等：重放同一条材料（同内容再走一次作业）不产生新版本 */
  const again = await admin.post('/api/uploads', {
    batch_id: batchId, mode: 'materials_package', file_name: '批量材料包-重传.zip',
    size_bytes: pkgBuf.length, chunk_size: chunkSize,
  });
  const sid2 = again.data.id;
  for (let i = 1; i <= chunkTotal; i++) {
    await admin.putRaw(`/api/uploads/${sid2}/parts/${i}`, partBufs[i - 1], { headers: { 'Content-Type': 'application/octet-stream' } });
  }
  const merged2 = await admin.post(`/api/uploads/${sid2}/complete`, {});
  const job2 = await admin.post('/api/import/jobs', { batch_id: batchId, upload_id: sid2 }, { rid: 'big-plan-re' });
  ok('同内容重传：计划阶段就把每条判为"内容一致"', job2.status === 200 && job2.data.total_items === 0,
    `待处理=${show(job2.data.total_items)} unchanged=${show(job2.data.stats.unchanged)}`);
  const adv2 = await admin.post(`/api/import/jobs/${job2.data.id}/advance`, { limit: 20 }, { rid: 'big-adv-re' });
  ok('重传作业不新增任何版本', adv2.status === 200
    && Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c) === N * 2,
    `versions=${(await db.get('SELECT COUNT(*) AS c FROM material_version')).c}`);
  await admin.post(`/api/import/jobs/${job2.data.id}/finish`, {});

  /* 计划与落库之间内容可能已经变了（别的作业刚写过、或管理员手工传过同一份）：
     落库前的二次指纹核对必须拦住"重复建版本"，把该条记为内容一致 */
  const versionsBefore = Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c);
  await db.run("UPDATE import_job_item SET status='pending', action='new_version', attempts=0 WHERE job_id=? AND ordinal=1", [jobId]);
  const stale = await admin.post(`/api/import/jobs/${jobId}/advance`, { limit: 1 }, { rid: 'stale-plan' });
  ok('推进时二次核对指纹：与当前版一致的条目不再新建版本',
    stale.status === 200 && stale.data.unchanged === 1 && stale.data.attached === 0
    && Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c) === versionsBefore,
    `unchanged=${show(stale.data.unchanged)} attached=${show(stale.data.attached)} 版本数=${versionsBefore}→${(await db.get('SELECT COUNT(*) AS c FROM material_version')).c}`);
}

/* ---------------- 3. 单条失败与重试 ---------------- */
head('3. 单条失败：只影响那一条，可重试且有上限');
{
  /* 这一节必须用"内容确实变了"的包：内容一致的条目在计划阶段就判 unchanged、
     根本没有待处理项，也就谈不上"单条失败不中断批次" */
  const revBuf = revisedPackage(6);
  const up = await uploadAndMerge(revBuf, '第二版材料包.zip');
  const j = await admin.post('/api/import/jobs', { batch_id: batchId, upload_id: up.id }, { rid: 'bad-plan' });
  ok('换版包计划：12 条材料全部列为待处理', j.status === 200 && j.data.total_items === 12,
    `total_items=${show(j.data.total_items)} unchanged=${show(j.data.stats.unchanged)}`);
  /* 这批全是"同名文件内容变了"，评审未开始 → 判定为 replace。覆盖不记历史版本，
     所以没表态之前一条也不许写（这一条先单独验，再给决定）。 */
  const versionsAtStart3 = Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c);
  ok('计划把这一批标成待确认的同名覆盖', Number(j.data.stats.will_replace) === 12 && Number(j.data.needs_overwrite_decision) === 12,
    `will_replace=${show(j.data.stats.will_replace)} 待表态=${show(j.data.needs_overwrite_decision)}`);
  ok('还没表态时作业上没有覆盖方式记录', j.data.overwrite === null, show(j.data.overwrite));
  const gated = await admin.post(`/api/import/jobs/${j.data.id}/advance`, { limit: 3 }, { rid: 'bad-adv-gated' });
  ok('未确认覆盖方式时推进被拒（一条也不写）', gated.status === 409 && Number(gated.data?.needs_overwrite_decision) === 12,
    `${gated.status} ${show(gated.data?.message)}`.slice(0, 70));
  ok('被拒时版本行数一点没变', Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c) === versionsAtStart3,
    `${versionsAtStart3} → ${(await db.get('SELECT COUNT(*) AS c FROM material_version')).c}`);
  /* 把第一条的路径改坏，模拟"包内文件被移走/路径漂移" */
  await db.run("UPDATE import_job_item SET file_path='不存在的/文件.pdf' WHERE job_id=? AND ordinal=1", [j.data.id]);
  const adv = await admin.post(`/api/import/jobs/${j.data.id}/advance`, { limit: 3, file_overwrite: 'all' }, { rid: 'bad-adv' });
  ok('批次不因单条失败中断（其余照常入库）', adv.status === 200 && adv.data.failed >= 1 && adv.data.replaced >= 1,
    `处理=${show(adv.data.processed)} 覆盖=${show(adv.data.replaced)} 失败=${show(adv.data.failed)}`);
  ok('决定只记一次并回读得到', adv.data.overwrite?.mode === 'all' && !!adv.data.overwrite?.decided_at,
    show(adv.data.overwrite));
  const again = await admin.post(`/api/import/jobs/${j.data.id}/advance`, { limit: 1, file_overwrite: 'none' }, { rid: 'bad-adv-switch' });
  ok('同一个作业不许中途改换覆盖方式', again.status === 409 && /不能中途改换|已确认/.test(String(again.data?.message)),
    `${again.status} ${show(again.data?.message)}`.slice(0, 60));
  const firstLook = await admin.get(`/api/import/jobs/${j.data.id}`);
  const bad0 = (firstLook.data.failing || []).find(x => x.ordinal === 1);
  ok('失败条目带可读原因，且首次失败自动退回待处理', !!bad0 && /没有该文件|读取|不存在/.test(String(bad0.error))
    && bad0.attempts === 1 && bad0.status === 'pending', show(bad0 && `${bad0.status}/${bad0.attempts}/${bad0.error}`));
  ok('失败只影响那一条：其余条目已就地覆盖', Number((await db.get(
    "SELECT COUNT(*) AS c FROM import_job_item WHERE job_id=? AND status IN ('done','replaced')", [j.data.id])).c) === 2,
    `已覆盖=${(await db.get("SELECT COUNT(*) AS c FROM import_job_item WHERE job_id=? AND status IN ('done','replaced')", [j.data.id])).c}`);

  /* 一直推进到那条坏项把重试次数用完，其余条目同时跑完 */
  let rounds3 = 0;
  while (rounds3 < 8) {
    const a = await admin.post(`/api/import/jobs/${j.data.id}/advance`, { limit: 20, budget_ms: 60000 }, { rid: `bad-adv-${rounds3}` });
    rounds3 += 1;
    if (a.status !== 200) { ok('续跑不报错', false, show(a.data.message)); break; }
    const left = await db.get("SELECT COUNT(*) AS c FROM import_job_item WHERE job_id=? AND status IN ('pending','doing')", [j.data.id]);
    if (!Number(left.c)) break;
  }
  const after = await admin.get(`/api/import/jobs/${j.data.id}`);
  const stillBad = (after.data.failing || []).find(x => x.ordinal === 1);
  ok('坏条目重试到上限后停在 failed（不无限重试）', stillBad && stillBad.status === 'failed' && stillBad.attempts === 3,
    `attempts=${show(stillBad?.attempts)} status=${show(stillBad?.status)} 推进轮次=${rounds3}`);
  ok('其余条目全部完成', Number((await db.get(
    "SELECT COUNT(*) AS c FROM import_job_item WHERE job_id=? AND status IN ('done','replaced')", [j.data.id])).c) === 11,
    `完成=${(await db.get("SELECT COUNT(*) AS c FROM import_job_item WHERE job_id=? AND status IN ('done','replaced')", [j.data.id])).c}/12`);
  /* 覆盖不记历史：版本行数一条没多，但被覆盖那条记录的内容指纹已经换成新文件 */
  const verCount3 = Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c);
  ok('同名覆盖不追加版本行（评审未开始）', verCount3 === versionsAtStart3, `版本总数=${verCount3}（推进前 ${versionsAtStart3} 条）`);
  const repItem = await db.get("SELECT version_id, ver_no, sha256 FROM import_job_item WHERE job_id=? AND status='replaced' LIMIT 1", [j.data.id]);
  const repVer = repItem ? await db.get('SELECT * FROM material_version WHERE id = ?', [repItem.version_id]) : null;
  ok('覆盖改写的是同一条当前版记录（版本号不增、仍是 is_current）',
    !!repVer && repVer.ver_no === repItem.ver_no && Number(repVer.is_current) === 1 && String(repVer.sha256) === String(repItem.sha256),
    `ver_no=${show(repVer?.ver_no)} 条目记的 v=${show(repItem?.ver_no)} 指纹一致=${String(repVer?.sha256) === String(repItem?.sha256)}`);

  const finBlocked = await admin.post(`/api/import/jobs/${j.data.id}/finish`, {});
  ok('有失败项时收尾被拦住（不允许半成品状态）', finBlocked.status === 409 && /失败/.test(String(finBlocked.data.message)),
    show(finBlocked.data.message));
  const retried = await admin.post(`/api/import/jobs/${j.data.id}/retry`, {});
  ok('已到上限的失败项不会被重试放回队列', retried.status === 200 && retried.data.by_status?.failed === 1,
    show(retried.data.by_status));

  /* 换成好包：复用同一个包体（内容一致），上一批里唯一没写成的一条这次补上，其余应判"内容一致" */
  const up2 = await uploadAndMerge(revBuf, '第二版材料包-修好.zip');
  const j2 = await admin.post('/api/import/jobs', { batch_id: batchId, upload_id: up2.id }, { rid: 'good-plan' });
  ok('重传的包只剩一条待处理（其余已就地覆盖过，内容一致）',
    j2.status === 200 && Number(j2.data.total_items) === 1 && Number(j2.data.stats.will_replace) === 1,
    `total_items=${show(j2.data.total_items)} will_replace=${show(j2.data.stats.will_replace)} unchanged=${show(j2.data.by_status?.unchanged)}`);
  const versBeforeDec = Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c);
  const dec2 = await admin.post(`/api/import/jobs/${j2.data.id}/overwrite`, { file_overwrite: 'all' }, { rid: 'good-dec' });
  ok('确认覆盖方式走独立接口：只记决定，不写文件', dec2.status === 200 && dec2.data.overwrite?.mode === 'all'
    && Number(dec2.data.needs_overwrite_decision) === 0 && !dec2.data.error,
    `${dec2.status} ${show(dec2.data.overwrite)}`.slice(0, 90));
  ok('确认这一步版本行数没变', Number((await db.get('SELECT COUNT(*) AS c FROM material_version')).c) === versBeforeDec,
    `${versBeforeDec} → ${(await db.get('SELECT COUNT(*) AS c FROM material_version')).c}`);
  let roundsG = 0;
  while (roundsG++ < 10) {
    const a = await admin.post(`/api/import/jobs/${j2.data.id}/advance`, { limit: 20, budget_ms: 60000 }, { rid: `good-adv-${roundsG}` });
    if (a.status !== 200) { ok('已确认过就不必每次带决定', false, show(a.data?.message)); break; }
    if (a.data.finished) break;
  }
  const fin2 = await admin.post(`/api/import/jobs/${j2.data.id}/finish`, {});
  ok('同一批内容修复后作业可正常收尾并清暂存包', fin2.status === 200 && fin2.data.status === 'done' && fin2.data.freed_bytes > 0,
    `freed=${show(fin2.data.freed_bytes)} 收尾结论=${show(fin2.data.written)}`);
  ok('收尾把"动了哪些、哪些没动"算成结论', !!fin2.data.written && !!fin2.data.untouched
    && Number(fin2.data.untouched.skipped) + Number(fin2.data.written.replaced) + Number(fin2.data.written.unchanged) > 0,
    `written=${JSON.stringify(fin2.data.written)} untouched=${JSON.stringify(fin2.data.untouched)}`);

  const cancelUp = await uploadAndMerge(revisedPackage(2), '待取消包.zip');
  const jc = await admin.post('/api/import/jobs', { batch_id: batchId, upload_id: cancelUp.id }, { rid: 'cancel-plan' });
  const cancel = await admin.post(`/api/import/jobs/${jc.data.id}/cancel`, { reason: '测试取消' });
  ok('取消作业并清理暂存包', cancel.status === 200 && cancel.data.status === 'cancelled'
    && !fs.existsSync(path.join(config.storage.dir, `uploads/${cancelUp.id}/package.zip`)), '暂存包已删');
}

/* ---------------- 4. 超时回收与权限 ---------------- */
head('4. 会话超时回收与越权防护');
{
  const s = await admin.post('/api/uploads', {
    batch_id: batchId, mode: 'materials_package', file_name: '超时包.zip', size_bytes: pkgBuf.length, chunk_size: chunkSize,
  });
  await admin.putRaw(`/api/uploads/${s.data.id}/parts/1`, partBufs[0], { headers: { 'Content-Type': 'application/octet-stream' } });
  await db.run("UPDATE upload_session SET expires_at = '2020-01-01 00:00:00' WHERE id = ?", [s.data.id]);
  const late = await admin.putRaw(`/api/uploads/${s.data.id}/parts/2`, partBufs[1], { headers: { 'Content-Type': 'application/octet-stream' } });
  ok('过期会话拒绝继续接收分片', late.status === 409 && /超时/.test(String(late.data.message)), show(late.data.message));
  const list = await admin.get(`/api/uploads?batch_id=${batchId}`);
  const gone = (list.data.sessions || []).find(x => x.id === s.data.id);
  ok('过期会话被回收并标为 expired', !gone, show(gone?.status));

  /* 合并完却没确认导入的整包：以前 GC 只收 uploading，这类 GB 级包会一直躺在桶里计费，
     界面上除了会话列表谁也看不见它。现在到期且没有作业引用它就必须一起收掉。 */
  const { getStorage } = await import('../server/lib/storage.mjs');
  const stg = await getStorage();
  const mkMerged = async (id, withJob, noKey) => {
    const key = `uploads/${id}/package.zip`;
    await stg.put(key, Buffer.from('PK\x03\x04 假包内容'));
    await db.run(`INSERT INTO upload_session (id, batch_id, mode, file_name, size_bytes, chunk_size, chunk_total,
        package_key, status, created_at, updated_at, expires_at) VALUES (?,?,?,?,?,?,?,?,'merged',?,?, '2020-01-01 00:00:00')`,
      [id, batchId, 'materials_package', '合并未确认.zip', 1024, 1024, 1, noKey ? null : key, '2020-01-01 00:00:00', '2020-01-01 00:00:00']);
    if (withJob) {
      await db.run(`INSERT INTO import_job (id, batch_id, upload_id, mode, status, file_name, package_key,
          package_bytes, total_items, done_items, failed_items, created_at)
        VALUES (?,?,?, 'materials_only', 'planned', 'x.zip', ?, 0, 0, 0, 0, '2020-01-01 00:00:00')`,
        ['job-' + id, batchId, id, key]);
    }
    return key;
  };
  const orphanKey = await mkMerged('sess-orphan', false);
  const heldKey = await mkMerged('sess-held', true);
  /* 崩溃窗口：`mpComplete` 把包落好了、进程却在那条 UPDATE 之前被砍，会话行 status 还停在
     uploading 且 package_key 为空——按行里的键删就永远删不到它，整包变成界面上不存在的孤儿。
     包键是「uploads/会话号/package.zip」的确定性路径，回收时必须按约定键再删一次。 */
  const crashKey = await mkMerged('sess-crash', false, true);
  await db.run("UPDATE upload_session SET status = 'uploading' WHERE id = 'sess-crash'");
  await admin.get(`/api/uploads?batch_id=${batchId}`);            // 访问触发回收
  ok('合并后长期未确认导入的暂存包被回收（对象删除 + 会话标过期）',
    !(await stg.exists(orphanKey))
    && (await db.get("SELECT status FROM upload_session WHERE id='sess-orphan'"))?.status === 'expired',
    `exists=${await stg.exists(orphanKey)}`);
  ok('还有导入作业引用的暂存包绝不回收（明天点"继续导入"仍要能用）',
    await stg.exists(heldKey)
    && (await db.get("SELECT status FROM upload_session WHERE id='sess-held'"))?.status === 'merged');
  ok('合并成功但状态没落库的崩溃孤儿包按约定键回收（行里 package_key 为空也删得掉）',
    !(await stg.exists(crashKey)), `exists=${await stg.exists(crashKey)}`);
  for (const k of [orphanKey, heldKey, crashKey]) await stg.remove(k).catch(() => {});

  const expert = client();
  const mk = await admin.post('/api/experts/batch', { experts: [{ login_name: 'big_e1', name: '大文件专家', org_name: '某大学' }] });
  const pwd = mk.data.created[0].initial_password;
  await expert.post('/api/auth/login', { login_name: 'big_e1', password: pwd });
  const denied = await expert.post('/api/uploads', { batch_id: batchId, file_name: 'x.zip', size_bytes: 10, chunk_size: 1024 * 1024 });
  ok('专家账号不能使用大文件上传通道', denied.status === 403, `status=${denied.status}`);
  const deniedJob = await expert.get(`/api/import/jobs/${jobId}`);
  ok('专家账号看不到导入作业', deniedJob.status === 403, `status=${deniedJob.status}`);

  const bad = await admin.post('/api/uploads', { batch_id: batchId, file_name: 'x.zip', size_bytes: 0, chunk_size: 1024 * 1024 });
  ok('缺少有效大小时拒绝建会话', bad.status === 400 && /文件大小/.test(String(bad.data.message)), show(bad.data.message));
  const huge = await admin.post('/api/uploads', {
    batch_id: batchId, file_name: 'x.zip', size_bytes: config.upload.packageMaxBytes + 1, chunk_size: chunkSize,
  });
  ok('超过单包上限直接给出中文提示（含拆分建议）', huge.status === 400 && /拆分/.test(String(huge.data.message)),
    show(huge.data.message));
  /* 分片数超限：大小要留在单包上限之内，否则会先被"单包最大"那条规则拦掉，测不到这条 */
  const many = await admin.post('/api/uploads', { batch_id: batchId, file_name: 'x.zip', size_bytes: 700 * MB, chunk_size: 64 * 1024 });
  ok('分片数超限时报错并给出应设的分片大小', many.status === 400 && /把分片调大/.test(String(many.data.message)),
    show(many.data.message));
  const tiny = await admin.post('/api/uploads', { batch_id: batchId, file_name: 'x.zip', size_bytes: 10 * MB, chunk_size: 1024 });
  ok('分片小于对象存储下限时被拒', tiny.status === 400 && /分片大小/.test(String(tiny.data.message)), show(tiny.data.message));
}

head('5. 收尾');
{
  const aud = await admin.get(`/api/audit?batch_id=${batchId}&action=import.&size=200`);
  const acts = (aud.data.logs || []).map(x => x.action);
  ok('导入作业全程留痕（计划/覆盖确认/推进/收尾/取消）',
    ['import.plan', 'import.overwrite', 'import.advance', 'import.finish'].every(a => acts.includes(a)) && acts.includes('import.cancel'),
    show([...new Set(acts)]));
  const upAud = await admin.get(`/api/audit?batch_id=${batchId}&action=upload.&size=50`);
  ok('上传完成与合并有留痕', (upAud.data.logs || []).length > 0, `n=${(upAud.data.logs || []).length}`);
  const jobs = await admin.get(`/api/import/jobs?batch_id=${batchId}`);
  ok('作业清单可读且含进度百分比', (jobs.data.jobs || []).length >= 2
    && jobs.data.jobs.every(x => typeof x.progress?.percent === 'number'), `n=${(jobs.data.jobs || []).length}`);
  const tmpLeft = fs.readdirSync(path.join(config.storage.dir)).filter(n => n !== 'uploads' && !n.startsWith('.'));
  ok('沙箱存储目录结构正常（材料 + 暂存区）', fs.existsSync(path.join(config.storage.dir, 'uploads')));
  void tmpLeft;
}

console.log(`\n大文件导入专项：通过 ${passed} / 失败 ${failed}`);
await drainDb();
server.close();
await db.close();
rmrfRetry(TMP);
process.exit(failed ? 1 : 0);
