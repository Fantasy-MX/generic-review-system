import { Router } from 'express';
import { Readable } from 'node:stream';
import config from '../config.mjs';
import { db } from '../db/index.mjs';
import { h, csvRow } from '../lib/http.mjs';
import { requireManagement, requireRole } from '../lib/auth.mjs';
import { requireBatchField, requireResourceField, assertBatchAccess, requestAdminScope, isSuperAdmin } from '../lib/access.mjs';
import { clean, nowStr } from '../lib/util.mjs';
import { badRequest, notFound, forbidden, conflict, assert } from '../lib/errors.mjs';
import { liveScores, exportGuard } from '../services/summary.mjs';
import { audit } from '../lib/audit.mjs';
import { getStorage } from '../lib/storage.mjs';
import { zipStream, safeZipName } from '../lib/zip.mjs';
import * as X from '../services/xlsx-export.mjs';
import { generateImportTemplateBuffer, getImportTemplate } from '../services/import-template.mjs';
import { buildGenericProjects, buildGenericResult } from '../services/generic-export.mjs';
import { getBatchSchema } from '../services/review-type.mjs';

const r = Router();
const admin = requireManagement();
const batchQueryAccess = requireBatchField('query');
const projectAccess = requireResourceField('project', 'projectId');

async function assertGroupInBatch(batchId, groupId) {
  if (!groupId) return;
  const group = await db.get('SELECT id, batch_id FROM review_group WHERE id = ?', [groupId]);
  if (!group) return;
  assert(group.batch_id === batchId, '评审组不存在或不属于本届次');
}

async function assertSnapshotInBatch(batchId, snapshotId) {
  if (!snapshotId) return;
  const snapshot = await db.get('SELECT id FROM summary_snapshot WHERE id = ? AND batch_id = ?', [snapshotId, batchId]);
  assert(snapshot, '汇总快照不存在或不属于本届次', notFound);
}

function assertGlobalExportAllowed(req, batchId) {
  if ((!batchId || batchId === 'all') && !isSuperAdmin(req.account)) {
    throw forbidden('全局导出仅超级管理员可用，请指定管辖届次');
  }
}

const stamp = () => nowStr().replace(/[-: ]/g, '').slice(0, 14);
/* 数据库驱动可能把整数列返回成数字字符串；CSV 这三列仍按数值输出，不做公式前缀改写。 */
const csvNumber = value => {
  if (value === null || value === undefined || value === '') return value;
  const n = Number(value);
  return Number.isFinite(n) ? n : value;
};

/** 文件名含中文，必须用 RFC5987 的 filename* 形式；ASCII 名作兜底，否则 HTTP 头写入会抛错 */
function disposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** 惰性读取一个存储对象；ZIP 消费完或中途取消时都会关闭当前流。 */
async function* readStorageObject(storage, key) {
  const opened = await storage.stream(key);
  if (!opened?.stream) throw new Error(`材料文件不存在或不可读：${key}`);
  try { yield* opened.stream; }
  finally { opened.stream.destroy?.(); }
}

function sendXlsx(res, buf, name) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', disposition(name));
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
}

/** 通用类型的结构与定性结果不走 legacy 数值导出，避免跨阶段串行或把意见显示成“未评”。 */
async function assertLegacyAdminExport(batchId) {
  const schema = await getBatchSchema(batchId);
  if (schema.workflow_mode !== 'legacy' && schema.review_type_code !== 'teaching_award') {
    throw badRequest('当前评审类型请使用「通用对象清单 / 通用汇总结果」导出；旧版得分表、排名表与评分明细不适用于定性或分阶段评审');
  }
}

async function log(req, action, detail) {
  /* 导出留痕必须带上届次：审计页按届次筛选，早先不传 batchId 会让"谁在什么时候导过结果"在筛选后消失 */
  await audit(req, { action, objectType: 'export', batchId: detail?.batch_id || null, detail: { ...detail, at: nowStr() } });
}

/** 评审对象清单（含分组与状态） */
r.get('/projects', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const groupId = clean(req.query.group_id, 32) || null;
  await assertGroupInBatch(batchId, groupId);
  await assertLegacyAdminExport(batchId);
  const buf = await X.exportProjectList({ batchId, groupId });
  await log(req, 'export.projects', { batch_id: batchId });
  sendXlsx(res, buf, `评审对象清单-${stamp()}.xlsx`);
}));

/**
 * 专家导出本人待评评审对象清单（离线整理总分与档位后再回系统批量提交）。
 * 仅 expert 角色可用，且强制以 req.account.id 过滤，不接收 expert_id 参数，杜绝越权取他人数据。
 */
r.get('/my-projects', requireRole('expert'), h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const buf = await X.exportMyReviewList({ batchId, expertId: req.account.id });
  await log(req, 'export.my_projects', { batch_id: batchId });
  sendXlsx(res, buf, `我的待评评审对象清单-${stamp()}.xlsx`);
}));

/** 项目 × 专家得分表 */
r.get('/score-matrix', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const snapshotId = clean(req.query.snapshot_id, 32) || null;
  const groupId = clean(req.query.group_id, 32) || null;
  await assertGroupInBatch(batchId, groupId);
  await assertSnapshotInBatch(batchId, snapshotId);
  await assertLegacyAdminExport(batchId);
  const buf = await X.exportScoreMatrix({ batchId, snapshotId, groupId });
  await log(req, 'export.score_matrix', { batch_id: batchId, snapshot_id: req.query.snapshot_id || null });
  sendXlsx(res, buf, `项目专家得分表-${stamp()}.xlsx`);
}));

/** 实时评分过程稿：未评完也能导，第一张就是实时评分表，末张「说明」标注未完成 */
r.get('/live-scores', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const groupId = clean(req.query.group_id, 32) || null;
  await assertGroupInBatch(batchId, groupId);
  await assertLegacyAdminExport(batchId);
  const { buffer, live, notice } = await X.exportLiveScores({ batchId, groupId });
  await log(req, 'export.live_scores', { batch_id: batchId, group_id: req.query.group_id || null,
    progress: `${live.stats.tasks_submitted}/${live.stats.tasks_expected}`, notice });
  sendXlsx(res, buffer, `实时评分-过程稿-${stamp()}.xlsx`);
}));

/**
 * 一键导出评审结果：全部评委提交完毕才放行，一个工作簿含 实时评分 / 评分明细与意见 / 说明。
 * 「实时评分」在第一张（打开文件即见），组内排名与总排名作为两列并进这张表，不再另出排名 sheet。
 * 未评完时返回 409 并列出还差谁，避免把过程数据当结果发出去。
 */
r.get('/final', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const groupId = clean(req.query.group_id, 32) || null;
  await assertGroupInBatch(batchId, groupId);
  await assertLegacyAdminExport(batchId);
  const probe = await liveScores({ batchId, groupId });
  if (!probe.stats.complete) {
    const miss = probe.rows.filter(r => r.submitted < r.assigned)
      .slice(0, 8).map(r => `第 ${r.recommend_seq} 项「${r.title}」缺 ${r.pending_experts.join('、')}`);
    throw conflict(`评审尚未全部完成：已提交 ${probe.stats.tasks_submitted}/${probe.stats.tasks_expected} 条，${probe.stats.unfinished_projects} 项评审对象未评完。${miss.length ? `例如：${miss.join('；')}${probe.stats.unfinished_projects > 8 ? ' 等' : ''}` : ''}`,
      { code: 'REVIEW_NOT_COMPLETE', progress: probe.stats });
  }
  const { buffer } = await X.exportLiveScores({ batchId, groupId, final: true, live: probe });
  await log(req, 'export.final', { batch_id: batchId, group_id: groupId, projects: probe.stats.projects });
  sendXlsx(res, buffer, `评审结果-${stamp()}.xlsx`);
}));

/** 排名表与等级划定 */
r.get('/ranking', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  const snapshotId = clean(req.query.snapshot_id, 32);
  assert(batchId && snapshotId, '请指定届次与汇总快照');
  await assertSnapshotInBatch(batchId, snapshotId);
  await assertLegacyAdminExport(batchId);
  const buf = await X.exportRanking({ batchId, snapshotId });
  await log(req, 'export.ranking', { batch_id: batchId, snapshot_id: snapshotId });
  sendXlsx(res, buf, `评审排名表-${stamp()}.xlsx`);
}));

/** 评分明细与意见（可按专家过滤） */
r.get('/detail', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  const snapshotId = clean(req.query.snapshot_id, 32) || null;
  await assertSnapshotInBatch(batchId, snapshotId);
  await assertLegacyAdminExport(batchId);
  const buf = await X.exportExpertDetail({ batchId,
    snapshotId, expertId: clean(req.query.expert_id, 32) || null });
  await log(req, 'export.detail', { batch_id: batchId, expert_id: req.query.expert_id || null, snapshot_id: req.query.snapshot_id || null });
  sendXlsx(res, buf, `评分明细与意见-${stamp()}.xlsx`);
}));

/** 进度与催办名单 */
r.get('/progress', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  await assertLegacyAdminExport(batchId);
  const buf = await X.exportProgress({ batchId });
  await log(req, 'export.progress', { batch_id: batchId });
  sendXlsx(res, buf, `评审进度-${stamp()}.xlsx`);
}));

/** 操作审计日志（可按项目 / 按操作人） */
r.get('/audit', admin, h(async (req, res) => {
  const requestedBatchId = clean(req.query.batch_id, 32) || null;
  assertGlobalExportAllowed(req, requestedBatchId);
  const batchId = requestedBatchId === 'all' ? null : requestedBatchId;
  if (batchId) await assertBatchAccess(req.account, batchId);
  const scope = await requestAdminScope(req);
  const buf = await X.exportAudit({ batchId, scope,
    actorId: clean(req.query.actor_id, 32) || null, objectType: clean(req.query.object_type, 32) || null,
    objectId: clean(req.query.object_id, 32) || null,
    action: clean(req.query.action, 120) || null, from: clean(req.query.from, 32) || null, to: clean(req.query.to, 32) || null,
    kw: clean(req.query.kw, 100) || null });
  await log(req, 'export.audit', { batch_id: batchId, actor_id: req.query.actor_id || null,
    object_type: req.query.object_type || null, object_id: req.query.object_id || null,
    action: req.query.action || null, from: req.query.from || null, to: req.query.to || null, kw: req.query.kw || null });
  sendXlsx(res, buf, `操作日志-${stamp()}.xlsx`);
}));

/** 空白导入模板 */
r.get('/import-template', admin, h(async (req, res) => {
  const requestedBatchId = clean(req.query.batch_id, 32) || null;
  assertGlobalExportAllowed(req, requestedBatchId);
  const batchId = requestedBatchId;
  if (batchId) await assertBatchAccess(req.account, batchId);
  if (batchId) {
    const tpl = await getImportTemplate(batchId);
    if (tpl.columns?.length) {
      const buf = await generateImportTemplateBuffer(batchId, { withSample: req.query.sample === '1' });
      return sendXlsx(res, buf, `${tpl.name || '评审对象'}-导入模板.xlsx`);
    }
  }
  sendXlsx(res, X.buildImportTemplate(), '成果信息汇总表-导入模板.xlsx');
}));

r.get('/generic-projects', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  if (!batchId) throw badRequest('请指定届次');
  const out = await buildGenericProjects(batchId);
  await log(req, 'export.projects', { batch_id: batchId, generic: true, rows: out.rows });
  sendXlsx(res, out.buffer, out.filename);
}));

r.get('/generic-result', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  const snapshotId = clean(req.query.snapshot_id, 32);
  if (!batchId || !snapshotId) throw badRequest('请指定届次与快照');
  await assertSnapshotInBatch(batchId, snapshotId);
  const snapshotScope = await db.get('SELECT group_id FROM summary_snapshot WHERE id = ? AND batch_id = ?', [snapshotId, batchId]);
  const guard = await exportGuard({ batchId, snapshotId, groupId: clean(req.query.group_id, 32) || snapshotScope?.group_id || null });
  if (guard.level === 'error') throw conflict(guard.message || '快照范围与导出请求不一致');
  const out = await buildGenericResult(batchId, snapshotId);
  await log(req, 'export.final', { batch_id: batchId, snapshot_id: snapshotId, generic: true, rows: out.rows });
  sendXlsx(res, out.buffer, out.filename);
}));

/** 材料打包（zip，供线下使用；仅管理员，保留全部版本的只读副本） */
r.get('/material-pack', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 32);
  assert(batchId, '请指定届次');
  assertGlobalExportAllowed(req, batchId);
  const onlyCurrent = req.query.current !== '0';
  const projects = batchId === 'all'
    ? await db.all('SELECT * FROM project ORDER BY batch_id, recommend_seq, id')
    : await db.all('SELECT * FROM project WHERE batch_id = ? ORDER BY recommend_seq, id', [batchId]);
  if (!projects.length) throw badRequest('没有可打包的评审材料');
  const storage = await getStorage();
  const entries = [], missing = [];
  const manifest = [];
  /* 先把要打包的版本行收集出来，按库中 size_bytes 预估总量与条目数：
     超限就直接拒绝并提示分批，而不是把几 GB 读进内存再 OOM（需求 §十一 要支持 50~100 并发）。 */
  const plan = [];
  for (const p of projects) {
    const mats = await db.all("SELECT * FROM material WHERE project_id = ? AND status = 'active' ORDER BY sort", [p.id]);
    for (const m of mats) {
      const vers = onlyCurrent
        ? await db.all('SELECT * FROM material_version WHERE material_id = ? AND is_current = 1', [m.id])
        : await db.all('SELECT * FROM material_version WHERE material_id = ? ORDER BY ver_no', [m.id]);
      for (const v of vers) plan.push({ p, m, v });
    }
  }
  const totalBytes = plan.reduce((a, x) => a + (Number(x.v.size_bytes) || 0), 0);
  const capBytes = config.pack.maxTotalMb * 1024 * 1024;
  if (plan.length > config.pack.maxFiles || totalBytes > capBytes) {
    throw badRequest(`本次打包共 ${plan.length} 个文件、约 ${(totalBytes / 1024 / 1024).toFixed(0)}MB，超出单次上限`
      + `（文件数 ${config.pack.maxFiles} / ${config.pack.maxTotalMb}MB）。请按评审组或分批打包，`
      + '或将 PACK_MAX_TOTAL_MB 调大后重试');
  }
  for (const { p, m, v } of plan) {
    const dir = `${safeZipName(p.recommend_seq ?? p.id)}_${safeZipName(p.title).slice(0, 40)}`;
    if (!await storage.exists(v.storage_key)) { missing.push(`${dir}/${m.name} v${v.ver_no}`); continue; }
    entries.push({ name: `${dir}/${safeZipName(m.name)}${onlyCurrent ? '' : `-v${v.ver_no}`}/${safeZipName(v.file_name)}`, data: readStorageObject(storage, v.storage_key) });
    manifest.push({ project: p.title, seq: p.recommend_seq, material: m.name, ver: v.ver_no, file: v.file_name, size: v.size_bytes, sha256: v.sha256, change_type: v.change_type, at: v.created_at });
  }
  entries.push({ name: '材料清单.csv', data: Buffer.from('﻿' + [
    csvRow(['评审对象序号', '评审对象名称', '材料', '版本', '文件名', '字节', 'SHA256', '变更性质', '上传时间']),
    ...manifest.map(x => csvRow([csvNumber(x.seq), x.project, x.material, csvNumber(x.ver), x.file,
      csvNumber(x.size), x.sha256, x.change_type, x.at])),
  ].join('\r\n'), 'utf8') });
  await log(req, 'export.material_pack', { batch_id: batchId, projects: projects.length, files: entries.length - 1, missing });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', disposition(`评审材料-${stamp()}.zip`));
  const zipReadable = Readable.from(zipStream(entries));
  res.on('close', () => zipReadable.destroy());
  zipReadable.on('error', () => res.destroy()).pipe(res);
}));

/** 单项目材料打包 */
r.get('/material-pack/:projectId', admin, projectAccess, h(async (req, res) => {
  const p = await db.get('SELECT * FROM project WHERE id = ?', [clean(req.params.projectId, 32)]);
  if (!p) throw notFound('评审对象不存在');
  const storage = await getStorage();
  const mats = await db.all("SELECT * FROM material WHERE project_id = ? AND status = 'active' ORDER BY sort", [p.id]);
  const versions = await db.all(`SELECT v.* FROM material_version v JOIN material m ON m.id=v.material_id
    WHERE m.project_id=? AND m.status='active' AND v.is_current=1 ORDER BY m.sort, v.id`, [p.id]);
  const totalBytes = versions.reduce((sum, v) => sum + (Number(v.size_bytes) || 0), 0);
  if (versions.length > config.pack.maxFiles || totalBytes > config.pack.maxTotalMb * 1024 * 1024) {
    throw badRequest(`本次打包共 ${versions.length} 个文件、约 ${(totalBytes / 1024 / 1024).toFixed(0)}MB，超出单次上限`
      + `（文件数 ${config.pack.maxFiles} / ${config.pack.maxTotalMb}MB）。请调大 PACK 上限或分批打包。`);
  }
  const byMaterial = new Map(versions.map(v => [v.material_id, v]));
  const entries = [];
  for (const m of mats) {
    const v = byMaterial.get(m.id);
    if (!v) continue;
    if (!await storage.exists(v.storage_key)) continue;
    entries.push({ name: `${safeZipName(m.name)}/${safeZipName(v.file_name)}`, data: readStorageObject(storage, v.storage_key) });
  }
  if (!entries.length) throw badRequest('该评审对象尚无材料文件');
  /* 不再往材料包里塞「主材料正文.txt」：四章节正文已不是系统字段，主材料 PDF 本身就是正文 */
  /* 留痕必须在响应之前：响应已发出后写日志若失败，兜底 handler 会再次 res.status().json()
     触发 ERR_HTTP_HEADERS_SENT，变成难以定位的 unhandledRejection */
  await log(req, 'export.project_pack', { batch_id: p.batch_id, project_id: p.id, files: entries.length });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', disposition(`评审材料-${p.recommend_seq ?? p.id}-${stamp()}.zip`));
  const zipReadable = Readable.from(zipStream(entries));
  res.on('close', () => zipReadable.destroy());
  zipReadable.on('error', () => res.destroy()).pipe(res);
}));

export default r;
