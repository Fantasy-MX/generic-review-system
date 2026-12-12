/** RSI 第 3 轮上传/导入清理专项：独立临时库与存储，注入撤权和删除失败。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-rsi3-upload-'));
const ROOT = path.resolve(import.meta.dirname, '..');
Object.assign(process.env, {
  NODE_ENV: 'local', ALLOW_UNSAFE_NODE: '1',   DB_FILE: path.join(TMP, 'rsi3.db'), STORAGE_DRIVER: 'local',
  STORAGE_DIR: path.join(TMP, 'storage'), BACKUP_DIR: path.join(TMP, 'backups'),
  BACKUP_ENABLED: '0', PDF_LINEARIZE: '0', AUTH_SECRET: 'rsi3-upload-test-secret',
});

const { initDb, migrate, drainDb, db } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { seed } = await import('../server/db/seed.mjs');
const { hashPassword } = await import('../server/lib/auth.mjs');
const { getStorage } = await import('../server/lib/storage.mjs');
const { newId, nowStr } = await import('../server/lib/util.mjs');
const upload = await import('../server/services/upload.mjs');
const { finishImportJob, cancelImportJob } = await import('../server/services/import-job.mjs');

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`[OK] ${name}`); }
  catch (e) { failed++; console.error(`[FAIL] ${name}: ${e.stack || e}`); }
}
const statsOf = row => JSON.parse(row.stats_json || '{}');
const partOf = size => Buffer.alloc(size, 0x5a);

async function failOnce(storage, method, predicate, fn) {
  const original = storage[method];
  let injected = false;
  storage[method] = async (...args) => {
    if (!injected && predicate(...args)) {
      injected = true;
      throw new Error(`injected ${method} cleanup failure`);
    }
    return original.apply(storage, args);
  };
  try { return await fn(() => injected); }
  finally { storage[method] = original; }
}

let batch, admin, dept;
async function grant() {
  await db.run("INSERT INTO batch_manager (batch_id,account_id,relation,assigned_by,created_at) VALUES (?,?,?,?,?)",
    [batch.id, dept.id, 'assigned', admin.id, nowStr()]);
}
async function revoke() {
  await db.run('DELETE FROM batch_manager WHERE batch_id=? AND account_id=?', [batch.id, dept.id]);
}
async function uploadingSession() {
  const bytes = partOf(64 * 1024);
  const session = await upload.createUploadSession({ batchId: batch.id, fileName: 'rsi3.zip', sizeBytes: bytes.length,
    chunkSize: bytes.length, sha256: null, partSha256: null, actorId: dept.id });
  return { session, bytes };
}
async function mergedJob(status = 'planned') {
  const id = newId(), jobId = newId(), key = `uploads/${id}/package.zip`;
  const bytes = Buffer.from(`rsi3-package-${jobId}`);
  const storage = await getStorage();
  await storage.put(key, bytes);
  await db.run(`INSERT INTO upload_session (id,batch_id,mode,file_name,size_bytes,chunk_size,chunk_total,package_key,status,created_at,updated_at,expires_at)
    VALUES (?,?,'materials_package',?,?,?,1,?,'merged',?,?,?)`,
    [id, batch.id, 'rsi3.zip', bytes.length, Math.max(65536, bytes.length), key, nowStr(), nowStr(), '2099-12-31 23:59:59']);
  await db.run(`INSERT INTO import_job (id,batch_id,upload_id,mode,status,file_name,package_key,package_bytes,total_items,done_items,failed_items,stats_json,created_at,updated_at)
    VALUES (?,?,?,'materials_only',?,?,?,?,0,0,0,'{}',?,?)`,
    [jobId, batch.id, id, status, 'rsi3.zip', key, bytes.length, nowStr(), nowStr()]);
  return { id, jobId, key, bytes };
}

try {
  await initDb(); await migrate(); await bootstrap(); await seed({ force: true });
  batch = await db.get('SELECT * FROM batch ORDER BY created_at LIMIT 1');
  admin = await db.get("SELECT * FROM account WHERE role='admin' LIMIT 1");
  const password = 'Dept@2026';
  const { salt, hash } = hashPassword(password);
  const deptId = newId();
  await db.run(`INSERT INTO account (id,login_name,name,role,password_hash,password_salt,must_change_pwd,status,created_at)
    VALUES (?,?,?,?,?,?,0,'active',?)`, [deptId, 'rsi3_dept', 'RSI3部门管理员', 'department_admin', hash, salt, nowStr()]);
  dept = await db.get('SELECT * FROM account WHERE id=?', [deptId]);
  const storage = await getStorage();

  await check('1. 慢传期间撤销 batch_manager：拒绝落分片', async () => {
    await grant();
    const { session, bytes } = await uploadingSession();
    const req = Readable.from((async function* () {
      yield bytes.subarray(0, 1024);
      await revoke();
      yield bytes.subarray(1024);
    })());
    const error = await upload.putUploadPart({ id: session.id, number: 1, req, declaredBytes: bytes.length,
      actorId: dept.id, account: dept }).catch(e => e);
    assert.equal(error?.status, 403);
    const row = await db.get('SELECT * FROM upload_session WHERE id=?', [session.id]);
    assert.equal(row.status, 'uploading');
    assert.equal(row.received_json, '[]');
    assert.deepEqual(await storage.mpParts(`uploads/${session.id}/package.zip`, row.upload_id), []);
    await upload.abortUploadSession({ id: session.id, actorId: null });
  });

  await check('2. 合并读分片期间撤权：路由重鉴权并拒绝合并', async () => {
    await grant();
    const { session, bytes } = await uploadingSession();
    await upload.putUploadPart({ id: session.id, number: 1, req: Readable.from([bytes]), declaredBytes: bytes.length,
      actorId: dept.id, account: dept });
    const router = (await import('../server/modules/upload.routes.mjs')).default;
    const app = express();
    app.use((req, _res, next) => { req.account = dept; req.clientIp = '127.0.0.1'; next(); });
    app.use('/api/uploads', router);
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.code || 'ERROR', message: err.message }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const realParts = storage.mpParts;
    storage.mpParts = async (...args) => {
      const out = await realParts.apply(storage, args);
      await revoke();
      return out;
    };
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/uploads/${session.id}/complete`, { method: 'POST' });
      const body = await response.json();
      assert.equal(response.status, 403, JSON.stringify(body));
      const row = await db.get('SELECT status FROM upload_session WHERE id=?', [session.id]);
      assert.equal(row.status, 'uploading');
      assert.equal(await storage.exists(`uploads/${session.id}/package.zip`), false);
    } finally {
      storage.mpParts = realParts;
      await new Promise(resolve => server.close(resolve));
    }
    await grant();
    const merged = await upload.completeUploadSession({ id: session.id, actorId: dept.id, account: dept });
    assert.equal(merged.status, 'merged');
    await upload.abortUploadSession({ id: session.id, actorId: null });
  });

  await check('3. 导入收尾删除失败：保留活动状态与引用，重试成功后才 consumed', async () => {
    const fixture = await mergedJob();
    await failOnce(storage, 'remove', key => key === fixture.key, async injected => {
      const error = await finishImportJob({ jobId: fixture.jobId, actorId: admin.id }).catch(e => e);
      assert.equal(error?.code, 'IMPORT_PACKAGE_CLEANUP_FAILED');
      assert.equal(injected(), true);
    });
    let row = await db.get('SELECT * FROM import_job WHERE id=?', [fixture.jobId]);
    assert.equal(row.status, 'planned');
    assert.equal(row.upload_id, fixture.id);
    assert.equal(row.package_key, fixture.key);
    assert.equal(statsOf(row).freed_bytes, 0);
    assert.match(row.error, /清理失败/);
    assert.equal(await storage.exists(fixture.key), true);
    assert.equal((await db.get('SELECT status FROM upload_session WHERE id=?', [fixture.id])).status, 'merged');

    const done = await finishImportJob({ jobId: fixture.jobId, actorId: admin.id });
    row = await db.get('SELECT * FROM import_job WHERE id=?', [fixture.jobId]);
    assert.equal(done.status, 'done');
    assert.equal(row.upload_id, null);
    assert.equal(row.package_key, null);
    assert.equal(statsOf(row).freed_bytes, fixture.bytes.length);
    assert.equal(done.freed_bytes, fixture.bytes.length);
    assert.equal((await db.get('SELECT status FROM upload_session WHERE id=?', [fixture.id])).status, 'consumed');
    assert.equal(await storage.exists(fixture.key), false);
  });

  await check('4. 取消删除失败：保留引用且零释放，重复取消可完成清理', async () => {
    const fixture = await mergedJob();
    await failOnce(storage, 'remove', key => key === fixture.key, async injected => {
      const error = await cancelImportJob({ jobId: fixture.jobId, actorId: admin.id, reason: 'RSI3取消' }).catch(e => e);
      assert.equal(error?.code, 'IMPORT_PACKAGE_CLEANUP_FAILED');
      assert.equal(injected(), true);
    });
    let row = await db.get('SELECT * FROM import_job WHERE id=?', [fixture.jobId]);
    assert.equal(row.status, 'cancelled');
    assert.equal(row.upload_id, fixture.id);
    assert.equal(row.package_key, fixture.key);
    assert.equal(statsOf(row).freed_bytes, 0);
    assert.equal(await storage.exists(fixture.key), true);

    const retried = await cancelImportJob({ jobId: fixture.jobId, actorId: admin.id });
    row = await db.get('SELECT * FROM import_job WHERE id=?', [fixture.jobId]);
    assert.equal(retried.freed_bytes, fixture.bytes.length);
    assert.equal(row.upload_id, null);
    assert.equal(row.package_key, null);
    assert.equal(statsOf(row).freed_bytes, fixture.bytes.length);
    assert.equal((await db.get('SELECT status FROM upload_session WHERE id=?', [fixture.id])).status, 'cancelled');
    assert.equal(await storage.exists(fixture.key), false);
  });

  await check('5. GC 中止失败保持 uploading，下一轮继续并最终 expired', async () => {
    const { session, bytes } = await uploadingSession();
    await upload.putUploadPart({ id: session.id, number: 1, req: Readable.from([bytes]), declaredBytes: bytes.length, actorId: dept.id });
    await db.run("UPDATE upload_session SET expires_at='2000-01-01 00:00:00' WHERE id=?", [session.id]);
    await failOnce(storage, 'mpAbort', () => true, async injected => {
      const result = await upload.gcExpiredUploads();
      assert.equal(injected(), true);
      assert.equal(result.cleaned, 0);
    });
    let row = await db.get('SELECT status,error FROM upload_session WHERE id=?', [session.id]);
    assert.equal(row.status, 'uploading');
    assert.match(row.error, /中止分片失败/);
    const retried = await upload.gcExpiredUploads();
    row = await db.get('SELECT status FROM upload_session WHERE id=?', [session.id]);
    assert.equal(retried.cleaned, 1);
    assert.equal(row.status, 'expired');
  });

  await check('6. GC 删除失败保持 merged，下一轮重试且不虚报回收', async () => {
    const fixture = await mergedJob();
    await db.run("UPDATE upload_session SET expires_at='2000-01-01 00:00:00' WHERE id=?", [fixture.id]);
    await db.run('DELETE FROM import_job WHERE id=?', [fixture.jobId]);
    await failOnce(storage, 'remove', key => key === fixture.key, async injected => {
      const result = await upload.gcExpiredUploads();
      assert.equal(injected(), true);
      assert.equal(result.cleaned, 0);
      assert.equal(result.packages, 0);
    });
    let row = await db.get('SELECT status,error FROM upload_session WHERE id=?', [fixture.id]);
    assert.equal(row.status, 'merged');
    assert.match(row.error, /删除暂存包失败/);
    assert.equal(await storage.exists(fixture.key), true);
    const retried = await upload.gcExpiredUploads();
    row = await db.get('SELECT status FROM upload_session WHERE id=?', [fixture.id]);
    assert.equal(retried.cleaned, 1);
    assert.equal(row.status, 'expired');
    assert.equal(await storage.exists(fixture.key), false);
  });

  await check('7. 上传取消清理失败回退 uploading，重试后才 cancelled', async () => {
    const { session, bytes } = await uploadingSession();
    await upload.putUploadPart({ id: session.id, number: 1, req: Readable.from([bytes]), declaredBytes: bytes.length, actorId: dept.id });
    await failOnce(storage, 'mpAbort', () => true, async injected => {
      const error = await upload.abortUploadSession({ id: session.id, actorId: dept.id }).catch(e => e);
      assert.equal(error?.code, 'UPLOAD_ABORT_FAILED');
      assert.equal(injected(), true);
    });
    let row = await db.get('SELECT status,error FROM upload_session WHERE id=?', [session.id]);
    assert.equal(row.status, 'uploading');
    assert.match(row.error, /取消上传会话失败/);
    const retried = await upload.abortUploadSession({ id: session.id, actorId: dept.id });
    assert.equal(retried.cancelled, true);
    assert.equal((await db.get('SELECT status FROM upload_session WHERE id=?', [session.id])).status, 'cancelled');
  });

  await check('8. 历史终态作业引用不再阻止 merged 包 GC', async () => {
    const fixture = await mergedJob('done');
    await db.run("UPDATE upload_session SET expires_at='2000-01-01 00:00:00' WHERE id=?", [fixture.id]);
    const result = await upload.gcExpiredUploads();
    assert.equal(result.cleaned, 1);
    assert.equal((await db.get('SELECT status FROM upload_session WHERE id=?', [fixture.id])).status, 'expired');
    assert.equal(await storage.exists(fixture.key), false);
  });

  await check('9. GC 先认领会话再删包，导入计划与 GC 共用会话互斥', async () => {
    const uploadSrc = fs.readFileSync(path.join(ROOT, 'server/services/upload.mjs'), 'utf8');
    const gcSrc = uploadSrc.slice(uploadSrc.indexOf('export async function gcExpiredUploads'), uploadSrc.indexOf('function shapeOf'));
    assert.ok(gcSrc.indexOf("status='expired'") < gcSrc.indexOf('await storage.remove(key)'));
    const jobSrc = fs.readFileSync(path.join(ROOT, 'server/services/import-job.mjs'), 'utf8');
    assert.match(jobSrc, /const id = await db\.tx/);
    assert.match(jobSrc, /SELECT \* FROM upload_session WHERE id=\?/);
    assert.match(jobSrc, /liveUpload\.status !== 'merged'/);
  });
} finally {
  await drainDb().catch(() => {});
  await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});
}
console.log(`\nRSI-3 upload cleanup: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
