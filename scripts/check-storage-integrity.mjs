/**
 * 存储完整性纯临时目录回归：不启动服务，不读写 data/review.db。
 * 覆盖 32 位短摘要碰撞、本地原子写、同内容并发 addVersion、等长坏分片拒绝合并。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-storage-integrity-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'integrity.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'storage-integrity-test-secret';
process.env.PDF_LINEARIZE = 'off';

const { config } = await import('../server/config.mjs');
const { db, initDb, migrate } = await import('../server/db/index.mjs');
const { getStorage, buildKey, digest } = await import('../server/lib/storage.mjs');
const { addVersion } = await import('../server/services/material.mjs');
const { createUploadSession, completeUploadSession, putUploadPart, abortUploadSession } = await import('../server/services/upload.mjs');

const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const reqOf = buf => (async function* () { yield buf; })();

try {
  assert.ok(path.resolve(config.db.file).startsWith(path.resolve(TMP) + path.sep), '数据库必须位于临时目录');
  assert.ok(path.resolve(config.storage.dir).startsWith(path.resolve(TMP) + path.sep), '存储必须位于临时目录');
  await initDb();
  await migrate();

  /* 确定性构造前 32 位相同的两个等长 buffer；完整摘要与内容都必须不同。 */
  const collision = (() => {
    const head = Buffer.from('grs-known-prefix-collision!', 'utf8');
    const seen = new Map();
    for (let nonce = 0; nonce < 2_000_000; nonce++) {
      const buf = Buffer.alloc(head.length + 4);
      head.copy(buf);
      buf.writeUInt32BE(nonce, head.length);
      const hash = sha(buf);
      const prefix = hash.slice(0, 8);
      const prior = seen.get(prefix);
      if (prior && !prior.equals(buf)) return [prior, buf];
      seen.set(prefix, buf);
    }
    throw new Error('未能构造 32 位摘要碰撞夹具');
  })();
  const [a, b] = collision;
  assert.equal(a.length, b.length);
  assert.equal(sha(a).slice(0, 8), sha(b).slice(0, 8));
  assert.notEqual(sha(a), sha(b));

  const storage = await getStorage();
  const keyA = buildKey({ batchId: 'batch', projectId: 'project', kind: 'annex', verNo: 1, ext: 'txt', hash: sha(a) });
  const keyB = buildKey({ batchId: 'batch', projectId: 'project', kind: 'annex', verNo: 1, ext: 'txt', hash: sha(b) });
  assert.notEqual(keyA, keyB);
  assert.ok(keyA.endsWith(`-${sha(a)}.txt`));
  await storage.put(keyA, a);
  await storage.put(keyB, b);
  assert.equal(sha(await storage.get(keyA)), sha(a));
  assert.equal(sha(await storage.get(keyB)), sha(b));

  /* 同一旧式短键遇到等长异内容必须冲突，且不能覆盖先写入的对象。 */
  const legacyKey = `batch/project/legacy-${sha(a).slice(0, 8)}.txt`;
  await storage.put(legacyKey, a);
  await assert.rejects(storage.put(legacyKey, b), e => e?.code === 'STORAGE_KEY_CONFLICT');
  assert.equal(sha(await storage.get(legacyKey)), sha(a));

  /* 同键同内容并发原子创建只能成功，最终字节仍可读且摘要正确。 */
  const sameKey = 'batch/project/concurrent.txt';
  await Promise.all(Array.from({ length: 12 }, () => storage.put(sameKey, a)));
  assert.equal(sha(await storage.get(sameKey)), sha(a));

  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await db.run('INSERT INTO batch (id, year, code, name, status, created_at) VALUES (?,?,?,?,?,?)',
    ['batch', 2099, 'INTEGRITY', '完整性临时测试', 'draft', now]);
  await db.run('INSERT INTO project (id, batch_id, title, status, created_at) VALUES (?,?,?,?,?)',
    ['project', 'batch', '完整性临时评审对象', 'imported', now]);

  /* 真实 addVersion 并发：同内容不同版本各自可读，版本冲突不能删掉另一请求已写的对象。 */
  const sameMaterial = Buffer.from('same content for concurrent material versions\n', 'utf8');
  const uploaded = await Promise.all(Array.from({ length: 4 }, () => addVersion({
    projectId: 'project', kind: 'annex', name: '并发材料', buffer: sameMaterial,
    fileName: 'same.txt', changeType: 'initial', actorId: null,
  })));
  const versions = await db.all('SELECT storage_key, sha256, size_bytes FROM material_version WHERE material_id = ?', [uploaded[0].material_id]);
  assert.equal(versions.length, 4);
  for (const row of versions) {
    const stored = await storage.get(row.storage_key);
    assert.ok(stored, `版本文件不得被并发删除：${row.storage_key}`);
    assert.equal(stored.length, Number(row.size_bytes));
    assert.equal(sha(stored), row.sha256);
  }

  /* 绕过 putPart 直接塞入等长坏片，complete 必须从本地对象重读并拒绝合并。 */
  const chunk = 64 * 1024;
  const good = Buffer.alloc(chunk, 1);
  const intended = Buffer.alloc(chunk, 3);
  const wrong = Buffer.alloc(chunk, 2);
  const packageBuf = Buffer.concat([good, intended]);
  const session = await createUploadSession({
    batchId: 'batch', mode: 'materials_package', fileName: 'integrity.zip',
    sizeBytes: packageBuf.length, chunkSize: chunk, sha256: sha(packageBuf),
    partSha256: [sha(good), sha(intended)], actorId: null,
  });
  const badSession = await db.get('SELECT * FROM upload_session WHERE id = ?', [session.id]);
  const packageKey = `uploads/${badSession.id}/package.zip`;
  await storage.mpPut(packageKey, badSession.upload_id, 1, good);
  await storage.mpPut(packageKey, badSession.upload_id, 2, wrong);
  await assert.rejects(completeUploadSession({ id: badSession.id, actorId: null }), /指纹与声明清单不一致/);
  assert.equal(await storage.exists(packageKey), false);
  await abortUploadSession({ id: badSession.id, actorId: null });

  /* 正常合并后状态 CAS 必须拒绝迟到分片。 */
  const valid = await createUploadSession({
    batchId: 'batch', mode: 'materials_package', fileName: 'valid.zip',
    sizeBytes: packageBuf.length, chunkSize: chunk, sha256: sha(packageBuf),
    partSha256: [sha(good), sha(intended)], actorId: null,
  });
  const validSession = await db.get('SELECT * FROM upload_session WHERE id = ?', [valid.id]);
  await putUploadPart({ id: validSession.id, number: 1, req: reqOf(good), declaredBytes: good.length, declaredSha: sha(good), actorId: null });
  await putUploadPart({ id: validSession.id, number: 2, req: reqOf(intended), declaredBytes: intended.length, declaredSha: sha(intended), actorId: null });
  const merged = await completeUploadSession({ id: validSession.id, actorId: null });
  assert.equal(merged.sha_verified, true);
  assert.equal(sha(await storage.get(`uploads/${validSession.id}/package.zip`)), sha(packageBuf));
  await assert.rejects(putUploadPart({ id: validSession.id, number: 1, req: reqOf(good), declaredBytes: good.length, declaredSha: sha(good), actorId: null }), /不能再接收分片/);

  console.log('storage integrity checks passed');
} finally {
  await db.close().catch(() => {});
  fs.rmSync(TMP, { recursive: true, force: true });
}
