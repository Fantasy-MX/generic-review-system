/** 并发写审计：临时 SQLite 库，多进程真实并发导入、派发/换组竞态、导入崩溃重试。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmrfRetry } from './common.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_IMPORT_WORKER = process.argv[2] === '--import-worker';
const TMP = IS_IMPORT_WORKER ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'grs-conc-audit-'));
if (!IS_IMPORT_WORKER) Object.assign(process.env, {
  NODE_ENV: 'local', DB_FILE: path.join(TMP, 'audit.db'),
  STORAGE_DRIVER: 'local', STORAGE_DIR: path.join(TMP, 'storage'), BACKUP_DIR: path.join(TMP, 'backups'),
  BACKUP_ENABLED: '0', AUTH_SECRET: 'concurrency-audit-secret', PDF_LINEARIZE: '0',
});

const { db, migrate, drainDb, initDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const config = (await import('../server/config.mjs')).default;
const { newId, nowStr } = await import('../server/lib/util.mjs');
const { applyPreset } = await import('../server/lib/params.mjs');
const { bindBatchToType } = await import('../server/services/review-type.mjs');
const { IMPORT_COLUMNS, importProjects } = await import('../server/services/xlsx-import.mjs');
const { moveToGroup } = await import('../server/services/grouping.mjs');
const { planImportJob, advanceImportJob, reviveStalledJobs } = await import('../server/services/import-job.mjs');
const { getStorage, digest, digestAsync } = await import('../server/lib/storage.mjs');
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { hashPassword } = await import('../server/lib/auth.mjs');
const XLSX = await import('xlsx');

function inside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
if (!IS_IMPORT_WORKER) assert.ok(inside(TMP, config.db.file) && inside(TMP, config.storage.dir) && inside(TMP, config.backup.dir));

/* 独立进程执行同一份导入：各自持有 SQLite 连接，竞态发生在真实 BEGIN IMMEDIATE 上。 */
if (IS_IMPORT_WORKER) {
  const buffer = fs.readFileSync(process.argv[4]);
  await initDb();
  try {
    const result = await importProjects(buffer, { batchId: process.argv[3], actorId: null });
    console.log(JSON.stringify({ imported: result.imported, skipped: result.skipped, failed: result.failed,
      issues: result.rows.find(r => r.status === 'invalid')?.issues || [] }));
  } finally { await db.close(); }
  process.exit(0);
}

function runWorker(batchId, workbookPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--import-worker', batchId, workbookPath], {
      cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve(JSON.parse(out.trim().split('\n').pop())) : reject(new Error(`worker ${code}: ${err}`)));
  });
}

function workbookOf(titles) {
  const headers = IMPORT_COLUMNS.map(c => c.header);
  const put = (row, key, value) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = value; };
  const rows = titles.map((title, i) => {
    const row = headers.map(() => '');
    put(row, 'recommend_seq', i + 1); put(row, 'title', title); put(row, 'member_total', 1);
    put(row, 'member1_name', `完成人${i + 1}`); put(row, 'recommend_unit', '并发审计学院');
    put(row, 'member_units', '并发审计学院'); put(row, 'category_code', '05'); put(row, 'practice_years', 2);
    return row;
  });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), '成果信息汇总表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`[OK] ${name}`); }
  catch (e) { failed++; console.error(`[FAIL] ${name}: ${e.stack || e}`); }
}
let batchSeq = 0, adminId;
async function makeBatch() {
  const id = newId();
  await db.run(`INSERT INTO batch (id,year,code,name,level,status,review_start,review_end,created_by,created_at)
    VALUES (?,2026,?,?,'校级','draft','2026-01-01 09:00:00','2099-12-31 18:00:00',?,?)`,
  [id, `AUD${++batchSeq}`, `并发审计 ${batchSeq}`, adminId, nowStr()]);
  await applyPreset(id, '校级');
  await bindBatchToType(id, 'teaching_award', 1, { workflow: { mode: 'legacy' } });
  await db.run("UPDATE batch SET effective_config_json=JSON_SET(effective_config_json,'$.group_max_projects',99) WHERE id=?", [id]);
  const templateId = newId();
  await db.run("INSERT INTO score_template (id,batch_id,name,total_score,status,created_at) VALUES (?,?,?,100,'active',?)",
    [templateId, id, '并发审计评分表', nowStr()]);
  await db.run("INSERT INTO score_indicator (id,template_id,code,name,max_score,weight,min_score,guide,sort) VALUES (?,?,?,?,100,1,0,'审计指标',0)",
    [newId(), templateId, 'AUD', '审计指标']);
  return id;
}
async function addProject(batchId, title = '换组竞态评审对象', seq = 1) {
  const id = newId();
  await db.run(`INSERT INTO project (id,batch_id,recommend_seq,title,members_text,first_member_name,recommend_unit,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,'imported',?,?)`, [id, batchId, seq, title, '完成人甲', '完成人甲', '并发审计学院', nowStr(), nowStr()]);
  return id;
}
async function addExpert(name) {
  const id = newId(), { salt, hash } = hashPassword('Audit@2026');
  await db.run(`INSERT INTO account (id,login_name,name,role,password_hash,password_salt,must_change_pwd,status,created_at)
    VALUES (?,?,?, 'expert',?,?,0,'active',?)`, [id, `audit_${id.slice(0, 8)}`, name, hash, salt, nowStr()]);
  return id;
}
async function addGroup(batchId, name) {
  const id = newId();
  await db.run(`INSERT INTO review_group (id,batch_id,name,min_projects,max_projects,min_experts,max_experts,status,ordinal,created_at)
    VALUES (?,?,?,1,99,1,99,'open',1,?)`, [id, batchId, name, nowStr()]);
  return id;
}
async function linkProject(projectId, groupId) {
  await db.run('INSERT INTO project_group_link (id,project_id,group_id,ordinal,created_at) VALUES (?,?,?,1,?)',
    [newId(), projectId, groupId, nowStr()]);
  await db.run("UPDATE project SET status='grouped' WHERE id=?", [projectId]);
}
async function activeTasks(projectId) {
  return db.all('SELECT * FROM assign_task WHERE project_id=? AND active_key IS NOT NULL', [projectId]);
}

await initDb();
await migrate();
await bootstrap();
adminId = (await db.get("SELECT id FROM account WHERE role='admin' LIMIT 1")).id;

try {
  await check('1. 两个独立进程并发导入：归一化判重只入一份，重复行 skipped', async () => {
    const batchId = await makeBatch(), n = 60;
    const a = path.join(TMP, 'import-a.xlsx'), b = path.join(TMP, 'import-b.xlsx');
    fs.writeFileSync(a, workbookOf(Array.from({ length: n }, (_, i) => `并发评审对象：${i + 1}（测试）`)));
    fs.writeFileSync(b, workbookOf(Array.from({ length: n }, (_, i) => ` 并发评审对象 ${i + 1} 测试 `)));
    const results = await Promise.all([runWorker(batchId, a), runWorker(batchId, b)]);
    assert.equal(results.reduce((s, r) => s + r.failed, 0), 0, JSON.stringify(results));
    assert.equal(results.reduce((s, r) => s + r.imported, 0), n);
    assert.equal(results.reduce((s, r) => s + r.skipped, 0), n);
    assert.equal(Number((await db.get('SELECT COUNT(*) c FROM project WHERE batch_id=?', [batchId])).c), n);
    assert.equal(Number((await db.get('SELECT COUNT(*) c FROM project_member pm JOIN project p ON p.id=pm.project_id WHERE p.batch_id=?', [batchId])).c), n);
    const repeated = await importProjects(fs.readFileSync(b), { batchId });
    assert.equal(repeated.imported, 0); assert.equal(repeated.skipped, n); assert.equal(repeated.failed, 0);
  });

  for (const allowRecall of [false, true]) {
    await check(`2. 换组与派发竞态（allowRecall=${allowRecall}）：实时拦截或事务内收回`, async () => {
      const batchId = await makeBatch(), projectId = await addProject(batchId);
      const from = await addGroup(batchId, '原组'), to = await addGroup(batchId, '目标组');
      await linkProject(projectId, from);
      const expertId = await addExpert(`竞态专家${allowRecall}`);
      await db.run('INSERT INTO group_expert (id,group_id,expert_id,ordinal,added_at) VALUES (?,?,?,1,?)', [newId(), from, expertId, nowStr()]);
      const adapter = await initDb(), originalTx = adapter.tx;
      let injected = false;
      /* 在 moveToGroup 的写事务开始前插入一次真实派发。旧实现的负担检查已经结束，
         新实现进入事务后才读负担，因此能确定性覆盖原竞态窗口。 */
      adapter.tx = async fn => {
        if (!injected) {
          injected = true;
          /* 注入一次已提交的派发结果（任务与项目状态）。assign.mjs 另有既存未定义函数问题，
             不在本轮文件范围；这里直接构造派发落库后的同一数据库状态。 */
          await db.run(`INSERT INTO assign_task (id,batch_id,project_id,group_id,expert_id,status,assign_method,assigned_by,assigned_at,active_key,task_key)
            VALUES (?,?,?,?,?,'pending','auto',?,?,?,?)`,
          [newId(), batchId, projectId, from, expertId, adminId, nowStr(), `${projectId}:${expertId}`, `${projectId}:${expertId}:legacy:1`]);
          await db.run("UPDATE project SET status='reviewing' WHERE id=?", [projectId]);
        }
        return originalTx(fn);
      };
      let outcome;
      try {
        outcome = await moveToGroup({ fromGroupId: from, toGroupId: to, projectId, reason: '并发审计换组',
          actorId: adminId, allowRecallUnscored: allowRecall });
      } catch (e) { outcome = e; }
      finally { adapter.tx = originalTx; }
      assert.equal(injected, true);
      const tasks = await activeTasks(projectId), link = await db.get('SELECT group_id FROM project_group_link WHERE project_id=?', [projectId]);
      if (allowRecall) {
        assert.equal(outcome.moved, true); assert.equal(tasks.length, 0); assert.equal(link.group_id, to);
        assert.equal(Number((await db.get("SELECT COUNT(*) c FROM assign_task WHERE project_id=? AND status='replaced'", [projectId])).c), 1);
      } else {
        assert.equal(outcome.extra?.code, 'NEEDS_RECALL', outcome.message); assert.equal(tasks.length, 1); assert.equal(link.group_id, from);
      }
    });
  }

  await check('3. addVersion 已提交但条目未 done：崩溃重试不重复版本（含线性化字节变化）', async () => {
    const batchId = await makeBatch(), projectId = await addProject(batchId, '崩溃重试评审对象');
    const pdf = simplePdf({ title: '崩溃重试主材料', lines: ['原始字节'] });
    const folder = '并发审计学院-完成人甲';
    const pkg = zip([{ name: `${folder}/${folder}-申报书.pdf`, data: pdf }]);
    const uploadId = newId(), packageKey = `uploads/${uploadId}/package.zip`;
    await (await getStorage()).put(packageKey, pkg);
    await db.run(`INSERT INTO upload_session (id,batch_id,mode,file_name,size_bytes,chunk_size,chunk_total,package_key,status,created_at,updated_at,expires_at)
      VALUES (?,?,'materials_package',?,?,?,1,?,'merged',?,?,?)`,
    [uploadId, batchId, 'crash.zip', pkg.length, Math.max(65536, pkg.length), packageKey, nowStr(), nowStr(), '2099-12-31 23:59:59']);
    const job = await planImportJob({ batchId, uploadId, actorId: adminId });
    const item = await db.get("SELECT * FROM import_job_item WHERE job_id=? AND status='pending'", [job.id]);
    assert.ok(item);

    /* 用测试桩线性化命令追加 PDF 注释，确保输入 SHA 与落库 SHA 确实不同。 */
    const stub = path.join(TMP, 'linearize-stub.mjs');
    fs.writeFileSync(stub, "import fs from 'node:fs';const [,,,i,o]=process.argv;fs.writeFileSync(o,Buffer.concat([fs.readFileSync(i),Buffer.from('\\n% linearized audit\\n')]));\n");
    config.pdfLinearize.enabled = true;
    config.pdfLinearize.cmd = `"${process.execPath}" "${stub}"`;
    const adapter = await initDb(), originalRun = adapter.run;
    let crashed = false;
    adapter.run = async (sql, params) => {
      if (!crashed && /UPDATE import_job_item SET status='done'/.test(sql)) {
        crashed = true;
        throw new Error('SIMULATED_CRASH_AFTER_VERSION_COMMIT');
      }
      /* 连 catch 里的回队也模拟进程中断，留下真实的 doing + 已提交版本窗口。 */
      if (crashed && /status=CASE WHEN attempts/.test(sql)) throw new Error('SIMULATED_PROCESS_EXIT');
      return originalRun(sql, params);
    };
    try { await assert.rejects(advanceImportJob({ jobId: job.id, actorId: adminId, limit: 1 }), /SIMULATED/); }
    finally { adapter.run = originalRun; }
    assert.equal(crashed, true);
    const version = await db.get('SELECT * FROM material_version WHERE project_id=? AND is_current=1', [projectId]);
    assert.equal(Number((await db.get('SELECT COUNT(*) c FROM material_version WHERE project_id=?', [projectId])).c), 1);
    assert.notEqual(version.sha256, digest(pdf));
    assert.equal((await db.get('SELECT status, sha256 FROM import_job_item WHERE id=?', [item.id])).status, 'doing');
    const inputSha = (await db.get('SELECT sha256 FROM import_job_item WHERE id=?', [item.id])).sha256;
    assert.equal(inputSha, await digestAsync(pdf));

    await db.run("UPDATE import_job_item SET updated_at='2020-01-01 00:00:00' WHERE id=?", [item.id]);
    await reviveStalledJobs(30, batchId);
    assert.equal((await db.get('SELECT status FROM import_job_item WHERE id=?', [item.id])).status, 'pending');
    await advanceImportJob({ jobId: job.id, actorId: adminId, limit: 1 });
    assert.equal(Number((await db.get('SELECT COUNT(*) c FROM material_version WHERE project_id=?', [projectId])).c), 1);
    const recovered = await db.get('SELECT status, version_id, sha256 FROM import_job_item WHERE id=?', [item.id]);
    assert.equal(recovered.status, 'done'); assert.equal(recovered.version_id, version.id); assert.equal(recovered.sha256, version.sha256);
  });
} finally {
  config.pdfLinearize.enabled = false;
  await drainDb();
  await db.close();
  rmrfRetry(TMP);
}
console.log(`并发审计：通过 ${passed} / 失败 ${failed}`);
process.exit(failed ? 1 : 0);
