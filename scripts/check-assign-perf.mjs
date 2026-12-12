/**
 * 派发批量预载/写入回归：全程使用临时 SQLite 库，不读写演示库。
 * 覆盖并发幂等、回避跳过与缺口、停用专家、替换 CAS，以及 SQL 次数不随配对数线性增长。
 * 用法：node scripts/check-assign-perf.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { rmrfRetry } from './common.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-assign-perf-'));
const DB_FILE = path.join(TMP, 'review.db');
Object.assign(process.env, {
  NODE_ENV: 'local', DB_FILE,
  STORAGE_DIR: path.join(TMP, 'storage'), BACKUP_DIR: path.join(TMP, 'backups'),
  LOG_DIR: path.join(TMP, 'logs'), ENFORCE_PWD_CHANGE: 'off',
});
const raw = new DatabaseSync(DB_FILE);
raw.exec(fs.readFileSync(path.join(ROOT, 'db/schema.sqlite.sql'), 'utf8'));
const run = (sql, ...args) => raw.prepare(sql).run(...args);
const get = (sql, ...args) => raw.prepare(sql).get(...args);
const all = (sql, ...args) => raw.prepare(sql).all(...args);
const AT = '2026-01-01 00:00:00';
run("INSERT INTO account (id,login_name,name,role,password_hash,password_salt,status,created_at) VALUES ('admin','admin','管理员','admin','x','x','active',?)", AT);

let serial = 0;
function fixture(projectCount, expertCount) {
  const n = ++serial;
  const batchId = `b${n}`, groupId = `g${n}`, stageId = `s${n}`, templateId = `tpl${n}`;
  run('INSERT INTO batch (id,year,code,name,created_by,created_at) VALUES (?,?,?,?,?,?)', batchId, 2026, batchId, batchId, 'admin', AT);
  run("INSERT INTO batch_stage (id,batch_id,stage_key,name,kind,ordinal,round_no,status,created_at) VALUES (?,?,?,?,?,?,?,'active',?)",
    stageId, batchId, 'review', '评审', 'review', 1, 1, AT);
  run("INSERT INTO review_group (id,batch_id,name,stage_id,created_at) VALUES (?,?,?,?,?)", groupId, batchId, '组', stageId, AT);
  run("INSERT INTO score_template (id,batch_id,name,total_score,status,created_at) VALUES (?,?,?,?,'active',?)", templateId, batchId, '模板', 100, AT);
  run("INSERT INTO score_indicator (id,template_id,code,name,max_score,weight,sort) VALUES (?,?,?,?,?,?,?)", `ind${n}`, templateId, 'I1', '指标', 100, 1, 0);
  run("INSERT INTO grade_band (id,template_id,name,min_total,max_total,sort) VALUES (?,?,?,?,?,?)", `band${n}`, templateId, '优秀', 90, 100, 0);
  const projectIds = [], expertIds = [];
  for (let i = 0; i < projectCount; i++) {
    const id = `p${n}-${i}`;
    projectIds.push(id);
    run("INSERT INTO project (id,batch_id,recommend_seq,title,recommend_unit,status,created_at) VALUES (?,?,?,?,?,'grouped',?)",
      id, batchId, i + 1, `评审对象${i}`, `单位${i}`, AT);
    run("INSERT INTO project_group_link (id,project_id,group_id,stage_id,created_at) VALUES (?,?,?,?,?)", `link${n}-${i}`, id, groupId, stageId, AT);
    run("INSERT INTO project_member (id,project_id,ordinal,name) VALUES (?,?,?,?)", `member${n}-${i}`, id, 0, `完成人${i}`);
  }
  for (let i = 0; i < expertCount; i++) {
    const id = `e${n}-${i}`;
    expertIds.push(id);
    run("INSERT INTO account (id,login_name,name,role,password_hash,password_salt,status,created_at) VALUES (?,?,?,'expert','x','x','active',?)",
      id, `${id}login`, `专家${i}`, AT);
    run("INSERT INTO expert_profile (id,account_id,org_name,avoid_orgs,avoid_projects,created_at) VALUES (?,?,?,?,?,?)",
      `profile${n}-${i}`, id, `外部-${i}`, '[]', '[]', AT);
  }
  return { batchId, groupId, stageId, templateId, projectIds, expertIds };
}

const { db, initDb } = await import('../server/db/index.mjs');
const adapter = await initDb();
const { assignOne, assignMany, replaceTask, syncGroupTasks } = await import('../server/services/assign.mjs');
const methods = ['all', 'get', 'run'];
const originals = Object.fromEntries(methods.map(k => [k, adapter[k]]));
let sqlCount = 0;
for (const k of methods) adapter[k] = async (sql, params) => { sqlCount++; return originals[k](sql, params); };
const measured = async fn => { sqlCount = 0; const out = await fn(); return { out, sql: sqlCount }; };
let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`[OK] ${name}`);
}

try {
  await check('并发 assignOne/assignMany 幂等：每个配对仅一条任务和评分表', async () => {
    const f = fixture(2, 3);
    const results = await Promise.allSettled([
      ...Array.from({ length: 8 }, () => assignOne({ batchId: f.batchId, projectId: f.projectIds[0], expertId: f.expertIds[0], actorId: 'admin' })),
      assignMany({ batchId: f.batchId, projectIds: f.projectIds, expertIds: f.expertIds, actorId: 'admin' }),
      assignMany({ batchId: f.batchId, projectIds: f.projectIds, expertIds: f.expertIds, actorId: 'admin' }),
    ]);
    assert.equal(results.filter(x => x.status === 'fulfilled').length, 2, JSON.stringify(results.map(x => x.reason?.message || x.value)));
    assert.equal(results.filter(x => x.status === 'rejected').length, 8);
    assert.equal(get('SELECT COUNT(*) c FROM assign_task WHERE batch_id=?', f.batchId).c, 6);
    assert.equal(get('SELECT COUNT(*) c FROM review_sheet WHERE batch_id=?', f.batchId).c, 6);
    assert.equal(get('SELECT COUNT(*) c FROM avoid_check_log WHERE batch_id=?', f.batchId).c, 6); // 重复派发不重复留痕。
    assert.equal(get("SELECT COUNT(*) c FROM assign_task WHERE batch_id=? AND status<>'pending'", f.batchId).c, 0);
    assert.equal(get("SELECT COUNT(*) c FROM project WHERE batch_id=? AND status='reviewing'", f.batchId).c, 2);
  });

  await check('回避配对跳过并留痕，停用专家被拒；按组派发仍登记缺口', async () => {
    const f = fixture(2, 3);
    run('UPDATE expert_profile SET org_name=? WHERE account_id=?', '单位0', f.expertIds[2]);
    run("UPDATE account SET status='disabled' WHERE id=?", f.expertIds[1]);
    const r = await assignMany({ batchId: f.batchId, projectIds: f.projectIds, expertIds: f.expertIds, actorId: 'admin' });
    assert.deepEqual(r.counts, { done: 3, failed: 3 });
    assert(r.failed.some(x => x.expert_id === f.expertIds[2] && /回避校验未通过/.test(x.error)));
    assert(r.failed.filter(x => x.expert_id === f.expertIds[1]).every(x => /停用/.test(x.error)));
    assert.equal(get('SELECT COUNT(*) c FROM assign_task WHERE batch_id=?', f.batchId).c, 3);
    assert.equal(get('SELECT COUNT(*) c FROM assign_task WHERE project_id=? AND expert_id=?', f.projectIds[0], f.expertIds[2]).c, 0);
    assert.equal(get('SELECT COUNT(*) c FROM avoid_check_log WHERE batch_id=? AND passed=1', f.batchId).c, 1);
    run("UPDATE account SET status='active' WHERE id=?", f.expertIds[1]);
    for (const [i, id] of f.expertIds.entries()) {
      run('INSERT INTO group_expert (id,group_id,expert_id,ordinal,added_at) VALUES (?,?,?,?,?)', `ge${i}`, f.groupId, id, i, AT);
    }
    const sync = await syncGroupTasks({ groupId: f.groupId, actorId: 'admin', gate: false });
    assert.equal(sync.assigned.length, 2);
    assert.equal(sync.skipped.length, 1);
    assert.equal(sync.skipped[0].need_action, true);
    assert.equal(sync.skipped[0].gap_status, 'pending');
    assert.equal(get("SELECT COUNT(*) c FROM assign_gap WHERE batch_id=? AND status='pending'", f.batchId).c, 1);
    const again = await syncGroupTasks({ groupId: f.groupId, actorId: 'admin', gate: false });
    assert.equal(again.assigned.length, 0);
    assert.equal(get('SELECT COUNT(*) c FROM assign_gap WHERE batch_id=?', f.batchId).c, 1);
  });

  await check('并发替换保持 CAS：旧任务仅关闭一次，始终只有一条生效任务', async () => {
    const f = fixture(1, 3);
    const old = await assignOne({ batchId: f.batchId, projectId: f.projectIds[0], expertId: f.expertIds[0], actorId: 'admin' });
    const rs = await Promise.allSettled([1, 2].map(i => replaceTask({ taskId: old.task_id,
      newExpertId: f.expertIds[i], reason: `替换${i}`, actorId: 'admin' })));
    assert.equal(rs.filter(x => x.status === 'fulfilled').length, 1);
    assert.equal(rs.filter(x => x.status === 'rejected').length, 1);
    assert.equal(get("SELECT COUNT(*) c FROM assign_task WHERE batch_id=? AND active_key IS NOT NULL", f.batchId).c, 1);
    assert.equal(get("SELECT COUNT(*) c FROM assign_task WHERE batch_id=? AND status='replaced' AND active_key IS NULL", f.batchId).c, 1);
    assert.equal(get('SELECT COUNT(*) c FROM review_sheet WHERE batch_id=?', f.batchId).c, 2);
  });

  await check('相同项目数下评委由 3 增至 15，SQL 次数不随配对数增长', async () => {
    const experts15 = fixture(6, 15);
    const small = fixture(6, 3);
    const a = await measured(() => assignMany({ batchId: small.batchId, projectIds: small.projectIds, expertIds: small.expertIds, actorId: 'admin' }));
    const b = await measured(() => assignMany({ batchId: experts15.batchId, projectIds: experts15.projectIds, expertIds: experts15.expertIds.slice(0, 3), actorId: 'admin' }));
    const c = await measured(() => assignMany({ batchId: experts15.batchId, projectIds: experts15.projectIds, expertIds: experts15.expertIds, actorId: 'admin' }));
    assert.equal(a.out.done.length, 18);
    assert.equal(b.out.done.length, 18);
    assert.equal(c.out.done.length, 72); // 前 18 对已在同夹具中派发，本次只新增剩余配对。
    assert.equal(a.sql, b.sql);
    assert(c.sql <= b.sql + 2, `${b.sql} → ${c.sql}`);
    console.log(`  SQL 计数：6×3=${a.sql}，6×3（复用夹具）=${b.sql}，6×15=${c.sql}`);
  });

  await check('200 项 × 15 评委实测：3000 对批量派发，SQL 数远离线性', async () => {
    const f = fixture(200, 15);
    const { out, sql } = await measured(() => assignMany({ batchId: f.batchId, projectIds: f.projectIds, expertIds: f.expertIds, actorId: 'admin', method: 'auto' }));
    assert.equal(out.done.length, 3000);
    assert.equal(out.failed.length, 0);
    assert.equal(get('SELECT COUNT(*) c FROM assign_task WHERE batch_id=?', f.batchId).c, 3000);
    assert.equal(get('SELECT COUNT(*) c FROM review_sheet WHERE batch_id=?', f.batchId).c, 3000);
    assert(sql < 1000, `SQL=${sql}`);
    const hashes = get('SELECT COUNT(DISTINCT template_hash) c FROM review_sheet WHERE batch_id=?', f.batchId).c;
    assert.equal(hashes, 1);
    console.log(`  SQL 计数：200×15=${sql}（任务/评分表/留痕均批量写入）`);
  });
} finally {
  for (const k of methods) adapter[k] = originals[k];
  await db.close();
  raw.close();
  rmrfRetry(TMP);
}
console.log(`派发性能回归：${passed}/5 项通过`);
