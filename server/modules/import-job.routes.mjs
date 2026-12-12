import { Router } from 'express';
import { h, ok, idempotent } from '../lib/http.mjs';
import { requireManagement } from '../lib/auth.mjs';
import { requireBatchField, requireResourceField, assertResourceAccess } from '../lib/access.mjs';
import { clean } from '../lib/util.mjs';
import { badRequest } from '../lib/errors.mjs';
import {
  planImportJob, advanceImportJob, retryFailedItems, finishImportJob,
  cancelImportJob, getImportJob, listImportJobs, listJobItems, reviveStalledJobs, setJobOverwrite, IMPORT_JOB_LIMITS,
} from '../services/import-job.mjs';
import { audit } from '../lib/audit.mjs';

/**
 * 大材料包导入作业接口（管理员）。
 * 客户端驱动分批推进：前端每次只请求一批，拿到进度后再请求下一批，
 * 因此单个请求的工作量与包大小无关，网关超时、实例重启都不会让导入"变成一坨未知状态"。
 */
const r = Router();
const admin = requireManagement();
const batchBodyAccess = requireBatchField('body');
const batchQueryAccess = requireBatchField('query');
const jobAccess = requireResourceField('import_job');

r.get('/limits', admin, h(async (req, res) => ok(res, { limits: IMPORT_JOB_LIMITS })));

r.post('/jobs', admin, batchBodyAccess, h(async (req, res) => {
  const b = req.body || {};
  if (!b.upload_id) throw badRequest('缺少上传会话，无法开始导入');
  await assertResourceAccess(req.account, 'upload_session', clean(b.upload_id, 64));
  const out = await idempotent(req, async () => planImportJob({
    batchId: clean(b.batch_id, 64), uploadId: clean(b.upload_id, 64), actorId: req.account.id,
  }));
  await audit(req, { action: 'import.plan', objectType: 'import_job', objectId: out.id, objectLabel: out.file_name,
    batchId: out.batch_id, detail: {
      total_items: out.total_items, unmatched: (out.stats?.unmatched_folders || []).length,
      /* 分流结论进留痕：出问题时要能回答"这个包当时被判定成哪个阶段、打算动哪几份" */
      batch_status: out.stats?.batch_status ?? null, will_replace: out.stats?.will_replace ?? 0,
      will_keep: out.stats?.will_keep ?? 0,
    } });
  ok(res, out);
}));

r.get('/jobs', admin, batchQueryAccess, h(async (req, res) => {
  const batchId = clean(req.query.batch_id, 64);
  if (!batchId) throw badRequest('请指定届次');
  await reviveStalledJobs(30, batchId).catch(() => {});
  ok(res, await listImportJobs(batchId));
}));

r.get('/jobs/:id', admin, jobAccess, h(async (req, res) => ok(res, await getImportJob(req.params.id))));

/** 条目清单（分页/按状态过滤）：确认前的导入范围 + 失败后的可定位清单 */
r.get('/jobs/:id/items', admin, jobAccess, h(async (req, res) => ok(res, await listJobItems(req.params.id, {
  status: clean(req.query.status, 20), page: req.query.page, size: req.query.size,
}))));

/** 同名文件的处理方式（评审未开始时的覆盖不记录历史版本，必须由管理员显式说一次，且一个作业只说一次） */
r.post('/jobs/:id/overwrite', admin, jobAccess, h(async (req, res) => {
  const mode = req.body?.file_overwrite ?? req.body?.overwrite;
  if (mode === undefined || mode === null || mode === '') throw badRequest('请选择同名文件的处理方式（全部覆盖 / 保留库中当前版 / 逐条指定）');
  const out = await setJobOverwrite({ jobId: clean(req.params.id, 64), fileOverwrite: mode, actorId: req.account.id });
  ok(res, out);
}));

/** 推进一批（默认 5 项，最多 20 项），带毫秒预算，到点就带着已完成的部分返回 */
r.post('/jobs/:id/advance', admin, jobAccess, h(async (req, res) => {
  const out = await advanceImportJob({
    jobId: clean(req.params.id, 64),
    limit: req.body?.limit,
    budgetMs: req.body?.budget_ms,
    actorId: req.account.id,
    fileOverwrite: req.body?.file_overwrite,       // 「确认覆盖方式并继续」合并成一个请求
  });
  if (typeof out.processed === 'number' && out.processed > 0) {
    await audit(req, { action: 'import.advance', objectType: 'import_job', objectId: out.id, batchId: out.batch_id,
      detail: { processed: out.processed, attached: out.attached, replaced: out.replaced, declined: out.declined,
        failed: out.failed, finished: !!out.finished } });
  }
  ok(res, out);
}));

r.post('/jobs/:id/retry', admin, jobAccess, h(async (req, res) => {
  const out = await retryFailedItems({ jobId: clean(req.params.id, 64), actorId: req.account.id });
  ok(res, out);
}));

r.post('/jobs/:id/finish', admin, jobAccess, h(async (req, res) => ok(res, await finishImportJob({
  jobId: clean(req.params.id, 64), actorId: req.account.id, keepPackage: req.body?.keep_package === true,
}))));

r.post('/jobs/:id/cancel', admin, jobAccess, h(async (req, res) => ok(res, await cancelImportJob({
  jobId: clean(req.params.id, 64), actorId: req.account.id, reason: clean(req.body?.reason, 480),
}))));

export default r;
