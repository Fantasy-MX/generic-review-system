import { db } from './index.mjs';
import { deleteBatch } from '../services/batch-delete.mjs';
import { assignOne, setGroupPanel } from '../services/assign.mjs';
import { getImportTemplate, parseConfiguredWorkbook } from '../services/import-template.mjs';import { importConfiguredRows } from '../services/generic-import.mjs';
import { addVersion, ensureMaterial } from '../services/material.mjs';
import { assertMaterialRequirement, listMaterialRequirements, materialStatusForProject } from '../services/material-requirement.mjs';
import { transitionStage } from '../services/workflow.mjs';import { loadTemplate } from '../services/scoring.mjs';
import { submitMany, saveDraft, withdraw } from '../services/review.mjs';
import { runSummary } from '../services/summary.mjs';
import { runGenericSummary } from '../services/generic-summary.mjs';
import { bindBatchToType, ensureReviewTypes, getBatchSchema, getEffectiveConfig } from '../services/review-type.mjs';
import { applyPreset, setParams } from '../lib/params.mjs';
import { configHash } from '../lib/review-config.mjs';
import { defaultRules } from '../services/template.mjs';
import { genPassword, hashPassword } from '../lib/auth.mjs';
import { simplePdf } from '../lib/pdf.mjs';
import { js, newId, nowStr } from '../lib/util.mjs';
import * as XLSX from 'xlsx';

const LABEL = '通用评审测试';
const BATCH_DEFS = [
  {
    typeCode: 'teaching_reform',
    id: 'generic_fixture_teaching_reform',
    code: 'GENERIC-REFORM-TEST',
    name: `${LABEL}-教改项目届次`,
  },
  {
    typeCode: 'teaching_case',
    id: 'generic_fixture_teaching_case',
    code: 'GENERIC-CASE-TEST',
    name: `${LABEL}-教学案例届次`,
  },
];

const EXPERTS = {
  teaching_reform: [
    { id: 'generic_fixture_reform_expert_1', login: 'generic_fixture_reform_expert_1', name: `${LABEL}教改专家甲` },
    { id: 'generic_fixture_reform_expert_2', login: 'generic_fixture_reform_expert_2', name: `${LABEL}教改专家乙` },
  ],
  teaching_case: [
    { id: 'generic_fixture_case_expert_1', login: 'generic_fixture_case_expert_1', name: `${LABEL}案例专家甲` },
    { id: 'generic_fixture_case_expert_2', login: 'generic_fixture_case_expert_2', name: `${LABEL}案例专家乙` },
  ],
};

const REFORM_PROJECTS = [
  { title: `${LABEL}-教改项目甲`, category: 'teaching_reform', owner: `${LABEL}负责人甲`, cycle: '2026-2028' },
  { title: `${LABEL}-教改项目乙`, category: 'course_building', owner: `${LABEL}负责人乙`, cycle: '2027-2029' },
];
const CASE_PROJECTS = [
  { title: `${LABEL}-教学案例甲`, discipline: `${LABEL}学科`, audience: 'undergraduate' },
];

function dayAt(offset, hms) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hms}`;
}

async function adminId() {
  const row = await db.get("SELECT id FROM account WHERE role = 'admin' ORDER BY created_at, id LIMIT 1");
  if (!row) throw new Error('通用评审夹具需要先完成 bootstrap 并创建管理员');
  return row.id;
}

/** 夹具账号只使用随机口令且不回显；固定 id 让 force 重建可以精确清理。 */
async function ensureExpert(spec) {
  const old = await db.get('SELECT * FROM account WHERE id = ?', [spec.id]);
  if (old) {
    if (old.login_name !== spec.login || old.role !== 'expert') {
      throw new Error(`通用评审夹具账号 id 已被其他账号占用：${spec.id}`);
    }
    return spec.id;
  }
  const { salt, hash } = hashPassword(genPassword());
  const at = nowStr();
  await db.run(`INSERT INTO account
    (id, login_name, name, role, password_hash, password_salt, must_change_pwd, status, created_at)
    VALUES (?,?,?,?,?,?,0,'active',?)`, [spec.id, spec.login, spec.name, 'expert', hash, salt, at]);
  await db.run(`INSERT INTO expert_profile
    (id, account_id, org_name, discipline, title, avoid_orgs, avoid_projects, created_at)
    VALUES (?,?,?,?,?,?,?,?)`, [
    newId(), spec.id, `${LABEL}外部评审单位`, `${LABEL}学科`, '测试专家', '[]', '[]', at,
  ]);
  return spec.id;
}

/** 只清夹具账号；若它被其他届次意外复用则保留账号，避免破坏非夹具数据。 */
async function removeFixtureExperts(typeCode) {
  for (const spec of EXPERTS[typeCode]) {
    const used = await db.get(`SELECT
      (SELECT COUNT(*) FROM assign_task WHERE expert_id = ?) +
      (SELECT COUNT(*) FROM group_expert WHERE expert_id = ?) AS c`, [spec.id, spec.id]);
    if (Number(used?.c || 0) > 0) continue;
    await db.run('DELETE FROM expert_profile WHERE account_id = ?', [spec.id]);
    await db.run("DELETE FROM account WHERE id = ? AND login_name LIKE 'generic_fixture_%'", [spec.id]);
  }
}

async function createBatch(def, actorId) {
  const batchId = def.id;
  await db.run(`INSERT INTO batch
    (id, year, code, name, level, status, review_start, review_end, created_by, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, [
    batchId, new Date().getFullYear(), def.code, def.name, '校级', 'reviewing',
    dayAt(-1, '09:00:00'), dayAt(30, '18:00:00'), actorId, nowStr(),
  ]);
  await applyPreset(batchId, '校级');
  await setParams(batchId, {
    group_min_projects: 1,
    group_max_projects: 50,
    summary_strategy: def.typeCode === 'teaching_case' ? 'recommendation' : 'plain_avg',
    disc_min_samples: 4,
  });
  const bound = await bindBatchToType(batchId, def.typeCode, 1);
  return { batchId, ...bound };
}

/** 评分模板是配置骨架；指标、分档和响应模式全部来自届次冻结的 v1 配置。 */
async function createScoreTemplate(batchId) {
  const schema = await getBatchSchema(batchId);
  const config = await getEffectiveConfig(batchId);
  const scoringConfig = config.scoring;
  const templateId = newId();
  await db.tx(async tx => {
    await tx.run(`INSERT INTO score_template
      (id, batch_id, name, total_score, status, response_mode, version_no, config_hash, source_type_version_id, created_at)
      VALUES (?,?,?,?,?,?,1,?,?,?)`, [
      templateId, batchId, `${LABEL}-${schema.meta.name}评分表`, scoringConfig.total_score,
      'active', scoringConfig.response_mode, configHash(scoringConfig), schema.review_type_version_id, nowStr(),
    ]);
    for (const [sort, indicator] of (scoringConfig.indicators || []).entries()) {
      await tx.run(`INSERT INTO score_indicator
        (id, template_id, code, name, max_score, weight, min_score, guide, sort, value_type, options_json, required)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [
        newId(), templateId, indicator.code, indicator.name, indicator.max_score, indicator.weight,
        indicator.min_score, indicator.guide || '', sort, indicator.value_type,
        js(indicator.options || []), indicator.required === false ? 0 : 1,
      ]);
    }
    for (const [sort, band] of (scoringConfig.bands || []).entries()) {
      await tx.run(`INSERT INTO grade_band (id, template_id, name, min_total, max_total, sort)
        VALUES (?,?,?,?,?,?)`, [newId(), templateId, band.name, band.min, band.max, sort]);
    }
    if (scoringConfig.response_mode !== 'qualitative') {
      for (const rule of defaultRules()) {
        await tx.run(`INSERT INTO score_rule
          (id, template_id, rule_key, threshold, action, message, enabled) VALUES (?,?,?,?,?,?,1)`, [
          newId(), templateId, rule.key, rule.threshold, rule.action, rule.message,
        ]);
      }
    }
  });
  return { templateId, schema };
}

function workbookBuffer(headers, rows, sheetName) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), sheetName || '导入表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}

/** 模板生成 → 真实解析 → 通用单表导入；group_name 是通用导入服务支持的阶段分组扩展值。 */
async function importProjects(batchId, records, groupName, actorId) {
  const template = await getImportTemplate(batchId);
  const headers = template.columns.map(c => c.header);
  const rows = records.map(record => headers.map(header => {
    const column = template.columns.find(c => c.header === header);
    return column ? record[column.field_key || column.key] ?? '' : '';
  }));
  const buffer = workbookBuffer(headers, rows, template.sheet_name);
  const parsed = await parseConfiguredWorkbook(buffer, batchId, `${LABEL}-配置导入.xlsx`);
  for (const row of parsed.rows) row.values.group_name = groupName;
  const imported = await importConfiguredRows(batchId, parsed.rows, {
    actorId, filename: `${LABEL}-配置导入.xlsx`,
  });
  if (imported.imported !== records.length || imported.skipped !== 0) {
    throw new Error(`通用评审夹具导入失败：${JSON.stringify(imported.rows.filter(r => r.status !== 'imported'))}`);
  }
  return imported.rows.map(r => r.project_id);
}

async function uploadMaterials(batchId, projectId, requirementCodes, actorId) {
  const requirements = await listMaterialRequirements(batchId);
  for (const requirement of requirements) {
    if (!requirementCodes.includes(requirement.code)) continue;
    let material = await db.get('SELECT * FROM material WHERE project_id = ? AND requirement_code = ?',
      [projectId, requirement.code]);
    if (!material) {
      material = await ensureMaterial({
        projectId, batchId, kind: requirement.kind, name: requirement.name,
        sort: requirements.indexOf(requirement), requirementCode: requirement.code,
      });
    }
    const shape = await assertMaterialRequirement(batchId, requirement.code, 'pdf');
    const project = await db.get('SELECT title FROM project WHERE id = ?', [projectId]);
    const buffer = simplePdf({
      title: 'Generic Review Acceptance Fixture',
      lines: [
        'Automated acceptance material only.',
        'Do not use this file for a real review.',
        `Requirement: ${requirement.code}`,
        `Fixture project: ${project.title}`,
      ],
    });
    await addVersion({
      projectId, materialId: material.id, buffer,
      fileName: `${LABEL}-${project.title}-${requirement.name}.pdf`,
      actorId, note: `${LABEL}：由 simplePdf 生成`,
      batchSizeCheck: { allowed: shape.requirement.extensions, maxBytes: shape.maxBytes },
    });
  }
  const status = await materialStatusForProject(batchId, projectId);
  if (!status.ok) throw new Error(`通用评审夹具材料未齐：${status.missing.map(x => x.code).join('、')}`);
  return status;
}

async function submitIndicatorTasks({ batchId, templateId, tasks, actorId }) {
  const template = await loadTemplate(templateId);
  const scores = [
    { PROBLEM: 92, DESIGN: 88, PRACTICE: 90, OUTCOME: 94 },
    { PROBLEM: 80, DESIGN: 84, PRACTICE: 82, OUTCOME: 86 },
    { PROBLEM: 76, DESIGN: 80, PRACTICE: 78, OUTCOME: 82 },
    { PROBLEM: 88, DESIGN: 90, PRACTICE: 86, OUTCOME: 92 },
  ];
  const submissions = [];
  let cursor = 0;
  for (const task of tasks) {
    const score = scores[cursor++ % scores.length];
    const items = template.indicators.map(indicator => ({
      indicator_id: indicator.id,
      value: score[indicator.code],
      comment: `${LABEL}：${indicator.name}指标评分`,
    }));
    const payload = { items, overall_opinion: `${LABEL}：教改项目指标评审意见` };
    await saveDraft({ taskId: task.task_id, expertId: task.expert_id, draft: payload });
    submissions.push(await submitMany({ taskId: task.task_id, expertId: task.expert_id, payload, actorId }));
  }
  return submissions;
}

async function seedTeachingReform(actorId) {
  const def = BATCH_DEFS[0];
  const { batchId, stages } = await createBatch(def, actorId);
  const { templateId } = await createScoreTemplate(batchId);
  const groupName = `${LABEL}-教改专家组`;
  const projectIds = await importProjects(batchId, REFORM_PROJECTS, groupName, actorId);
  for (const projectId of projectIds) {
    await uploadMaterials(batchId, projectId, ['application', 'report', 'support'], actorId);
  }
  const expertIds = [];
  for (const spec of EXPERTS.teaching_reform) expertIds.push(await ensureExpert(spec));
  const group = await db.get('SELECT id FROM review_group WHERE batch_id = ? AND name = ?', [batchId, groupName]);
  await setGroupPanel({ groupId: group.id, expertIds, actorId });
  const tasks = [];
  for (const projectId of projectIds) {
    for (const expertId of expertIds) {
      tasks.push({ ...(await assignOne({ batchId, projectId, expertId, actorId })), stage_id: stages[0].id });
    }
  }
  const submissions = await submitIndicatorTasks({ batchId, templateId, tasks, actorId });
  const summary = await runSummary({
    batchId, cfg: { strategy: 'plain_avg' }, actorId, requestId: `generic:${batchId}:plain_avg`,
  });
  return { batchId, projectIds, expertIds, tasks, submissions, summary };
}

async function seedTeachingCase(actorId) {
  const def = BATCH_DEFS[1];
  const { batchId, stages } = await createBatch(def, actorId);
  const { templateId } = await createScoreTemplate(batchId);
  const groupName = `${LABEL}-案例资格审核组`;
  const [projectId] = await importProjects(batchId, CASE_PROJECTS, groupName, actorId);
  await uploadMaterials(batchId, projectId, ['case_description', 'teaching_design', 'evidence'], actorId);
  const expertIds = [];
  for (const spec of EXPERTS.teaching_case) expertIds.push(await ensureExpert(spec));
  const qualificationGroup = await db.get('SELECT id FROM review_group WHERE batch_id = ? AND name = ?', [batchId, groupName]);
  await setGroupPanel({ groupId: qualificationGroup.id, expertIds: [expertIds[0]], actorId });
  const firstTask = await assignOne({ batchId, projectId, expertId: expertIds[0], actorId });
  const qualificationTemplate = await loadTemplate(firstTask.template_id || (await db.get('SELECT id FROM score_template WHERE batch_id = ? AND status = \'active\'', [batchId])).id);
  await submitMany({ taskId: firstTask.task_id, expertId: expertIds[0], acknowledged: true,
    recommendation: 'recommend', overall_opinion: `${LABEL}：资格审核通过`,
    items: qualificationTemplate.indicators.map(ind => ({ indicator_id: ind.id, value: ind.code === 'VALUE' ? 'high' : ind.code === 'EVIDENCE' ? true : '材料齐全' })) });

  const advanced = await transitionStage({
    batchId, stageId: stages[0].id, action: 'complete', actorId,
    reason: `${LABEL}：资格审核通过，进入专家定性评价`,
    requestId: `generic:${batchId}:qualification:complete`,
  });
  const reviewStage = advanced.to_stage;
  const reviewLink = await db.get('SELECT group_id FROM project_group_link WHERE project_id=? AND stage_id=?', [projectId, reviewStage.id]);
  if (!reviewLink) throw new Error('阶段推进未复制下一阶段分组链接');
  const reviewGroupId = reviewLink.group_id;
  await setGroupPanel({ groupId: reviewGroupId, expertIds, actorId });
  const reviewTasks = [];
  for (const expertId of expertIds) {
    reviewTasks.push(await assignOne({ batchId, projectId, expertId, actorId, groupId: reviewGroupId }));
  }

  const template = await loadTemplate(templateId);
  const byCode = new Map(template.indicators.map(i => [i.code, i]));
  const qualitativePayload = recommendation => ({
    items: [
      { indicator_id: byCode.get('VALUE').id, value: recommendation === 'recommend' ? 'high' : 'medium', comment: `${LABEL}：案例价值判断` },
      { indicator_id: byCode.get('INNOVATION').id, value: `${LABEL}：创新说明文本`, comment: `${LABEL}：定性文本` },
      { indicator_id: byCode.get('EVIDENCE').id, value: recommendation === 'recommend', comment: `${LABEL}：布尔判断` },
    ],
    overall_opinion: `${LABEL}：教学案例定性评审意见`,
    recommendation,
  });
  const submissions = [];
  for (const [index, task] of reviewTasks.entries()) {
    const payload = qualitativePayload(index === 0 ? 'recommend' : 'not_recommend');
    await saveDraft({ taskId: task.task_id, expertId: task.expert_id, draft: payload });
    submissions.push(await submitMany({ taskId: task.task_id, expertId: task.expert_id, payload, actorId }));
  }
  /* 真实走一次撤回/重提，确保定性结果不是直接 INSERT 出来的。 */
  await withdraw({ taskId: reviewTasks[0].task_id, expertId: expertIds[0], reason: `${LABEL}：验证撤回后重提` });
  submissions.push(await submitMany({
    taskId: reviewTasks[0].task_id, expertId: expertIds[0],
    payload: qualitativePayload('recommend'), actorId,
  }));

  const recommendationSummary = await runGenericSummary({
    batchId, groupId: reviewGroupId, stageId: reviewStage.id,
    cfg: { strategy: 'recommendation' }, actorId, requestId: `generic:${batchId}:recommendation`,
  });
  const consensusSummary = await runGenericSummary({
    batchId, groupId: reviewGroupId, stageId: reviewStage.id,
    cfg: { strategy: 'consensus' }, actorId, requestId: `generic:${batchId}:consensus`,
  });
  return {
    batchId, projectId, expertIds, firstTask, reviewTasks, submissions,
    stageHistory: advanced.history, reviewStage, reviewGroupId,
    summaries: [recommendationSummary, consensusSummary],
  };
}

async function describeBatch(batchId) {
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  const ids = async (sql, params) => (await db.all(sql, params)).map(r => r.id);
  const projectIds = await ids('SELECT id FROM project WHERE batch_id = ? ORDER BY title, id', [batchId]);
  return {
    batch_id: batch.id,
    code: batch.code,
    config_hash: batch.effective_config_hash,
    project_ids: projectIds,
    expert_ids: await ids('SELECT DISTINCT expert_id AS id FROM assign_task WHERE batch_id = ? ORDER BY expert_id', [batchId]),
    group_ids: await ids('SELECT id FROM review_group WHERE batch_id = ? ORDER BY id', [batchId]),
    stage_ids: await ids('SELECT id FROM batch_stage WHERE batch_id = ? ORDER BY ordinal', [batchId]),
    task_ids: await ids('SELECT id FROM assign_task WHERE batch_id = ? ORDER BY assigned_at, id', [batchId]),
    submission_ids: await ids('SELECT id FROM review_submission WHERE batch_id = ? ORDER BY ver_no, id', [batchId]),
    snapshot_ids: await ids('SELECT id FROM summary_snapshot WHERE batch_id = ? ORDER BY seq_no, id', [batchId]),
    material_ids: await ids(`SELECT m.id FROM material m JOIN project p ON p.id = m.project_id
      WHERE p.batch_id = ? ORDER BY m.id`, [batchId]),
    stage_history_count: Number((await db.get('SELECT COUNT(*) AS c FROM batch_stage_history WHERE batch_id = ?', [batchId]))?.c || 0),
  };
}

/**
 * 创建两种额外届次的端到端夹具。
 * - 同 code 已存在时默认整届跳过；force=true 只重建这两个夹具届次及其专属账号。
 * - 项目来自配置模板解析/导入，材料来自 simplePdf + addVersion，任务来自 assignOne，
 *   评分/撤回/重提来自 review 服务，汇总来自 summary/generic-summary 服务。
 */
export async function seedGenericFixtures({ force = false } = {}) {
  await ensureReviewTypes();
  const actorId = await adminId();
  const result = { created: 0, skipped: [], recreated: [], batches: {} };
  for (const def of BATCH_DEFS) {
    const existing = await db.get('SELECT * FROM batch WHERE code = ?', [def.code]);
    if (existing && !force) {
      result.skipped.push(def.code);
      result.batches[def.typeCode] = await describeBatch(existing.id);
      continue;
    }
    if (existing) {
      await deleteBatch(existing.id, {
        confirmCode: existing.code, ack: true, acceptLocked: true, acceptLive: true,
      });
      await removeFixtureExperts(def.typeCode);
      result.recreated.push(def.code);
    }
    const seeded = def.typeCode === 'teaching_reform'
      ? await seedTeachingReform(actorId)
      : await seedTeachingCase(actorId);
    result.created += 1;
    result.batches[def.typeCode] = await describeBatch(seeded.batchId);
  }
  return result;
}
