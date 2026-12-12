/**
 * 2026-11-29 代码交叉审查报告 A1~C7 的定向回归。
 * 自带临时库、临时存储与随机端口，不写演示库。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmrfRetry } from './common.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-crossfix-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'crossfix.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'crossfix-test-secret';
process.env.ADMIN_INIT_PASSWORD = 'CrossFix#2026';

const { createApp } = await import('../server/app.mjs');
const { db, migrate } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { seed } = await import('../server/db/seed.mjs');
const { seedGenericFixtures } = await import('../server/db/generic-fixtures.mjs');
const { autoAdvanceBatch, batchFacts } = await import('../server/services/batch-auto.mjs');
const { liveScores, exportGuard, stalenessForProject } = await import('../server/services/summary.mjs');
const { calculateGenericSummary } = await import('../server/services/generic-summary.mjs');
const { myGrid } = await import('../server/services/review.mjs');
const { normalizeReviewResponse } = await import('../server/services/review-response.mjs');
const { setStageDecision } = await import('../server/services/stage-decision.mjs');
const { setParams } = await import('../server/lib/params.mjs');
const { newId, nowStr } = await import('../server/lib/util.mjs');
const config = (await import('../server/config.mjs')).default;

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(config.db.file) || !inside(config.storage.dir)) {
  console.error(`安全闸：库或存储不在临时目录内（db=${config.db.file}）`);
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
const seeded = await seed({ force: true, adminPwd: 'CrossFix#2026' });
const generic = await seedGenericFixtures({ force: false });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const BASE = `http://127.0.0.1:${server.address().port}`;

let passed = 0, failed = 0;
const ok = (name, cond, info = '') => {
  if (cond) { passed++; console.log(`  \x1b[32m✔\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 180) : ''}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 220) : ''}`); }
};
const head = title => console.log(`\n\x1b[36m${title}\x1b[0m`);

async function call(method, url, body, cookie = '') {
  const headers = cookie ? { Cookie: cookie } : {};
  const init = { method, headers };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(BASE + url, init);
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return { status: res.status, data: await res.json().catch(() => null), cookie: cookies.map(x => x.split(';')[0]).join('; ') || cookie };
}
async function login(loginName, password) {
  const r = await call('POST', '/api/auth/login', { login_name: loginName, password });
  if (r.status !== 200) throw new Error(`登录失败：${loginName} status=${r.status}`);
  return r.cookie;
}
async function insertSnapshot({ batchId, groupId = null, stageId = null, seq, strategy = 'plain_avg', locked = 0, calcAt = nowStr() }) {
  const id = newId();
  await db.run(`INSERT INTO summary_snapshot (id,batch_id,group_id,seq_no,strategy,locked,calc_at,stage_id,scope_key)
    VALUES (?,?,?,?,?,?,?,?,?)`, [id, batchId, groupId, seq, strategy, locked, calcAt, stageId, `crossfix:${id}`]);
  return id;
}

try {
  const adminCookie = await login('admin', 'CrossFix#2026');
  const legacyBatch = await db.get("SELECT * FROM batch WHERE workflow_mode='legacy' ORDER BY created_at LIMIT 1");

  head('A1. /me 下发评审类型，旧版导出分流可判断');
  {
    const me = await call('GET', '/api/auth/me', undefined, adminCookie);
    const award = (me.data?.batches || []).find(b => b.id === legacyBatch.id);
    ok('管理员 /me 的届次包含 review_type_code', me.status === 200 && award?.review_type_code === 'teaching_award', award?.review_type_code || 'missing');
    const expert = seeded.accounts.experts[0];
    const expertCookie = await login(expert.login_name, expert.password);
    const expertMe = await call('GET', '/api/auth/me', undefined, expertCookie);
    ok('专家 /me 的届次也包含 review_type_code', (expertMe.data?.batches || []).every(b => Object.hasOwn(b, 'review_type_code')));
  }

  head('B3. 停用评委不计入有效分与应派数');
  {
    const task = await db.get(`SELECT t.* FROM assign_task t JOIN review_sheet s ON s.task_id=t.id
      JOIN review_submission sub ON sub.id=s.cur_sub_id
      WHERE t.batch_id=? AND t.status IN ('submitted','resubmitted') ORDER BY t.id LIMIT 1`, [legacyBatch.id]);
    const before = await liveScores({ batchId: legacyBatch.id });
    const rowBefore = before.rows.find(r => r.project_id === task.project_id);
    await db.run("UPDATE account SET status='disabled' WHERE id=?", [task.expert_id]);
    const after = await liveScores({ batchId: legacyBatch.id });
    const rowAfter = after.rows.find(r => r.project_id === task.project_id);
    ok('停用后 used_count 减少', rowAfter.used_count === rowBefore.used_count - 1, `${rowBefore.used_count} → ${rowAfter.used_count}`);
    ok('停用后 assigned_count 同步减少', rowAfter.assigned === rowBefore.assigned - 1, `${rowBefore.assigned} → ${rowAfter.assigned}`);
    await db.run("UPDATE account SET status='active' WHERE id=?", [task.expert_id]);
  }

  head('A2. 只有整届次最后阶段锁定快照才能推进已汇总');
  {
    await db.run("UPDATE batch SET status='reviewing', auto_hold=0, review_end='2020-01-01 00:00' WHERE id=?", [legacyBatch.id]);
    await db.run("UPDATE assign_task SET status='submitted' WHERE batch_id=?", [legacyBatch.id]);
    const group = await db.get('SELECT id FROM review_group WHERE batch_id=? LIMIT 1', [legacyBatch.id]);
    await insertSnapshot({ batchId: legacyBatch.id, groupId: group.id, seq: 9001, locked: 1 });
    await autoAdvanceBatch(legacyBatch.id);
    let status = (await db.get('SELECT status FROM batch WHERE id=?', [legacyBatch.id])).status;
    ok('仅组级锁定快照时届次保持评审中', status === 'reviewing', status);
    await insertSnapshot({ batchId: legacyBatch.id, groupId: null, seq: 9002, locked: 1 });
    await autoAdvanceBatch(legacyBatch.id);
    status = (await db.get('SELECT status FROM batch WHERE id=?', [legacyBatch.id])).status;
    ok('整届次锁定快照存在时推进为已汇总', status === 'summarized', status);
  }

  head('B1. 待评列表与提交闸使用同一阶段截止');
  {
    const expert = seeded.accounts.experts[0];
    const cookie = await login(expert.login_name, expert.password);
    const task = await db.get(`SELECT * FROM assign_task WHERE expert_id=(SELECT id FROM account WHERE login_name=?)
      ORDER BY id LIMIT 1`, [expert.login_name]);
    await db.run("UPDATE assign_task SET status='pending' WHERE id=?", [task.id]);
    const stageId = newId();
    await db.run(`INSERT INTO batch_stage (id,batch_id,stage_key,name,kind,ordinal,status,config_json,review_start,review_end,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [stageId, legacyBatch.id, `crossfix-${stageId}`, '阶段截止回归', 'review', 99, 'active', '{}', '2020-01-01 00:00', '2020-01-02 00:00', nowStr()]);
    await db.run("UPDATE assign_task SET stage_id=? WHERE id=?", [stageId, task.id]);
    await db.run("UPDATE batch SET status='reviewing', review_end='2099-01-01 00:00' WHERE id=?", [legacyBatch.id]);
    const list = await call('GET', `/api/review/tasks?batch_id=${legacyBatch.id}`, undefined, cookie);
    const row = (list.data?.tasks || []).find(x => x.task_id === task.id);
    ok('列表 deadline 取阶段截止', row?.deadline === '2020-01-02 00:00' && row?.expired === true, row?.deadline);
    const submit = await call('POST', `/api/review/task/${task.id}/submit`, { total_score: 88 }, cookie);
    ok('阶段截止后提交返回 409', submit.status === 409, submit.status);
  }

  head('B2/C1. 评分表创建事务化、强制草稿、分档使用新满分');
  {
    const before = Number((await db.get('SELECT COUNT(*) AS c FROM score_template WHERE batch_id=?', [legacyBatch.id])).c);
    const bad = await call('POST', `/api/batches/${legacyBatch.id}/templates`, { name: '非法规则', total_score: 100, rules: [{ key: 'not_a_rule' }] }, adminCookie);
    const after = Number((await db.get('SELECT COUNT(*) AS c FROM score_template WHERE batch_id=?', [legacyBatch.id])).c);
    ok('非法 rules 创建失败且模板数不变', bad.status >= 400 && after === before, `${before} → ${after}`);
    const created = await call('POST', `/api/batches/${legacyBatch.id}/templates`, { name: '客户端要求启用', total_score: 100, status: 'active' }, adminCookie);
    const tpl = await db.get('SELECT * FROM score_template WHERE id=?', [created.data?.id]);
    ok('创建时忽略 status=active，始终落草稿', created.status === 200 && tpl?.status === 'draft', tpl?.status);
    const updated = await call('PUT', `/api/batches/${legacyBatch.id}/templates/${tpl.id}`, { total_score: 120, bands: [{ name: '唯一档', min: 0 }] }, adminCookie);
    const band = await db.get('SELECT * FROM grade_band WHERE template_id=?', [tpl.id]);
    ok('同请求改满分后，缺省分档上限使用新满分', updated.status === 200 && Number(band?.max_total) === 120, band?.max_total);
  }

  head('B4. 自动推进只统计当前阶段分组与链接');
  {
    const batchId = generic.batches.teaching_reform.batch_id;
    const stages = await db.all('SELECT * FROM batch_stage WHERE batch_id=? ORDER BY ordinal', [batchId]);
    const old = stages.find(s => s.status !== 'active');
    let oldGroup = old ? await db.get('SELECT id FROM review_group WHERE batch_id=? AND stage_id=? LIMIT 1', [batchId, old.id]) : null;
    if (old && !oldGroup) {
      const groupId = newId();
      const maxOrdinal = Number((await db.get('SELECT COALESCE(MAX(ordinal),0) AS m FROM review_group WHERE batch_id=?', [batchId]))?.m || 0);
      await db.run("INSERT INTO review_group (id,batch_id,name,status,ordinal,created_at,stage_id,scope_key) VALUES (?,?,?,'open',?,?,?,?)",
        [groupId, batchId, `历史阶段组${old.ordinal}`, maxOrdinal + 1, nowStr(), old.id, `${batchId}:${old.id}:history`]);
      oldGroup = { id: groupId };
    }
    const expert = await db.get("SELECT id FROM account WHERE role='expert' AND status='active' LIMIT 1");
    if (oldGroup && expert) await db.run('INSERT OR IGNORE INTO group_expert (id,group_id,expert_id,ordinal,added_at) VALUES (?,?,?,1,?)',
      [newId(), oldGroup.id, expert.id, nowStr()]);
    const historyPanelBefore = oldGroup ? Number((await db.get('SELECT COUNT(*) AS c FROM group_expert WHERE group_id=?', [oldGroup.id]))?.c || 0) : 0;
    const before = await batchFacts(batchId);
    if (oldGroup) await db.run('DELETE FROM group_expert WHERE group_id=?', [oldGroup.id]);
    const historyPanelAfter = oldGroup ? Number((await db.get('SELECT COUNT(*) AS c FROM group_expert WHERE group_id=?', [oldGroup.id]))?.c || 0) : 0;
    const after = await batchFacts(batchId);
    ok('历史阶段夹具真实存在且评委已被清空', !!oldGroup && historyPanelBefore > 0 && historyPanelAfter === 0,
      `group=${oldGroup?.id || 'missing'} panel=${historyPanelBefore}→${historyPanelAfter}`);
    ok('清空历史阶段评委不改变当前阶段就绪事实', before.groups === after.groups && before.groupsNoPanel === after.groupsNoPanel,
      `groups ${before.groups}→${after.groups}, no_panel ${before.groupsNoPanel}→${after.groupsNoPanel}`);
  }

  head('B6/C5. 实时导出与单项目落后提示按当前阶段取快照');
  {
    const batchId = generic.batches.teaching_reform.batch_id;
    const stages = await db.all('SELECT * FROM batch_stage WHERE batch_id=? ORDER BY ordinal', [batchId]);
    const current = stages.find(s => s.status === 'active') || stages.at(-1);
    const old = stages.find(s => s.id !== current.id);
    /* 时间用"远未来"而不是硬编码日期：本用例只验证阶段过滤，不验证 calc_at 早晚。
       原写法 current=2026-12-02、old=2026-12-03，跑过 2026-12-03 后 currentSnap 会被
       本用例前面生成的"当前时间"快照按 calc_at 挤掉，出现与运行日期相关的假红（2026-12-03 实测）。 */
    const oldSnap = await insertSnapshot({ batchId, groupId: null, stageId: old?.id || null, seq: 9101, strategy: 'plain_avg', locked: 1, calcAt: '2099-01-02 00:00:00' });
    const currentSnap = await insertSnapshot({ batchId, groupId: null, stageId: current.id, seq: 9102, strategy: 'plain_avg', locked: 0, calcAt: '2099-01-01 00:00:00' });
    const guard = await exportGuard({ batchId });
    ok('exportGuard 忽略更新但属于旧阶段的快照', guard.snapshot_id === currentSnap && guard.snapshot_id !== oldSnap, `got=${guard.snapshot_id} old=${oldSnap} current=${currentSnap}`);
    const project = await db.get('SELECT id FROM project WHERE batch_id=? LIMIT 1', [batchId]);
    const stale = await stalenessForProject(project.id);
    ok('stalenessForProject 只匹配当前阶段链接/快照', stale?.snapshot_id === currentSnap, `got=${stale?.snapshot_id} old=${oldSnap} current=${currentSnap}`);
  }

  head('B7. 定性汇总尊重逾期分 include/exclude/abort');
  {
    const batchId = generic.batches.teaching_case.batch_id;
    const stage = await db.get("SELECT * FROM batch_stage WHERE batch_id=? AND status='active' ORDER BY ordinal LIMIT 1", [batchId]);
    await db.run("UPDATE batch SET review_end='2020-01-01 00:00' WHERE id=?", [batchId]);
    await db.run("UPDATE review_group SET review_end='2020-01-01 00:00' WHERE batch_id=?", [batchId]);
    await db.run("UPDATE batch_stage SET review_end='2020-01-01 00:00' WHERE id=?", [stage.id]);
    await db.run("UPDATE review_submission SET submitted_at='2020-01-02 00:00', deadline_at_submit=NULL WHERE batch_id=? AND status='current'", [batchId]);
    const excluded = await calculateGenericSummary({ batchId, stageId: stage.id, cfg: { strategy: 'recommendation', overdue_policy: 'exclude' } });
    const included = await calculateGenericSummary({ batchId, stageId: stage.id, cfg: { strategy: 'recommendation', overdue_policy: 'include' } });
    ok('include 的定性有效票数多于 exclude', included.rows.reduce((n, r) => n + r.used_count, 0) > excluded.rows.reduce((n, r) => n + r.used_count, 0),
      `${excluded.rows.reduce((n, r) => n + r.used_count, 0)} → ${included.rows.reduce((n, r) => n + r.used_count, 0)}`);
    let aborted = false;
    try { await calculateGenericSummary({ batchId, stageId: stage.id, cfg: { strategy: 'recommendation', overdue_policy: 'abort' } }); }
    catch (e) { aborted = /逾期分中止/.test(e.message); }
    ok('abort 命中逾期票时明确中止', aborted);
    await setParams(batchId, { summary_overdue_policy: 'include' });
    const params = await db.all('SELECT param_key,param_value FROM batch_param WHERE batch_id=? AND param_key=?', [batchId, 'summary_overdue_policy']);
    ok('届次逾期分参数可写入并供服务读取', params.length === 1 && params[0].param_value === 'include', params[0]?.param_value);
    const live = await liveScores({ batchId });
    ok('定性实时汇总同样读取届次逾期分参数', live.policy?.overdue_policy === 'include' && live.stats?.tasks_submitted > 0,
      `${live.policy?.overdue_policy}/${live.stats?.tasks_submitted}`);
  }

  head('C2/C4/C6. 推荐选项契约、满分严格校验、决策响应字段');
  {
    const batchId = generic.batches.teaching_reform.batch_id;
    const task = await db.get('SELECT * FROM assign_task WHERE batch_id=? AND active_key IS NOT NULL ORDER BY id LIMIT 1', [batchId]);
    await db.run("UPDATE batch_stage SET config_json=? WHERE id=?", [JSON.stringify({ options: ['custom_yes', 'custom_no'] }), task.stage_id]);
    const grid = await myGrid(task.expert_id, batchId);
    ok('myGrid 推荐选项读取阶段 config.options', grid.recommendation_options.includes('custom_yes') && grid.recommendation_options.includes('custom_no'), grid.recommendation_options.join(','));
    let strict = false;
    try {
      normalizeReviewResponse({ template: { tpl: { response_mode: 'indicator', total_score: 0 }, indicators: [{ id: 'i', code: 'i', name: '指标', value_type: 'number', required: false }] }, payload: { items: [] } });
    } catch (e) { strict = /满分未正确配置/.test(e.message); }
    ok('指标评分满分无效时不再回落 100', strict);
    /* 指标全为可选且一份都没填：calcTotal 会得到 complete=true、total=null。
       null 总分进汇总既不算"计入"也不算"缺评"，看起来像这位评委评过了，必须当场拒。 */
    let blankErr = '';
    try {
      normalizeReviewResponse({ template: { tpl: { response_mode: 'indicator', total_score: 100 }, indicators: [{ id: 'i', code: 'i', name: '指标', value_type: 'number', required: false }] }, payload: { items: [] } });
    } catch (e) { blankErr = String(e?.message || e); }
    ok('指标全部可选且全部留空时拒绝提交（null 总分不许进汇总）', /至少给出一项指标(的)?得分/.test(blankErr), blankErr.slice(0, 46));
    const project = await db.get('SELECT id FROM project WHERE batch_id=? LIMIT 1', [batchId]);
    await setStageDecision({ batchId, stageId: task.stage_id, projectId: project.id, outcome: 'confirmed', reason: '自动', actorId: null, source: 'workflow' });
    const decision = await setStageDecision({ batchId, stageId: task.stage_id, projectId: project.id, outcome: 'returned', reason: '人工覆盖', actorId: seeded.accounts.admin?.id || null, source: 'manual' });
    ok('覆盖决策响应返回新 source/actor_id', decision.source === 'manual' && decision.actor_id === (seeded.accounts.admin?.id || null), `${decision.source}/${decision.actor_id}`);
  }

  head('B5/C3/C7. 资源与契约修复静态锁');
  {
    const exportSrc = fs.readFileSync(path.join(process.cwd(), 'server/modules/export.routes.mjs'), 'utf8');
    ok('材料打包惰性打开流并在响应关闭时销毁', /readStorageObject/.test(exportSrc) && /storage\.exists\(v\.storage_key\)/.test(exportSrc) && /zipReadable\.destroy\(\)/.test(exportSrc));
    const workflowSrc = fs.readFileSync(path.join(process.cwd(), 'server/services/workflow.mjs'), 'utf8');
    ok('无任务提示不再声称存在决策记录', !/尚无评审任务或决策记录/.test(workflowSrc));
    const genericExportSrc = fs.readFileSync(path.join(process.cwd(), 'server/services/generic-export.mjs'), 'utf8');
    ok('通用清单导出按批查询分组与材料数', /materialCountByProject/.test(genericExportSrc) && /offset \+= 400/.test(genericExportSrc));
  }

  console.log(`\n交叉审查修复专项：${passed} 通过 / ${failed} 失败`);
} finally {
  server.close();
  await new Promise(resolve => setTimeout(resolve, 150));
  /* 清理失败不该把一条已经全绿的链判红（Windows 上刚关掉的连接可能还压着文件句柄）；
     但也不能静默——留下目录名让人去收。 */
  try { rmrfRetry(TMP); } catch (e) { console.warn(`临时目录未能删除（请手工清理 ${TMP}）：${e.message}`); }
}
process.exit(failed ? 1 : 0);
