/**
 * 三类评审类型端到端验收。
 *
 * 安全边界：本脚本只使用系统临时目录下的 FIXTURE_DB / STORAGE_DIR / BACKUP_DIR。
 * 配置模块必须在环境变量设置后动态导入；原 data/review.db 与 storage/ 只做 stat 清单对比，
 * 不打开、不复制、不写入。评分与汇总一律由真实服务生成。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'generic-review-flow-'));
const FIXTURE_DB = path.join(TMP, 'fixture.db');
const STORAGE_DIR = path.join(TMP, 'storage');
const BACKUP_DIR = path.join(TMP, 'backups');
const ORIGINAL_DB = path.join(ROOT, 'data', 'review.db');
const ORIGINAL_STORAGE = path.join(ROOT, 'storage');

let passed = 0;
let closeForSwap = null;
let primaryError = null;
let safetyError = null;

async function verify(name, fn) {
  await fn();
  passed += 1;
  console.log(`[OK] ${name}`);
}

const parse = value => JSON.parse(value || '{}');
const lower = value => String(value).replace(/\\/g, '/').toLowerCase();
function canonicalPath(value) {
  const absolute = path.resolve(value);
  try { return lower(fs.realpathSync(absolute)); }
  catch { return lower(absolute); }
}
function assertInside(base, target) {
  const relative = path.relative(path.resolve(base), path.resolve(target));
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),
    `目标路径不在临时目录内：${target}`);
  assert.notEqual(canonicalPath(target), canonicalPath(base));
}
function statOf(target) {
  try {
    const st = fs.lstatSync(target);
    return { exists: true, size: st.size, mtime_ms: st.mtimeMs, ctime_ms: st.ctimeMs, ino: st.ino, mode: st.mode };
  } catch (e) {
    if (e.code === 'ENOENT') return { exists: false };
    throw e;
  }
}
/** 原目录只读 stat 清单：能发现新建、删除、长度或修改时间变化，不读取材料内容。 */
function snapshotTree(target) {
  const out = [{ path: '.', ...statOf(target) }];
  if (!out[0].exists || !fs.lstatSync(target).isDirectory()) return out;
  const walk = dir => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(target, full).replace(/\\/g, '/');
      const st = statOf(full);
      out.push({ path: rel, type: entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'dir' : 'file', ...st });
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full);
    }
  };
  walk(target);
  return out;
}
function snapshotOriginals() {
  const db = {};
  for (const suffix of ['', '-wal', '-shm']) db[suffix || 'db'] = statOf(ORIGINAL_DB + suffix);
  return { db, storage: snapshotTree(ORIGINAL_STORAGE) };
}

function matrixOf(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false, raw: true });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '', blankrows: false });
}
function workbookOf(matrix, sheetName = '导入表') {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(matrix), sheetName);
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}
function setHeader(matrix, header, value, rowNo = 1) {
  const index = matrix[0].indexOf(header);
  assert.notEqual(index, -1, `模板缺少列：${header}`);
  matrix[rowNo][index] = value;
}

async function runChecks() {
  Object.assign(process.env, {
    FIXTURE_DB,
    DB_FILE: FIXTURE_DB,
        STORAGE_DRIVER: 'local',
    STORAGE_DIR,
    BACKUP_DIR,
    BACKUP_ENABLED: '0',
    PDF_LINEARIZE: '0',
    TAAR_FIXTURE_DIR: TMP,
    NODE_ENV: 'local',
    AUTH_SECRET: 'generic-review-flow-test-secret',
    PUBLIC_BASE_URL: 'http://127.0.0.1:8788',
  });
  delete process.env.TENCENTCLOUD_RUNENV;
  delete process.env.K_SERVICE;

  const config = (await import('../server/config.mjs')).default;
  await verify('安全闸：数据库、材料与备份全部指向本次临时目录', () => {
    assertInside(TMP, config.db.file);
    assertInside(TMP, config.storage.dir);
    assertInside(TMP, config.backup.dir);
    assert.equal(path.resolve(config.db.file), path.resolve(FIXTURE_DB));
    assert.equal(path.resolve(config.storage.dir), path.resolve(STORAGE_DIR));
    assert.equal(path.resolve(config.backup.dir), path.resolve(BACKUP_DIR));
    assert.equal(path.resolve(process.env.FIXTURE_DB), path.resolve(FIXTURE_DB));
    assert.notEqual(canonicalPath(config.db.file), canonicalPath(ORIGINAL_DB));
    assert.notEqual(canonicalPath(config.storage.dir), canonicalPath(ORIGINAL_STORAGE));
  });

  const { initDb, migrate, db, closeForSwap: close } = await import('../server/db/index.mjs');
  closeForSwap = close;
  await initDb();
  await migrate();
  const { bootstrap } = await import('../server/db/bootstrap.mjs');
  const boot = await bootstrap();
  const reviewType = await import('../server/services/review-type.mjs');
  await reviewType.ensureReviewTypes();
  const { seedGenericFixtures } = await import('../server/db/generic-fixtures.mjs');

  await verify('migrate/bootstrap/ensureReviewTypes 初始化完成且未复制演示数据', async () => {
    assert.equal(boot.admin.refused, undefined);
    assert.ok(boot.admin.id);
    assert.equal(boot.review_types.length, 3);
    assert.equal((await db.get('SELECT COUNT(*) AS c FROM batch'))?.c, 0);
  });

  const first = await seedGenericFixtures();
  const second = await seedGenericFixtures();
  const seeded = await seedGenericFixtures({ force: true });
  await verify('夹具幂等：同 code 默认跳过，force 仅重建两个测试届次', async () => {
    assert.equal(first.created, 2);
    assert.deepEqual(first.skipped, []);
    assert.equal(second.created, 0);
    assert.deepEqual(second.skipped, ['GENERIC-REFORM-TEST', 'GENERIC-CASE-TEST']);
    assert.deepEqual(second.batches, first.batches);
    assert.equal(seeded.created, 2);
    assert.deepEqual(seeded.recreated, ['GENERIC-REFORM-TEST', 'GENERIC-CASE-TEST']);
    for (const code of ['teaching_reform', 'teaching_case']) {
      assert.equal(seeded.batches[code].project_ids.length, first.batches[code].project_ids.length);
      assert.notDeepEqual(seeded.batches[code].submission_ids, first.batches[code].submission_ids);
    }
    assert.equal((await db.get('SELECT COUNT(*) AS c FROM batch'))?.c, 2);
  });

  await verify('三种类型 v1 均发布，teaching_award 冻结 42 列', async () => {
    for (const code of ['teaching_award', 'teaching_reform', 'teaching_case']) {
      const type = await reviewType.getReviewType(code);
      const v1 = type.versions.find(v => v.version_no === 1);
      assert.equal(v1.status, 'published');
      assert.equal(v1.schema_version, 1);
      assert.equal(type.latest_version.id, v1.id);
    }
    const award = await reviewType.getReviewType('teaching_award');
    assert.equal(award.latest_version.config.import_template.columns.length, 42);
    assert.equal(award.latest_version.config.import_template.columns_count, 42);
    assert.equal(award.latest_version.config.import_template.columns.at(-1).key, 'group_name');
  });

  const reformId = seeded.batches.teaching_reform.batch_id;
  const reformSchema = await reviewType.getBatchSchema(reformId);
  const { getProjectFields } = await import('../server/services/project-schema.mjs');
  const { listMaterialRequirements, materialStatusForProject } = await import('../server/services/material-requirement.mjs');
  await verify('教改项目：冻结字段、三类材料要求与两阶段生效', async () => {
    assert.deepEqual(reformSchema.fields.filter(f => ['owner', 'cycle'].includes(f.key)).map(f => f.key), ['owner', 'cycle']);
    assert.deepEqual(reformSchema.materials.map(m => m.code), ['application', 'report', 'support']);
    assert.equal(reformSchema.materials.filter(m => m.required).length, 2);
    assert.deepEqual(reformSchema.stages.map(s => s.stage_key), ['expert_review', 'committee_vote']);
    assert.equal((await listMaterialRequirements(reformId)).length, 3);
    for (const projectId of seeded.batches.teaching_reform.project_ids) {
      const fields = await getProjectFields(projectId);
      const project = await db.get('SELECT title FROM project WHERE id = ?', [projectId]);
      const first = project.title.endsWith('甲');
      assert.equal(fields.owner, `通用评审测试负责人${first ? '甲' : '乙'}`);
      assert.equal(fields.cycle, first ? '2026-2028' : '2027-2029');
      const status = await materialStatusForProject(reformId, projectId);
      assert.equal(status.ok, true);
      assert.equal(status.items.length, 3);
      assert.ok(status.items.every(item => item.count === 1));
    }
  });

  await verify('教改项目：指标提交生成 review_item/value_json 与模板快照', async () => {
    const submissions = await db.all('SELECT * FROM review_submission WHERE batch_id = ? ORDER BY id', [reformId]);
    assert.equal(submissions.length, 4);
    for (const submission of submissions) {
      const items = await db.all('SELECT * FROM review_item WHERE submission_id = ? ORDER BY sort', [submission.id]);
      assert.equal(items.length, 4);
      assert.ok(items.every(item => typeof parse(item.value_json) === 'number' && Number.isFinite(Number(item.score))));
      const snapshot = parse(submission.template_snapshot_json);
      assert.equal(snapshot.response_mode, 'indicator');
      assert.equal(snapshot.indicators.length, 4);
      assert.match(submission.template_hash, /^[a-f0-9]{64}$/);
      const sheet = await db.get('SELECT * FROM review_sheet WHERE id = ?', [submission.sheet_id]);
      assert.equal(sheet.template_snapshot_json, submission.template_snapshot_json);
      assert.equal(sheet.template_hash, submission.template_hash);
      assert.equal(submission.config_hash, reformSchema.config_hash);
    }
  });

  await verify('教改项目：plain_avg 汇总快照有真实均分', async () => {
    const snapshot = await db.get("SELECT * FROM summary_snapshot WHERE batch_id = ? AND strategy = 'plain_avg'", [reformId]);
    assert.ok(snapshot);
    const rows = await db.all('SELECT * FROM summary_row WHERE snapshot_id = ?', [snapshot.id]);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => Number.isFinite(Number(row.avg_total)) && row.used_count === 2));
    assert.deepEqual(rows.map(row => row.avg_total).sort((a, b) => a - b), [83.9, 86.8]);
  });

  await verify('教改项目：阶段封闭旧轮写入口，下一轮汇总不混入上一轮分数', async () => {
    const { transitionStage } = await import('../server/services/workflow.mjs');
    const { setGroupPanel, assignOne } = await import('../server/services/assign.mjs');
    const { withdraw, submitMany } = await import('../server/services/review.mjs');
    const { runSummary } = await import('../server/services/summary.mjs');
    const { loadTemplate } = await import('../server/services/scoring.mjs');
    const stages = await db.all('SELECT * FROM batch_stage WHERE batch_id = ? ORDER BY ordinal', [reformId]);
    const oldTask = await db.get('SELECT task_id, expert_id FROM review_submission WHERE batch_id = ? AND stage_id = ? LIMIT 1', [reformId, stages[0].id]);
    const advanced = await transitionStage({ batchId: reformId, stageId: stages[0].id, action: 'complete', actorId: boot.admin.id,
      reason: '回归：专家阶段完成后封闭旧轮', requestId: `generic:${reformId}:stage-guard` });
    await assert.rejects(withdraw({ taskId: oldTask.task_id, expertId: oldTask.expert_id, reason: '回归：旧阶段应拒绝撤回' }), /阶段已结束|已失效/);
    const projectId = seeded.batches.teaching_reform.project_ids[0];
    const cloned = await db.get(`SELECT g.* FROM review_group g JOIN project_group_link l ON l.group_id = g.id
      WHERE l.project_id = ? AND l.stage_id = ?`, [projectId, advanced.to_stage.id]);
    assert.ok(cloned, '阶段推进应自动复制下一阶段分组链接');
    const groupId = cloned.id;
    const expertId = seeded.batches.teaching_reform.expert_ids[0];
    await setGroupPanel({ groupId, expertIds: [expertId], actorId: boot.admin.id });
    const task = await assignOne({ batchId: reformId, projectId: seeded.batches.teaching_reform.project_ids[0], expertId, groupId, actorId: boot.admin.id });
    await submitMany({ taskId: task.task_id, expertId, recommendation: 'approve', overall_opinion: '回归：委员会投票赞成' });
    const { runGenericSummary } = await import('../server/services/generic-summary.mjs');
    const summary = await runGenericSummary({ batchId: reformId, groupId, stageId: advanced.to_stage.id, cfg: { strategy: 'vote' }, actorId: boot.admin.id });
    const rows = await db.all('SELECT * FROM summary_row WHERE snapshot_id = ?', [summary.snapshot_id]);
    assert.equal(rows.length, 2);
    const voted = rows.find(row => row.project_id === projectId);
    assert.equal(voted.used_count, 1);
    assert.equal(parse(voted.result_json).passed, true);
    assert.equal(voted.band, 'approve');
  });

  const caseId = seeded.batches.teaching_case.batch_id;
  const caseSchema = await reviewType.getBatchSchema(caseId);
  const caseTasks = await db.all('SELECT * FROM assign_task WHERE batch_id = ? ORDER BY assigned_at, id', [caseId]);
  const reviewStageRow = await db.get("SELECT id FROM batch_stage WHERE batch_id = ? AND stage_key = 'expert_review'", [caseId]);
  const reviewTask = caseTasks.find(t => t.stage_id === reviewStageRow?.id && t.status === 'submitted');
  const reviewStageId = reviewTask.stage_id;
  await verify('教学案例：定性 result_json/recommendation 与三类材料落库', async () => {
    assert.deepEqual(caseSchema.stages.map(s => s.stage_key), ['qualification', 'expert_review', 'confirmation']);
    assert.equal(caseSchema.scoring.response_mode, 'qualitative');
    const required = caseSchema.materials.find(m => m.code === 'case_description');
    assert.equal(required.required, true);
    const status = await materialStatusForProject(caseId, seeded.batches.teaching_case.project_ids[0]);
    assert.equal(status.ok, true);
    assert.equal(status.items.length, 3);
    const current = await db.all("SELECT * FROM review_submission WHERE batch_id = ? AND stage_id = ? AND status = 'current'", [caseId, reviewStageId]);
    assert.equal(current.length, 2);
    assert.deepEqual(current.map(s => parse(s.result_json).recommendation).sort(), ['not_recommend', 'recommend']);
    for (const submission of current) {
      assert.equal(submission.stage_id, reviewStageId);
      assert.equal(submission.overall_grade, parse(submission.result_json).recommendation);
      const items = await db.all('SELECT * FROM review_item WHERE submission_id = ? ORDER BY sort', [submission.id]);
      assert.equal(items.length, 3);
      assert.deepEqual(items.map(item => typeof parse(item.value_json)), ['string', 'string', 'boolean']);
      assert.equal(parse(submission.template_snapshot_json).response_mode, 'qualitative');
    }
  });

  await verify('教学案例：recommendation/consensus 快照包含 counts/leading 或 consensus', async () => {
    const snapshots = await db.all('SELECT * FROM summary_snapshot WHERE batch_id = ? ORDER BY seq_no', [caseId]);
    assert.deepEqual(snapshots.map(s => s.strategy), ['recommendation', 'consensus']);
    for (const snapshot of snapshots) {
      assert.equal(snapshot.stage_id, reviewStageId);
      const rows = await db.all('SELECT * FROM summary_row WHERE snapshot_id = ?', [snapshot.id]);
      assert.equal(rows.length, 1);
      const result = parse(rows[0].result_json);
      assert.ok(Array.isArray(result.counts) && result.counts.length === 2);
      if (snapshot.strategy === 'recommendation') assert.equal(result.tied, true);
      else {
        assert.ok(Object.hasOwn(result, 'consensus'));
        assert.equal(result.consensus, null);
        assert.equal(result.needs_discussion, true);
      }
      assert.ok(rows[0]);
    }
  });

  await verify('教学案例：定性实时汇总与快照落后判定使用意见结果', async () => {
    const { liveScores, snapshotStaleness } = await import('../server/services/summary.mjs');
    const live = await liveScores({ batchId: caseId });
    assert.equal(live.qualitative, true);
    assert.ok(live.rows[0].cells.some(cell => cell.grade === 'recommend'));
    const snapshot = await db.get("SELECT id FROM summary_snapshot WHERE batch_id = ? AND strategy = 'recommendation'", [caseId]);
    const stale = await snapshotStaleness(snapshot.id);
    assert.equal(stale.stale, false);
    assert.equal(stale.rank_changed, 0);
  });

  await verify('阶段 history 有记录，且同专家同对象在不同阶段有不同 task_key', async () => {
    const history = await db.all('SELECT * FROM batch_stage_history WHERE batch_id = ?', [caseId]);
    assert.equal(history.length, 1);
    assert.equal(history[0].action, 'complete');
    const projectId = seeded.batches.teaching_case.project_ids[0];
    const expertId = seeded.batches.teaching_case.expert_ids[0];
    const tasks = await db.all(`SELECT * FROM assign_task WHERE batch_id = ? AND project_id = ? AND expert_id = ?`,
      [caseId, projectId, expertId]);
    assert.equal(tasks.length, 2);
    assert.equal(new Set(tasks.map(t => t.stage_id)).size, 2);
    assert.equal(new Set(tasks.map(t => t.task_key)).size, 2);
    assert.ok(tasks.every(t => t.task_key.includes(projectId) && t.task_key.includes(expertId)));
  });

  const frozenBefore = await reviewType.getEffectiveConfig(reformId);
  const hashBefore = frozenBefore && (await reviewType.getBatchSchema(reformId)).config_hash;
  const v1RowBefore = await db.get("SELECT * FROM review_type_version WHERE type_code = 'teaching_reform' AND version_no = 1");
  await verify('已发布版本不可改，发布 v2 不改变届次有效配置 hash', async () => {
    await assert.rejects(reviewType.updateVersion('teaching_reform', 1, {
      config: { ...frozenBefore, meta: { ...frozenBefore.meta, name: '非法修改' } },
    }), /只有草稿版本可以修改/);
    const v2Config = structuredClone(frozenBefore);
    v2Config.meta.name = '通用评审测试教改项目v2';
    v2Config.meta.object_label = '新版测试项目';
    const draft = await reviewType.createDraftVersion('teaching_reform', v2Config, boot.admin.id);
    await reviewType.publishReviewTypeVersion('teaching_reform', draft.version_no, { publishedBy: boot.admin.id });
    await reviewType.ensureReviewTypes();
    const type = await reviewType.getReviewType('teaching_reform');
    const v1 = type.versions.find(v => v.version_no === 1);
    const v1RowAfter = await db.get("SELECT * FROM review_type_version WHERE type_code = 'teaching_reform' AND version_no = 1");
    assert.equal(v1.status, 'archived');
    assert.equal(v1RowAfter.config_json, v1RowBefore.config_json);
    assert.equal(v1RowAfter.config_hash, v1RowBefore.config_hash);
    assert.equal(type.latest_version.version_no, 2);
    assert.deepEqual(await reviewType.getEffectiveConfig(reformId), frozenBefore);
    assert.equal((await reviewType.getBatchSchema(reformId)).config_hash, hashBefore);
    await assert.rejects(reviewType.updateVersion('teaching_reform', 2, { config: v2Config }), /只有草稿版本可以修改/);
  });

  const { generateImportTemplateBuffer, parseConfiguredWorkbook } = await import('../server/services/import-template.mjs');
  await verify('配置模板生成与解析 roundtrip：教改/案例字段保持原值', async () => {
    const cases = [
      { batchId: reformId, values: { '项目名称': '通用评审测试-往返项目', '项目类别': 'teaching_reform', '项目负责人': '通用评审测试负责人', '建设周期': '2026-2028' } },
      { batchId: caseId, values: { '案例名称': '通用评审测试-往返案例', '所属学科': '通用评审测试学科', '适用对象': 'undergraduate' } },
    ];
    for (const item of cases) {
      const generated = await generateImportTemplateBuffer(item.batchId, { withSample: true });
      const matrix = matrixOf(generated);
      for (const [header, value] of Object.entries(item.values)) setHeader(matrix, header, value);
      const parsed = await parseConfiguredWorkbook(workbookOf(matrix), item.batchId, '通用评审测试-roundtrip.xlsx');
      assert.equal(parsed.ok_rows, 1);
      assert.equal(parsed.issue_rows, 0);
      const columns = (await reviewType.getBatchSchema(item.batchId)).import_template.columns;
      const expected = Object.fromEntries(Object.entries(item.values).map(([header, value]) => [
        columns.find(column => column.header === header).key, value,
      ]));
      assert.deepEqual(parsed.rows[0].values, expected);
    }
  });

  const awardBatchId = 'generic_flow_award_roundtrip';
  await db.run(`INSERT INTO batch (id, year, code, name, status, review_start, review_end, created_at)
    VALUES (?,?,?,?,?,?,?,?)`, [
    awardBatchId, new Date().getFullYear(), 'GENERIC-AWARD-ROUNDTRIP', '通用评审测试-成果奖模板校验届次',
    'draft', '2026-01-01 09:00:00', '2099-12-31 18:00:00', nowStrForTest(),
  ]);
  await reviewType.bindBatchToType(awardBatchId, 'teaching_award', 1, { workflow: { mode: 'legacy' } });
  await verify('42 列模板 roundtrip 保留 leading zero，布尔非法值被拒绝', async () => {
    const matrix = matrixOf(await generateImportTemplateBuffer(awardBatchId, { withSample: true }));
    assert.equal(matrix[0].length, 42);
    setHeader(matrix, '推荐成果名称', '通用评审测试-模板校验评审对象');
    setHeader(matrix, '类别代码', '01');
    setHeader(matrix, '是否为教改项目转化成果', '是');
    const parsed = await parseConfiguredWorkbook(workbookOf(matrix), awardBatchId, '通用评审测试-award.xlsx');
    assert.equal(parsed.ok_rows, 1);
    assert.equal(parsed.rows[0].values.category_code, '01');
    assert.equal(parsed.rows[0].values.is_reform_outcome, true);
    setHeader(matrix, '是否为教改项目转化成果', '也许');
    const invalid = await parseConfiguredWorkbook(workbookOf(matrix), awardBatchId, '通用评审测试-invalid-bool.xlsx');
    assert.equal(invalid.ok_rows, 0);
    assert.ok(invalid.rows[0].issues.some(issue => issue.code === 'VALUE_INVALID' && issue.field === 'is_reform_outcome'));
  });

  await verify('重复列与缺必填列均有明确断言', async () => {
    const headers = (await reviewType.getBatchSchema(reformId)).import_template.columns.map(c => c.header);
    const duplicate = [...headers];
    duplicate[duplicate.indexOf('项目类别')] = '项目名称';
    const parsedDuplicate = await parseConfiguredWorkbook(workbookOf([duplicate]), reformId, '通用评审测试-duplicate.xlsx');
    assert.ok(parsedDuplicate.column_issues.some(issue => issue.code === 'COLUMN_REQUIRED' && issue.reason.includes('项目类别')));
    assert.ok(parsedDuplicate.column_issues.some(issue => issue.code === 'COLUMN_UNKNOWN' && issue.reason.includes('项目名称')));
    const missing = headers.filter(header => header !== '项目负责人');
    const parsedMissing = await parseConfiguredWorkbook(workbookOf([missing]), reformId, '通用评审测试-missing.xlsx');
    assert.ok(parsedMissing.column_issues.some(issue => issue.code === 'COLUMN_REQUIRED' && issue.reason.includes('项目负责人')));
  });
}

function nowStrForTest() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const originalBefore = snapshotOriginals();
try {
  await runChecks();
} catch (e) {
  primaryError = e;
  console.error(`[FAIL] ${e.stack || e}`);
} finally {
  if (closeForSwap) {
    try { await closeForSwap(); }
    catch (e) { safetyError = e; console.error(`[FAIL] 关闭临时数据库：${e.stack || e}`); }
  }
  try {
    assert.deepEqual(snapshotOriginals(), originalBefore);
    passed += 1;
    console.log('[OK] 原 data/review.db（含 WAL/SHM）与 storage/ 零写入');
  } catch (e) {
    safetyError ||= e;
    console.error(`[FAIL] 原数据库或材料目录发生变化：${e.stack || e}`);
  }
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (primaryError || safetyError) process.exitCode = 1;
else console.log(`\n通用评审端到端验收：${passed} 项通过，0 项失败`);
