import { Router } from 'express';
import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { h, ok } from '../lib/http.mjs';
import { requireManagement } from '../lib/auth.mjs';
import { requireBatchField, requireResourceField } from '../lib/access.mjs';
import { clean } from '../lib/util.mjs';
import { badRequest } from '../lib/errors.mjs';
import {
  createUploadSession, getUploadSession, putUploadPart, completeUploadSession,
  abortUploadSession, gcExpiredUploads, uploadLoad,
} from '../services/upload.mjs';

/**
 * 大文件分片上传接口（管理员）。
 * 分片体用原始字节流（application/octet-stream）上传：
 * 既绕开 multipart 解析的整包内存驻留，也让每一片可独立重试与断点续传。
 */
const r = Router();
const admin = requireManagement();
const batchBodyAccess = requireBatchField('body');
const batchQueryAccess = requireBatchField('query');
const sessionAccess = requireResourceField('upload_session');

r.post('/', admin, batchBodyAccess, h(async (req, res) => {
  const b = req.body || {};
  ok(res, await createUploadSession({
    batchId: clean(b.batch_id, 64),
    mode: clean(b.mode, 32) || 'materials_package',
    fileName: clean(b.file_name, 255),
    sizeBytes: b.size_bytes,
    chunkSize: b.chunk_size,
    sha256: clean(b.sha256, 64),
    partSha256: Array.isArray(b.part_sha256) ? b.part_sha256 : null,
    actorId: req.account.id,
    ip: req.clientIp,
  }));
}));

/** 找回本届时未完成的上传会话（页面重进、浏览器崩溃后继续传） */
r.get('/', admin, batchQueryAccess, h(async (req, res) => {
  await gcExpiredUploads();
  const batchId = clean(req.query.batch_id, 64);
  if (!batchId) throw badRequest('请指定届次');
  const rows = await db.all(
    `SELECT * FROM upload_session WHERE batch_id = ? AND status IN ('uploading','merged')
     ORDER BY created_at DESC LIMIT 20`, [batchId]);
  const sessions = [];
  for (const s of rows) {
    try { sessions.push(await getUploadSession(s.id)); } catch { /* 单条读不到不影响清单 */ }
  }
  ok(res, { sessions, limit: { chunk_bytes: config.upload.chunkMaxBytes, package_bytes: config.upload.packageMaxBytes }, load: uploadLoad() });
}));

r.get('/:id', admin, sessionAccess, h(async (req, res) => ok(res, await getUploadSession(req.params.id))));

r.put('/:id/parts/:number', admin, sessionAccess, h(async (req, res) => {
  ok(res, await putUploadPart({
    id: req.params.id,
    number: req.params.number,
    req,
    declaredBytes: Number(req.headers['content-length'] || req.headers['x-part-bytes'] || 0),
    declaredSha: clean(req.headers['x-part-sha256'], 64) || '',
    actorId: req.account.id,
    account: req.account,
  }));
}));

r.post('/:id/complete', admin, sessionAccess, h(async (req, res) => ok(res, await completeUploadSession({ id: req.params.id, actorId: req.account.id, ip: req.clientIp, account: req.account }))));

r.delete('/:id', admin, sessionAccess, h(async (req, res) => ok(res, await abortUploadSession({ id: req.params.id, actorId: req.account.id, ip: req.clientIp }))));

export default r;
