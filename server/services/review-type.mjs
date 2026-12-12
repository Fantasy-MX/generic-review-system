import { db } from '../db/index.mjs';
import { newId, nowStr, j } from '../lib/util.mjs';
import { badRequest, notFound, conflict } from '../lib/errors.mjs';
import { normReviewTime, assertReviewOrder } from '../lib/review-time.mjs';
import {
  CONFIG_SCHEMA_VERSION, REVIEW_TYPE_PRESETS, canonicalConfig, configHash,
  resolveEffectiveConfig, validateReviewConfig,
} from '../lib/review-config.mjs';
import { buildReviewTypeConfig } from '../lib/review-type-templates.mjs';

let legacyColumnsPromise = null;

/** 延迟读取既有 42 列模板，避免 review-config → xlsx-import → 业务服务 的循环依赖。 */
async function legacyImportColumns() {
  if (!legacyColumnsPromise) {
    legacyColumnsPromise = import('./xlsx-import.mjs').then(({ IMPORT_COLUMNS }) => IMPORT_COLUMNS.map(column => ({
      key: column.key,
      header: column.header,
      kind: column.kind,
      note: column.note || '',
      required: column.required === true,
      ...(column.aliases ? { aliases: [...column.aliases] } : {}),
      ...(column.group ? { group: column.group } : {}),
    })));
  }
  return legacyColumnsPromise;
}

function parseStoredConfig(row) {
  try {
    const raw = row.config_json ?? row.effective_config_json;
    const config = j(raw, null);
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('不是 JSON 对象');
    return config;
  } catch (e) {
    const label = row.type_code
      ? `评审类型版本 ${row.type_code} v${row.version_no}`
      : `届次 ${row.code || row.id || row.batch_id || ''}`;
    throw badRequest(`${label} 的有效配置无法解析：${e.message}`);
  }
}

function versionView(row) {
  return row ? { ...row, config: parseStoredConfig(row) } : null;
}

function validationOf(config, storedHash = null) {
  const result = validateReviewConfig(config);
  const errors = [...result.errors];
  if (storedHash && configHash(config) !== storedHash) errors.push('config_hash 与 config_json 的规范哈希不一致');
  return { ...result, errors: [...new Set(errors)], ok: result.ok && errors.length === 0 };
}

function assertValid(result, label) {
  if (!result.ok) throw badRequest(`${label}校验未通过：${result.errors.join('；')}`, {
    errors: result.errors, warnings: result.warnings,
  });
}

async function getTypeRow(typeCode, dbo = db) {
  const type = await dbo.get('SELECT * FROM review_type WHERE code = ?', [typeCode]);
  if (!type) throw notFound(`评审类型不存在：${typeCode}`);
  return type;
}

async function getVersionRow(typeCode, versionNo, dbo = db) {
  const version = await dbo.get('SELECT * FROM review_type_version WHERE type_code = ? AND version_no = ?',
    [typeCode, Number(versionNo)]);
  if (!version) throw notFound(`评审类型版本不存在：${typeCode} v${versionNo}`);
  return version;
}

export async function listReviewTypes() {
  const rows = await db.all(`SELECT t.*,
      (SELECT COUNT(*) FROM review_type_version v WHERE v.type_code = t.code) AS version_count,
      (SELECT v.version_no FROM review_type_version v WHERE v.id = t.latest_version_id) AS latest_version_no,
      (SELECT v.config_json FROM review_type_version v WHERE v.id = t.latest_version_id) AS latest_config_json
    FROM review_type t ORDER BY t.created_at, t.code`);
  return rows.map(row => {
    const latest = j(row.latest_config_json, null);
    const { latest_config_json, ...safe } = row;
    return {
      ...safe,
      latest_version_no: row.latest_version_no ?? null,
      object_label: latest?.meta?.object_label || null,
    };
  });
}

export async function getReviewType(typeCode) {
  const type = await getTypeRow(typeCode);
  const versions = await db.all('SELECT * FROM review_type_version WHERE type_code = ? ORDER BY version_no DESC', [typeCode]);
  const latest = versions.find(v => v.id === type.latest_version_id) || versions[0] || null;
  const latestVersion = versionView(latest);
  return {
    ...type,
    type: { ...type },
    object_label: latestVersion?.config?.meta?.object_label || null,
    versions: versions.map(versionView),
    latest_version: latestVersion,
  };
}

/** 创建一份新草稿；已发布/归档版本的 config_json 永远不被更新。 */
export async function createDraftVersion(typeCode, config, createdBy = null) {
  await getTypeRow(typeCode);
  assertValid(validateReviewConfig(config), `评审类型 ${typeCode}`);
  const canonical = canonicalConfig(config);
  const hash = configHash(canonical);
  return db.tx(async tx => {
    const max = await tx.get('SELECT COALESCE(MAX(version_no), 0) AS n FROM review_type_version WHERE type_code = ?', [typeCode]);
    const versionNo = Number(max?.n || 0) + 1;
    const id = newId();
    const createdAt = nowStr();
    await tx.run(`INSERT INTO review_type_version
      (id, type_code, version_no, status, schema_version, config_json, config_hash, created_by, created_at)
      VALUES (?,?,?,'draft',?,?,?,?,?)`,
    [id, typeCode, versionNo, CONFIG_SCHEMA_VERSION, JSON.stringify(canonical), hash, createdBy, createdAt]);
    return versionView(await getVersionRow(typeCode, versionNo, tx));
  });
}

/** 可传配置对象做纯校验，也可传类型编码检查某个已存版本。 */
export async function validateReviewTypeVersion(typeCode, versionNo) {
  const version = await getVersionRow(typeCode, versionNo);
  const config = parseStoredConfig(version);
  const result = validationOf(config, version.config_hash);
  if (version.schema_version !== CONFIG_SCHEMA_VERSION || config?.meta?.schema_version !== CONFIG_SCHEMA_VERSION) {
    result.errors.push(`版本 schema_version 必须为 ${CONFIG_SCHEMA_VERSION}`);
    result.ok = false;
  }
  return { ...result, type_code: typeCode, version_no: Number(versionNo), version_id: version.id };
}

/** 发布事务：复核配置与 hash、归档旧发布版、推进 latest_version_id；审计由路由负责。 */
export async function publishReviewTypeVersion(typeCode, versionNo, { publishedBy = null } = {}) {
  return db.tx(async tx => {
    const version = await getVersionRow(typeCode, versionNo, tx);
    if (version.status === 'archived') throw conflict('已归档版本不能重新发布，请基于它创建新草稿');
    if (version.status === 'published') return versionView(version);
    const config = parseStoredConfig(version);
    const checked = validationOf(config, version.config_hash);
    if (version.schema_version !== CONFIG_SCHEMA_VERSION || config?.meta?.schema_version !== CONFIG_SCHEMA_VERSION) {
      checked.errors.push(`版本 schema_version 必须为 ${CONFIG_SCHEMA_VERSION}`);
      checked.ok = false;
    }
    assertValid(checked, `评审类型 ${typeCode} v${versionNo}`);
    const at = nowStr();
    await tx.run(`UPDATE review_type_version SET status = 'archived'
      WHERE type_code = ? AND status = 'published' AND id <> ?`, [typeCode, version.id]);
    await tx.run(`UPDATE review_type_version SET status = 'published', published_at = ?, published_by = ?
      WHERE id = ? AND status = 'draft'`, [at, publishedBy, version.id]);
    await tx.run(`UPDATE review_type SET latest_version_id = ?, status = 'active', updated_at = ? WHERE code = ?`,
      [version.id, at, typeCode]);
    return versionView(await getVersionRow(typeCode, versionNo, tx));
  });
}

/**
 * 保证三种预置类型和可用的 v1。v1 已存在时只做校验/必要的发布状态迁移，
 * 绝不覆盖管理员已经保存的 config_json；后续发布 v2 时 v1 正常归档。
 */
export async function ensureReviewTypes() {
  const configs = {};
  for (const [code, preset] of Object.entries(REVIEW_TYPE_PRESETS)) {
    const config = canonicalConfig(preset.config);
    if (code === 'teaching_award') {
      config.import_template.columns = await legacyImportColumns();
      config.import_template.columns_count = config.import_template.columns.length;
    }
    assertValid(validateReviewConfig(config), `预置评审类型 ${code}`);
    configs[code] = config;
  }

  return db.tx(async tx => {
    const results = [];
    for (const [code, preset] of Object.entries(REVIEW_TYPE_PRESETS)) {
      const at = nowStr();
      let type = await tx.get('SELECT * FROM review_type WHERE code = ?', [code]);
      if (!type) {
        const id = `review_type_${code}`;
        await tx.run(`INSERT INTO review_type (id, code, name, description, status, created_at, updated_at)
          VALUES (?,?,?,?,'active',?,?)`, [id, code, preset.name, preset.description, at, at]);
        type = await getTypeRow(code, tx);
      }
      let version = await tx.get("SELECT * FROM review_type_version WHERE type_code = ? AND version_no = 1", [code]);
      if (!version) {
        const id = `review_type_${code}_v1`;
        const config = configs[code];
        await tx.run(`INSERT INTO review_type_version
          (id, type_code, version_no, status, schema_version, config_json, config_hash, created_by, created_at, published_at, published_by)
          VALUES (?,?,1,'published',?,?,?,NULL,?,?,NULL)`,
        [id, code, CONFIG_SCHEMA_VERSION, JSON.stringify(config), configHash(config), at, at]);
        version = await tx.get("SELECT * FROM review_type_version WHERE type_code = ? AND version_no = 1", [code]);
      } else {
        const checked = validationOf(parseStoredConfig(version), version.config_hash);
        assertValid(checked, `预置评审类型 ${code} v1`);
        if (version.status === 'draft') {
          await tx.run(`UPDATE review_type_version SET status = 'published', published_at = ?, published_by = NULL
            WHERE id = ? AND status = 'draft'`, [at, version.id]);
          version = await tx.get('SELECT * FROM review_type_version WHERE id = ?', [version.id]);
        }
      }
      /* v1 在发布 v2 后归档是正常状态，不把 latest 回拨；只有从未绑定 latest 时才补 v1。 */
      if (!type.latest_version_id) {
        await tx.run('UPDATE review_type SET latest_version_id = ?, updated_at = ? WHERE code = ?', [version.id, at, code]);
      }
      results.push({ type_code: code, type_id: type.id, version_id: version.id, version_no: 1, status: version.status });
    }
    return results;
  });
}

/** 显式绑定会冻结届次快照；已绑定的届次不能原地覆盖，避免在评数据换口径。 */
export async function bindBatchToType(batchId, typeCode, versionNo, overrides = {}) {
  return db.tx(async tx => {
    const batch = await tx.get('SELECT * FROM batch WHERE id = ?', [batchId]);
    if (!batch) throw notFound('届次不存在');
    if (batch.effective_config_json) {
      throw conflict('该届次已绑定评审类型快照，不能覆盖；请新建届次或使用新的覆盖版本');
    }
    const type = await getTypeRow(typeCode, tx);
    const version = versionNo === null || versionNo === undefined || versionNo === ''
      ? (type.latest_version_id
        ? await tx.get('SELECT * FROM review_type_version WHERE id = ?', [type.latest_version_id])
        : await tx.get("SELECT * FROM review_type_version WHERE type_code = ? AND status = 'published' ORDER BY version_no DESC LIMIT 1", [typeCode]))
      : await getVersionRow(typeCode, versionNo, tx);
    if (!version) throw notFound(`评审类型 ${typeCode} 尚未发布可用版本`);
    if (version.status === 'draft') throw conflict('草稿版本不能绑定届次，请先发布');
    const base = parseStoredConfig(version);
    const effective = resolveEffectiveConfig(base, overrides);
    assertValid(validateReviewConfig(effective), `届次 ${batch.code} 的有效配置`);
    const hash = configHash(effective);
    const workflowMode = effective.workflow.mode === 'legacy' ? 'legacy' : 'stage';
    const at = nowStr();
    await tx.run(`UPDATE batch SET review_type_code = ?, review_type_version_id = ?, effective_config_json = ?,
      effective_config_hash = ?, workflow_mode = ?, updated_at = ? WHERE id = ? AND effective_config_json IS NULL`,
    [type.code, version.id, JSON.stringify(canonicalConfig(effective)), hash, workflowMode, at, batchId]);
    const stages = [];
    if (workflowMode === 'stage') {
      for (const stage of effective.workflow.stages) {
        const id = newId();
        const first = stage.ordinal === 1;
        const reviewStart = normReviewTime(stage.review_start, `阶段「${stage.name}」开始时间`);
        const reviewEnd = normReviewTime(stage.review_end, `阶段「${stage.name}」截止时间`);
        assertReviewOrder(reviewStart, reviewEnd, `阶段「${stage.name}」`);
        await tx.run(`INSERT INTO batch_stage
          (id, batch_id, stage_key, name, kind, ordinal, round_no, status, config_json, review_start, review_end, started_at, completed_at, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, batchId, stage.key, stage.name, stage.kind, stage.ordinal, stage.round_no,
          first ? 'active' : 'pending', JSON.stringify(canonicalConfig(stage.config || {})), reviewStart, reviewEnd, first ? at : null, null, at]);
        stages.push(await tx.get('SELECT * FROM batch_stage WHERE id = ?', [id]));
      }
    }
    const bound = await tx.get('SELECT * FROM batch WHERE id = ?', [batchId]);
    if (!bound?.effective_config_json) throw conflict('届次绑定失败：快照未写入');
    return { batch: bound, config: effective, hash, stages };
  });
}

/** 旧届次只冻结 teaching_award v1，并显式保持 legacy；绝不创建阶段或改变旧业务状态。 */
export async function bindUnboundBatches() {
  const batches = await db.all(`SELECT * FROM batch
    WHERE review_type_code IS NULL OR review_type_version_id IS NULL OR effective_config_json IS NULL
    ORDER BY created_at, id`);
  const bound = [];
  for (const batch of batches) {
    await bindBatchToType(batch.id, 'teaching_award', 1, { workflow: { mode: 'legacy' } });
    bound.push({ batch_id: batch.id, batch_code: batch.code, review_type_code: 'teaching_award', version_no: 1, workflow_mode: 'legacy' });
  }
  return { bound, count: bound.length };
}

/** 已冻结配置直接解析返回，不查询 latest_version，也不实时合并类型最新版。 */
export async function getEffectiveConfig(batchId) {
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');
  if (!batch.effective_config_json) throw notFound('届次尚未绑定评审类型快照');
  return parseStoredConfig(batch);
}

export async function getBatchSchema(batchId) {
  const batch = await db.get('SELECT * FROM batch WHERE id = ?', [batchId]);
  if (!batch) throw notFound('届次不存在');
  if (!batch.effective_config_json) throw notFound('届次尚未绑定评审类型快照');
  const config = parseStoredConfig(batch);
  const stages = await db.all('SELECT * FROM batch_stage WHERE batch_id = ? ORDER BY ordinal, round_no, created_at', [batchId]);
  const hash = batch.effective_config_hash || configHash(config);
  return {
    review_type_code: batch.review_type_code,
    review_type_version_id: batch.review_type_version_id,
    workflow_mode: batch.workflow_mode,
    hash,
    config_hash: hash,
    meta: config.meta,
    fields: (config.fields || []).map(field => ({
      ...field,
      storage: field.storage || (field.project_column ? `project.${field.project_column}` : 'dynamic'),
    })),
    materials: (config.materials || []).map(material => ({
      ...material,
      code: material.requirement_code || material.code || material.key,
      required: Number(material.min) > 0,
    })),
    import_template: config.import_template,
    stages: stages.map(stage => ({ ...stage, config: j(stage.config_json, {}) })),
    scoring: { ...config.scoring, name: config.scoring.name || `${config.meta.name}评分表` },
    summary: config.summary,
    labels: { object: config.meta.object_label, ...(config.meta.labels || {}) },
    tags: config.meta.tags || [],
    capabilities: config.capabilities,
  };
}

/* 路由层语义包装：创建类型、克隆/保存草稿、可选配置发布。 */
export async function createReviewType(input = {}, actorId = null) {
  const code = String(input.code || '').trim().toLowerCase();
  const name = String(input.name || '').trim();
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(code)) throw badRequest('类型编码需为小写字母开头、仅含小写字母/数字/下划线，长度 2~64');
  if (!name) throw badRequest('请填写评审类型名称');
  const id = newId();
  const at = nowStr();
  try {
    await db.run(`INSERT INTO review_type (id, code, name, description, status, created_at, updated_at)
      VALUES (?,?,?,?,'active',?,?)`, [id, code, name, String(input.description || '').trim(), at, at]);
  } catch (e) {
    if (/UNIQUE constraint failed/i.test(String(e?.message || e))) throw conflict(`评审类型编码已存在：${code}`);
    throw e;
  }
  return getTypeRow(code);
}

export async function createVersion(typeCode, body = {}, actorId = null) {
  let config = body.config;
  if (!config) {
    const type = await getTypeRow(typeCode);
    const latest = type.latest_version_id
      ? await db.get('SELECT * FROM review_type_version WHERE id = ?', [type.latest_version_id])
      : await db.get("SELECT * FROM review_type_version WHERE type_code = ? AND status = 'published' ORDER BY version_no DESC LIMIT 1", [typeCode]);
    if (!latest) {
      /* 新自定义类型从最小可用的“简单整体评分”模板开始，不再继承成果奖 legacy/42 列配置。 */
      config = buildReviewTypeConfig('simple_overall', { name: type.name, description: type.description, code: type.code, objectLabel: '对象' });
    } else {
      config = parseStoredConfig(latest);
    }
  }
  return createDraftVersion(typeCode, config, actorId);
}

export async function updateVersion(typeCode, versionNo, body = {}, actorId = null, ifMatch = '') {
  const version = await getVersionRow(typeCode, versionNo);
  if (version.status !== 'draft') throw conflict('只有草稿版本可以修改；发布后不可变');
  const expected = String(ifMatch || body.base_hash || version.config_hash || '');
  if (expected !== String(version.config_hash || '')) throw conflict('配置已被其他管理员修改，请刷新后重试');
  if (body.config === undefined) return versionView(version);
  assertValid(validateReviewConfig(body.config), `评审类型 ${typeCode} v${versionNo}`);
  const canonical = canonicalConfig(body.config);
  const hash = configHash(canonical);
  const updated = await db.run('UPDATE review_type_version SET config_json = ?, config_hash = ? WHERE id = ? AND status = ? AND config_hash = ?',
    [JSON.stringify(canonical), hash, version.id, 'draft', expected]);
  if (!Number(updated?.changes || 0)) throw conflict('配置已被其他管理员修改，请刷新后重试');
  return versionView(await getVersionRow(typeCode, versionNo));
}

export async function validateVersion(typeCode, versionNo, body = {}) {
  if (body.config !== undefined) {
    const result = validateReviewConfig(body.config);
    return { ...result, type_code: typeCode, version_no: Number(versionNo), hash: configHash(body.config) };
  }
  return validateReviewTypeVersion(typeCode, versionNo);
}

export async function publishVersion(typeCode, versionNo, body = {}, actorId = null, ifMatch = '') {
  const current = await getVersionRow(typeCode, versionNo);
  if (ifMatch && String(ifMatch) !== String(current.config_hash || '')) throw conflict('配置已被其他管理员修改，请刷新后重试');
  if (body.config !== undefined) await updateVersion(typeCode, versionNo, body, actorId, ifMatch);
  const validation = await validateReviewTypeVersion(typeCode, versionNo);
  const version = await publishReviewTypeVersion(typeCode, versionNo, { publishedBy: actorId });
  /* 同时兼容路由直接读取 version.id 与需要 {version, validation} 的调用方；不构成循环引用。 */
  return { ...version, version, validation };
}

/* 简短别名，便于路由层按 list/get/create/validate/publish 语义调用。 */
export const list = listReviewTypes;
export const get = getReviewType;
export const validate = (typeOrConfig, versionNo) => typeof typeOrConfig === 'string'
  ? validateReviewTypeVersion(typeOrConfig, versionNo)
  : validateReviewConfig(typeOrConfig);
export const publish = publishReviewTypeVersion;
