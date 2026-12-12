/**
 * 查询性能回归：全新临时 SQLite 库 + 真实 Express 路由，不读写演示库。
 * 覆盖索引、材料批量查询常数化、审计有界轨迹与可用筛选选项。
 * 用法：node scripts/check-query-perf.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-query-perf-'));
const dbFile = path.join(tmp, 'review.db');
process.env.NODE_ENV = 'local';
process.env.DB_FILE = dbFile;
process.env.STORAGE_DIR = path.join(tmp, 'storage');
process.env.BACKUP_DIR = path.join(tmp, 'backups');
process.env.LOG_DIR = path.join(tmp, 'logs');
process.env.ENFORCE_PWD_CHANGE = 'off';

let passed = 0;
const checks = [];
const ok = (name, fn) => checks.push([name, fn]);
const raw = new DatabaseSync(dbFile);
raw.exec(fs.readFileSync(path.join(ROOT, 'db/schema.sqlite.sql'), 'utf8'));

ok('SQLite 临时库存在项目排序与项目联接索引，查询计划可用且不额外排序', () => {
  const indexes = raw.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name IN ('project','project_group_link')").all();
  const project = indexes.find(x => x.name === 'idx_project_batch_seq');
  const link = indexes.find(x => x.name === 'idx_link_project');
  assert(project && /batch_id,\s*recommend_seq,\s*id/i.test(project.sql));
  assert(link && /\(\s*project_id\s*\)/i.test(link.sql));
  const plan = raw.prepare('EXPLAIN QUERY PLAN SELECT id FROM project WHERE batch_id = ? ORDER BY recommend_seq, id').all('b1');
  assert(plan.some(x => x.detail.includes('idx_project_batch_seq')));
  assert(!plan.some(x => /TEMP B-TREE/i.test(x.detail)));
});

ok('SQLite schema 保留项目排序与项目联接索引定义', () => {
  const schema = fs.readFileSync(path.join(ROOT, 'db/schema.sqlite.sql'), 'utf8');
  assert.match(schema, /CREATE INDEX IF NOT EXISTS idx_project_batch_seq ON project\(batch_id,\s*recommend_seq,\s*id\)/);
  assert.match(schema, /CREATE INDEX IF NOT EXISTS idx_link_project ON project_group_link\(project_id\)/);
});

const insert = (sql, ...args) => raw.prepare(sql).run(...args);
insert("INSERT INTO account (id,login_name,name,role,password_hash,password_salt,status,created_at) VALUES ('admin','admin','管理员','admin','x','x','active','2026-01-01')");
insert("INSERT INTO account (id,login_name,name,role,password_hash,password_salt,status,created_at) VALUES ('dept','dept','部门管理员','department_admin','x','x','active','2026-01-01')");
insert("INSERT INTO batch (id,year,code,name,created_by,created_at) VALUES ('b1',2026,'B1','测试届次','admin','2026-01-01')");
insert("INSERT INTO batch (id,year,code,name,created_by,created_at) VALUES ('b2',2026,'B2','另一届次','admin','2026-01-01')");
insert("UPDATE batch SET effective_config_json='{\"meta\":{\"name\":\"测试\"},\"materials\":[],\"scoring\":{}}' WHERE id='b1'");
insert("INSERT INTO batch_manager (batch_id,account_id,created_at) VALUES ('b1','dept','2026-01-01')");
insert("INSERT INTO project (id,batch_id,recommend_seq,title,created_at) VALUES ('p1','b1',1,'评审对象一','2026-01-01')");
insert("INSERT INTO project (id,batch_id,recommend_seq,title,created_at) VALUES ('p2','b2',1,'评审对象二','2026-01-01')");

const addMaterial = (id, projectId, name, status = 'active') => insert(
  'INSERT INTO material (id,project_id,kind,name,sort,status,created_at) VALUES (?,?,?,?,?,?,?)',
  id, projectId, 'application', name, 0, status, '2026-01-01');
const addVersion = (id, materialId, projectId, verNo, current) => insert(
  'INSERT INTO material_version (id,material_id,project_id,ver_no,storage_key,file_name,ext,sha256,is_current,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  id, materialId, projectId, verNo, `key/${id}`, `${id}.pdf`, 'pdf', 'x'.repeat(64), current, `2026-01-${String(verNo).padStart(2, '0')}`);
addMaterial('m1', 'p1', '主材料');
addMaterial('m2', 'p1', '附件');
addMaterial('m3', 'p1', '已移除', 'removed');
addMaterial('m4', 'p2', '跨项目材料');
addVersion('v11', 'm1', 'p1', 1, 0);
addVersion('v12', 'm1', 'p1', 2, 1);
addVersion('v21', 'm2', 'p1', 1, 1);
addVersion('v31', 'm3', 'p1', 1, 1);
addVersion('v41', 'm4', 'p2', 1, 1);

const { db, initDb } = await import('../server/db/index.mjs');
const adapter = await initDb();
const express = (await import('express')).default;
const materialRouter = (await import('../server/modules/material.routes.mjs')).default;
const auditRouter = (await import('../server/modules/audit.routes.mjs')).default;
const app = express();
app.use((req, _res, next) => {
  req.account = req.get('x-test-role') === 'dept'
    ? { id: 'dept', role: 'department_admin', name: '部门管理员' }
    : { id: 'admin', role: 'admin', name: '管理员' };
  next();
});
app.use('/api/materials', materialRouter);
app.use('/api/audit', auditRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (url, role = '') => {
  const res = await fetch(base + url, { headers: role ? { 'x-test-role': role } : {} });
  const data = await res.json();
  assert.equal(res.status, 200, `${url}: ${res.status} ${JSON.stringify(data)}`);
  return data;
};

/* 用逐材料查询独立计算旧接口期望值，避免把新实现复制成测试基线。 */
const expectedMaterials = async () => {
  const mats = await db.all('SELECT * FROM material WHERE project_id = ? ORDER BY sort, name', ['p1']);
  for (const m of mats) {
    m.versions = await db.all('SELECT * FROM material_version WHERE material_id = ? ORDER BY ver_no DESC', [m.id]);
    m.current = m.versions.find(v => v.is_current) || null;
  }
  return mats;
};
const originalAll = adapter.all;
let materialSqlCount = 0;
adapter.all = async (sql, params) => {
  if (/\bFROM\s+material(?:_version)?\b/i.test(sql)) materialSqlCount++;
  return originalAll(sql, params);
};

ok('材料列表两条批量 SQL，响应与原逐条算法完全一致', async () => {
    const expected = await expectedMaterials();
    materialSqlCount = 0;
    const data = await get('/api/materials?project_id=p1');
    assert.equal(materialSqlCount, 2);
    assert.deepEqual(data.materials, expected);
    assert.equal(data.materials.length, 3);
    assert.equal(data.materials.find(m => m.id === 'm1').versions.length, 2);
  });

  ok('材料数从 3 增至 30 后 SQL 次数仍为 2，历史版本完整返回', async () => {
    await db.tx(async tx => {
      for (let i = 0; i < 27; i++) {
        const id = `bulk-m${i}`;
        await tx.run('INSERT INTO material (id,project_id,kind,name,sort,status,created_at) VALUES (?,?,?,?,?,?,?)',
          [id, 'p1', 'annex', `批量附件${i}`, i, 'active', '2026-01-01']);
        for (let n = 1; n <= 3; n++) await tx.run(
          'INSERT INTO material_version (id,material_id,project_id,ver_no,storage_key,file_name,ext,sha256,is_current,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [`${id}-v${n}`, id, 'p1', n, `key/${id}-v${n}`, `${id}-v${n}.pdf`, 'pdf', 'x'.repeat(64), n === 3 ? 1 : 0, '2026-01-01']);
      }
    });
    materialSqlCount = 0;
    const data = await get('/api/materials?project_id=p1');
    assert.equal(materialSqlCount, 2);
    assert.equal(data.materials.length, 30);
    assert.equal(data.materials.reduce((n, m) => n + m.versions.length, 0), 85);
  });
/* 计数探针保留到用例执行；下一段探针会基于它继续计数。 */

await db.tx(async tx => {
  for (let i = 0; i < 5105; i++) {
    await tx.run('INSERT INTO audit_log (id,batch_id,actor_id,actor_role,action,object_type,object_id,detail_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      [`a${String(i).padStart(5, '0')}`, 'b1', 'admin', 'admin', i === 5104 ? 'new.action' : 'bulk.action',
        'project', 'p1', '{}', `2026-02-01 00:${String(i % 60).padStart(2, '0')}:${String(Math.floor(i / 60) % 60).padStart(2, '0')}`]);
  }
  await tx.run("INSERT INTO audit_log (id,batch_id,actor_id,action,object_type,object_id,detail_json,created_at) VALUES ('legacy','b1','admin','legacy.action','project','p1','{}','2025-01-01')");
  await tx.run("INSERT INTO audit_log (id,batch_id,actor_id,action,object_type,object_id,detail_json,created_at) VALUES ('secret','b2','admin','other.secret','project','p2','{}','2026-12-01')");
});

ok('审计对象轨迹默认最多 200 条，分页可遍历且单页上限 500', async () => {
  const first = await get('/api/audit/trace/project/p1');
  assert.equal(first.trace.length, 200);
  assert.equal(first.total, 5106);
  assert.equal(first.page, 1);
  assert.equal(first.size, 200);
  assert(first.trace[0].created_at <= first.trace.at(-1).created_at);
  const capped = await get('/api/audit/trace/project/p1?page=2&size=999');
  assert.equal(capped.trace.length, 500);
  assert.equal(capped.size, 500);
  const last = await get('/api/audit/trace/project/p1?page=11&size=500');
  assert.equal(last.trace.length, 106);
});

const originalAuditAll = adapter.all;
let actionSqlCount = 0;
adapter.all = async (sql, params) => {
  if (/\bFROM\s+audit_log\b/i.test(sql)) actionSqlCount++;
  return originalAuditAll(sql, params);
};
ok('筛选选项来自最近 5000 条，字段兼容且短 TTL 缓存命中', async () => {
    actionSqlCount = 0;
    const first = await get('/api/audit/actions');
    assert.equal(actionSqlCount, 1);
    assert.deepEqual(Object.keys(first).filter(k => k !== 'ok').sort(), ['actions', 'actors', 'object_types']);
    assert(first.actions.includes('new.action'));
    assert(first.actions.includes('bulk.action'));
    assert(!first.actions.includes('legacy.action'));
    assert(first.actions.includes('other.secret')); // 超级管理员可见另一届次。
    assert.equal(first.actors.length, 1);
    actionSqlCount = 0;
    await get('/api/audit/actions');
    assert.equal(actionSqlCount, 0);
  });

  ok('部门管理员筛选与轨迹均限定管辖届次，不泄露其他届次选项', async () => {
    const options = await get('/api/audit/actions', 'dept');
    assert(options.actions.includes('new.action'));
    assert(!options.actions.includes('other.secret'));
    const trace = await get('/api/audit/trace/project/p1', 'dept');
    assert.equal(trace.total, 5106);
    const logs = await get('/api/audit?batch_id=b1&action=new.action', 'dept');
    assert.equal(logs.total, 1);
    assert.equal(logs.logs[0].action, 'new.action');
  });
/* 探针保留到全部用例结束。 */

try {
  for (const [name, fn] of checks) {
    try { await fn(); passed++; console.log(`[OK] ${name}`); }
    catch (e) { console.error(`[FAIL] ${name}\n${e.stack}`); process.exitCode = 1; }
  }
} finally {
  await new Promise(resolve => server.close(resolve));
  await db.close();
  raw.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`查询性能回归：${passed}/${checks.length} 项通过`);
