import { Router } from 'express';
import { db } from '../db/index.mjs';
import { h, ok, idempotent } from '../lib/http.mjs';
import { requireManagement } from '../lib/auth.mjs';
import { requireBatchField } from '../lib/access.mjs';
import { clean } from '../lib/util.mjs';
import { badRequest, notFound, assert } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { listStages, transitionStage } from '../services/workflow.mjs';
import { listStageDecisions, setStageDecision } from '../services/stage-decision.mjs';

const r = Router();
const admin = requireManagement();
const batchParamAccess = requireBatchField('params', 'batchId');

async function assertStageInBatch(batchId, stageId) {
  const stage = await db.get('SELECT id FROM batch_stage WHERE id = ? AND batch_id = ?', [stageId, batchId]);
  assert(stage, '阶段不存在或不属于本届次', notFound);
}

async function assertProjectInBatch(batchId, projectId) {
  const project = await db.get('SELECT id FROM project WHERE id = ? AND batch_id = ?', [projectId, batchId]);
  assert(project, '评审对象不存在或不属于本届次', notFound);
}

async function assertSnapshotInBatch(batchId, snapshotId) {
  if (!snapshotId) return;
  const snapshot = await db.get('SELECT id FROM summary_snapshot WHERE id = ? AND batch_id = ?', [snapshotId, batchId]);
  assert(snapshot, '汇总快照不存在或不属于本届次', notFound);
}

r.get('/batches/:batchId/stages', admin, batchParamAccess, h(async (req, res) => {
  ok(res, { stages: await listStages(clean(req.params.batchId, 32)) });
}));

r.get('/batches/:batchId/stages/:stageId/decisions', admin, batchParamAccess, h(async (req, res) => {
  const batchId = clean(req.params.batchId, 32);
  const stageId = clean(req.params.stageId, 32);
  const projectId = clean(req.query.project_id, 32) || null;
  await assertStageInBatch(batchId, stageId);
  if (projectId) await assertProjectInBatch(batchId, projectId);
  ok(res, { decisions: await listStageDecisions({ batchId, stageId, projectId }) });
}));

r.put('/batches/:batchId/stages/:stageId/decisions/:projectId', admin, batchParamAccess, h(async (req, res) => {
  const batchId = clean(req.params.batchId, 32);
  const stageId = clean(req.params.stageId, 32);
  const projectId = clean(req.params.projectId, 32);
  const snapshotId = clean(req.body?.snapshot_id, 32) || null;
  await assertStageInBatch(batchId, stageId);
  await assertProjectInBatch(batchId, projectId);
  await assertSnapshotInBatch(batchId, snapshotId);
  const out = await idempotent(req, async () => {
    const decision = await setStageDecision({ batchId, stageId, projectId,
      outcome: req.body?.outcome, reason: clean(req.body?.reason, 1000),
      actorId: req.account.id, snapshotId });
    /* 键名用 decision_reason：AUDIT_DETAIL_LABELS 里 reason 是「原因」（撤回、状态回退等
       通用动作用），同一张表写两次 reason 时后一条会盖掉前一条，于是所有日志的"原因"
       都显示成"决策理由"。阶段决策的字段本来就是另一件事，键名分开才不互相覆盖。 */
    await audit(req, { action: 'workflow.decision', objectType: 'stage_decision', objectId: decision.id,
      objectLabel: decision.outcome, batchId: decision.batch_id, detail: { stage_id: decision.stage_id, project_id: decision.project_id,
      outcome: decision.outcome, decision_reason: decision.reason } });
    return { decision };
  });
  ok(res, out);
}));

r.post('/batches/:batchId/stages/:stageId/transition', admin, batchParamAccess, h(async (req, res) => {
  const batchId = clean(req.params.batchId, 32);
  const stageId = clean(req.params.stageId, 32);
  await assertStageInBatch(batchId, stageId);
  const action = String(req.body?.action || 'advance');
  if (!['start', 'complete', 'skip', 'advance'].includes(action)) throw badRequest('不支持的阶段动作');
  const out = await idempotent(req, async () => {
    const result = await transitionStage({ batchId, stageId, action, actorId: req.account.id,
      reason: clean(req.body?.reason, 500), requestId: req.get('x-request-id') || null,
      expectedStatus: req.body?.expected_status || null });
    await audit(req, { action: 'workflow.transition', objectType: 'batch_stage', objectId: stageId, batchId,
      detail: { action, reason: req.body?.reason || '', changed: result.changed, to_stage: result.to_stage?.stage_key || null } });
    return result;
  });
  ok(res, out);
}));

export default r;
