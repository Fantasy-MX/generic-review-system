/** 第2轮 RSI 功能补全专项：资格闸门、阶段归组、投票平局、确认终态、配置CAS。 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-rsi2-'));
process.env.NODE_ENV = 'local'; process.env.ALLOW_UNSAFE_NODE = '1';
process.env.DB_FILE = path.join(TMP, 'rsi2.db');
process.env.STORAGE_DRIVER = 'local'; process.env.STORAGE_DIR = path.join(TMP, 'storage'); process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'rsi2-feature-test-secret';
const { initDb, migrate, drainDb, db } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { seedGenericFixtures } = await import('../server/db/generic-fixtures.mjs');
const { transitionStage } = await import('../server/services/workflow.mjs');
const { assignOne } = await import('../server/services/assign.mjs');
const { submitMany } = await import('../server/services/review.mjs');
const { runGenericSummary, calculateGenericSummary } = await import('../server/services/generic-summary.mjs');
const { lockSnapshot, runSummary } = await import('../server/services/summary.mjs');
const { setStageDecision } = await import('../server/services/stage-decision.mjs');
const reviewType = await import('../server/services/review-type.mjs');
let passed = 0, failed = 0;
const ok = (n, c, x='') => { if (c) { passed++; console.log(`  ✔ ${n}${x ? ` · ${x}` : ''}`); } else { failed++; console.log(`  ✗ ${n}${x ? ` · ${x}` : ''}`); } };
const head = n => console.log(`\n[${n}]`);
try {
  await initDb(); await migrate(); const boot = await bootstrap(); await seedGenericFixtures({ force: true });
  const actorId = boot.admin.id;

  head('资格审核与后续准入门槛');
  {
    const batch = await db.get("SELECT id FROM batch WHERE code='GENERIC-CASE-TEST'");
    const qualification = await db.get("SELECT * FROM batch_stage WHERE batch_id=? AND kind='qualification'", [batch.id]);
    const project = await db.get('SELECT id FROM project WHERE batch_id=? LIMIT 1', [batch.id]);
    const decision = await db.get('SELECT * FROM stage_decision WHERE batch_id=? AND stage_id=? AND project_id=?', [batch.id, qualification.id, project.id]);
    ok('资格阶段完成自动形成通过决策', decision?.outcome === 'pass' && decision.source === 'workflow', decision?.outcome);
    await setStageDecision({ batchId: batch.id, stageId: qualification.id, projectId: project.id, outcome: 'reject', reason: '故障注入：资格不通过', actorId });
    const expert = await db.get("SELECT id FROM account WHERE id LIKE 'generic_fixture_case_expert_%' LIMIT 1");
    const blocked = await assignOne({ batchId: batch.id, projectId: project.id, expertId: expert.id, actorId }).catch(e => e);
    ok('资格不通过对象不能派入后续阶段', blocked?.status === 409 && /资格审核未通过/.test(blocked.message), blocked?.message);
    await setStageDecision({ batchId: batch.id, stageId: qualification.id, projectId: project.id, outcome: 'pass', reason: '恢复测试基线', actorId });
    const { projectQualificationRejected } = await import('../server/services/stage-decision.mjs');
    ok('资格决策覆盖为通过后立即解除后续门槛', await projectQualificationRejected(project.id) === false);
  }

  head('配置导入原子性');
  {
    const batch = await db.get("SELECT id FROM batch WHERE code='GENERIC-REFORM-TEST'");
    const before = Number((await db.get('SELECT COUNT(*) AS c FROM project WHERE batch_id=?', [batch.id]))?.c || 0);
    await db.exec("CREATE TRIGGER rsi_import_fail BEFORE INSERT ON project WHEN NEW.title='RSI-导入失败' BEGIN SELECT RAISE(ABORT,'injected import failure'); END");
    const { importConfiguredRows } = await import('../server/services/generic-import.mjs');
    const failedImport = await importConfiguredRows(batch.id, [
      { row_no: 2, values: { title: 'RSI-导入成功', category: 'teaching_reform', owner: '甲', cycle: '2026-2028' } },
      { row_no: 3, values: { title: 'RSI-导入失败', category: 'teaching_reform', owner: '乙', cycle: '2026-2028' } },
    ], { actorId }).catch(e => e);
    await db.exec('DROP TRIGGER rsi_import_fail');
    const after = Number((await db.get('SELECT COUNT(*) AS c FROM project WHERE batch_id=?', [batch.id]))?.c || 0);
    ok('配置导入中途异常整批回滚，不留半批项目', failedImport instanceof Error && after === before, `${before}→${after}`);
  }

  head('阶段自动归组与确认终态');
  {
    const batch = await db.get("SELECT id FROM batch WHERE code='GENERIC-CASE-TEST'");
    const stages = await db.all('SELECT * FROM batch_stage WHERE batch_id=? ORDER BY ordinal', [batch.id]);
    const review = stages.find(s => s.kind === 'review');
    const project = await db.get('SELECT id FROM project WHERE batch_id=? LIMIT 1', [batch.id]);
    const advanced = await transitionStage({ batchId: batch.id, stageId: review.id, action: 'complete', actorId, requestId: 'rsi2-case-review-complete' });
    const link = await db.get('SELECT group_id FROM project_group_link WHERE project_id=? AND stage_id=?', [project.id, advanced.to_stage.id]);
    ok('推进阶段自动复制分组、评委与项目链接', !!link && advanced.cloned?.groups >= 1 && advanced.cloned?.projects >= 1, JSON.stringify(advanced.cloned));
    const experts = await db.all("SELECT id FROM account WHERE id LIKE 'generic_fixture_case_expert_%' ORDER BY id");
    const tasks = [];
    for (const e of experts) tasks.push(await assignOne({ batchId: batch.id, projectId: project.id, expertId: e.id, groupId: link.group_id, actorId }));
    await submitMany({ taskId: tasks[0].task_id, expertId: experts[0].id, recommendation: 'confirm', overall_opinion: '确认通过' });
    await submitMany({ taskId: tasks[1].task_id, expertId: experts[1].id, recommendation: 'confirm', overall_opinion: '确认通过' });
    const confirmationSubs = await db.all('SELECT overall_grade, result_json FROM review_submission WHERE task_id IN (?,?)', [tasks[0].task_id, tasks[1].task_id]);
    console.log('    confirmation submissions', confirmationSubs.map(s => [s.overall_grade, JSON.parse(s.result_json).recommendation]));
    const done = await transitionStage({ batchId: batch.id, stageId: advanced.to_stage.id, action: 'complete', actorId, requestId: 'rsi2-case-confirmation-complete' });
    const decision = await db.get("SELECT * FROM stage_decision WHERE batch_id=? AND stage_id=? AND project_id=?", [batch.id, advanced.to_stage.id, project.id]);
    ok('确认阶段形成可追溯确认决策', decision?.outcome === 'confirmed', decision?.outcome);
    const final = await runGenericSummary({ batchId: batch.id, cfg: { strategy: 'recommendation' }, actorId });
    const finalRows = await db.all('SELECT * FROM summary_row WHERE snapshot_id=?', [final.snapshot_id]);
    const finalResult = finalRows[0] ? JSON.parse(finalRows[0].result_json) : null;
    ok('最后阶段完成后汇总仍读取确认票而非空结果', final.rows === 1 && finalResult?.submitted === 2, JSON.stringify(finalResult));
    const locked = await lockSnapshot({ snapshotId: final.snapshot_id, actorId }).catch(e => e);
    ok('确认快照可按最新输入锁定', locked?.locked === true, locked?.message || JSON.stringify(locked));
  }

  head('投票法定人数与平票');
  {
    const batch = await db.get("SELECT id FROM batch WHERE code='GENERIC-REFORM-TEST'");
    const stages = await db.all('SELECT * FROM batch_stage WHERE batch_id=? ORDER BY ordinal', [batch.id]);
    const advanced = await transitionStage({ batchId: batch.id, stageId: stages[0].id, action: 'complete', actorId, requestId: 'rsi2-reform-review-complete' });
    const project = await db.get('SELECT id FROM project WHERE batch_id=? ORDER BY id LIMIT 1', [batch.id]);
    const link = await db.get('SELECT group_id FROM project_group_link WHERE project_id=? AND stage_id=?', [project.id, advanced.to_stage.id]);
    const experts = await db.all("SELECT id FROM account WHERE id LIKE 'generic_fixture_reform_expert_%' ORDER BY id");
    const tasks = [];
    for (const e of experts) tasks.push(await assignOne({ batchId: batch.id, projectId: project.id, expertId: e.id, groupId: link.group_id, actorId }));
    await submitMany({ taskId: tasks[0].task_id, expertId: experts[0].id, recommendation: 'approve', overall_opinion: '赞成' });
    await submitMany({ taskId: tasks[1].task_id, expertId: experts[1].id, recommendation: 'reject', overall_opinion: '反对' });
    const calc = await calculateGenericSummary({ batchId: batch.id, groupId: link.group_id, stageId: advanced.to_stage.id, cfg: { strategy: 'vote' } });
    const result = calc.rows.find(row => row.project_id === project.id).result;
    ok('最高票平局不自动判定通过', result.tied === true && result.passed === false && result.needs_discussion === true, JSON.stringify(result));
    await db.run("UPDATE assign_task SET status='replaced', active_key=NULL WHERE id=?", [tasks[0].task_id]);
    const afterReplace = await calculateGenericSummary({ batchId: batch.id, groupId: link.group_id, stageId: advanced.to_stage.id, cfg: { strategy: 'vote' } });
    const replacedResult = afterReplace.rows.find(row => row.project_id === project.id).result;
    ok('被替换任务的旧定性票不再计入投票', replacedResult.submitted === 1 && replacedResult.counts.length === 1 && replacedResult.counts[0].value === 'reject', JSON.stringify(replacedResult));
    const blocked = await transitionStage({ batchId: batch.id, stageId: advanced.to_stage.id, action: 'complete', actorId }).catch(e => e);
    ok('投票未达共识时禁止完成阶段', blocked?.status === 409 && /投票阶段/.test(blocked.message), blocked?.message);
    await db.run("UPDATE assign_task SET status='submitted', active_key=task_key WHERE id=?", [tasks[0].task_id]);
    const oldVote = await db.get("SELECT id FROM review_submission WHERE task_id=? AND status='current'", [tasks[0].task_id]);
    await db.run("UPDATE review_submission SET overall_grade='abstain', result_json=? WHERE id=?", [JSON.stringify({ recommendation: 'abstain' }), oldVote.id]);
    const abstainCalc = await calculateGenericSummary({ batchId: batch.id, groupId: link.group_id, stageId: advanced.to_stage.id, cfg: { strategy: 'vote' } });
    const abstainResult = abstainCalc.rows.find(row => row.project_id === project.id).result;
    ok('弃权票不成为领先项，也不得判通过', abstainResult.abstained === 1 && abstainResult.passed === false && abstainResult.needs_discussion === true, JSON.stringify(abstainResult));
    for (const task of tasks) {
      await db.run("UPDATE assign_task SET status='submitted', active_key=task_key WHERE id=?", [task.task_id]);
      const sub = await db.get("SELECT id FROM review_submission WHERE task_id=? AND status='current'", [task.task_id]);
      await db.run("UPDATE review_submission SET overall_grade='approve', result_json=? WHERE id=?", [JSON.stringify({ recommendation: 'approve' }), sub.id]);
    }
    const allProjects = await db.all('SELECT id FROM project WHERE batch_id=?', [batch.id]);
    for (const other of allProjects.filter(p => p.id !== project.id)) {
      for (const e of experts) {
        const task = await assignOne({ batchId: batch.id, projectId: other.id, expertId: e.id, groupId: link.group_id, actorId });
        await submitMany({ taskId: task.task_id, expertId: e.id, recommendation: 'approve', overall_opinion: '赞成' });
      }
    }
    await transitionStage({ batchId: batch.id, stageId: advanced.to_stage.id, action: 'complete', actorId, requestId: 'rsi3-vote-complete' });
    await db.run("UPDATE batch SET review_end='2020-01-01 00:00:00' WHERE id=?", [batch.id]);
    const numericFinal = await runSummary({ batchId: batch.id, cfg: { strategy: 'plain_avg' }, actorId });
    ok('最后阶段完成后数值汇总仍按终态阶段读取项目', numericFinal.rows === 2, `rows=${numericFinal.rows}`);
    const { autoAdvanceBatch } = await import('../server/services/batch-auto.mjs');
    await autoAdvanceBatch(batch.id);
    const beforeLock = await db.get('SELECT status FROM batch WHERE id=?', [batch.id]);
    ok('截止后无锁定快照不自动汇总', beforeLock.status === 'reviewing', beforeLock.status);
    await lockSnapshot({ snapshotId: numericFinal.snapshot_id, actorId });
    await autoAdvanceBatch(batch.id);
    const afterLock = await db.get('SELECT status FROM batch WHERE id=?', [batch.id]);
    ok('锁定有效快照且任务完成后才自动汇总', afterLock.status === 'summarized', afterLock.status);
    await db.run("UPDATE batch SET status='archived' WHERE id=?", [batch.id]);
    await db.run("UPDATE assign_task SET active_key=task_key WHERE id=?", [tasks[1].task_id]);
    const { withdraw } = await import('../server/services/review.mjs');
    const archivedWithdraw = await withdraw({ taskId: tasks[1].task_id, expertId: experts[1].id, reason: '归档后应拒绝' }).catch(e => e);
    const { unlockSnapshot } = await import('../server/services/summary.mjs');
    const unlock = await unlockSnapshot({ snapshotId: numericFinal.snapshot_id, reason: '归档后应拒绝', actorId }).catch(e => e);
    ok('归档后评分修改与快照解锁均被拒绝', archivedWithdraw?.status === 409 && /归档/.test(archivedWithdraw.message)
      && unlock?.status === 409 && /归档/.test(unlock.message), `${archivedWithdraw?.message} / ${unlock?.message}`);
  }

  head('跨实例恢复锁');
  {
    const backup = await import('../server/services/backup.mjs');
    const lockFile = path.join(process.env.BACKUP_DIR, '.restore.lock');
    await fsp.mkdir(process.env.BACKUP_DIR, { recursive: true });
    await fsp.writeFile(lockFile, JSON.stringify({ owner: 'other-instance', at: new Date().toISOString() }));
    const locked = await backup.restoreBackup('any', { ack: true }).catch(e => e);
    await fsp.rm(lockFile, { force: true });
    ok('其他实例持恢复锁时直接409，不进入换库', locked?.status === 409 && locked?.extra?.code === 'RESTORE_LOCKED', locked?.message);
  }

  head('阶段级评审时间');
  {
    const { effectiveEnd, windowOf } = await import('../server/lib/review-time.mjs');
    const stage = { review_start: '2027-02-01 09:00', review_end: '2027-02-02 18:00' };
    const group = { review_start: '2027-01-01 09:00', review_end: '2027-02-03 18:00' };
    const batch = { review_start: '2027-01-01 09:00', review_end: '2027-02-04 18:00' };
    ok('阶段截止与组/届次取最早，开始时间优先采用阶段', effectiveEnd(group.review_end, batch.review_end, stage.review_end) === stage.review_end
      && windowOf(group, batch, stage).start === stage.review_start);
  }

  head('配置发布并发基线');
  {
    const draft = await reviewType.createVersion('teaching_reform', {}, actorId);
    const config = structuredClone(draft.config);
    const first = await reviewType.updateVersion('teaching_reform', draft.version_no, { config: { ...config, meta: { ...config.meta, name: 'RSI2并发A' } }, base_hash: draft.config_hash }, actorId);
    const stale = await reviewType.updateVersion('teaching_reform', draft.version_no, { config: { ...config, meta: { ...config.meta, name: 'RSI2并发B' } }, base_hash: draft.config_hash }, actorId).catch(e => e);
    ok('陈旧配置基线更新返回409且不覆盖A', stale?.status === 409 && first.config.meta.name === 'RSI2并发A', stale?.message);
    const stalePublish = await reviewType.publishVersion('teaching_reform', draft.version_no, {}, actorId, draft.config_hash).catch(e => e);
    ok('陈旧配置基线发布同样返回409', stalePublish?.status === 409, stalePublish?.message);
  }
} finally {
  await drainDb().catch(() => {});
  await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});
}
console.log(`\nRSI-2 features: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
