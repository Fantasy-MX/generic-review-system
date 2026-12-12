import { db } from '../db/index.mjs';
import { getStorage } from '../lib/storage.mjs';
import { notFound, badRequest, conflict } from '../lib/errors.mjs';
import { invalidate as invalidateAuthz } from '../lib/authz-cache.mjs';

/**
 * 届次删除。
 * 届次是全局根对象：删除一个届次会连带抹掉该届次下各专家在各处的全部相关信息，
 * 因此这里提供两件事：
 *   1) batchImpact()  只读统计影响面（含每位专家被连带删除的任务与评分），供前端逐轮确认展示；
 *   2) deleteBatch()  真正执行删除，服务端强制校验确认串，并在事务内按父→子顺序清理。
 *
 * 级联依赖：schema 中 batch(id) 的外键全部声明 ON DELETE CASCADE
 *   batch → batch_param / score_template(→score_indicator,grade_band,score_rule)
 *         → project(→member/unit/note,material→material_version,
 *                    project_group_link,review_sheet,summary_row)
 *         → review_group(→group_expert,project_group_link)
 *         → assign_task(→review_sheet→review_submission→review_item,review_revision)
 *         → summary_snapshot(→summary_row)
 * avoid_check_log 与 reminder 只有 batch_id 列、没有外键，必须显式删除；
 * audit_log 按 batch_id 留痕，属于事后追责依据，删除动作本身也要留痕，故一律保留。
 */

const cnt = async (sql, params = []) => Number((await db.get(sql, params))?.c ?? 0);

/** 该届次连带的数据清单：数字全部实时统计，不写死 */
export async function batchImpact(batchId) {
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');

  const project = await cnt('SELECT COUNT(*) AS c FROM project WHERE batch_id = ?', [batchId]);
  const group = await cnt('SELECT COUNT(*) AS c FROM review_group WHERE batch_id = ?', [batchId]);
  const groupExpert = await cnt(
    'SELECT COUNT(*) AS c FROM group_expert ge JOIN review_group g ON g.id = ge.group_id WHERE g.batch_id = ?', [batchId]);
  const taskActive = await cnt(
    'SELECT COUNT(*) AS c FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL', [batchId]);
  const taskAll = await cnt('SELECT COUNT(*) AS c FROM assign_task WHERE batch_id = ?', [batchId]);
  const replaced = taskAll - taskActive;
  const sheet = await cnt('SELECT COUNT(*) AS c FROM review_sheet WHERE batch_id = ?', [batchId]);
  const submission = await cnt('SELECT COUNT(*) AS c FROM review_submission WHERE batch_id = ?', [batchId]);
  const submitted = await cnt("SELECT COUNT(*) AS c FROM review_submission WHERE batch_id = ? AND status = 'current'", [batchId]);
  const item = await cnt(
    'SELECT COUNT(*) AS c FROM review_item i JOIN review_submission s ON s.id = i.submission_id WHERE s.batch_id = ?', [batchId]);
  const material = await cnt(
    'SELECT COUNT(*) AS c FROM material m JOIN project p ON p.id = m.project_id WHERE p.batch_id = ?', [batchId]);
  const version = await cnt('SELECT COUNT(*) AS c FROM material_version WHERE project_id IN (SELECT id FROM project WHERE batch_id = ?)', [batchId]);
  const snapshot = await cnt('SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id = ?', [batchId]);
  const locked = await cnt('SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id = ? AND locked = 1', [batchId]);
  const summaryRow = await cnt(
    'SELECT COUNT(*) AS c FROM summary_row r JOIN summary_snapshot s ON s.id = r.snapshot_id WHERE s.batch_id = ?', [batchId]);
  const reminder = await cnt('SELECT COUNT(*) AS c FROM reminder WHERE batch_id = ?', [batchId]);
  const reminderUnread = await cnt("SELECT COUNT(*) AS c FROM reminder WHERE batch_id = ? AND read_at IS NULL", [batchId]);
  const avoidLog = await cnt('SELECT COUNT(*) AS c FROM avoid_check_log WHERE batch_id = ?', [batchId]);
  const param = await cnt('SELECT COUNT(*) AS c FROM batch_param WHERE batch_id = ?', [batchId]);
  const template = await cnt('SELECT COUNT(*) AS c FROM score_template WHERE batch_id = ?', [batchId]);

  /* 每位受牵连专家：本界次被删掉多少任务/多少份已提交评分；其余界次不受影响 */
  const experts = await db.all(
    `SELECT a.expert_id AS expert_id, acc.name AS name, acc.login_name AS login_name,
            COUNT(DISTINCT a.id) AS task_count,
            SUM(CASE WHEN a.active_key IS NOT NULL THEN 1 ELSE 0 END) AS active_count,
            (SELECT COUNT(*) FROM review_submission s WHERE s.expert_id = a.expert_id AND s.batch_id = ?) AS submission_count,
            (SELECT COUNT(*) FROM assign_task t WHERE t.expert_id = a.expert_id AND t.batch_id <> ? AND t.active_key IS NOT NULL) AS other_batch_tasks
       FROM assign_task a JOIN account acc ON acc.id = a.expert_id
      WHERE a.batch_id = ?
      GROUP BY a.expert_id, acc.name, acc.login_name
      ORDER BY active_count DESC, acc.name ASC`, [batchId, batchId, batchId]);

  const fileKeys = await db.all(
    'SELECT storage_key, preview_key FROM material_version WHERE project_id IN (SELECT id FROM project WHERE batch_id = ?)', [batchId]);

  /* 大文件导入的暂存包与作业：单独统计并计入待删文件清单，避免删完届次后桶里留下 GB 级孤儿包 */
  const uploadSessions = await cnt('SELECT COUNT(*) AS c FROM upload_session WHERE batch_id = ?', [batchId]);
  const importJobs = await cnt('SELECT COUNT(*) AS c FROM import_job WHERE batch_id = ?', [batchId]);
  const stagedPackages = await db.all(
    'SELECT package_key FROM upload_session WHERE batch_id = ? AND package_key IS NOT NULL', [batchId]);
  for (const s of stagedPackages) if (s.package_key) fileKeys.push({ storage_key: s.package_key, preview_key: null });
  /* 分块上传的在途分片：**没有 package_key、也不在 fileKeys 里**，只删行等于没删——
     COS 上那批 part 从此无人认领却持续计费，而且界面上再也看不见它们。
     所以趁行还在的时候把 upload_id 抄下来，落库成功后逐个 mpAbort。 */
  const inflightUploads = await db.all(
    "SELECT id, upload_id FROM upload_session WHERE batch_id = ? AND status='uploading' AND upload_id IS NOT NULL AND upload_id <> ''", [batchId]);

  const counts = {
    project, group, group_expert: groupExpert, task_active: taskActive, task_replaced: replaced, task_all: taskAll,
    sheet, submission, submitted, item, material, material_version: version,
    snapshot, snapshot_locked: locked, summary_row: summaryRow,
    reminder, reminder_unread: reminderUnread, avoid_log: avoidLog, param, template,
    upload_session: uploadSessions, import_job: importJobs,
    expert: experts.length,
  };

  /* 只要沾过业务数据就必须走完整确认流程；纯骨架届次（只有参数与评分表模板）可直接删 */
  const hasData = project > 0 || group > 0 || taskAll > 0 || sheet > 0 || submission > 0 || snapshot > 0 || version > 0;
  const rounds = hasData ? 3 : 1;

  return {
    batch, counts, experts, has_data: hasData, confirm_rounds: rounds,
    needs_code: hasData || batch.status !== 'draft',
    locked_snapshot: locked > 0,
    live: batch.status === 'reviewing',
    files: fileKeys.map(r => ({ storage_key: r.storage_key, preview_key: r.preview_key })),
    inflight_uploads: inflightUploads,
    lines: [
      { label: '评审对象', value: counts.project },
      { label: '评审组', value: counts.group },
      { label: '组内固定评委关系', value: counts.group_expert },
      { label: '派发给专家的评审任务', value: counts.task_active, extra: counts.task_replaced ? `另有 ${counts.task_replaced} 条替换历史` : '' },
      { label: '评分工作稿', value: counts.sheet },
      { label: '已提交评分版本', value: counts.submission, extra: counts.submitted ? `其中有效分 ${counts.submitted} 份` : '' },
      { label: '分档与单项明细', value: counts.item },
      { label: '材料版本（主材料 / 附件 PDF）', value: counts.material_version, extra: counts.material ? `覆盖 ${counts.material} 份材料` : '' },
      { label: '汇总快照', value: counts.snapshot, extra: locked ? `其中已锁定 ${locked} 份` : '' },
      { label: '站内提醒', value: counts.reminder, extra: reminderUnread ? `未读 ${reminderUnread} 条` : '' },
      { label: '回避校验留痕', value: counts.avoid_log },
      { label: '届次参数与评分表模板', value: counts.param + counts.template },
      /* 暂存包与在途分块上传也要点名：它们是 GB 级的东西，且删完届次后界面上再也看不见——
         不写进确认清单，管理员就不知道"删这个届次还会中止别人正在传的包"。 */
      {
        label: '大文件上传会话与暂存包',
        value: counts.upload_session + counts.import_job,
        extra: `${counts.upload_session} 个会话（其中 ${inflightUploads.length} 个正在传，会被中止并清理已传分片）· ${counts.import_job} 个导入作业`,
      },
    ].filter(x => x.value > 0),
  };
}

/**
 * 执行删除。
 * confirmCode 必须与届次编号完全一致（大小写与空格敏感）；ack 必须为 true；
 * 有数据时还要显式承认已锁定快照与在评状态，否则一律拒绝。
 */
export async function deleteBatch(batchId, { confirmCode = '', ack = false, acceptLocked = false, acceptLive = false } = {}) {
  const imp = await batchImpact(batchId);
  const b = imp.batch;

  if (ack !== true) throw badRequest('缺少删除确认标记，操作已终止');
  if (imp.needs_code) {
    if (String(confirmCode).trim() !== String(b.code)) throw badRequest(`确认串与届次编号不一致：请输入「${b.code}」`);
  }
  if (imp.locked_snapshot && acceptLocked !== true) throw conflict(`该届次存在 ${imp.counts.snapshot_locked} 份已锁定汇总快照，删除后不可恢复`, { need_ack: 'locked' });
  if (imp.live && acceptLive !== true) throw conflict('该届次正处于「评审中」，删除会立刻中断全部在评任务', { need_ack: 'live' });

  const storage = await getStorage();
  const removedFiles = [];
  let dbCounts = null;
  /* 真正要删的对象键以**删除事务内**读到的为准：batchImpact 是给人看影响面的，
     从它跑完到这里的删除事务之间，并发导入/单份上传新建的 material_version 会被级联删掉，
     却不在预览清单里——于是库干净了、桶里留下 GB 级孤儿，界面无从发现（与 project 删除同族问题）。 */
  let deleteKeys = [];

  await db.tx(async txdb => {
    deleteKeys = await txdb.all(
      `SELECT storage_key AS key FROM material_version WHERE project_id IN (SELECT id FROM project WHERE batch_id = ?)
       UNION SELECT preview_key FROM material_version WHERE preview_key IS NOT NULL AND preview_key <> ''
         AND project_id IN (SELECT id FROM project WHERE batch_id = ?)
       UNION SELECT package_key FROM upload_session WHERE batch_id = ? AND package_key IS NOT NULL AND package_key <> ''`,
      [batchId, batchId, batchId]);
    /* 父→子顺序：先清掉无外键约束的两张表，再删带外键的根表，其余靠 schema 的 ON DELETE CASCADE */
    await txdb.run('DELETE FROM avoid_check_log WHERE batch_id = ?', [batchId]);
    await txdb.run('DELETE FROM reminder WHERE batch_id = ?', [batchId]);
    /* 大文件导入的暂存作业与上传会话同样属于"沾了数据"：删届次必须一并清掉，
       否则会留下无人认领的 GB 级暂存包（对象存储按量计费，残留就是持续成本） */
    await txdb.run('DELETE FROM import_job_item WHERE job_id IN (SELECT id FROM import_job WHERE batch_id = ?)', [batchId]);
    await txdb.run('DELETE FROM import_job WHERE batch_id = ?', [batchId]);
    await txdb.run('DELETE FROM upload_session WHERE batch_id = ?', [batchId]);
    await txdb.run('DELETE FROM summary_snapshot WHERE batch_id = ?', [batchId]);
    await txdb.run('DELETE FROM assign_task WHERE batch_id = ?', [batchId]);
    await txdb.run('DELETE FROM review_group WHERE batch_id = ?', [batchId]);
    await txdb.run('DELETE FROM project WHERE batch_id = ?', [batchId]);
    await txdb.run('DELETE FROM score_template WHERE batch_id = ?', [batchId]);
    await txdb.run('DELETE FROM batch_param WHERE batch_id = ?', [batchId]);
    const r = await txdb.run('DELETE FROM batch WHERE id = ?', [batchId]);
    dbCounts = { batch_rows: Number(r?.changes ?? 0) };
  });
  /* 任务已随届次消失：材料查看权缓存必须立刻作废，否则被删专家在 TTL 内还能取到文件流 */
  invalidateAuthz('view:');

  /* 文件与库表分开处理：落库成功再删对象存储，单个文件删失败只记录，不回滚已完成的删除 */
  const allKeys = [...new Set([
    ...deleteKeys.map(x => x.key).filter(Boolean),
    ...imp.files.flatMap(f => [f.storage_key, f.preview_key]).filter(Boolean),
  ])];
  for (const key of allKeys) {
    try { await storage.remove(key); removedFiles.push(key); }
    catch { /* 残留文件不影响业务正确性 */ }
  }
  /* 在途分块上传：中止它们，否则那批 part 永远留在桶里（没有行引用、界面看不见、账单看得见） */
  let abortedUploads = 0;
  for (const s of imp.inflight_uploads || []) {
    try { await storage.mpAbort(`uploads/${s.id}/package.zip`, s.upload_id); abortedUploads += 1; }
    catch { /* 已经中止过或存储侧已回收，忽略 */ }
  }

  return {
    id: batchId, code: b.code, name: b.name,
    deleted: { ...imp.counts, files: removedFiles.length, uploads_aborted: abortedUploads },
    batch_rows: dbCounts?.batch_rows ?? 0,
  };
}
