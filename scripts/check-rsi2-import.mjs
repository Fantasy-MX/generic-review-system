/** RSI 第 2 轮导入/材料/数据一致性专项；只使用系统临时目录下的库与存储。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-rsi2-import-'));
Object.assign(process.env, {
  NODE_ENV: 'local',
    DB_FILE: path.join(TMP, 'rsi2.db'),
  STORAGE_DRIVER: 'local',
  STORAGE_DIR: path.join(TMP, 'storage'),
  BACKUP_DIR: path.join(TMP, 'backups'),
  BACKUP_ENABLED: '0',
  PDF_LINEARIZE: '0',
  AUTH_SECRET: 'rsi2-import-test-secret',
});

const { createApp } = await import('../server/app.mjs');
const { db, migrate, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const config = (await import('../server/config.mjs')).default;
const { newId, nowStr } = await import('../server/lib/util.mjs');
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { getStorage } = await import('../server/lib/storage.mjs');
const { hashPassword } = await import('../server/lib/auth.mjs');
const { applyPreset } = await import('../server/lib/params.mjs');
const { bindBatchToType } = await import('../server/services/review-type.mjs');
const { projectReadiness } = await import('../server/services/readiness.mjs');
const { planMaterialsOnlyImport, commitMaterialsOnlyImport } = await import('../server/services/package-import.mjs');
const { planImportJob, advanceImportJob, reviveStalledJobs } = await import('../server/services/import-job.mjs');
const { importConfiguredRows } = await import('../server/services/generic-import.mjs');
const { ensureMaterial, addVersion } = await import('../server/services/material.mjs');
const { createDepartmentAdmin } = await import('../server/services/admin-account.mjs');
const { versionSetDrift } = await import('../server/services/summary-calc.mjs');

function inside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
assert.ok(inside(TMP, config.db.file), `临时库路径越界：${config.db.file}`);
assert.ok(inside(TMP, config.storage.dir), `临时存储路径越界：${config.storage.dir}`);
assert.ok(inside(TMP, config.backup.dir), `临时备份路径越界：${config.backup.dir}`);

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const BASE = `http://127.0.0.1:${server.address().port}`;
const admin = (await db.get("SELECT id FROM account WHERE role='admin' ORDER BY created_at LIMIT 1")).id;
let batchSeq = 0;

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`[OK] ${name}`); }
  catch (e) { failed++; console.error(`[FAIL] ${name}: ${e.stack || e}`); }
}

function client() {
  let cookie = '';
  return {
    async login(loginName, password) {
      const res = await fetch(BASE + '/api/auth/login', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login_name: loginName, password }),
      });
      assert.equal(res.status, 200, `登录失败：${loginName}`);
      cookie = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map(x => x.split(';')[0]).join('; ');
    },
    async get(url) {
      const res = await fetch(BASE + url, { headers: cookie ? { Cookie: cookie } : {} });
      return { status: res.status, data: await res.json().catch(() => null) };
    },
  };
}

async function makeBatch(typeCode = 'teaching_award', workflow = 'legacy', createdBy = admin) {
  const id = newId();
  const code = `RSI2-${++batchSeq}`;
  await db.run(`INSERT INTO batch (id,year,code,name,level,status,review_start,review_end,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, [id, 2026, code, `RSI2 ${code}`, '校级', 'draft',
    '2026-01-01 09:00:00', '2099-12-31 18:00:00', createdBy, nowStr()]);
  await applyPreset(id, '校级');
  const bound = await bindBatchToType(id, typeCode, 1, workflow ? { workflow: { mode: workflow } } : {});
  return { id, stages: bound.stages };
}

async function addProject(batchId, title, unit = '临时评审单位', member = '张三') {
  const id = newId();
  await db.run(`INSERT INTO project (id,batch_id,recommend_seq,title,members_text,first_member_name,recommend_unit,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,'imported',?,?)`, [id, batchId, batchSeq, title, member, member, unit, nowStr(), nowStr()]);
  return id;
}

async function addCurrentMaterial(batchId, projectId, requirementCode, name, tag) {
  const mat = await ensureMaterial({ projectId, batchId, kind: requirementCode === 'support' ? 'other' : (requirementCode === 'report' ? 'annex' : 'application'),
    name, requirementCode });
  const version = await addVersion({ projectId, materialId: mat.id, buffer: simplePdf({ title: tag }),
    fileName: `${tag}.pdf`, changeType: 'initial', actorId: admin });
  return { mat, version };
}

function materialZip(project, tags = { application: '申报书', annex: '附件' }) {
  const folder = `${project.unit}-${project.member}`;
  const entries = [];
  if (tags.application) entries.push({ name: `${folder}/${folder}-申报书.pdf`, data: simplePdf({ title: tags.application }) });
  if (tags.annex) entries.push({ name: `${folder}/${folder}-附件.pdf`, data: simplePdf({ title: tags.annex }) });
  return zip(entries);
}

async function mergedUpload(batchId, buffer, fileName = 'rsi2.zip') {
  const id = newId(), key = `uploads/${id}/package.zip`;
  await (await getStorage()).put(key, buffer);
  await db.run(`INSERT INTO upload_session (id,batch_id,mode,file_name,size_bytes,chunk_size,chunk_total,package_key,status,created_at,updated_at,expires_at)
    VALUES (?,?,'materials_package',?,?,?,1,?,'merged',?,?,?)`, [id, batchId, fileName, buffer.length, Math.max(65536, buffer.length), key, nowStr(), nowStr(), '2099-12-31 23:59:59']);
  return { id, key };
}

async function writeCounts(batchId) {
  const one = async (table, column = 'batch_id') => Number((await db.get(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column}=?`, [batchId]))?.c || 0);
  return {
    projects: await one('project'),
    materials: Number((await db.get('SELECT COUNT(*) AS c FROM material WHERE project_id IN (SELECT id FROM project WHERE batch_id=?)', [batchId]))?.c || 0),
    versions: Number((await db.get('SELECT COUNT(*) AS c FROM material_version v JOIN project p ON p.id=v.project_id WHERE p.batch_id=?', [batchId]))?.c || 0),
    jobs: await one('import_job'), sessions: await one('upload_session'),
  };
}

try {
  await check('1. readiness 只检查当前 stage_key，未来材料不阻断且当前材料仍必检', async () => {
    const batch = await makeBatch('teaching_reform', 'stage');
    const projectId = await addProject(batch.id, '当前阶段材料评审对象');
    const stage = batch.stages.find(s => s.status === 'active');
    assert.equal(stage.stage_key, 'expert_review');
    assert.notEqual(stage.stage_key, stage.id);
    const groupId = newId();
    await db.run(`INSERT INTO review_group (id,batch_id,name,status,ordinal,stage_id,scope_key,created_at)
      VALUES (?,?,?,'open',1,?,?,?)`, [groupId, batch.id, '当前阶段组', stage.id, `${batch.id}:${stage.id}:group`, nowStr()]);
    await db.run(`INSERT INTO project_group_link (id,project_id,group_id,ordinal,stage_id,scope_key,created_at)
      VALUES (?,?,?,1,?,?,?)`, [newId(), projectId, groupId, stage.id, `${projectId}:${stage.id}`, nowStr()]);
    const row = await db.get('SELECT effective_config_json FROM batch WHERE id=?', [batch.id]);
    const effective = JSON.parse(row.effective_config_json);
    effective.materials.find(m => m.requirement_code === 'application').stage_keys = ['expert_review'];
    effective.materials.find(m => m.requirement_code === 'report').stage_keys = ['committee_vote'];
    effective.materials.find(m => m.requirement_code === 'support').stage_keys = [];
    await db.run('UPDATE batch SET effective_config_json=? WHERE id=?', [JSON.stringify(effective), batch.id]);
    const current = await addCurrentMaterial(batch.id, projectId, 'application', '教改项目主材料', '当前阶段主材料');

    const ready = await projectReadiness(batch.id);
    const materialCheck = ready.checks.find(c => c.key === 'materials');
    assert.equal(materialCheck.ok, true, `未来阶段报告不应阻断：${JSON.stringify(materialCheck.problems)}`);
    assert.equal(ready.stats.materials_missing, 0);

    /* 再撤掉当前阶段主材料：若误传 stage.id，两个阶段要求都会被过滤，这一处缺口会漏报。 */
    await db.run('UPDATE material_version SET is_current=0 WHERE id=?', [current.version.version_id]);
    const missing = await projectReadiness(batch.id);
    const missingCheck = missing.checks.find(c => c.key === 'materials');
    assert.equal(missingCheck.ok, false);
    assert.match(missingCheck.problems[0].missing, /主材料|申报书/);
  });

  await check('2. 部门管理员列表只回收已鉴权届次，启动式全局回收仍保留', async () => {
    const dept = await createDepartmentAdmin({ login_name: 'rsi2_dept', name: 'RSI2部门管理员', department_name: '临时部门' });
    const own = await makeBatch('teaching_award', 'legacy', dept.id);
    const other = await makeBatch('teaching_award', 'legacy', admin);
    const old = '2020-01-01 00:00:00';
    async function stalled(batchId, suffix, status) {
      const jobId = `rsi2-job-${suffix}`;
      await db.run(`INSERT INTO import_job (id,batch_id,mode,status,file_name,total_items,done_items,failed_items,stats_json,created_at,updated_at)
        VALUES (?,?,'materials_only',?,?,0,0,0,'{}',?,?)`, [jobId, batchId, status, `${suffix}.zip`, old, old]);
      if (status === 'running') {
        await db.run(`INSERT INTO import_job_item (id,job_id,ordinal,kind,action,status,updated_at)
          VALUES (?,?,1,'application','initial','doing',?)`, [`rsi2-item-${suffix}`, jobId, old]);
      }
      return jobId;
    }
    const ownJob = await stalled(own.id, 'own', 'running');
    const otherJob = await stalled(other.id, 'other-running', 'running');
    const otherPlanning = await stalled(other.id, 'other-planning', 'planning');
    const deptClient = client();
    await deptClient.login(dept.login_name, dept.initial_password);
    const listed = await deptClient.get(`/api/import/jobs?batch_id=${own.id}`);
    assert.equal(listed.status, 200);
    assert.ok(listed.data.jobs.some(j => j.id === ownJob));
    assert.equal((await db.get('SELECT status FROM import_job WHERE id=?', [ownJob])).status, 'planned');
    assert.equal((await db.get('SELECT status FROM import_job_item WHERE job_id=?', [ownJob])).status, 'pending');
    assert.equal((await db.get('SELECT status FROM import_job WHERE id=?', [otherJob])).status, 'running');
    assert.equal((await db.get('SELECT status FROM import_job_item WHERE job_id=?', [otherJob])).status, 'doing');
    assert.equal((await db.get('SELECT status FROM import_job WHERE id=?', [otherPlanning])).status, 'planning');

    const global = await reviveStalledJobs();
    assert.equal(global.revived_jobs, 1);
    assert.equal(global.failed_planning_jobs, 1);
    assert.equal((await db.get('SELECT status FROM import_job WHERE id=?', [otherJob])).status, 'planned');
    assert.equal((await db.get('SELECT status FROM import_job_item WHERE job_id=?', [otherJob])).status, 'pending');
    assert.equal((await db.get('SELECT status FROM import_job WHERE id=?', [otherPlanning])).status, 'failed');
  });

  await check('3. 非成果奖 legacy 类型在材料预览、提交和作业计划前统一拒绝且零写入', async () => {
    const stageBatch = await makeBatch('teaching_reform', 'stage');
    const projectId = await addProject(stageBatch.id, '非成果奖材料包');
    const project = { unit: '临时评审单位', member: '张三' };
    const pkg = materialZip(project);
    const upload = await mergedUpload(stageBatch.id, pkg);
    const before = await writeCounts(stageBatch.id);
    await assert.rejects(planMaterialsOnlyImport(pkg, { batchId: stageBatch.id }), /legacy/);
    await assert.rejects(commitMaterialsOnlyImport(pkg, { batchId: stageBatch.id, fileOverwrite: 'all' }), /legacy/);
    await assert.rejects(planImportJob({ batchId: stageBatch.id, uploadId: upload.id, actorId: admin }), /legacy/);
    assert.deepEqual(await writeCounts(stageBatch.id), before);

    const legacyOther = await makeBatch('teaching_reform', 'legacy');
    await assert.rejects(planMaterialsOnlyImport(pkg, { batchId: legacyOther.id }), /legacy/);
    assert.equal((await db.get('SELECT COUNT(*) AS c FROM material WHERE project_id=?', [projectId])).c, 0);
  });

  await check('4. 配置导入事务内重读标题，真实并发只入一项且 dryRun/部分成功不变', async () => {
    const batch = await makeBatch('teaching_reform', 'stage');
    const values = { title: '并发配置导入评审对象', category: 'teaching_reform', owner: '负责人', cycle: '2026-2028' };
    const rows = [1, 2].map(row_no => ({ row_no, values: { ...values } }));
    const dry = await importConfiguredRows(batch.id, rows, { dryRun: true, actorId: admin });
    assert.equal(dry.planned, 1);
    assert.equal(dry.skipped, 1);
    assert.equal((await db.get('SELECT COUNT(*) AS c FROM project WHERE batch_id=?', [batch.id])).c, 0);

    const results = await Promise.all([
      importConfiguredRows(batch.id, [rows[0]], { actorId: admin }),
      importConfiguredRows(batch.id, [rows[0]], { actorId: admin }),
    ]);
    assert.equal(results.reduce((n, r) => n + r.imported, 0), 1);
    assert.equal(results.reduce((n, r) => n + r.skipped, 0), 1);
    assert.ok(results.some(r => r.rows[0].issues.some(x => x.code === 'DUPLICATE_PROJECT')));
    assert.equal((await db.get('SELECT COUNT(*) AS c FROM project WHERE batch_id=?', [batch.id])).c, 1);

    const dryExisting = await importConfiguredRows(batch.id, [rows[0]], { dryRun: true, actorId: admin });
    assert.equal(dryExisting.planned, 0);
    assert.equal(dryExisting.skipped, 1);
  });

  await check('5. 作业计划后材料变更/专家已提交，推进按当前版记 substantive 并触发重评', async () => {
    const batch = await makeBatch('teaching_award', 'legacy');
    const projectId = await addProject(batch.id, '计划后变更材料');
    const pkg = materialZip({ unit: '临时评审单位', member: '张三' }, { application: '计划后的新主材料', annex: null });
    const upload = await mergedUpload(batch.id, pkg);
    const job = await planImportJob({ batchId: batch.id, uploadId: upload.id, actorId: admin });
    const plannedItem = await db.get('SELECT * FROM import_job_item WHERE job_id=? AND kind=?', [job.id, 'application']);
    assert.equal(plannedItem.action, 'initial');

    const current = await addCurrentMaterial(batch.id, projectId, 'application', '教学成果奖申报书', '计划后人工上传');
    const expertId = newId();
    const { salt, hash } = hashPassword('Rsi2Expert@2026');
    await db.run(`INSERT INTO account (id,login_name,name,role,password_hash,password_salt,must_change_pwd,status,created_at)
      VALUES (?,?,?,?,?,?,0,'active',?)`, [expertId, 'rsi2_expert', 'RSI2专家', 'expert', hash, salt, nowStr()]);
    const taskId = newId();
    await db.run(`INSERT INTO assign_task (id,batch_id,project_id,expert_id,status,assigned_at,active_key,task_key)
      VALUES (?,?,?,?,'submitted',?,?,?)`, [taskId, batch.id, projectId, expertId, nowStr(), `${projectId}:${expertId}`, `${projectId}:${expertId}:legacy:1`]);
    const templateId = newId();
    await db.run(`INSERT INTO score_template (id,batch_id,name,total_score,status,created_at)
      VALUES (?,?,?,100,'draft',?)`, [templateId, batch.id, 'RSI2旧分模板', nowStr()]);
    const sheetId = newId();
    await db.run(`INSERT INTO review_sheet (id,task_id,batch_id,project_id,expert_id,template_id,submit_count,updated_at)
      VALUES (?,?,?,?,?,?,1,?)`, [sheetId, taskId, batch.id, projectId, expertId, templateId, nowStr()]);
    await db.run(`INSERT INTO review_submission (id,sheet_id,task_id,project_id,expert_id,batch_id,ver_no,total_score,ver_set_json,status,current_key,submitted_at)
      VALUES (?,?,?,?,?,?,1,88,?,'current',?,?)`, [newId(), sheetId, taskId, projectId, expertId, batch.id,
      JSON.stringify({ [current.mat.id]: current.version.ver_no }), sheetId, nowStr()]);

    const advanced = await advanceImportJob({ jobId: job.id, limit: 20, actorId: admin });
    assert.equal(advanced.attached, 1);
    const latest = await db.get(`SELECT * FROM material_version WHERE material_id=? AND is_current=1`, [current.mat.id]);
    assert.equal(latest.ver_no, 2);
    assert.equal(latest.change_type, 'substantive');
    assert.equal((await db.get('SELECT status FROM assign_task WHERE id=?', [taskId])).status, 'needs_recheck');
    const versions = await db.all('SELECT material_id,ver_no,change_type FROM material_version WHERE material_id=?', [current.mat.id]);
    assert.match(versionSetDrift({ [current.mat.id]: 1 }, { [current.mat.id]: 2 }, versions), /实质更新/);
    assert.equal((await db.get('SELECT is_current FROM material_version WHERE id=?', [current.version.version_id])).is_current, 0);
  });
} finally {
  await drainDb();
  await new Promise(resolve => server.close(resolve));
  await db.close();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`\nRSI2 导入一致性：${passed} 项通过 / ${failed} 项失败`);
if (failed) process.exitCode = 1;
