/** RSI 第 2 轮工作流闭环：整届终态快照、回退原因、组锁提示与重叠锁原子解锁。 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-rsi2-workflow-'));
process.env.NODE_ENV = 'local';
process.env.ALLOW_UNSAFE_NODE = '1';
process.env.DB_FILE = path.join(TMP, 'workflow.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUDIT_FALLBACK_FILE = path.join(TMP, 'audit-fallback.jsonl');
process.env.ERROR_LOG_FILE = path.join(TMP, 'errors.log');
process.env.AUTH_SECRET = 'rsi2-workflow-test-secret';

const { createApp } = await import('../server/app.mjs');
const { migrate, db, drainDb } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { lockSnapshot, unlockSnapshot } = await import('../server/services/summary.mjs');
const { flushAudit } = await import('../server/lib/audit.mjs');
const { isRollback, projNext } = await import('../web/js/domain.js');
const cfg = (await import('../server/config.mjs')).default;
assert.ok(path.resolve(cfg.db.file).startsWith(path.resolve(TMP)), '测试库必须位于临时目录');
assert.ok(path.resolve(cfg.storage.dir).startsWith(path.resolve(TMP)), '测试存储必须位于临时目录');

let passed = 0, failed = 0, seq = 0;
const id = prefix => `${prefix}-${++seq}`;
const now = '2026-01-01 00:00:00';
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
async function makeBatch(status = 'reviewing') {
  const batchId = id('batch');
  await db.run('INSERT INTO batch (id,year,code,name,level,status,review_end,created_at) VALUES (?,?,?,?,?,?,?,?)',
    [batchId, 2026, batchId, `工作流测试${seq}`, '校级', status, '2099-12-31 23:59:59', now]);
  return batchId;
}
async function makeProject(batchId, status = 'done') {
  const projectId = id('project');
  await db.run('INSERT INTO project (id,batch_id,title,status,created_at) VALUES (?,?,?,?,?)', [projectId, batchId, `评审对象${seq}`, status, now]);
  return projectId;
}
async function makeGroup(batchId, stageId = null) {
  const groupId = id('group');
  await db.run('INSERT INTO review_group (id,batch_id,name,stage_id,created_at) VALUES (?,?,?,?,?)', [groupId, batchId, `评审组${seq}`, stageId, now]);
  return groupId;
}
async function makeStage(batchId, ordinal, status = 'completed') {
  const stageId = id('stage');
  await db.run('INSERT INTO batch_stage (id,batch_id,stage_key,name,kind,ordinal,status,created_at) VALUES (?,?,?,?,?,?,?,?)',
    [stageId, batchId, stageId, `阶段${ordinal}`, 'review', ordinal, status, now]);
  return stageId;
}
async function linkProject(projectId, groupId, stageId = null) {
  await db.run('INSERT INTO project_group_link (id,project_id,group_id,stage_id,created_at) VALUES (?,?,?,?,?)',
    [id('link'), projectId, groupId, stageId, now]);
}
async function makeSnapshot(batchId, projectIds, { groupId = null, stageId = null, locked = 1 } = {}) {
  const snapshotId = id('snapshot');
  const prior = await db.get("SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id=? AND COALESCE(group_id,'')=? AND COALESCE(stage_id,'')=?",
    [batchId, groupId || '', stageId || '']);
  await db.run(`INSERT INTO summary_snapshot (id,batch_id,group_id,stage_id,seq_no,locked,locked_at,row_count,calc_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, [snapshotId, batchId, groupId, stageId, Number(prior?.c || 0) + 1, locked, locked ? now : null, projectIds.length, now]);
  for (const projectId of projectIds) {
    await db.run('INSERT INTO summary_row (id,snapshot_id,project_id,detail_json,result_json) VALUES (?,?,?,?,?)',
      [id('row'), snapshotId, projectId, '{}', '{}']);
  }
  return snapshotId;
}
const batchStatus = batchId => db.get('SELECT status FROM batch WHERE id=?', [batchId]);
const projectStatus = projectId => db.get('SELECT status FROM project WHERE id=?', [projectId]);

const app = await createApp();
await migrate();
await bootstrap();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const base = `http://127.0.0.1:${server.address().port}`;
let cookie = '';
async function call(method, url, body) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  for (const value of res.headers.getSetCookie?.() || []) cookie = value.split(';')[0];
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const post = (url, body) => call('POST', url, body);

/* 前端函数直接从源文件提取执行，避免为三个回调引入整套浏览器依赖。 */
function fakeNode(type, props = {}, children = []) {
  const listeners = {};
  const node = {
    type, props, children, value: props.value ?? '', hidden: false, disabled: false, required: false,
    addEventListener(name, fn) { listeners[name] = fn; },
    dispatch(name) { listeners[name]?.({ target: node }); },
    closest() { return type === 'textarea' ? node.cell : null; },
  };
  if (type === 'textarea') node.cell = { hidden: false };
  if (type === 'select') {
    const selected = children.find(x => x.props.selected) || children[0];
    node.value = selected?.props.value ?? '';
  }
  return node;
}
const fakeH = (type, props, ...children) => fakeNode(type, props, children);
function loadViewFunction(file, start, end, args) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const from = src.indexOf(start), to = src.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `找不到前端函数 ${start}`);
  return new Function(...args, `return (${src.slice(from, to)});`);
}

try {
  const login = await post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
  assert.equal(login.status, 200, '管理员登录失败');

  test('未分组开启评审返回稳定 force 码，其他 409 不提供 force', async () => {
    const batchId = await makeBatch('draft');
    await makeProject(batchId, 'imported');
    await db.run("INSERT INTO score_template (id,batch_id,name,total_score,status,created_at) VALUES (?,?,?,?,?,?)",
      [id('tpl'), batchId, '测试表', 100, 'active', now]);
    const blocked = await post(`/api/batches/${batchId}/status`, { to: 'reviewing' });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.error, 'NEEDS_FORCE_REVIEW');
    assert.equal((await batchStatus(batchId)).status, 'draft');
    const forced = await post(`/api/batches/${batchId}/status`, { to: 'reviewing', force: true });
    assert.equal(forced.status, 200);
    const noSnapshot = await post(`/api/batches/${batchId}/status`, { to: 'summarized', force: true });
    assert.equal(noSnapshot.status, 409);
    assert.equal(noSnapshot.data.error, 'CONFLICT');
    assert.equal((await batchStatus(batchId)).status, 'reviewing');
  });

  test('组快照与中间阶段快照均不能汇总或归档，force 也不能绕过', async () => {
    const batchId = await makeBatch();
    const projects = [await makeProject(batchId), await makeProject(batchId)];
    const groupId = await makeGroup(batchId);
    await makeSnapshot(batchId, [projects[0]], { groupId });
    const grouped = await post(`/api/batches/${batchId}/status`, { to: 'summarized', force: true });
    assert.equal(grouped.status, 409);
    assert.equal(grouped.data.error, 'CONFLICT');
    assert.equal((await batchStatus(batchId)).status, 'reviewing');
    await db.run("UPDATE batch SET status='summarized' WHERE id=?", [batchId]);
    const groupArchived = await post(`/api/batches/${batchId}/status`, { to: 'archived', force: true });
    assert.equal(groupArchived.status, 409);
    assert.equal(groupArchived.data.error, 'CONFLICT');
    assert.equal((await batchStatus(batchId)).status, 'summarized');
    await db.run("UPDATE batch SET status='reviewing' WHERE id=?", [batchId]);
    await db.run('DELETE FROM summary_snapshot WHERE batch_id=?', [batchId]);
    const s1 = await makeStage(batchId, 1), s2 = await makeStage(batchId, 2);
    await makeSnapshot(batchId, projects, { stageId: s1 });
    assert.equal((await post(`/api/batches/${batchId}/status`, { to: 'summarized', force: true })).status, 409);
    await db.run('DELETE FROM summary_snapshot WHERE batch_id=?', [batchId]);
    await makeSnapshot(batchId, projects); // 有阶段的届次不允许无阶段 legacy 快照冒充终态
    assert.equal((await post(`/api/batches/${batchId}/status`, { to: 'summarized', force: true })).status, 409);
    await db.run("UPDATE batch SET status='summarized' WHERE id=?", [batchId]);
    assert.equal((await post(`/api/batches/${batchId}/status`, { to: 'archived', force: true })).status, 409);
    assert.equal((await batchStatus(batchId)).status, 'summarized');
    assert.notEqual(s1, s2);
  });

  test('最后阶段整届锁定快照可先汇总再归档', async () => {
    const batchId = await makeBatch();
    const projects = [await makeProject(batchId), await makeProject(batchId)];
    await makeStage(batchId, 1, 'skipped');
    const last = await makeStage(batchId, 2, 'completed');
    const groupId = await makeGroup(batchId, last);
    for (const projectId of projects) await linkProject(projectId, groupId, last);
    await makeSnapshot(batchId, projects, { stageId: last });
    assert.equal((await post(`/api/batches/${batchId}/status`, { to: 'summarized' })).status, 200);
    assert.equal((await batchStatus(batchId)).status, 'summarized');
    assert.equal((await post(`/api/batches/${batchId}/status`, { to: 'archived' })).status, 200);
    assert.equal((await batchStatus(batchId)).status, 'archived');
  });

  test('legacy 无阶段整届快照仍可归档，但必须 group_id IS NULL', async () => {
    const batchId = await makeBatch();
    const projects = [await makeProject(batchId)];
    const groupId = await makeGroup(batchId);
    await makeSnapshot(batchId, projects, { groupId });
    await db.run("UPDATE batch SET status='summarized' WHERE id=?", [batchId]);
    assert.equal((await post(`/api/batches/${batchId}/status`, { to: 'archived', force: true })).status, 409);
    await db.run('DELETE FROM summary_snapshot WHERE batch_id=?', [batchId]);
    await db.run("UPDATE batch SET status='reviewing' WHERE id=?", [batchId]);
    await makeSnapshot(batchId, projects);
    assert.equal((await post(`/api/batches/${batchId}/status`, { to: 'summarized' })).status, 200);
    const archived = await post(`/api/batches/${batchId}/status`, { to: 'archived' });
    assert.equal(archived.status, 200, JSON.stringify(archived));
  });

  test('项目合法回退必须带 reason，带原因后成功', async () => {
    const batchId = await makeBatch();
    const projectId = await makeProject(batchId, 'done');
    const missing = await post(`/api/projects/${projectId}/status`, { to: 'reviewing' });
    assert.equal(missing.status, 409);
    assert.match(missing.data.message, /原因/);
    assert.equal((await projectStatus(projectId)).status, 'done');
    const moved = await post(`/api/projects/${projectId}/status`, { to: 'reviewing', reason: '补充评委后重新评审' });
    assert.equal(moved.status, 200);
    assert.equal((await projectStatus(projectId)).status, 'reviewing');
  });

  test('组锁返回 whole_batch=false 与范围说明，不推进届次', async () => {
    const batchId = await makeBatch();
    const projectId = await makeProject(batchId, 'done');
    const groupId = await makeGroup(batchId);
    const snapshotId = await makeSnapshot(batchId, [projectId], { groupId, locked: 0 });
    const locked = await lockSnapshot({ snapshotId, actorId: null });
    assert.equal(locked.whole_batch, false);
    assert.match(locked.scope_note, /组快照/);
    assert.equal((await batchStatus(batchId)).status, 'reviewing');
    assert.equal((await projectStatus(projectId)).status, 'summarized');
    const unlocked = await unlockSnapshot({ snapshotId, reason: '组锁提示回归', actorId: null });
    assert.equal(unlocked.affected, 1);
    assert.equal((await projectStatus(projectId)).status, 'done');
  });

  test('重叠锁定快照整项拒绝解锁，快照、项目和届次状态均不变', async () => {
    const batchId = await makeBatch('summarized');
    const projects = [await makeProject(batchId, 'summarized'), await makeProject(batchId, 'summarized')];
    const whole = await makeSnapshot(batchId, projects);
    const groupId = await makeGroup(batchId);
    const groupSnap = await makeSnapshot(batchId, [projects[0]], { groupId });
    const third = await makeSnapshot(batchId, [projects[0]], { groupId, locked: 0 });
    const lockOverlap = await lockSnapshot({ snapshotId: third, actorId: null }).catch(e => e);
    assert.equal(lockOverlap.status, 409);
    assert.equal(lockOverlap.extra.code, 'SNAPSHOT_OVERLAP_LOCKED');
    assert.equal((await db.get('SELECT locked FROM summary_snapshot WHERE id=?', [third])).locked, 0);
    const error = await unlockSnapshot({ snapshotId: whole, reason: '尝试重算', actorId: null }).catch(e => e);
    assert.equal(error.status, 409);
    assert.equal(error.extra.code, 'SNAPSHOT_OVERLAP_LOCKED');
    assert.equal(error.extra.overlapping_snapshot_id, groupSnap);
    assert.equal((await db.get('SELECT locked FROM summary_snapshot WHERE id=?', [whole])).locked, 1);
    assert.equal((await db.get('SELECT locked FROM summary_snapshot WHERE id=?', [groupSnap])).locked, 1);
    assert.equal((await batchStatus(batchId)).status, 'summarized');
    for (const projectId of projects) assert.equal((await projectStatus(projectId)).status, 'summarized');
  });

  test('前端评审对象状态弹层按 isRollback 显示并提交必填原因', async () => {
    let captured, payload;
    const makeMoveStatus = await loadViewFunction('web/js/views/projects.js', 'async function moveStatus', '\nasync function removeProject', [
      'statusOpening', 'api', 'h', 'note', 'toast', 'toastOk', 'toastErr', 'modal', 'formModal', 'PROJ_LABEL', 'projNext', 'isRollback', 'listOf',
    ]);
    const moveStatus = makeMoveStatus(false, {
      get: async () => ({ tasks: [], materials: [], group: null }),
      post: async (_url, body) => { payload = body; },
    }, fakeH, fakeH, () => {}, () => {}, () => {}, () => {}, opts => { captured = opts; return { close() {} }; },
    { imported: '已导入', grouped: '已分组', reviewing: '评审中', done: '已完成', summarized: '已汇总' }, projNext, isRollback, v => Array.isArray(v) ? v : []);
    await moveStatus({}, { id: 'p1', title: '测试评审对象', status: 'done' }, () => {});
    const target = captured.fields[0].node, reason = captured.fields[1].node;
    assert.equal(reason.cell.hidden, true);
    target.value = 'reviewing'; target.dispatch('change');
    assert.equal(reason.cell.hidden, false);
    assert.equal(reason.required, true);
    await assert.rejects(captured.onSubmit({ to: 'reviewing', reason: '   ' }), /原因/);
    await captured.onSubmit({ to: 'reviewing', reason: '评委调整' });
    assert.deepEqual(payload, { to: 'reviewing', reason: '评委调整' });
    target.value = 'summarized'; target.dispatch('change');
    assert.equal(reason.cell.hidden, true);
    await captured.onSubmit({ to: 'summarized', reason: '' });
    assert.deepEqual(payload, { to: 'summarized' });
    assert.equal(isRollback('project_status', 'done', 'reviewing'), true);
  });

  test('前端仅对 NEEDS_FORCE_REVIEW 提供 force', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'web/js/views/batches.js'), 'utf8');
    let form;
    const makeAdvance = await loadViewFunction('web/js/views/batches.js', '  function advance(b) {', '\n  /* ---------------- 删除届次', [
      'nextOf', 'statusLabel', 'formModal', 'api', 'toastOk', 'toastErr', 'confirmBox', 'ctx',
    ]);
    const run = makeAdvance(() => ['reviewing'], s => s, opts => { form = opts; }, {
      idem: async (_url, body) => { if (!body.force) throw Object.assign(new Error('缺终态快照'), { status: 409, code: 'CONFLICT' }); },
    }, () => {}, () => {}, async () => true, { reload() {} });
    run({ id: 'b1', name: '测试届次', status: 'draft' });
    await assert.rejects(form.onSubmit({ to: 'reviewing' }), /缺终态快照/);
    assert.match(src, /e\.status === 409 && e\.code === 'NEEDS_FORCE_REVIEW'/);

    let forced = 0, confirmations = 0;
    const forceForm = {};
    const makeForceAdvance = await loadViewFunction('web/js/views/batches.js', '  function advance(b) {', '\n  /* ---------------- 删除届次', [
      'nextOf', 'statusLabel', 'formModal', 'api', 'toastOk', 'toastErr', 'confirmBox', 'ctx',
    ]);
    const runForce = makeForceAdvance(() => ['reviewing'], s => s, opts => Object.assign(forceForm, opts), {
      idem: async (_url, body) => { if (body.force) forced++; else throw Object.assign(new Error('未分组'), { status: 409, code: 'NEEDS_FORCE_REVIEW' }); },
    }, () => {}, () => {}, async () => { confirmations++; return true; }, { reload() {} });
    runForce({ id: 'b1', name: '测试届次', status: 'draft' });
    await forceForm.onSubmit({ to: 'reviewing' });
    assert.equal(confirmations, 1);
    assert.equal(forced, 1);
  });

  test('前端组锁确认与成功提示均使用范围字段，不误报整届推进', async () => {
    let confirmation, response, success = '', warning = '';
    const makeLock = await loadViewFunction('web/js/views/summary.js', '  async function lock(s) {', '\n  function unlock(s)', [
      'groups', 'confirmBox', 'api', 'toastOk', 'toast', 'loadSnapshots',
    ]);
    const lock = makeLock([{ id: 'g1', name: '甲组' }], async opts => { confirmation = opts; return true; }, {
      post: async () => response,
    }, text => { success = text; }, text => { warning = text; }, async () => {});
    response = { affected: 1, whole_batch: false, scope_note: '本次锁定的是组快照，届次状态未推进。' };
    await lock({ id: 's1', seq_no: 1, group_id: 'g1' });
    assert.match(confirmation.detail, /不会把届次推进/);
    assert.equal(success, '');
    assert.match(warning, /组快照/);
    response = { affected: 2, whole_batch: true, scope_note: null };
    await lock({ id: 's2', seq_no: 2, group_id: null });
    assert.match(success, /届次已推进/);
  });

  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log(`  ✔ ${name}`); }
    catch (error) { failed++; console.error(`  ✗ ${name}\n    ${error.stack || error}`); }
  }
} finally {
  await new Promise(resolve => server.close(resolve));
  await flushAudit().catch(() => {});
  await drainDb().catch(() => {});
  await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});
}

console.log(`\nRSI-2 workflow: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
