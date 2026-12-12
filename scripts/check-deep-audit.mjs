/** 深审回归：指定阶段汇总、分页溢出与 loadSheet 删除竞态。仅使用临时 SQLite 库。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-deep-audit-'));
process.env.NODE_ENV = 'local';
process.env.ALLOW_UNSAFE_NODE = '1';
process.env.DB_FILE = path.join(TMP, 'audit.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'deep-audit-test-secret';
process.env.PORT = String(19700 + process.pid % 200);

const { createApp } = await import('../server/app.mjs');
const { initDb, migrate, db, drainDb, closeForSwap } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { hashPassword } = await import('../server/lib/auth.mjs');
const { bindBatchToType } = await import('../server/services/review-type.mjs');
const cfg = (await import('../server/config.mjs')).default;
assert(path.resolve(cfg.db.file).startsWith(path.resolve(TMP)), '测试库必须位于临时目录');
assert(path.resolve(cfg.storage.dir).startsWith(path.resolve(TMP)), '测试存储必须位于临时目录');

await initDb();
await migrate();
await bootstrap();
const app = await createApp();
const server = app.listen(Number(process.env.PORT));
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const BASE = `http://127.0.0.1:${process.env.PORT}`;
let passed = 0;
const ok = (name, condition, detail = '') => {
  assert(condition, `${name}${detail ? '：' + detail : ''}`);
  passed++;
  console.log(`  ✔ ${name}`);
};
function client() {
  let cookie = '';
  const call = async (method, url, body) => {
    const headers = { ...(cookie ? { Cookie: cookie } : {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(BASE + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const value of res.headers.getSetCookie?.() || []) cookie = value.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  return { get: url => call('GET', url), post: (url, body) => call('POST', url, body) };
}
const admin = client();
const login = await admin.post('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });
assert.equal(login.status, 200, '管理员登录失败');
const id = prefix => prefix + Math.random().toString(16).slice(2, 18);
const now = '2026-11-10 10:00:00';
const insertTask = async ({ batchId, projectId, groupId, expertId, stageId, templateId, score, seq }) => {
  const taskId = id('task-');
  const sheetId = id('sheet-');
  const activeKey = stageId ? `${projectId}:${expertId}:${stageId}` : `${projectId}:${expertId}`;
  await db.run(`INSERT INTO assign_task (id,batch_id,project_id,group_id,expert_id,status,assigned_at,active_key,stage_id,round_no,task_key)
    VALUES (?,?,?,?,?,'submitted',?,?,?,1,?)`, [taskId, batchId, projectId, groupId, expertId, now, activeKey, stageId, activeKey]);
  await db.run(`INSERT INTO review_sheet (id,task_id,batch_id,project_id,expert_id,template_id,submit_count,updated_at,stage_id)
    VALUES (?,?,?,?,?,?,1,?,?)`, [sheetId, taskId, batchId, projectId, expertId, templateId, now, stageId]);
  const subId = id('sub-');
  await db.run(`INSERT INTO review_submission (id,sheet_id,task_id,project_id,expert_id,batch_id,ver_no,total_score,status,current_key,submitted_at,stage_id)
    VALUES (?,?,?,?,?,?,1,?,'current',?,?,?)`, [subId, sheetId, taskId, projectId, expertId, batchId, score, sheetId, now, stageId]);
  await db.run('UPDATE review_sheet SET cur_sub_id=? WHERE id=?', [subId, sheetId]);
  return { taskId, sheetId, subId, seq };
};
async function fixture({ staged = true } = {}) {
  const batchId = id('batch-');
  await db.run(`INSERT INTO batch (id,year,code,name,status,review_start,review_end,created_at,workflow_mode)
    VALUES (?,2033,?,?,'reviewing','2020-01-01 00:00','2099-12-31 23:59',?,?)`,
  [batchId, id('CODE'), '深审临时届次', now, staged ? 'stage' : 'legacy']);
  await bindBatchToType(batchId, 'teaching_award', 1, { workflow: { mode: staged ? 'stage' : 'legacy' } });
  if (staged) await db.run('DELETE FROM batch_stage WHERE batch_id=?', [batchId]);
  const projectId = id('project-');
  await db.run("INSERT INTO project (id,batch_id,recommend_seq,title,status,created_at) VALUES (?,?,1,'深审评审对象','reviewing',?)", [projectId, batchId, now]);
  const groupId = id('group-');
  const expertId = id('expert-');
  const { salt, hash } = hashPassword('Expert@2033x');
  await db.run("INSERT INTO account (id,login_name,name,role,password_hash,password_salt,must_change_pwd,status,created_at) VALUES (?,?,?,'expert',?,?,0,'active',?)",
    [expertId, id('login'), '深审评委', hash, salt, now]);
  const templateId = id('tpl-');
  await db.run("INSERT INTO score_template (id,batch_id,name,total_score,status,created_at) VALUES (?,?,'阶段一模板',100,'active',?)", [templateId, batchId, now]);
  let activeTemplateId = templateId;
  const stageIds = [];
  let firstTask;
  await db.run("INSERT INTO review_group (id,batch_id,name,created_at) VALUES (?,?,?,?)", [groupId, batchId, '深审组', now]);
  if (staged) {
    for (const [ordinal, status] of [[1, 'completed'], [2, 'active']]) {
      const stageId = id('stage-');
      stageIds.push(stageId);
      await db.run(`INSERT INTO batch_stage (id,batch_id,stage_key,name,kind,ordinal,status,created_at)
        VALUES (?,?,?,?,'review',?,?,?)`, [stageId, batchId, stageId, `阶段${ordinal}`, ordinal, status, now]);
      await db.run('UPDATE review_group SET stage_id=? WHERE id=?', [stageId, groupId]);
      await db.run("INSERT INTO project_group_link (id,project_id,group_id,stage_id,created_at) VALUES (?,?,?,?,?)", [id('link-'), projectId, groupId, stageId, now]);
      let taskTemplateId = templateId;
      if (ordinal === 2) {
        activeTemplateId = id('tpl-');
        await db.run("UPDATE score_template SET status='archived' WHERE id=?", [templateId]);
        await db.run("INSERT INTO score_template (id,batch_id,name,total_score,status,created_at) VALUES (?,?,'阶段二模板',200,'active',?)", [activeTemplateId, batchId, now]);
        taskTemplateId = activeTemplateId;
      }
      const task = await insertTask({ batchId, projectId, groupId, expertId, stageId, templateId: taskTemplateId, score: ordinal === 1 ? 60 : 90, seq: ordinal });
      firstTask = task;
    }
    const emptyId = id('stage-');
    await db.run(`INSERT INTO batch_stage (id,batch_id,stage_key,name,kind,ordinal,status,created_at)
      VALUES (?,?,?,?,'review',3,'pending',?)`, [emptyId, batchId, emptyId, '空阶段', now]);
    stageIds.push(emptyId);
  }
  await db.run('INSERT INTO group_expert (group_id,expert_id,added_at) VALUES (?,?,?)', [groupId, expertId, now]);
  if (!staged) {
    await db.run("INSERT INTO project_group_link (id,project_id,group_id,created_at) VALUES (?,?,?,?)", [id('link-'), projectId, groupId, now]);
    firstTask = await insertTask({ batchId, projectId, groupId, expertId, stageId: null, templateId, score: 75, seq: 1 });
  }
  return { batchId, projectId, groupId, expertId, templateId, activeTemplateId, stageIds, firstTask };
}

console.log('\n深审回归（临时库）');
const f = await fixture();
const dry1 = await admin.post('/api/summary/dry-run', { batch_id: f.batchId, stage_id: f.stageIds[0], strategy: 'plain_avg' });
ok('dry-run 按指定历史阶段取分', dry1.status === 200 && dry1.data.rows[0]?.avg_total === 60, JSON.stringify(dry1.data));
const run1 = await admin.post('/api/summary/run', { batch_id: f.batchId, stage_id: f.stageIds[0], strategy: 'plain_avg' });
ok('run 生成指定阶段快照', run1.status === 200, JSON.stringify(run1.data));
const snap = await db.get('SELECT * FROM summary_snapshot WHERE id=?', [run1.data.snapshot_id]);
ok('快照阶段与模板归属正确', snap?.stage_id === f.stageIds[0] && snap?.template_id === f.templateId && snap.template_id !== f.activeTemplateId, JSON.stringify(snap));
const dryCurrent = await admin.post('/api/summary/dry-run', { batch_id: f.batchId, strategy: 'plain_avg' });
ok('未指定阶段仍回落当前阶段', dryCurrent.status === 200 && dryCurrent.data.rows[0]?.avg_total === 90);
const snapshotsBefore = await db.get('SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id=?', [f.batchId]);
const wrong = await admin.post('/api/summary/run', { batch_id: f.batchId, stage_id: id('wrong-'), strategy: 'plain_avg' });
const wrongDry = await admin.post('/api/summary/dry-run', { batch_id: f.batchId, stage_id: id('wrong-'), strategy: 'plain_avg' });
const snapshotsAfter = await db.get('SELECT COUNT(*) AS c FROM summary_snapshot WHERE batch_id=?', [f.batchId]);
ok('错误阶段明确拒绝且不落快照', wrong.status === 400 && wrongDry.status === 400 && /阶段不存在/.test(wrong.data.message)
  && snapshotsBefore.c === snapshotsAfter.c, JSON.stringify({ wrong: wrong.data, wrongDry: wrongDry.data }));
const empty = await admin.post('/api/summary/dry-run', { batch_id: f.batchId, stage_id: f.stageIds[2], strategy: 'plain_avg' });
const emptyRun = await admin.post('/api/summary/run', { batch_id: f.batchId, stage_id: f.stageIds[2], strategy: 'plain_avg' });
ok('空阶段明确拒绝', empty.status === 400 && emptyRun.status === 400 && /没有可汇总/.test(empty.data.message),
  JSON.stringify({ empty: empty.data, emptyRun: emptyRun.data }));
const huge = await admin.get(`/api/projects?batch_id=${f.batchId}&page=9007199254740992&size=200`);
ok('超大页码返回 400 中文提示', huge.status === 400 && /页码过大/.test(huge.data.message), JSON.stringify(huge.data));
const legacy = await fixture({ staged: false });
const legacyDry = await admin.post('/api/summary/dry-run', { batch_id: legacy.batchId, strategy: 'plain_avg' });
const legacyRun = await admin.post('/api/summary/run', { batch_id: legacy.batchId, strategy: 'plain_avg' });
ok('无阶段 legacy 汇总兼容', legacyDry.status === 200 && legacyDry.data.rows[0]?.avg_total === 75 && legacyRun.status === 200,
  JSON.stringify({ dry: legacyDry.data, run: legacyRun.data }));

// 在 task/sheet 已读到之后删除关联记录，精确复现并发删除窗口。
const { loadSheet } = await import('../server/services/review.mjs');
for (const [kind, wantStatus, pattern] of [['project', 404, /评审对象已删除/], ['batch', 409, /届次已删除/]]) {
  const race = await fixture();
  let fired = false;
  const runner = {
    get: async (sql, args) => {
      if (!fired && sql === `SELECT * FROM ${kind} WHERE id = ?` && args?.[0] === race[kind + 'Id']) {
        fired = true;
        await db.run(`DELETE FROM ${kind} WHERE id=?`, [race[kind + 'Id']]);
      }
      return db.get(sql, args);
    },
    all: (sql, args) => db.all(sql, args),
  };
  const error = await loadSheet(race.firstTask.taskId, race.expertId, runner).then(() => null, e => e);
  ok(`loadSheet ${kind} 删除竞态返回 ${wantStatus}`, fired && error?.status === wantStatus && pattern.test(error.message),
    error ? `${error.status} ${error.message}` : '未触发竞态');
}

await new Promise(resolve => server.close(resolve));
await drainDb();
await closeForSwap();
fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
console.log(`\n通过 ${passed} 项深审回归。`);
