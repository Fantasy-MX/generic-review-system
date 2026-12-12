/**
 * 并发承载测试：模拟"10 多位专家长时间在线翻阅材料 + 管理员同时操作"。
 *
 * 覆盖（真实 HTTP + 沙箱库/沙箱存储，带路径安全闸）：
 *   1 材料预览 Range 语义，并确认"只可看不可下载"的硬口径没有因流式改造倒退
 *   2 并发翻阅的内存闸：送出字节按区间精确统计，峰值内存增量远小于服务量
 *   3 SQLite 事务临界区：未提交事务不得污染别人的读，也不得把并发写入一起回滚（旧实现会）
 *   4 同一任务并发提交、不同请求号抢占、同请求号重放：有效分唯一且不丢
 *   5 多管理员并发派发不产生重复任务
 *   6 过载保护：在途超上限快速 503 + Retry-After，恢复后立即正常
 *   7 身份/查看权缓存的即时失效：收回任务、停用账号当场生效，不等 TTL
 *   8 长驻混合压测：零 5xx、p95 阈值、RSS 与事件循环延迟、审计队列排空、指标可观测
 *   9 收尾一致性：唯一有效分、任务-评分表配对、材料当前版唯一、实时分与快照一致
 *  10 草稿与便签并发写：同一个 draft_json 上两条自动保存通道交替 30 轮，不丢分数也不丢便签；
 *     并锁住"已提交任务上分数禁改、便签照写"这条取舍（#108），以及写便签不许碰到有效分
 *
 * 用法：node scripts/check-concurrency.mjs
 *   CONC_BIG_MB   大材料体积 MB（默认 40）
 *   CONC_VIEWERS  并发预览客户端数（默认 12）
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmrfRetry } from './common.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-conc-'));
/* 端口一律让系统分配：Windows 的动态端口范围是 1024~59999，原先写死的 19xxx 会撞上浏览器/同步盘
   正在用的出站端口（实测 EADDRINUSE 让整支测试红，与被测代码无关）。 */
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'conc.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'conc-test-secret';
process.env.PORT = String(await freePort());

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const config = (await import('../server/config.mjs')).default;
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { importProjects, IMPORT_COLUMNS } = await import('../server/services/xlsx-import.mjs');
const { commitMaterialsOnlyImport } = await import('../server/services/package-import.mjs');
const { addVersion } = await import('../server/services/material.mjs');
const { getStorage, digest } = await import('../server/lib/storage.mjs');
const { setGroupPanel, syncAllGroups } = await import('../server/services/assign.mjs');
const { flushAudit, auditStats } = await import('../server/lib/audit.mjs');
const XLSX = await import('xlsx');

const outside = p => !path.resolve(p).startsWith(path.resolve(TMP));
if (!outside(config.db.file) && !outside(config.storage.dir)) { /* 正常 */ } else {
  console.error(`\n\x1b[31m✗ 安全闸：并发测试的库或存储不在临时目录内，已中止（db=${config.db.file}）\x1b[0m`);
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(+process.env.PORT);
server.keepAliveTimeout = config.http.keepAliveTimeoutMs;
server.headersTimeout = config.http.headersTimeoutMs;
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = `http://127.0.0.1:${process.env.PORT}`;

let passed = 0, failed = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { passed++; console.log(`  \x1b[32m✔\x1b[0m ${name}${extra ? ' ' + extra : ''}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${extra ? ' ' + extra : ''}`); }
};
const head = t => console.log(`\n\x1b[36m${t}\x1b[0m`);
const show = v => JSON.stringify(v ?? null).slice(0, 160);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MB = 1024 * 1024;
const mb = n => Math.round(n / MB * 10) / 10;

function client() {
  let cookie = '';
  const call = async (method, p, body, opt = {}) => {
    const headers = { ...opt.headers };
    if (cookie) headers.Cookie = cookie;
    if (opt.rid) headers['X-Request-Id'] = opt.rid;
    const init = { method, headers };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    const res = await fetch(BASE + p, init);
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    const data = opt.raw ? Buffer.from(await res.arrayBuffer())
      : ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, headers, ct };
  };
  /** 带自定义头取字节（Range 用例） */
  const get = (p, o) => call('GET', p, undefined, o || {});
  return {
    get,
    post: (p, b, o = {}) => call('POST', p, b, o),
    put: (p, b, o = {}) => call('PUT', p, b, o),
    form: (p, fd, o = {}) => call('POST', p, fd, o),
    bytes: async (p, headers) => {
      const res = await fetch(BASE + p, { headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) } });
      for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) cookie = c.split(';')[0];
      return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
    },
  };
}

/* ---------------- 夹具：8 项评审对象 / 4 位专家，其中一份材料是体积可观的 PDF ---------------- */
const BIG_MB = Math.max(6, Number(process.env.CONC_BIG_MB || 40));
const VIEWERS = Math.max(3, Number(process.env.CONC_VIEWERS || 12));
const N_PROJ = 8;
const UNIT = i => `某某大学示范学院${i}院`;
const FIRST = i => `完成人甲${i}`;
const projOf = seq => ({ seq, title: `并发测试评审对象 ${seq} 号`, unit: UNIT(seq), first: FIRST(seq) });

const bigPdf = (() => {
  const lead = Buffer.from('%PDF-1.4\n%concurrent-large-material\n', 'utf8');
  const body = Buffer.alloc(BIG_MB * MB - lead.length - 6, 0);
  /* 稀疏填充让体积真实存在（不会被当成全零页而短路），同时避免额外压缩收益 */
  for (let i = 0; i < body.length; i += 4093) body[i] = ((i / 4093) % 251) + 1;
  return Buffer.concat([lead, body, Buffer.from('%%EOF\n', 'utf8')]);
})();

function summaryWorkbook() {
  const headers = IMPORT_COLUMNS.map(c => c.header);
  const put = (row, key, v) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = v; };
  const rows = Array.from({ length: N_PROJ }, (_, k) => {
    const p = projOf(k + 1);
    const row = headers.map(() => '');
    put(row, 'recommend_seq', p.seq); put(row, 'title', p.title); put(row, 'member_total', 2);
    put(row, 'member1_name', p.first); put(row, 'member1_no', `9${p.seq}001`);
    put(row, 'member2_name', `完成人乙${p.seq}`); put(row, 'member2_no', `9${p.seq}002`);
    put(row, 'recommend_unit', p.unit); put(row, 'is_joint', '否'); put(row, 'member_units', p.unit);
    put(row, 'category_code', '05'); put(row, 'practice_years', 3); put(row, 'group_name', '并发测试组');
    for (const code of ['S1', 'S2', 'S3', 'S4']) put(row, code, `并发测试正文 ${code}：${p.title}`);
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), '成果信息汇总表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}
function materialsZip() {
  const entries = [];
  for (let i = 1; i <= N_PROJ; i++) {
    const p = projOf(i);
    const dir = `${p.unit}-${p.first}`;
    const app1 = (i === 1) ? bigPdf : simplePdf({ title: `No.${i} APPLICATION`, lines: ['并发测试主材料', `seq=${i}`] });
    entries.push({ name: `${dir}/${dir}-申报书.pdf`, data: app1 });
    entries.push({ name: `${dir}/${dir}-附件.pdf`, data: simplePdf({ title: `No.${i} ANNEX`, lines: ['并发测试附件', `seq=${i}`] }) });
  }
  return zip(entries);
}

const admin = client();
let batchId = null, bigVersionId = null;
const experts = [];              // {id, login_name, name, pwd, cl}

head('0. 夹具：走真实导入链路建项目与材料，再派发任务');
{
  const l = await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  ok('管理员登录', l.status === 200 && l.data.user?.role === 'admin');

  const c = await admin.post('/api/batches', {
    year: 2029, code: 'CONC2029', name: '2029年教学成果奖（并发测试）', level: '校级',
    review_start: '2020-01-05T09:00', review_end: '2029-03-05T18:00',
  });
  batchId = c.data.id;
  ok('新建届次', c.status === 200 && !!batchId);

  await admin.put(`/api/batches/${batchId}/params`, {
    params: { group_min_projects: 2, group_max_projects: 20, summary_strategy: 'plain_avg', disc_min_samples: 2 },
  });
  const tl = await admin.get(`/api/batches/${batchId}/templates`);
  const tplId = tl.data.templates[0].id;
  await admin.put(`/api/batches/${batchId}/templates/${tplId}`, {
    total_score: 100,
    indicators: tl.data.templates[0].indicators.map((x, i) => ({ ...x, max_score: 100, weight: [0.3, 0.3, 0.25, 0.15][i] })),
    bands: [{ name: '优秀', min: 90, max: 100 }, { name: '良好', min: 80, max: 89.99 },
      { name: '一般', min: 70, max: 79.99 }, { name: '较差', min: 0, max: 69.99 }],
    rules: [{ key: 'min_spread', threshold: 6, action: 'warn', message: '极差偏小' }],
  });
  const act = await admin.post(`/api/batches/${batchId}/templates/${tplId}/activate`);
  ok('启用评分模板', act.status === 200, show(act.data.active));

  const imp = await importProjects(summaryWorkbook(), { batchId, actorId: admin ? null : null, dryRun: false, filename: '并发-汇总表.xlsx' });
  ok(`导入 ${N_PROJ} 项评审对象并自动建组`, imp.imported === N_PROJ && imp.failed === 0, `imported=${imp.imported}`);

  const mat = await commitMaterialsOnlyImport(materialsZip(), { batchId, actorId: null });
  ok('材料按真实导入路径挂接', mat.attached === N_PROJ && mat.versions >= N_PROJ * 2,
    `attached=${mat.attached} versions=${mat.versions}`);

  const bv = await db.get(
    `SELECT v.id, v.size_bytes FROM material_version v JOIN material m ON m.id = v.material_id
      WHERE m.kind = 'application' AND v.is_current = 1 AND v.size_bytes > ? LIMIT 1`, [BIG_MB * MB * 0.5]);
  bigVersionId = bv?.id || null;
  ok(`存在大体积材料（${bv ? mb(bv.size_bytes) : 0}MB）`, !!bigVersionId);

  const mk = await admin.post('/api/experts/batch', {
    experts: Array.from({ length: 4 }, (_, i) => ({
      login_name: `cc_e${i + 1}`, name: `并发专家${i + 1}`, org_name: `外部高校教务处${i + 1}`, discipline: '并发',
    })),
  });
  ok('批量建专家 4 人并回显初始口令', mk.data.created?.length === 4, show((mk.data.created || []).map(x => x.login_name)));
  for (const e of mk.data.created) {
    const cl = client();
    const li = await cl.post('/api/auth/login', { login_name: e.login_name, password: e.initial_password });
    experts.push({ ...e, cl });
    ok(`${e.login_name} 登录`, li.status === 200);
  }

  const gid = (await db.get('SELECT id FROM review_group WHERE batch_id = ?', [batchId])).id;
  await admin.post(`/api/batches/${batchId}/status`, { to: 'reviewing' });
  await setGroupPanel({ groupId: gid, expertIds: experts.map(e => e.id), actorId: null });
  const sync = await syncAllGroups({ batchId, actorId: null, gate: false });
  ok('派发：4 位专家 × 8 项 = 32 条生效任务', sync.assigned === 32, `assigned=${show(sync.assigned)}`);
}

/* ================= 1. Range 语义与不可下载口径 ================= */
head('1. 材料预览 Range 语义（并确认"只可看不可下载"未倒退）');
{
  const tok = await admin.get(`/api/materials/versions/${bigVersionId}/preview-token`);
  ok('管理员可取预览票据', tok.status === 200 && !!tok.data.token);
  const q = `?t=${encodeURIComponent(tok.data.token)}`;
  const pathUrl = `/api/materials/stream/${bigVersionId}${q}`;
  const total = BIG_MB * MB;

  const noRange = await admin.bytes(pathUrl, {});
  const cd = noRange.headers.get('content-disposition') || '';
  ok('无 Range → 200 全量', noRange.status === 200 && noRange.buf.length >= total, `len=${noRange.buf.length}`);
  ok('响应头恒 inline，绝无 attachment', /^inline/i.test(cd) && !/attachment/i.test(cd), cd.slice(0, 46));
  ok('声明 Accept-Ranges: bytes', noRange.headers.get('accept-ranges') === 'bytes');
  ok('保持 no-store（不留缓存副本）', /no-store/.test(String(noRange.headers.get('cache-control'))));

  const head1k = await admin.bytes(pathUrl, { Range: 'bytes=0-1023' });
  ok('bytes=0-1023 → 206 且只回 1024 字节', head1k.status === 206 && head1k.buf.length === 1024,
    `status=${head1k.status} len=${head1k.buf.length}`);
  ok('Content-Range 区间正确', head1k.headers.get('content-range') === `bytes 0-1023/${noRange.buf.length}`,
    head1k.headers.get('content-range'));
  ok('区间字节与全量前缀逐字节一致', head1k.buf.equals(noRange.buf.subarray(0, 1024)));

  const tail = await admin.bytes(pathUrl, { Range: 'bytes=-2048' });
  ok('bytes=-2048 精确取到尾部', tail.status === 206 && tail.buf.length === 2048
    && tail.buf.equals(noRange.buf.subarray(noRange.buf.length - 2048)), `len=${tail.buf.length}`);

  const mid = await admin.bytes(pathUrl, { Range: `bytes=${MB}-${MB + 4095}` });
  ok('中段区间可精确取到（翻阅翻页）', mid.status === 206 && mid.buf.length === 4096
    && String(mid.headers.get('content-range')).startsWith(`bytes ${MB}-`), mid.headers.get('content-range'));

  const beyond = await admin.bytes(pathUrl, { Range: `bytes=${total * 2}-` });
  ok('超出文件长度 → 416', beyond.status === 416 && /^bytes \*\//.test(String(beyond.headers.get('content-range'))),
    `status=${beyond.status} ${show(beyond.headers.get('content-range'))}`);

  const wide = await admin.bytes(pathUrl, { Range: 'bytes=0-999999999' });
  ok('超宽区间被钳到上限（预览口不能被当下载器）', wide.status === 206 && wide.buf.length === config.http.rangeMaxBytes,
    `len=${mb(wide.buf.length)}MB 上限=${mb(config.http.rangeMaxBytes)}MB`);

  const multi = await admin.get(pathUrl, { headers: { Range: 'bytes=0-99,200-299' } });
  ok('多区间明确拒绝而不是半实现', multi.status === 400 && /Range/.test(String(multi.data?.message)), `status=${multi.status}`);

  const noTok = await admin.bytes(`/api/materials/stream/${bigVersionId}`, {});
  ok('无票据取流被拒', noTok.status === 403, `status=${noTok.status}`);
  const forged = await admin.bytes(`/api/materials/stream/${bigVersionId}?t=${'a'.repeat(40)}`, {});
  ok('伪造票据被拒', forged.status === 403, `status=${forged.status}`);
}

/* ================= 2. 并发翻阅的内存闸 ================= */
head(`2. ${VIEWERS} 个客户端并发翻阅大材料：内存必须与文件大小无关`);
{
  /* 释放第一节的整份比对缓冲，避免测试自己占着几十 MB 干扰内存判定 */
  /* 内存必须测"服务端进程"：压测客户端与服务端同进程时，客户端自己的响应缓冲会污染读数。
     这里另起一个服务端子进程（同一个沙箱库与存储目录），父进程通过它的 /api/health 采样 RSS。 */
  const { spawn } = await import('node:child_process');
  const childPort = await freePort();
  const CHILD = `http://127.0.0.1:${childPort}`;
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, PORT: String(childPort), SEED_ON_START: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const childErr = [];
  child.stderr.on('data', d => childErr.push(String(d)));

  const health = async () => {
    try { return (await (await fetch(`${CHILD}/api/health`)).json()).runtime || null; } catch { return null; }
  };
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) { ready = !!(await health()); if (!ready) await sleep(200); }
  ok('服务端子进程已就绪（测量与压测客户端隔离）', ready, `port=${childPort}`);

  const tok = await admin.get(`/api/materials/versions/${bigVersionId}/preview-token`);
  const verPath = `/api/materials/stream/${bigVersionId}?t=${encodeURIComponent(tok.data.token)}`;
  const size = Number((await db.get('SELECT size_bytes FROM material_version WHERE id = ?', [bigVersionId])).size_bytes);
  const WINDOW = 512 * 1024;
  const PER_CLIENT = 6;
  const slots = Math.floor(size / WINDOW) - 1;          // 保证每个区间都落在文件内，不会撞到 416

  const base = await health();
  const beforeRss = base ? base.rss_mb : 0;
  let peakRss = beforeRss, served = 0, wrongStatus = 0, mismatchedLen = 0;
  /* 采样请求要**自己登记并等它收完**：这条断言测的是"压结束之后在途是否归零"，
     而采样器每 60ms 打一次 `/api/health`，`clearInterval` 只拦后续 tick、不等已经在飞的那一条。
     上一次全量里它就是这样红的（`in-flight=2`）——那 2 个里有一个是采样器自己，
     不是压测客户端漏下的连接。判据本身（`<= 1`，即只剩.health 这一条）一个字都不放宽。 */
  const sampling = new Set();
  const sampler = setInterval(() => {
    const p = health().then(h => { if (h) peakRss = Math.max(peakRss, h.rss_mb); })
      .finally(() => sampling.delete(p));
    sampling.add(p);
  }, 60);

  /* VIEWERS 个并发连接同时翻阅，每个连接发 PER_CLIENT 个区间请求 */
  await Promise.all(Array.from({ length: VIEWERS }, async (_, vi) => {
    const one = client();
    await one.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
    for (let k = 0; k < PER_CLIENT; k++) {
      const start = ((vi * PER_CLIENT + k) % slots) * WINDOW;
      const res = await fetch(`${CHILD}${verPath}`, { headers: { Range: `bytes=${start}-${start + WINDOW - 1}` } });
      const buf = await res.arrayBuffer();
      served += buf.byteLength;
      if (res.status !== 206) wrongStatus += 1;
      if (buf.byteLength !== WINDOW || Number(res.headers.get('content-length')) !== WINDOW) mismatchedLen += 1;
    }
  }));
  await sleep(150);
  clearInterval(sampler);
  await Promise.allSettled([...sampling]);            // 先把采样器自己那条请求收干净
  const after = await health();
  const childLoop = after ? after.event_loop_delay_ms : null;
  child.kill();

  const grew = Math.max(0, peakRss - beforeRss);
  const oldWayNeedMb = mb(VIEWERS * size);              // 老实现：每个并发请求都把整份文件读进内存
  ok('并发区间请求全部 206', wrongStatus === 0, `异常状态=${wrongStatus}`);
  ok('每个响应恰好等于请求区间（服务端没有整份发出）', mismatchedLen === 0 && served === VIEWERS * PER_CLIENT * WINDOW,
    `送出=${mb(served)}MB 期望=${mb(VIEWERS * PER_CLIENT * WINDOW)}MB`);
  ok('服务端内存增量远小于"并发数 × 文件大小"（流式生效）', grew < oldWayNeedMb / 4,
    `服务端 RSS ${beforeRss}MB → 峰值 ${peakRss}MB（增量 ${grew}MB）；老实现需 ≈${oldWayNeedMb}MB`);
  /* /api/health 本身也是 /api 请求，采样瞬间必然有 1 个在途，所以阈值取"不超过 1" */
  ok('压测后服务端仍健康（在途不堆积、零 5xx）', !!after && after.inflight <= 1 && after.errors === 0,
    `收尾 in-flight=${show(after?.inflight)} errors=${show(after?.errors)} 完成=${show(after?.completed)}`);
  ok('纯服务端进程的事件循环延迟保持低水位（父进程数值被夹具同步构造抬高，不作判定）',
    !!after && (childLoop === null || childLoop < 150),
    `子进程 loop p99=${show(childLoop)}ms（父进程含夹具开销，仅供参考）`);
  if (childErr.length) console.log(`  · 子进程 stderr（前 200 字）：${childErr.join('').slice(0, 200)}`);
}

/* ================= 3. SQLite 事务临界区 ================= */
head('3. 事务临界区：未提交事务既不能污染读，也不能吞掉并发写入');
{
  const probe = 'conc_dirty_probe';
  const e1 = experts[0].cl;
  const aTask = (await db.all('SELECT id FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL LIMIT 1', [batchId]))[0].id;

  let dirtySeen = null, draftStatus = 0;
  const slowTx = db.tx(async t => {
    await t.run('INSERT INTO reminder (id, batch_id, expert_id, channel, content, sent_by, sent_at) VALUES (?,?,?,?,?,?,?)',
      [probe, batchId, experts[0].id, 'site', '未提交事务里的提醒', experts[0].id, new Date().toISOString().slice(0, 19).replace('T', ' ')]);
    await sleep(240);                     // 临界区内故意放慢：旧实现正是在这种 await 期间让别人的语句插进来
    throw new Error('故意回滚');
  }).catch(e => e);

  await sleep(80);
  dirtySeen = await db.get('SELECT id FROM reminder WHERE id = ?', [probe]);       // 必须等待，不能读到未提交行
  const dr = await e1.put(`/api/review/task/${aTask}/draft`, { draft: { total_score: 77, overall_opinion: '并发写入不应被回滚带走' } });
  draftStatus = dr.status;
  await slowTx;

  const afterRollback = await db.get('SELECT id FROM reminder WHERE id = ?', [probe]);
  const survived = await db.get('SELECT draft_json FROM review_sheet WHERE task_id = ?', [aTask]);
  ok('未提交内容对其他读不可见（无脏读）', dirtySeen === null, show(dirtySeen));
  ok('回滚后库里确实没有该数据', afterRollback === null, show(afterRollback));
  ok('并发期间的业务写入没被连带回滚', draftStatus === 200 && /并发写入不应被回滚带走/.test(String(survived?.draft_json || '')),
    `draft=${show(survived?.draft_json)}`);

  const serial = await (async () => {
    const t0 = Date.now();
    const holding = db.tx(async () => { await sleep(150); });
    const wait = db.get('SELECT COUNT(*) AS c FROM project');
    await holding;
    const r = await wait;
    return { waited: Date.now() - t0 >= 60, rows: Number(r?.c || 0) };
  })();
  ok('事务是真正的临界区：并发语句排队等待', serial.waited && serial.rows > 0, `等待=${serial.waited} 行数=${serial.rows}`);

  /* 同一份材料被同时上传（管理员双击、压缩包导入撞上单份上传）：旧写法在事务外读 MAX(ver_no)，
     四个请求读到同一个号，后三个撞 UNIQUE(material_id, ver_no)——材料没坏，但界面只会收到一句
     英文 duplicate entry 的 500。现在整段取号重做，直到各拿一个号。 */
  const adminId = (await db.get("SELECT id FROM account WHERE role = 'admin' LIMIT 1")).id;
  const mat0 = await db.get(
    `SELECT m.id, m.project_id, m.kind FROM material m JOIN project p ON p.id = m.project_id
      WHERE p.batch_id = ? AND m.status <> 'removed' LIMIT 1`, [batchId]);
  const verBefore = Number((await db.get('SELECT MAX(ver_no) AS m FROM material_version WHERE material_id = ?', [mat0.id])).m || 0);
  const race = await Promise.allSettled([1, 2, 3, 4].map(i => addVersion({
    projectId: mat0.project_id, materialId: mat0.id, kind: mat0.kind, name: '并发上传的主材料',
    buffer: Buffer.from(`%PDF-1.4 concurrent upload ${i} ${'x'.repeat(2048)}`),
    fileName: `conc-${i}.pdf`, changeType: 'initial', actorId: adminId, note: `并发第 ${i} 次`,
  })));
  const why = race.filter(x => x.status === 'rejected').map(x => String(x.reason?.message || x.reason).slice(0, 60));
  ok('同一份材料并发上传 4 次全部成功（不再把英文 duplicate entry 抛给界面）', why.length === 0, why.join(' | '));
  const vers = (await db.all('SELECT ver_no FROM material_version WHERE material_id = ? ORDER BY ver_no', [mat0.id])).map(x => Number(x.ver_no));
  ok('版本号各不重复且紧接原有最大号连续排下去',
    new Set(vers).size === vers.length && vers.join() === Array.from({ length: verBefore + 4 }, (_, k) => k + 1).join(),
    `原有到 ${verBefore}，现在 ${vers.join('/')}`);
const cur = await db.get('SELECT COUNT(*) c FROM material_version WHERE material_id = ? AND is_current = 1', [mat0.id]);
  /* 两个方向都要查：行指向的文件必须真的在，且字节摘要与数据库一致。
     版本冲突不再自动删除失败写入——另一并发请求可能已引用同一内容键；允许保留孤儿对象，
     也不能用“目录文件数＝引用数”这条旧断言逼实现删掉仍被使用的文件。 */
  const rows = await db.all('SELECT storage_key, sha256, size_bytes FROM material_version WHERE material_id = ?', [mat0.id]);
  const stg = await getStorage();
  const missing = [], corrupt = [];
  for (const r of rows) {
    const b = await stg.get(r.storage_key);
    if (!b) missing.push(r.storage_key);
    else if (b.length !== Number(r.size_bytes) || digest(b) !== r.sha256) corrupt.push(r.storage_key);
  }
  ok('当前版仍只有一个，且每个版本行的文件都取得到、摘要一致（无悬空或损坏引用）',
    Number(cur.c) === 1 && missing.length === 0 && corrupt.length === 0,
    `当前版=${cur.c} 缺文件=${missing.length} 损坏=${corrupt.length}`);

}

/* ================= 4. 并发提交与重放 ================= */
head('4. 同一任务并发提交 / 抢占 / 重放：有效分唯一且不丢');
{
  const e1 = experts[0].cl;
  const mine = (await db.all(
    'SELECT t.id FROM assign_task t WHERE t.expert_id = ? AND t.active_key IS NOT NULL ORDER BY t.assigned_at LIMIT 3', [experts[0].id])).map(r => r.id);

  const results = await Promise.all(mine.map((tid, i) => e1.post(`/api/review/task/${tid}/submit`,
    { total_score: 80 + i, overall_opinion: `并发提交 ${i}`, acknowledged: true }, { rid: `conc-sub-${tid}` })));
  ok('并发提交 3 项全部成功', results.every(r => r.status === 200), show(results.map(r => r.status)));

  const dup = await db.all(
    `SELECT task_id, COUNT(*) AS c FROM review_submission WHERE task_id IN (${mine.map(() => '?').join(',')}) AND status = 'current' GROUP BY task_id`, mine);
  ok('每任务只有一条 current', dup.length === mine.length && dup.every(d => Number(d.c) === 1), show(dup));

  const race = await Promise.all([1, 2, 3].map(k => e1.post(`/api/review/task/${mine[0]}/submit`,
    { total_score: 60 + k, overall_opinion: `抢占 ${k}`, acknowledged: true }, { rid: `conc-race-${k}` })));
  ok('同任务并发抢占提交不报错', race.every(r => r.status === 200), show(race.map(r => `${r.status}/${r.data?.ver_no}`)));
  const cur = await db.all(
    'SELECT s.total_score, s.ver_no FROM review_submission s JOIN review_sheet rs ON rs.cur_sub_id = s.id WHERE rs.task_id = ?', [mine[0]]);
  ok('抢占后仍只有一条有效分且版本递增', cur.length === 1 && Number(cur[0].ver_no) >= 4, show(cur));

  /* 重放的两半都要钉住：同体回放；换体明确 409，不能覆盖原请求。 */
  const sameBody = { total_score: 81, overall_opinion: '并发提交 1', acknowledged: true };
  const repRid = `conc-replay-${mine[1]}`;
  const first = await e1.post(`/api/review/task/${mine[1]}/submit`, sameBody, { rid: repRid });
  const replay = await e1.post(`/api/review/task/${mine[1]}/submit`, sameBody, { rid: repRid });
  ok('同请求号 + 同请求体 → 第二次回放首次结果，不产生新版本',
    first.status === 200 && replay.status === 200 && replay.data?.replayed === true
    && Number(replay.data?.ver_no) === Number(first.data?.ver_no),
    `replayed=${show(replay.data?.replayed)} ver=${first.data?.ver_no}→${replay.data?.ver_no}`);
  const changed = await e1.post(`/api/review/task/${mine[1]}/submit`,
    { ...sameBody, total_score: 99, overall_opinion: '改过的分' }, { rid: repRid });
  ok('同请求号但换了分数 → 明确 409，不覆盖原提交',
    changed.status === 409 && changed.data?.error === 'IDEMPOTENCY_SCOPE_CONFLICT',
    `status=${show(changed.status)} error=${changed.data?.error || ''}`);
  const curOne = await db.get(
    "SELECT COUNT(*) AS c FROM review_submission WHERE task_id = ? AND status = 'current'", [mine[1]]);
  const curTotal = await db.get(
    "SELECT total_score FROM review_submission WHERE task_id = ? AND status = 'current'", [mine[1]]);
  ok('冲突之后仍只有一条有效分，且仍是首次提交的 81 分', Number(curOne?.c) === 1 && Number(curTotal?.total_score) === 81,
    `c=${show(curOne?.c)} total=${show(curTotal?.total_score)}`);
}

/* ================= 5. 并发派发 ================= */
head('5. 多管理员并发"一键派发"：不产生重复任务');
{
  const before = Number((await db.get('SELECT COUNT(*) AS c FROM assign_task WHERE batch_id = ?', [batchId])).c);
  const admins = [client(), client(), client()];
  await Promise.all(admins.map(a => a.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' })));
  const rs = await Promise.all(admins.map((a, i) => a.post('/api/assign/by-group', { batch_id: batchId }, { rid: `conc-sync-${i}` })));
  const after = Number((await db.get('SELECT COUNT(*) AS c FROM assign_task WHERE batch_id = ?', [batchId])).c);
  ok('并发派发没有新增任务', after === before, `${before} → ${after}`);
  ok('并发派发请求都成功', rs.every(r => r.status === 200), show(rs.map(r => r.status)));
  const dupPair = await db.all(
    `SELECT project_id, expert_id, COUNT(*) AS c FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL
     GROUP BY project_id, expert_id HAVING COUNT(*) > 1`, [batchId]);
  ok('同一「评审对象 × 专家」只有一条生效任务', dupPair.length === 0, show(dupPair));

  /* 同一组评委名单被"双击保存"或"导入与界面同时改"：读—改—写在临界区外会撞
     UNIQUE(group_id, expert_id) 变成 500，或者把对方刚加进来的人当"名单外"删掉。
     RSI 第 2 轮把 setGroupPanel 整段收进事务，这条就是锁它的。 */
  const gid0 = (await db.get('SELECT id FROM review_group WHERE batch_id = ? LIMIT 1', [batchId]))?.id;
  const panel0 = (await db.all('SELECT expert_id FROM group_expert WHERE group_id = ? ORDER BY ordinal', [gid0])).map(r => r.expert_id);
  const saves = await Promise.all([1, 2, 3].map(i => admins[i % 3].put(`/api/assign/groups/${gid0}/experts`,
    { expert_ids: panel0 }, { rid: `conc-panel-${i}` })));
  const panelNow = (await db.all('SELECT expert_id FROM group_expert WHERE group_id = ? ORDER BY ordinal', [gid0])).map(r => r.expert_id);
  ok('并发保存同一份评委名单：全部成功且名单不多不少（不撞唯一约束、也不把彼此刚加的人删掉）',
    saves.every(s => s.status === 200) && panelNow.length === panel0.length
    && panel0.every(x => panelNow.includes(x)), `${show(saves.map(s => s.status))} | ${panel0.length} → ${panelNow.length}`);
  const dupePanel = await db.all(
    'SELECT group_id, expert_id, COUNT(*) AS c FROM group_expert GROUP BY group_id, expert_id HAVING COUNT(*) > 1');
  ok('评委名单没有重复行', dupePanel.length === 0, show(dupePanel));
}

/* ================= 6. 过载保护 ================= */
head('6. 过载保护：在途超上限时快速拒绝而不是全体拖死');
{
  const orig = config.http.maxInFlight;
  config.http.maxInFlight = 4;
  const tok = await admin.get(`/api/materials/versions/${bigVersionId}/preview-token`);
  const pathUrl = `/api/materials/stream/${bigVersionId}?t=${encodeURIComponent(tok.data.token)}`;
  const burst = await Promise.all(Array.from({ length: 24 }, () =>
    admin.bytes(pathUrl, { Range: `bytes=0-${4 * MB - 1}` })));
  const rejected = burst.filter(b => b.status === 503);
  const done = burst.filter(b => b.status === 206);
  ok('超出上限的请求被 503 拒绝', rejected.length > 0, `503=${rejected.length}/24`);
  ok('503 带 Retry-After', rejected.every(r => Number(r.headers.get('retry-after')) > 0),
    `Retry-After=${show(rejected[0]?.headers.get('retry-after'))}`);
  ok('其余请求正常完成（不是一起失败）', done.length > 0, `206=${done.length}`);
  const h = await admin.get('/api/health');
  ok('拒绝计数进入运行指标', h.data.runtime.rejected >= rejected.length, `rejected=${show(h.data.runtime.rejected)}`);
  config.http.maxInFlight = orig;
  const back = await Promise.all(Array.from({ length: 8 }, () => admin.bytes(pathUrl, { Range: 'bytes=0-1023' })));
  ok('恢复上限后请求全部放行', back.every(b => b.status === 206), show(back.map(b => b.status)));
}

/* ================= 7. 权限缓存在收紧时立即失效 ================= */
head('7. 身份与查看权缓存：收回任务、停用账号当场生效');
{
  const victim = experts[1];
  const own = (await db.all(
    'SELECT project_id FROM assign_task WHERE expert_id = ? AND active_key IS NOT NULL LIMIT 1', [victim.id]))[0];
  const ver = await db.get(
    'SELECT id FROM material_version WHERE project_id = ? AND is_current = 1 LIMIT 1', [own.project_id]);
  const before = await victim.cl.get(`/api/materials/versions/${ver.id}/preview-token`);
  ok('收回前该专家能取到自己材料的预览票据', before.status === 200, `status=${before.status}`);
  /* 先拿一张"已经签发且有效"的票据存下来。票据有效期是 2 小时（为了让专家读完长主材料），
     所以权限收紧到底生不生效，只有拿同一张旧票去撞取流接口才测得出来——
     只测"能不能再申请新票"会漏掉整条已签发票据的通路。 */
  const liveTok = before.data?.token;
  const liveStream = await victim.cl.bytes(`/api/materials/stream/${ver.id}?t=${encodeURIComponent(liveTok)}`);
  ok('收回前同一张票据可取到全文（后续用它验证收紧即时生效）',
    liveStream.status === 200 || liveStream.status === 206, `status=${liveStream.status} ${liveStream.buf.length}B`);

  const gid = (await db.get('SELECT id FROM review_group WHERE batch_id = ?', [batchId])).id;
  await admin.put(`/api/assign/groups/${gid}/experts`, { expert_ids: experts.filter(x => x.id !== victim.id).map(x => x.id) });
  /* 只移出名单还不等于收回任务——收回发生在派发同步时（与界面"保存并派发"一致），
     所以要连着 sync 才构成"权限收紧"，这一步同时验证缓存被立即作废而不是等 TTL */
  const revokedNow = await victim.cl.get(`/api/materials/versions/${ver.id}/preview-token`);
  ok('仅移出名单时任务仍在，仍可查看（口径与界面一致）', revokedNow.status === 200, `status=${revokedNow.status}`);
  await admin.post(`/api/assign/groups/${gid}/sync`, {});
  const revoked = await victim.cl.get(`/api/materials/versions/${ver.id}/preview-token`);
  ok('任务被收回后立刻失去预览权（不等缓存 TTL）', revoked.status === 403,
    `status=${revoked.status} ${String(revoked.data?.message || '').slice(0, 28)}`);
  const streamRevoked = await victim.cl.bytes(`/api/materials/stream/${ver.id}?t=${encodeURIComponent(liveTok)}`);
  ok('收回前已签发的那张旧票当场取不到全文（2 小时有效期不构成放行窗口）',
    streamRevoked.status === 403, `status=${streamRevoked.status} ${streamRevoked.buf.length}B`);

  const dis = await admin.post(`/api/experts/${victim.id}/status`, { status: 'disabled', force: true });
  ok('停用账号接口成功', dis.status === 200 && dis.data.status === 'disabled', `status=${dis.status} ${String(dis.data?.message || '').slice(0, 40)}`);
  const me = await victim.cl.get('/api/auth/me');
  const relogin = await client().post('/api/auth/login', { login_name: victim.login_name, password: victim.initial_password });
  /* /me 是"未登录也回 200 + user:null"的设计（前端据此跳登录页），所以判定看 user 而不是状态码 */
  ok('停用账号的后续请求拿不到身份（缓存不放大旧身份）', me.status === 200 && !me.data.user,
    `user=${show(me.data.user)}`);
  const guarded = await victim.cl.get(`/api/review/tasks?batch_id=${batchId}`);
  ok('停用账号访问受限接口直接 401', guarded.status === 401, `status=${guarded.status}`);
  ok('停用账号无法重新登录', relogin.status === 401, `login=${relogin.status}`);
  const streamAfter = await victim.cl.get(`/api/materials/versions/${ver.id}/preview-token`);
  ok('停用后取票据同样被拒', streamAfter.status === 401 || streamAfter.status === 403, `status=${streamAfter.status}`);
  const streamDisabled = await victim.cl.bytes(`/api/materials/stream/${ver.id}?t=${encodeURIComponent(liveTok)}`);
  ok('停用账号后同一张旧票直接 403（票没过期也不给读全文）',
    streamDisabled.status === 403 && !/^%PDF/i.test(streamDisabled.buf.subarray(0, 5).toString('latin1')),
    `status=${streamDisabled.status} 首字节=${JSON.stringify(streamDisabled.buf.subarray(0, 1).toString('latin1'))}`);
}

/* ================= 8. 长驻混合压测 ================= */
head(`8. 长驻混合压测：${experts.length} 位在线专家 × 多轮 列表/详情/区间预览/草稿`);
{
  const live = await db.all(
    'SELECT t.id AS task_id, t.expert_id, t.project_id FROM assign_task t WHERE t.batch_id = ? AND t.active_key IS NOT NULL', [batchId]);
  const byExpert = {};
  for (const t of live) (byExpert[t.expert_id] ||= []).push(t);
  const activeExperts = experts.filter(e => (byExpert[e.id] || []).length);

  const lat = [], failures = [];
  const runOne = async e => {
    const list = byExpert[e.id];
    const one = list[(Math.random() * list.length) | 0];
    const t0 = Date.now();
    const steps = [];
    steps.push(await e.cl.get(`/api/review/tasks?batch_id=${batchId}`));
    steps.push(await e.cl.get(`/api/review/task/${one.task_id}/project`));
    const ver = await db.get('SELECT id FROM material_version WHERE project_id = ? AND is_current = 1 LIMIT 1', [one.project_id]);
    const tk = await e.cl.get(`/api/materials/versions/${ver.id}/preview-token`);
    steps.push(tk);
    if (tk.status === 200 && tk.data.token) {
      steps.push(await e.cl.bytes(`/api/materials/stream/${ver.id}?t=${encodeURIComponent(tk.data.token)}`,
        { Range: 'bytes=0-65535' }));
    }
    steps.push(await e.cl.put(`/api/review/task/${one.task_id}/draft`, { draft: { total_score: 85, overall_opinion: '长驻草稿' } }));
    lat.push(Date.now() - t0);
    for (const s of steps) if (s.status >= 500) failures.push(s.status);
  };
  for (let r = 0; r < 12; r++) await Promise.all(activeExperts.map(runOne));

  const sorted = [...lat].sort((a, b) => a - b);
  const q = p => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  const h = await admin.get('/api/health');
  ok('长驻压测零 5xx', failures.length === 0, `failures=${show(failures.slice(0, 5))}`);
  ok('p95 延迟在阈值内', q(0.95) < 1500, `p50=${q(0.5)}ms p95=${q(0.95)}ms p99=${q(0.99)}ms n=${lat.length}`);
  ok('峰值在途未越限', h.data.runtime.peak_inflight <= config.http.maxInFlight,
    `peak=${show(h.data.runtime.peak_inflight)} limit=${config.http.maxInFlight}`);
  ok('运行指标字段齐备（延迟分位/内存/事件循环/数据库）',
    ['p50', 'p95', 'p99'].every(k => k in h.data.runtime.latency_ms)
    && typeof h.data.runtime.rss_mb === 'number' && h.data.runtime.event_loop_delay_ms !== null,
    `rss=${show(h.data.runtime.rss_mb)}MB loop=${show(h.data.runtime.event_loop_delay_ms)}ms db=${show(h.data.runtime.db)}`);
  ok('RSS 处于健康区间', h.data.runtime.rss_mb < 500, `rss=${show(h.data.runtime.rss_mb)}MB`);
  ok('鉴权缓存有可观测命中', typeof h.data.authz?.hit === 'number' && h.data.authz.hit > 0, show(h.data.authz));
  ok('审计留痕合批后可回读', (await admin.get(`/api/audit?batch_id=${batchId}&action=review.submit&size=5`)).data.logs.length > 0);

  await flushAudit();
  ok('退出前审计队列可排空（留痕不丢）', auditStats().pending === 0, show(auditStats()));
}

/* ================= 9. 一致性收尾 ================= */
head('9. 收尾一致性');
{
  const multi = await db.all(
    `SELECT task_id, COUNT(*) AS c FROM review_submission WHERE status = 'current' GROUP BY task_id HAVING COUNT(*) > 1`);
  ok('全库不存在多份有效分', multi.length === 0, show(multi));
  const orphan = await db.get(
    `SELECT COUNT(*) AS c FROM assign_task t LEFT JOIN review_sheet rs ON rs.task_id = t.id
      WHERE t.active_key IS NOT NULL AND rs.id IS NULL`);
  ok('每条生效任务都有评分表', Number(orphan.c) === 0, `orphan=${show(orphan.c)}`);
  const dupVer = await db.all(
    `SELECT material_id, COUNT(*) AS c FROM material_version WHERE is_current = 1 GROUP BY material_id HAVING COUNT(*) > 1`);
  ok('每份材料只有一个当前版', dupVer.length === 0, show(dupVer));

  const live = await admin.get(`/api/summary/live?batch_id=${batchId}`);
  const run = await admin.post('/api/summary/run', { batch_id: batchId, strategy: 'plain_avg' }, { rid: 'conc-run' });
  const rows = run.status === 200 ? (await admin.get(`/api/summary/snapshot/${run.data.snapshot_id}`)).data.rows : [];
  const num = v => (v === null || v === undefined ? null : Number(v));
  const mism = rows.filter(r => {
    const l = (live.data.rows || []).find(x => x.project_id === r.project_id);
    if (!l) return true;
    const a = num(l.live_avg), b = num(r.avg_total);
    if (a === null && b === null) return false;        // 双方都"尚无可用分"算一致，不是差异
    if (a === null || b === null) return true;
    return Math.abs(a - b) > 0.001;
  });
  ok('批量预载后实时分与快照完全一致', run.status === 200 && mism.length === 0,
    `mismatch=${show(mism.map(m => [m.recommend_seq, m.avg_total]))}`);
  ok('实时评分的 SQL 不再随项目数放大（每项目格子有数据）',
    (live.data.rows || []).length === N_PROJ && (live.data.rows || []).every(r => Array.isArray(r.cells) && r.cells.length > 0),
    `rows=${(live.data.rows || []).length}`);
}

/* ================= 10. 草稿与便签的并发写：两条通道不许互相抹掉 =================
   界面在同一个 draft_json 上有两条各自节流的写通道（分数/意见 2 秒自动暂存、便签 1.2 秒落库），
   还有一条"pending → in_progress"的状态推进。RSI 第 2 轮之前这三处都是
   "事务外 SELECT → 算新值 → UPDATE 整列"，两个请求一交错就会把对方刚写的键写回旧值：
   最坏表现是**专家刚改的分数被便签静默抹掉**（界面上毫无异常，提交时以那份草稿为准）。
   现在读—改—写整段进事务，这条用例用"交替并发 30 轮"把交错压出来。 */
head('10. 草稿与便签并发写：不丢分数、不丢便签、不把已提交打回进行中');
{
  const tid = (await db.get(
    "SELECT t.id FROM assign_task t WHERE t.expert_id = ? AND t.active_key IS NOT NULL AND t.status IN ('pending','in_progress') LIMIT 1",
    [experts[0].id]))?.id;
  ok('拿得到一条未提交的任务', !!tid, String(tid || ''));
  const ec = experts[0].cl;
  let lostScore = 0, lostNote = 0, errs = 0;
  const ROUNDS = 30;
  for (let i = 1; i <= ROUNDS; i++) {
    const score = 60 + (i % 30);                       // 每轮写一个**不同**的分数，才能看出"被抹回旧值"
    const note = `便签第 ${i} 轮`;
    const rs = await Promise.all([
      ec.put(`/api/review/task/${tid}/draft`, { draft: { total_score: score, overall_opinion: `意见 ${i}` } }),
      ec.put(`/api/review/task/${tid}/note`, { note }),
    ]);
    if (rs.some(r => r.status !== 200)) { errs++; continue; }
    const d = JSON.parse((await db.get('SELECT draft_json FROM review_sheet WHERE task_id = ?', [tid])).draft_json || '{}');
    if (Number(d.total_score) !== score) lostScore++;   // 便签的写把分数盖回了上一轮
    if (d.note !== note) lostNote++;                    // 草稿的写把便签盖回了上一轮
  }
  ok(`${ROUNDS} 轮并发交替之后没有一次丢分数（每轮写的分都还在）`, errs === 0 && lostScore === 0,
    `丢分 ${lostScore}/${ROUNDS - errs}，接口异常 ${errs}`);
  ok(`${ROUNDS} 轮并发交替之后没有一次丢便签`, errs === 0 && lostNote === 0, `丢便签 ${lostNote}`);

  /* 状态推进必须写成条件更新：按事务外读到的旧状态盲写，
     另一个标签页刚提交完，这条 UPDATE 就会把任务从「已提交」打回「进行中」。 */
  const reviewSrc = fs.readFileSync(fileURLToPath(new URL('../server/services/review.mjs', import.meta.url)), 'utf8');
  ok('草稿保存的状态推进是"只在仍是 pending 时才改"的条件更新',
    /UPDATE assign_task SET status = 'in_progress' WHERE id = \? AND status = 'pending'/.test(reviewSrc),
    '见 server/services/review.mjs 的 saveDraft');
  ok('草稿与便签的读—改—写都在事务里',
    /saveDraft[\s\S]{0,2600}?return await db\.tx\(async t => \{[\s\S]{0,900}?draft_json/.test(reviewSrc)
    && /saveNote[\s\S]{0,1600}?return await db\.tx\(async t => \{/.test(reviewSrc), 'saveDraft / saveNote 各自成段');

  /* 已提交任务上的两条通道：分数草稿禁改（要先撤回），便签**照写不误**。
     这条是需求 #108 定的取舍（"评完回头记一笔"最常用，而它绝不可能借便签改到分数与意见），
     但过去只锁了界面顺序，没锁行为——将来谁把 `SUBMITTED_STATES` 那道闸复制到 saveNote 上，
     这条就当场红。顺带确认写便签不会碰到有效分（版本数与分数都不许动）。 */
  const done = await db.get(
    "SELECT t.id AS task_id, s.id AS sheet_id, cs.total_score FROM assign_task t JOIN review_sheet s ON s.task_id = t.id JOIN review_submission cs ON cs.id = s.cur_sub_id WHERE t.expert_id = ? AND t.status IN ('submitted','resubmitted') LIMIT 1",
    [experts[0].id]);
  ok('拿得到一条已提交的任务', !!done, String(done?.task_id || ''));
  if (done) {
    const before = await db.get('SELECT cur_sub_id, draft_json FROM review_sheet WHERE id = ?', [done.sheet_id]);
    const dDraft = await experts[0].cl.put(`/api/review/task/${done.task_id}/draft`, { draft: { total_score: 59 } });
    const dNote = await experts[0].cl.put(`/api/review/task/${done.task_id}/note`, { note: '评完之后补的一句' });
    ok('已提交任务：改分数草稿被 409 挡住并指路"先撤回"',
      dDraft.status === 409 && /撤回/.test(String(dDraft.data?.message || '')), `${dDraft.status} ${String(dDraft.data?.message || '').slice(0, 40)}`);
    ok('已提交任务：便签仍然写得进去（这条不受"已提交只读"限制）',
      dNote.status === 200 && /评完之后补的一句/.test(String(JSON.parse((await db.get('SELECT draft_json FROM review_sheet WHERE id = ?', [done.sheet_id])).draft_json || '{}').note || '')),
      `${dNote.status}`);
    const after = await db.get('SELECT cur_sub_id, draft_json FROM review_sheet WHERE id = ?', [done.sheet_id]);
    const sub = await db.get("SELECT COUNT(*) c, MIN(total_score) mn, MAX(total_score) mx FROM review_submission WHERE sheet_id = ? AND status = 'current'", [done.sheet_id]);
    ok('写便签没有动到有效分（当前版指针与分数都还是原来那一份）',
      after.cur_sub_id === before.cur_sub_id && Number(sub.c) === 1
      && Number(sub.mn) === Number(done.total_score) && Number(sub.mx) === Number(done.total_score)
      && Number(JSON.parse(after.draft_json || '{}').total_score ?? done.total_score) === Number(done.total_score),
      `有效分=${sub.mn}~${sub.mx}，草稿分=${JSON.parse(after.draft_json || '{}').total_score}`);
  }
}

head('结果汇总');
await flushAudit().catch(() => {});
await drainDb();
server.close();
await db.close();
rmrfRetry(TMP);
console.log(`\n并发承载测试：通过 ${passed} / 失败 ${failed}`);
process.exit(failed ? 1 : 0);
