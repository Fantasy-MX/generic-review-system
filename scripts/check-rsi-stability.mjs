/** 第 1 轮 RSI 稳定性专项：流式 ZIP、上传状态机、业务幂等、汇总陈旧度、恢复回滚故障注入。 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-rsi1-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'rsi.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'rsi-stability-test-secret';
process.env.ALLOW_UNSAFE_NODE = '1';
process.env.UPLOAD_PART_WAIT_MS = '1000';

const { initDb, migrate, drainDb, db } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { seed } = await import('../server/db/seed.mjs');
const { zipStream } = await import('../server/lib/zip.mjs');
const { readZip } = await import('../server/lib/unzip.mjs');
const { getStorage } = await import('../server/lib/storage.mjs');
const upload = await import('../server/services/upload.mjs');
const review = await import('../server/services/review.mjs');
const summary = await import('../server/services/summary.mjs');
const backup = await import('../server/services/backup.mjs');

let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✔ ${name}${detail ? ` · ${detail}` : ''}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` · ${detail}` : ''}`); }
};
const head = name => console.log(`\n[${name}]`);
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../package-lock.json'), 'utf8'));
ok('package 与 lock 的 Node 安全版本线一致', pkg.engines?.node === lock.packages?.['']?.engines?.node, pkg.engines?.node);
const indexSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../server/index.mjs'), 'utf8');
const shutdownSrc = indexSrc.slice(indexSrc.indexOf('async function shutdown'));
ok('关停时先排空HTTP与备份，再撤实例心跳',
  shutdownSrc.indexOf("bounded('在途HTTP请求'") >= 0
  && shutdownSrc.indexOf("bounded('实例心跳'") > shutdownSrc.indexOf("bounded('在途HTTP请求'")
  && shutdownSrc.indexOf("bounded('实例心跳'") > shutdownSrc.indexOf("bounded('数据库排空'")
  && shutdownSrc.indexOf("bounded('实例心跳'") > shutdownSrc.indexOf("waitForBackupIdle()"));

/* R1 计量回归：finish 与 close 都可能出现，也可能在 writableEnded=true 后只走 close。
   两种情况都必须结清同一请求，且正常双事件不能重复计入 completed。 */
{
  const { metricsMiddleware, runtimeStats, resetStats } = await import('../server/lib/metrics.mjs');
  const makeRes = () => {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.writableEnded = false;
    return res;
  };
  const runRequest = async (emitCloseAfterEnd) => {
    const req = { path: '/api/__rsi_metric_probe__', method: 'GET' };
    const res = makeRes();
    let nextCalls = 0;
    metricsMiddleware(req, res, () => { nextCalls++; });
    res.writableEnded = true;
    if (emitCloseAfterEnd) res.emit('close');
    else { res.emit('finish'); res.emit('close'); }
    await new Promise(r => setImmediate(r));
    return nextCalls;
  };
  resetStats();
  const nextA = await runRequest(true);
  const afterCloseOnly = runtimeStats().inflight;
  const completedA = runtimeStats().completed;
  const nextB = await runRequest(false);
  const stats = runtimeStats();
  ok('响应结束后才断开（writableEnded=true）也结清在途请求', nextA === 1 && afterCloseOnly === 0,
    `next=${nextA} inflight=${afterCloseOnly}`);
  ok('finish+close 双事件只结算一次，不重复累计完成数', nextB === 1 && completedA === 1 && stats.completed === 2 && stats.inflight === 0,
    `completed=${stats.completed} inflight=${stats.inflight}`);
  resetStats();
}

/* h() 的响应后异常保护：已开始传输时只能销毁连接，不能再次 res.json()。 */
{
  const { h } = await import('../server/lib/http.mjs');
  const { badRequest } = await import('../server/lib/errors.mjs');
  let jsonCalls = 0, destroyCalls = 0;
  const req = { method: 'GET', originalUrl: '/api/__rsi_after_headers__', account: null };
  const res = {
    headersSent: true, statusCode: 200,
    status() { return this; },
    json() { jsonCalls++; return this; },
    destroy() { destroyCalls++; },
  };
  await h(async () => { throw badRequest('injected post-header failure'); })(req, res, () => {});
  ok('响应头已发出后的异常不再二次写 JSON', jsonCalls === 0 && destroyCalls === 1,
    `json=${jsonCalls} destroy=${destroyCalls}`);
}

try {
  await initDb(); await migrate(); await bootstrap(); await seed({ force: true });

  head('XLSX Worker 与规模上限');
  {
    const XLSX = await import('xlsx');
    const cfg = (await import('../server/config.mjs')).default;
    const oldCols = cfg.upload.xlsxMaxCols;
    cfg.upload.xlsxMaxCols = 32;
    try {
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet([
        Array.from({ length: 33 }, (_, i) => `列${i + 1}`),
        Array.from({ length: 33 }, (_, i) => `值${i + 1}`),
      ]);
      XLSX.utils.book_append_sheet(wb, ws, '超限');
      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
      const { parseSummaryWorkbook } = await import('../server/services/xlsx-import.mjs');
      const limited = await parseSummaryWorkbook(buf).catch(e => e);
      ok('XLSX 在 Worker 中解析，超出行数上限返回 400 而非 500', limited?.status === 400 && /规模超限/.test(limited.message), String(limited?.message || '').slice(0, 70));
    } finally { cfg.upload.xlsxMaxCols = oldCols; }
  }

  head('流式 ZIP');
  {
    const a = Buffer.from('中文材料A'.repeat(1000));
    const b = Buffer.alloc(256 * 1024);
    for (let i = 0; i < b.length; i++) b[i] = i & 255;
    const chunks = [];
    for await (const chunk of zipStream([{ name: '目录/材料A.txt', data: a }, { name: '材料B.bin', data: Readable.from([b.subarray(0, 1000), b.subarray(1000)]) }])) chunks.push(chunk);
    const pack = await readZip(Buffer.concat(chunks));
    const ga = await pack.read('目录/材料A.txt');
    const gb = await pack.read('材料B.bin');
    ok('流式 ZIP 可由独立解析器读回且内容指纹一致', sha(ga) === sha(a) && sha(gb) === sha(b), `${ga.length}+${gb.length}B`);
    await pack.close?.();
  }

  head('分片上传状态机与有界等待');
  {
    const batch = await db.get('SELECT id FROM batch ORDER BY created_at LIMIT 1');
    const chunk = 64 * 1024;
    const part1 = Buffer.alloc(chunk, 1), part2 = Buffer.alloc(chunk, 2);
    const whole = Buffer.concat([part1, part2]);
    const session = await upload.createUploadSession({ batchId: batch.id, fileName:'rsi.zip', sizeBytes: whole.length,
      chunkSize: chunk, sha256: sha(whole), partSha256: [sha(part1), sha(part2)], actorId: null });
    await upload.putUploadPart({ id: session.id, number: 1, req: Readable.from([part1]), actorId: null });
    await upload.putUploadPart({ id: session.id, number: 2, req: Readable.from([part2]), actorId: null });
    const storage = await getStorage();
    const realRm = fs.rmSync;
    let cleanupFailures = 0;
    fs.rmSync = (p, ...args) => {
      if (String(p).includes('.multipart')) { cleanupFailures++; throw new Error('injected multipart cleanup failure'); }
      return realRm(p, ...args);
    };
    let merged;
    try { merged = await upload.completeUploadSession({ id: session.id, actorId: null }); }
    finally { fs.rmSync = realRm; }
    const row = await db.get('SELECT status, package_key FROM upload_session WHERE id=?', [session.id]);
    ok('合并后分片清理失败不推翻已提交状态', cleanupFailures === 1 && row.status === 'merged' && merged.status === 'merged', `status=${row.status}`);
    ok('合并包实际存在且整包指纹正确', sha(await storage.get(row.package_key)) === sha(whole));
    await upload.abortUploadSession({ id: session.id, actorId: null });

    const session2 = await upload.createUploadSession({ batchId: batch.id, fileName:'queue.zip', sizeBytes: whole.length,
      chunkSize: chunk, sha256: sha(whole), partSha256: [sha(part1), sha(part2)], actorId: null });
    const cfg = (await import('../server/config.mjs')).default;
    const oldLimit = cfg.upload.partConcurrency;
    cfg.upload.partConcurrency = 1;
    const slow = new Readable({ read() {} });
    const first = upload.putUploadPart({ id: session2.id, number: 1, req: slow, actorId: null }).catch(e => e);
    await new Promise(r => setImmediate(r));
    const queueGuard = setTimeout(() => {}, 2500); // 测试进程没有 HTTP socket，给 unref 的超时器一个引用
    const busy = await upload.putUploadPart({ id: session2.id, number: 2, req: Readable.from([part2]), actorId: null }).catch(e => e);
    clearTimeout(queueGuard);
    ok('等待上传通道有界，超额请求快速 429 且不永久排队', busy?.status === 429 && upload.uploadLoad().waiting === 0, `code=${busy?.code || busy?.extra?.code}`);
    slow.destroy();
    await first;
    cfg.upload.partConcurrency = oldLimit;
    await upload.abortUploadSession({ id: session2.id, actorId: null });
  }

  head('评分业务幂等与汇总锁定');
  {
    const task = await db.get("SELECT id, expert_id FROM assign_task WHERE status IN ('pending','in_progress','needs_recheck') ORDER BY id LIMIT 1");
    ok('找到可提交测试任务', !!task);
    if (task) {
      const before = Number((await db.get('SELECT submit_count FROM review_sheet WHERE task_id=?', [task.id]))?.submit_count || 0);
      const one = await review.submitMany({ taskId: task.id, expertId: task.expert_id, totalScore: 80, acknowledged: true, requestId: 'rsi-crash-replay' });
      const two = await review.submitMany({ taskId: task.id, expertId: task.expert_id, totalScore: 80, acknowledged: true, requestId: 'rsi-crash-replay' });
      const after = Number((await db.get('SELECT submit_count FROM review_sheet WHERE task_id=?', [task.id]))?.submit_count || 0);
      ok('业务请求号与评分同事务，崩溃窗口重试不虚增版本', one.ver_no === two.ver_no && two.replayed === true && after === before + 1, `v${one.ver_no}/v${two.ver_no}`);
    }
    const batch = await db.get("SELECT id, review_end FROM batch WHERE status IN ('reviewing','summarized') ORDER BY created_at LIMIT 1");
    if (batch) {
      const snap = await summary.runSummary({ batchId: batch.id, groupId: null, cfg: { strategy: 'plain_avg' }, actorId: null });
      await db.run('UPDATE batch SET review_end=? WHERE id=?', ['2099-12-31 23:59:59', batch.id]);
      const stale = await summary.lockSnapshot({ snapshotId: snap.snapshot_id, actorId: null }).catch(e => e);
      ok('生成后评审窗口变化，锁定前复检拒绝陈旧快照', stale?.status === 409, String(stale?.message || '').slice(0, 70));
      await db.run('UPDATE batch SET review_end=? WHERE id=?', [batch.review_end, batch.id]);
      const s1 = 'rsi-stage-1', s2 = 'rsi-stage-2';
      await db.run("INSERT INTO batch_stage (id,batch_id,stage_key,name,kind,ordinal,created_at) VALUES (?,?,?,?,?,?,?)", [s1, batch.id, 'rsi1', '阶段1', 'review', 90, '2026-01-01 00:00:00']);
      await db.run("INSERT INTO batch_stage (id,batch_id,stage_key,name,kind,ordinal,created_at) VALUES (?,?,?,?,?,?,?)", [s2, batch.id, 'rsi2', '阶段2', 'review', 91, '2026-01-01 00:00:00']);
      let stageSeq = true;
      try {
        for (const id of [s1, s2]) await db.run("INSERT INTO summary_snapshot (id,batch_id,seq_no,calc_at,stage_id) VALUES (?,?,?,?,?)", [`rsi-snap-${id}`, batch.id, 1, '2026-01-01 00:00:00', id]);
      } catch { stageSeq = false; }
      ok('快照唯一序号包含阶段，跨阶段同序号不再撞键', stageSeq);
    }
  }

  head('材料上传幂等与临时文件清理');
  {
    const { createApp } = await import('../server/app.mjs');
    const app = await createApp();
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const login = await fetch(baseUrl + '/api/auth/login', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({login_name:'admin',password:'Admin@2026'}) });
      const cookie = (login.headers.getSetCookie?.() || []).map(x => x.split(';')[0]).join('; ');
      const mat = await db.get("SELECT id, project_id FROM material ORDER BY id LIMIT 1");
      const ver = await db.get('SELECT storage_key, file_name FROM material_version WHERE material_id=? ORDER BY ver_no DESC LIMIT 1', [mat.id]);
      const storage = await getStorage();
      const bytes = await storage.get(ver.storage_key);
      const before = Number((await db.get('SELECT COUNT(*) AS c FROM material_version WHERE material_id=?', [mat.id]))?.c || 0);
      const fd = new FormData();
      fd.append('file', new File([bytes], ver.file_name || 'rsi.pdf', { type:'application/pdf' }));
      fd.append('change_type', 'supplement'); fd.append('note', 'RSI幂等验证');
      const send = () => fetch(baseUrl + `/api/materials/${mat.id}/versions`, { method:'POST', headers:{ Cookie: cookie, 'X-Request-Id':'rsi-material-upload-1' }, body: fd });
      const first = await send(); const second = await send();
      const d1 = await first.json(), d2 = await second.json();
      const after = Number((await db.get('SELECT COUNT(*) AS c FROM material_version WHERE material_id=?', [mat.id]))?.c || 0);
      ok('同文件同意图同请求号重放只生成一个版本', first.status === 200 && second.status === 200 && after === before + 1 && d2.replayed === true, `v${d1.ver_no}/${d2.ver_no}`);
      const tmp = path.join(process.env.STORAGE_DIR, '.upload-tmp');
      for (let i = 0; i < 20 && fs.existsSync(tmp) && fs.readdirSync(tmp).length; i++) await new Promise(r => setImmediate(r));
      ok('磁盘上传临时文件响应结束后清理', !fs.existsSync(tmp) || fs.readdirSync(tmp).length === 0);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }

  head('恢复回滚故障注入');
  {
    const base = await backup.createBackup({ kind: 'manual', scope: 'full', note: 'RSI回退基准' });
    ok('全量备份包含材料且校验通过', base.status === 'success' && base.verify === 'ok' && base.materials > 0, `${base.materials}份`);
    const storage = await getStorage();
    const victim = await db.get('SELECT storage_key FROM material_version WHERE storage_key IS NOT NULL ORDER BY id LIMIT 1');
    const file = path.join(process.env.STORAGE_DIR, victim.storage_key);
    const original = await fsp.readFile(file);
    const changed = Buffer.from(original); changed[0] ^= 1;
    await fsp.writeFile(file, changed);
    /* 当前库也登记新指纹，回退前快照才是一份有效快照；恢复旧备份时才会真正进入材料覆盖阶段。 */
    await db.run('UPDATE material_version SET sha256=? WHERE storage_key=?', [sha(changed), victim.storage_key]);
    const code = String(base.id).slice(0, 8).toUpperCase();
    const realComplete = storage.mpComplete;
    let calls = 0;
    storage.mpComplete = async (...args) => { if (++calls === 1) throw new Error('injected apply failure'); return realComplete.apply(storage, args); };
    const rolled = await backup.restoreBackup(base.id, { ack: true, accept_live: true, code, includeMaterials: true }).catch(e => e);
    storage.mpComplete = realComplete;
    ok('应用阶段失败且回滚成功时如实报 ROLLED_BACK', rolled?.extra?.code === 'RESTORE_ROLLED_BACK', String(rolled?.message || '').slice(0, 80));
    ok('回滚后材料字节恢复到回退前状态', (await fsp.readFile(file)).equals(changed));

    await fsp.writeFile(file, changed);
    storage.mpComplete = async () => { throw new Error('injected apply and rollback failure'); };
    const failedRollback = await backup.restoreBackup(base.id, { ack: true, accept_live: true, code, includeMaterials: true }).catch(e => e);
    storage.mpComplete = realComplete;
    ok('回滚本身失败绝不谎报成功，返回 RESTORE_ROLLBACK_FAILED', failedRollback?.extra?.code === 'RESTORE_ROLLBACK_FAILED', String(failedRollback?.message || '').slice(0, 90));
    await fsp.writeFile(file, original);
    await db.run('UPDATE material_version SET sha256=? WHERE storage_key=?', [sha(original), victim.storage_key]);
  }
} finally {
  await drainDb().catch(() => {});
  await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});
}
console.log(`\nRSI-1 stability: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
