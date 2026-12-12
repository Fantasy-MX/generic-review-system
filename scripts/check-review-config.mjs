/**
 * 评审类型配置回归：纯函数覆盖 + 临时 FIXTURE_DB 集成。
 * 动态导入 db 之前强制把 DB_FILE 指向本次新建的临时目录，绝不读取演示库。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONFIG_SCHEMA_VERSION, REVIEW_TYPE_PRESETS, canonicalConfig, configHash,
  resolveEffectiveConfig, validateReviewConfig,
} from '../server/lib/review-config.mjs';

let passed = 0, failed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`[OK] ${name}`);
  } catch (e) {
    failed += 1;
    console.error(`[FAIL] ${name}: ${e.message}`);
  }
};
const clone = value => structuredClone(value);
const rejects = (name, config) => check(name, () => {
  const result = validateReviewConfig(config);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
});

console.log('\n1. 三种预置配置');
for (const [code, preset] of Object.entries(REVIEW_TYPE_PRESETS)) {
  check(`${code} 通过校验且无警告`, () => {
    const result = validateReviewConfig(preset.config);
    assert.deepEqual(result, { ok: true, errors: [], warnings: [] });
  });
}
check('CONFIG_SCHEMA_VERSION 为 1 且预置 meta 同步', () => {
  assert.equal(CONFIG_SCHEMA_VERSION, 1);
  for (const preset of Object.values(REVIEW_TYPE_PRESETS)) assert.equal(preset.config.meta.schema_version, 1);
});
check('teaching_award 保留七字段、01..14、两份材料与 legacy 42 列标记', () => {
  const config = REVIEW_TYPE_PRESETS.teaching_award.config;
  /* 成果奖预置的对象称谓就是「成果」：这是该类型的业务内容（与它保留「教学成果奖申报书」等材料名同源），通用界面称谓见 README 术语表 */
  assert.equal(config.meta.object_label, '成果');
  assert.equal(config.fields.length, 7);
  assert.deepEqual(config.fields.find(f => f.key === 'category_code').options.map(o => o.value),
    Array.from({ length: 14 }, (_, i) => String(i + 1).padStart(2, '0')));
  assert.deepEqual(config.materials.map(m => [m.kind, m.min, m.max]), [['application', 1, 1], ['annex', 1, 1]]);
  assert.equal(config.import_template.legacy, true);
  assert.equal(config.import_template.columns_source, 'server/services/xlsx-import.mjs:IMPORT_COLUMNS');
  assert.deepEqual(config.workflow.stages.map(s => s.key), ['expert_review']);
  assert.equal(config.scoring.mode, 'total_only');
  assert.equal(config.scoring.total_score, 100);
  assert.deepEqual(config.summary.strategies, ['plain_avg', 'drop_high_low']);
});
check('teaching_reform 字段、材料、两阶段、指标评分与投票汇总', () => {
  const config = REVIEW_TYPE_PRESETS.teaching_reform.config;
  assert.equal(config.meta.object_label, '项目');
  assert.deepEqual(config.fields.map(f => f.key), ['title', 'category', 'owner', 'cycle']);
  assert.deepEqual(config.materials.map(m => [m.min, m.max]), [[1, 1], [1, 1], [0, 20]]);
  assert.deepEqual(config.workflow.stages.map(s => s.key), ['expert_review', 'committee_vote']);
  assert.equal(config.scoring.mode, 'indicator');
  assert.ok(Math.abs(config.scoring.indicators.reduce((n, i) => n + i.weight, 0) - 1) < 1e-9);
  assert.deepEqual(config.summary.strategies, ['plain_avg', 'vote']);
});
check('teaching_case 字段、材料、三阶段、定性评分与推荐/共识汇总', () => {
  const config = REVIEW_TYPE_PRESETS.teaching_case.config;
  assert.equal(config.meta.object_label, '案例');
  assert.deepEqual(config.fields.map(f => f.key), ['title', 'discipline', 'audience']);
  assert.deepEqual(config.materials.map(m => [m.min, m.max]), [[1, 1], [0, 1], [0, 10]]);
  assert.deepEqual(config.workflow.stages.map(s => s.key), ['qualification', 'expert_review', 'confirmation']);
  assert.equal(config.scoring.mode, 'qualitative');
  assert.deepEqual(config.summary.strategies, ['recommendation', 'consensus']);
});

console.log('\n2. 规范哈希与覆盖合并');
check('对象键顺序不影响 canonicalConfig / configHash', () => {
  const a = { meta: { name: '甲', object_label: '评审对象', schema_version: 1 }, fields: [{ key: 'title', type: 'text' }] };
  const b = { fields: [{ type: 'text', key: 'title' }], meta: { schema_version: 1, object_label: '评审对象', name: '甲' } };
  assert.deepEqual(canonicalConfig(a), canonicalConfig(b));
  assert.equal(configHash(a), configHash(b));
  assert.match(configHash(a), /^[a-f0-9]{64}$/);
  assert.notEqual(configHash(a), configHash({ ...a, meta: { ...a.meta, name: '乙' } }));
});
check('数组按 key 所标识的配置段整体替换，不深合并；普通对象递归合并', () => {
  const base = clone(REVIEW_TYPE_PRESETS.teaching_reform.config);
  const before = JSON.stringify(base);
  const effective = resolveEffectiveConfig(base, {
    fields: [{ key: 'custom_title', label: '自定义名称', type: 'text', required: true }],
    scoring: { total_score: 120 },
  });
  assert.equal(effective.fields.length, 1);
  assert.equal(effective.fields[0].key, 'custom_title');
  assert.equal(effective.scoring.total_score, 120);
  assert.equal(effective.scoring.mode, 'indicator');
  assert.equal(effective.scoring.indicators.length, 4);
  assert.equal(JSON.stringify(base), before);
  assert.ok(Object.isFrozen(effective));
  assert.ok(Object.isFrozen(effective.fields));
});
check('数组顺序变化会改变哈希', () => {
  const config = clone(REVIEW_TYPE_PRESETS.teaching_reform.config);
  const reordered = clone(config);
  reordered.workflow.stages.reverse();
  assert.notEqual(configHash(config), configHash(reordered));
});

console.log('\n3. 非法配置拒绝');
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_award.config);
  config.fields.push(clone(config.fields[0]));
  rejects('拒绝重复字段 key', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_award.config);
  config.capabilities.push('unknown_capability');
  rejects('拒绝未知能力', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_award.config);
  config.fields[0].type = 'object';
  rejects('拒绝未知字段类型', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_award.config);
  config.materials[0].extensions = ['exe'];
  rejects('拒绝未知材料扩展名', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_reform.config);
  config.workflow.stages[0].ordinal = 2;
  config.workflow.stages[1].ordinal = 1;
  rejects('拒绝阶段数组顺序与 ordinal 不一致', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_reform.config);
  config.workflow.stages = config.workflow.stages.map(s => ({ ...s, kind: 'confirmation' }));
  rejects('拒绝没有 review 阶段', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_case.config);
  config.summary.strategies.push('plain_avg');
  rejects('拒绝定性评分使用数值平均汇总', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_reform.config);
  config.scoring.indicators[0].weight = 0.2;
  rejects('拒绝指标权重合计不为 1', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_award.config);
  config.scoring.bands.find(b => b.key === 'poor').max = 68;
  rejects('拒绝分档空隙', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_award.config);
  config.meta.description = 'x'.repeat(300 * 1024);
  rejects('拒绝超过 JSON 大小上限', config);
}
{
  const config = clone(REVIEW_TYPE_PRESETS.teaching_award.config);
  let node = config;
  for (let i = 0; i < 30; i++) node = node.nested = {};
  rejects('拒绝超过 JSON 深度上限', config);
}

console.log('\n4. 临时 FIXTURE_DB 集成');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'review-config-'));
const FIXTURE_DB = path.join(TMP, 'fixture.db');
process.env.FIXTURE_DB = FIXTURE_DB;
process.env.DB_FILE = FIXTURE_DB;
process.env.NODE_ENV = 'local';
process.env.AUTH_SECRET = 'review-config-test-secret';
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');

let closeForSwap = null;
try {
  const cfg = (await import('../server/config.mjs')).default;
  check('安全闸：数据库与存储均位于临时目录', () => {
    for (const target of [cfg.db.file, cfg.storage.dir]) assert.ok(path.resolve(target).startsWith(path.resolve(TMP) + path.sep));
    assert.equal(path.resolve(cfg.db.file), path.resolve(FIXTURE_DB));
  });
  const { initDb, migrate, db, closeForSwap: close } = await import('../server/db/index.mjs');
  closeForSwap = close;
  await initDb();
  await migrate();
  const { bootstrap } = await import('../server/db/bootstrap.mjs');
  const types = await import('../server/services/review-type.mjs');
  const workflow = await import('../server/services/workflow.mjs');
  const boot = await bootstrap();
  check('bootstrap 在数据迁移后创建三种 v1 并返回结果', () => {
    assert.equal(boot.review_types.length, 3);
    assert.ok(boot.review_types.every(t => t.version_no === 1 && t.status === 'published'));
  });
  {
    const award = await types.getReviewType('teaching_award');
    check('teaching_award v1 实际冻结 IMPORT_COLUMNS 的 42 列', () => {
      assert.equal(award.latest_version.config.import_template.columns.length, 42);
      assert.equal(award.latest_version.config.import_template.columns_count, 42);
      assert.equal(award.latest_version.config.import_template.columns.at(-1).key, 'group_name');
    });
  }

  await db.run('INSERT INTO batch (id,year,code,name,status,created_at) VALUES (?,?,?,?,?,?)',
    ['legacy-batch', 2026, 'LEGACY-CONFIG', '旧成果奖届次', 'reviewing', '2026-01-01 00:00:00']);
  const legacyBind = await types.bindUnboundBatches();
  const legacyConfig = await types.getEffectiveConfig('legacy-batch');
  const legacySchema = await types.getBatchSchema('legacy-batch');
  check('旧届次绑定 teaching_award v1、legacy 且不补阶段', () => {
    assert.equal(legacyBind.count, 1);
    assert.equal(legacyConfig.workflow.mode, 'legacy');
    assert.equal(legacySchema.workflow_mode, 'legacy');
    assert.equal(legacySchema.stages.length, 0);
    assert.equal(legacySchema.labels.object, '成果');
    assert.equal(legacySchema.hash, configHash(legacyConfig));
  });
  {
    const again = await types.bindUnboundBatches();
    check('重复执行 bindUnboundBatches 不重复绑定', () => assert.equal(again.count, 0));
  }

  await db.run('INSERT INTO batch (id,year,code,name,status,created_at) VALUES (?,?,?,?,?,?)',
    ['reform-batch', 2026, 'REFORM-CONFIG', '教改项目届次', 'draft', '2026-01-02 00:00:00']);
  const bound = await types.bindBatchToType('reform-batch', 'teaching_reform', 1, {
    meta: { object_label: '专项项目' }, summary: { vote: { threshold: 0.6, quorum: 2 } },
  });
  const boundSchema = await types.getBatchSchema('reform-batch');
  const frozenConfig = clone(bound.config);
  const frozenHash = bound.hash;
  check('显式绑定生成有效快照、hash 与两个顺序阶段', () => {
    assert.equal(bound.config.meta.object_label, '专项项目');
    assert.equal(bound.config.summary.vote.threshold, 0.6);
    assert.equal(bound.config.summary.strategies.length, 2);
    assert.deepEqual(bound.stages.map(s => [s.stage_key, s.status]), [['expert_review', 'active'], ['committee_vote', 'pending']]);
    assert.equal(frozenHash, configHash(frozenConfig));
    assert.equal(boundSchema.config_hash, frozenHash);
    assert.equal(boundSchema.fields.find(f => f.key === 'title').storage, 'project.title');
    assert.equal(boundSchema.materials.find(m => m.key === 'report').code, 'report');
    assert.ok(boundSchema.import_template.columns.length > 0);
  });

  const v2Config = clone((await types.getReviewType('teaching_reform')).latest_version.config);
  v2Config.meta.object_label = '新版教改项目';
  const v2 = await types.createDraftVersion('teaching_reform', v2Config, null);
  const validated = await types.validateReviewTypeVersion('teaching_reform', v2.version_no);
  await types.publishReviewTypeVersion('teaching_reform', v2.version_no, { publishedBy: null });
  await types.ensureReviewTypes();
  {
    const current = await types.getEffectiveConfig('reform-batch');
    const schema = await types.getBatchSchema('reform-batch');
    const type = await types.getReviewType('teaching_reform');
    check('发布新版本不改变已冻结届次配置或 hash', () => {
      assert.equal(validated.ok, true);
      assert.deepEqual(current, frozenConfig);
      assert.equal(schema.hash, frozenHash);
      assert.equal(type.latest_version.version_no, 2);
      assert.equal(type.versions.find(v => v.version_no === 1).status, 'archived');
    });
  }
  await db.run('INSERT INTO batch (id,year,code,name,status,created_at) VALUES (?,?,?,?,?,?)',
    ['latest-batch', 2026, 'LATEST-CONFIG', '最新版绑定届次', 'draft', '2026-01-02 00:00:00']);
  const latestBound = await types.bindBatchToType('latest-batch', 'teaching_reform', null);
  check('versionNo 为空时绑定该类型最新发布版', () => {
    assert.equal(latestBound.batch.review_type_version_id, v2.id);
    assert.equal(latestBound.config.meta.object_label, '新版教改项目');
  });
  const customType = await types.createReviewType({ code: 'custom_config_test', name: '自定义评审', description: '服务契约测试' }, null);
  const customDraft = await types.createVersion(customType.code, {}, null);
  const customConfig = clone(customDraft.config);
  customConfig.meta.object_label = '自定义对象';
  const customSaved = await types.updateVersion(customType.code, customDraft.version_no, { config: customConfig }, null, customDraft.config_hash);
  const customValidation = await types.validateVersion(customType.code, customDraft.version_no, { config: customConfig });
  const customPublished = await types.publishVersion(customType.code, customDraft.version_no, { config: customConfig }, null, customSaved.config_hash);
  const reviewTypeRoute = await import('../server/modules/review-type.routes.mjs');
  check('路由兼容入口支持自定义类型、草稿编辑、校验与发布', () => {
    assert.equal(customValidation.ok, true);
    assert.equal(customPublished.id, customPublished.version.id);
    assert.equal(customPublished.status, 'published');
    assert.equal(customPublished.config.meta.object_label, '自定义对象');
    assert.equal(typeof reviewTypeRoute.default, 'function');
  });
  const rebindRejected = await types.bindBatchToType('reform-batch', 'teaching_reform', 2).then(() => false, () => true);
  check('已绑定届次拒绝覆盖快照', () => assert.equal(rebindRejected, true));

  const batchBefore = await db.get('SELECT status FROM batch WHERE id = ?', ['reform-batch']);
  const advanced = await workflow.transitionStage({
    batchId: 'reform-batch', stageId: bound.stages[0].id, action: 'skip', reason: '配置迁移测试无需评审任务', actorId: null, requestId: 'config-stage-1',
  });
  check('阶段顺序迁移写 history，且不投影 batch.status', () => {
    assert.equal(advanced.from_stage.status, 'skipped');
    assert.equal(advanced.to_stage.stage_key, 'committee_vote');
    assert.equal(advanced.to_stage.status, 'active');
    assert.equal(advanced.history.action, 'skip');
  });
  const casRejected = await workflow.transitionStage({
    batchId: 'reform-batch', stageId: bound.stages[0].id, action: 'complete', expectedStatus: 'pending',
  }).then(() => false, () => true);
  check('CAS 拒绝过期状态推进', () => assert.equal(casRejected, true));
  {
    const replay = await workflow.transitionStage({
      batchId: 'reform-batch', stageId: bound.stages[0].id, action: 'complete', requestId: 'config-stage-1',
    });
    const batchAfter = await db.get('SELECT status FROM batch WHERE id = ?', ['reform-batch']);
    const count = await db.get('SELECT COUNT(*) AS c FROM batch_stage_history WHERE batch_id = ?', ['reform-batch']);
    check('request_id 重放不重复写 history', () => {
      assert.equal(replay.idempotent, true);
      assert.equal(count.c, 1);
      assert.equal(batchAfter.status, batchBefore.status);
    });
  }

  await db.run(`INSERT INTO project (id,batch_id,title,status,created_at) VALUES (?,?,?,?,?)`,
    ['project-1', 'reform-batch', '模型验证项目', 'imported', '2026-01-03 00:00:00']);
  await db.run(`INSERT INTO score_template (id,batch_id,name,total_score,response_mode,source_type_version_id,created_at)
    VALUES (?,?,?,0,'qualitative',?,?)`, ['template-0', 'reform-batch', '定性零分模板', v2.id, '2026-01-03 00:00:00']);
  await db.run(`INSERT INTO material (id,project_id,kind,requirement_code,name,created_at) VALUES (?,?,?,?,?,?)`,
    ['material-other', 'project-1', 'other', 'support', '支撑材料', '2026-01-03 00:00:00']);
  {
    const template = await db.get('SELECT total_score FROM score_template WHERE id = ?', ['template-0']);
    const material = await db.get('SELECT kind FROM material WHERE id = ?', ['material-other']);
    check('模型允许 total_score=0 且 material.kind=other', () => {
      assert.equal(template.total_score, 0);
      assert.equal(material.kind, 'other');
    });
  }

  await db.run(`INSERT INTO review_group (id,batch_id,name,stage_id,scope_key,created_at) VALUES (?,?,?,?,?,?)`,
    ['group-1', 'reform-batch', '同名组', bound.stages[0].id, 'stage:expert_review', '2026-01-03 00:00:00']);
  await db.run(`INSERT INTO review_group (id,batch_id,name,stage_id,scope_key,created_at) VALUES (?,?,?,?,?,?)`,
    ['group-2', 'reform-batch', '同名组', bound.stages[1].id, 'stage:committee_vote', '2026-01-03 00:00:00']);
  await db.run(`INSERT INTO project_group_link (id,project_id,group_id,stage_id,scope_key,created_at) VALUES (?,?,?,?,?,?)`,
    ['link-1', 'project-1', 'group-1', bound.stages[0].id, 'stage:expert_review', '2026-01-03 00:00:00']);
  await db.run(`INSERT INTO project_group_link (id,project_id,group_id,stage_id,scope_key,created_at) VALUES (?,?,?,?,?,?)`,
    ['link-2', 'project-1', 'group-2', bound.stages[1].id, 'stage:committee_vote', '2026-01-03 00:00:00']);
  {
    const links = await db.get('SELECT COUNT(*) AS c FROM project_group_link WHERE project_id = ?', ['project-1']);
    check('同项目/同组名可存在于不同阶段，表达式唯一索引生效', () => assert.equal(links.c, 2));
    await assert.rejects(db.run(`INSERT INTO project_group_link (id,project_id,group_id,stage_id,scope_key,created_at) VALUES (?,?,?,?,?,?)`,
      ['link-duplicate', 'project-1', 'group-2', bound.stages[0].id, 'stage:expert_review', '2026-01-03 00:00:00']), /UNIQUE|unique/);
    passed += 1;
    console.log('[OK] 同项目同阶段重复归组被唯一索引拒绝');
  }

  await db.run(`INSERT INTO account (id,login_name,name,role,password_hash,password_salt,created_at) VALUES (?,?,?,?,?,?,?)`,
    ['expert-1', 'config-expert', '模型评委', 'expert', 'x', 'x', '2026-01-03 00:00:00']);
  await db.run(`INSERT INTO assign_task (id,batch_id,project_id,group_id,expert_id,assigned_at,active_key,stage_id,round_no,task_key)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, ['task-1', 'reform-batch', 'project-1', 'group-1', 'expert-1',
    '2026-01-03 00:00:00', 'compat:arbitrary', bound.stages[0].id, 1, 'task-key-1']);
  {
    const task = await db.get('SELECT active_key,task_key FROM assign_task WHERE id = ?', ['task-1']);
    check('assign_task 保留 active_key UNIQUE 但不再强制 project:expert 文本', () => {
      assert.equal(task.active_key, 'compat:arbitrary');
      assert.equal(task.task_key, 'task-key-1');
    });
    await assert.rejects(db.run(`INSERT INTO assign_task (id,batch_id,project_id,expert_id,assigned_at,task_key)
      VALUES (?,?,?,?,?,?)`, ['task-2', 'reform-batch', 'project-1', 'expert-1', '2026-01-03 00:00:00', 'task-key-1']), /UNIQUE|unique/);
    passed += 1;
    console.log('[OK] assign_task.task_key 重复被唯一索引拒绝');
  }

  await db.run(`INSERT INTO summary_snapshot (id,batch_id,seq_no,strategy,stage_id,scope_key,calc_at)
    VALUES (?,?,?,?,?,?,?)`, ['snapshot-vote', 'reform-batch', 1, 'vote', bound.stages[1].id,
    'stage:committee_vote', '2026-01-03 00:00:00']);
  {
    const snapshot = await db.get('SELECT strategy FROM summary_snapshot WHERE id = ?', ['snapshot-vote']);
    check('summary_snapshot 接受 vote 策略', () => assert.equal(snapshot.strategy, 'vote'));
  }
} catch (e) {
  failed += 1;
  console.error(`[FAIL] 临时库集成：${e.stack || e}`);
} finally {
  if (closeForSwap) await closeForSwap();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed) process.exitCode = 1;
