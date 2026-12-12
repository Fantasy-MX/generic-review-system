import { Router } from 'express';
import { Readable } from 'node:stream';
import { h, ok, idempotent, toStrictInt } from '../lib/http.mjs';
import { requireSuperAdmin } from '../lib/auth.mjs';
import { clean } from '../lib/util.mjs';
import { badRequest } from '../lib/errors.mjs';
import { audit } from '../lib/audit.mjs';
import { zipStream } from '../lib/zip.mjs';
import {
  getPlan, savePlan, createBackup, verifyBackup, listBackups, backupDetail, backupArchive,
  deleteBackup, setPinned, restoreImpact, restoreBackup, currentRun, recoverStaleRuns,
} from '../services/backup.mjs';
import { schedulerStatus, runNowLikeScheduled } from '../services/backup-scheduler.mjs';

/**
 * 系统级备份与恢复接口（只给管理员）。
 *
 * 三条与界面配合的固定约定：
 *  · 备份、校验、回退都是重 IO，一律**同步返回结果**——管理员点的就是"现在做这件事"，
 *    不接受"提交后等通知"；同时刻只允许一份在跑，冲突时 409 并说明是哪一份、什么时候开始的。
 *  · 回退走"先看影响面，再执行"：`GET /:id/restore-impact` 给出行数差异、正在评审的届次、
 *    当前在途请求数；执行时必须带回确认标记与备份号前 8 位，界面上是三轮确认。
 *  · 任何改动都留痕：备份来源（手动/定时/回退前快照）与范围都进 detail，日志页能回答"那天到底备了什么"。
 */
const r = Router();
const admin = requireSuperAdmin();

/* ---------------- 计划 ---------------- */
r.get('/plan', admin, h(async (req, res) => ok(res, { plan: await getPlan(), scheduler: schedulerStatus(), running: currentRun() })));

r.put('/plan', admin, h(async (req, res) => {
  const out = await savePlan(req.body || {}, req.account.id);
  await audit(req, {
    action: 'backup.plan_update', objectType: 'backup_plan', objectId: 'single',
    detail: { enabled: out.plan.enabled, at_time: out.plan.at_time, keep: out.plan.keep, include_materials: out.plan.include_materials, changed: out.changed },
  });
  ok(res, out);
}));

/* ---------------- 清单与详情 ---------------- */
/* L-7：limit 走严格整型——`limit=12abc` 静默成 12 这种"改写入别的页/别的条数"没人察觉 */
r.get('/', admin, h(async (req, res) => ok(res, await listBackups({ limit: toStrictInt(req.query.limit, 80, '每页条数') }))));

r.get('/:id', admin, h(async (req, res) => ok(res, await backupDetail(clean(req.params.id, 32)))));

/**
 * 下载一份备份到本地（zip：manifest + database.sqlite + full 材料对象）。
 * 只读、流式；不改变备份状态。仅超级管理员（与备份模块一致）并留痕。
 */
r.get('/:id/download', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const out = await backupArchive(id);
  await audit(req, { action: 'backup.download', objectType: 'backup', objectId: id, detail: { files: out.entries.length - 1 } });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
  const stream = Readable.from(zipStream(out.entries));
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy()).pipe(res);
}));

/* ---------------- 手动备份 ---------------- */
r.post('/', admin, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const scope = clean(req.body?.scope, 16) || null;
    const created = await createBackup({ kind: 'manual', scope, note: clean(req.body?.note, 400) || '管理员手动触发', actorId: req.account.id });
    await audit(req, {
      action: 'backup.create', objectType: 'backup', objectId: created.id,
      detail: { kind: 'manual', scope: created.scope, bytes: created.bytes, materials: created.materials, verify: created.verify, pruned: (created.pruned || []).length },
    });
    return created;
  });
  ok(res, out);
}));

/** 定时逻辑手动跑一次（排障用：不绕过"今天已备过"的幂等闸门） */
r.post('/run-scheduled', admin, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const ran = await runNowLikeScheduled(req.account.id);
    await audit(req, { action: 'backup.run_now', objectType: 'system', objectId: 'backup-scheduler', detail: ran });
    return ran;
  });
  ok(res, out);
}));

/** 重启后把"卡在跑"的记录收掉：进程都没了，那份永远不会有清单 */
r.post('/recover', admin, h(async (req, res) => {
  const out = await recoverStaleRuns();
  ok(res, out);
}));

/* ---------------- 校验 / 固定 / 删除 ---------------- */
r.post('/:id/verify', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const out = await verifyBackup(id);
  await audit(req, { action: 'backup.verify', objectType: 'backup', objectId: id, detail: { status: out.status, message: out.message } });
  ok(res, out);
}));

r.post('/:id/pin', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const pinned = req.body?.pinned !== false && Number(req.body?.pinned) !== 0;
  const out = await setPinned(id, pinned);
  /* 分成两条字面量调用：动作名写成三元表达式，契约自检的"代码里的动作都有中文标签"就扫不到，
     留痕动作字典与代码的对应关系也不能靠正则猜。 */
  if (pinned) await audit(req, { action: 'backup.pin', objectType: 'backup', objectId: id });
  else await audit(req, { action: 'backup.unpin', objectType: 'backup', objectId: id });
  ok(res, out);
}));

r.delete('/:id', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const b = req.body || {};
  const out = await deleteBackup(id, { ack: b.ack === true || b.ack === 'true', code: clean(b.confirm_code, 32), actorId: req.account.id });
  if (!out.already) await audit(req, { action: 'backup.delete', objectType: 'backup', objectId: id, detail: { bytes: out.bytes } });
  ok(res, out);
}));

/* ---------------- 回退 ---------------- */
r.get('/:id/restore-impact', admin, h(async (req, res) => {
  ok(res, await restoreImpact(clean(req.params.id, 32), { includeMaterials: req.query.materials !== '0' }));
}));

r.post('/:id/restore', admin, h(async (req, res) => {
  const id = clean(req.params.id, 32);
  const b = req.body || {};
  if (!b.ack) throw badRequest('回退需要明确确认：请先查看影响面并勾选确认');
  const out = await idempotent(req, async () => {
    let restored;
    try {
      restored = await restoreBackup(id, {
        ack: true, accept_live: b.accept_live === true, code: clean(b.confirm_code, 32),
        actorId: req.account.id, includeMaterials: b.include_materials !== false,
      });
    } catch (e) {
      const detail = { failed: true, code: e?.extra?.code || 'FAILED', message: e?.message };
      if (e?.extra?.code === 'RESTORE_ROLLED_BACK') {
        await audit(req, { action: 'backup.restore_rolled_back', objectType: 'backup', objectId: id, detail });
      } else {
        await audit(req, { action: 'backup.restore', objectType: 'backup', objectId: id, detail });
      }
      throw e;
    }
    await audit(req, {
      action: 'backup.restore', objectType: 'backup', objectId: id,
      detail: { job_id: restored.job_id, restored_at: restored.restored_at, pre_restore_backup_id: restored.pre_restore_backup_id, materials_restored: restored.materials_restored },
    });
    return restored;
  });
  ok(res, out);
}));

export default r;
