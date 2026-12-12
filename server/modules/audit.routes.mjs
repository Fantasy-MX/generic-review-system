import { Router } from 'express';
import { db } from '../db/index.mjs';
import { h, ok, pageOf, like } from '../lib/http.mjs';
import { requireManagement } from '../lib/auth.mjs';
import { assertBatchAccess, requestAdminScope, batchScopeSql, resourceBatchId } from '../lib/access.mjs';
import { clean, j } from '../lib/util.mjs';
import { auditSummary } from '../lib/audit.mjs';
import { forbidden } from '../lib/errors.mjs';

const r = Router();
const admin = requireManagement();

/** 轨迹先定位对象真实届次；对象已删除时才回退到服务端留痕中的唯一届次。 */
async function resolveTraceBatchId(account, objectType, objectId) {
  if (objectType === 'batch') {
    await assertBatchAccess(account, objectId);
    return objectId;
  }
  if (objectType === 'batch_stage') {
    const stage = await db.get('SELECT batch_id FROM batch_stage WHERE id = ?', [objectId]);
    if (stage?.batch_id) {
      await assertBatchAccess(account, stage.batch_id);
      return stage.batch_id;
    }
  }
  let batchId = null;
  try {
    batchId = await resourceBatchId(objectType, objectId);
  } catch (e) {
    if (!String(e?.message || '').startsWith('未登记的权限资源类型')) throw e;
  }
  if (batchId) {
    await assertBatchAccess(account, batchId);
    return batchId;
  }
  /* 只需要判断是否唯一，取两条即可；不要为一次回退枚举对象的历史全部分布。 */
  const rows = await db.all(
    'SELECT DISTINCT batch_id FROM audit_log WHERE object_type = ? AND object_id = ? AND batch_id IS NOT NULL LIMIT 2',
    [objectType, objectId]);
  if (rows.length !== 1) throw forbidden('无权访问该对象轨迹');
  await assertBatchAccess(account, rows[0].batch_id);
  return rows[0].batch_id;
}

/** 操作留痕查询：可按项目、按操作人、按动作过滤（需求：关键操作全程留痕，可按项目/操作人导出） */
r.get('/', admin, h(async (req, res) => {
  const { page, size, offset } = pageOf(req, 50);
  const where = ['1=1'];
  const args = [];
  if (req.query.batch_id) {
    const batchId = clean(req.query.batch_id, 32);
    await assertBatchAccess(req.account, batchId);
    where.push('l.batch_id = ?'); args.push(batchId);
  }
  const scope = await requestAdminScope(req);
  if (!scope.all) {
    const access = batchScopeSql('l', scope, 'batch_id');
    where.push(access.sql); args.push(...access.args);
  }
  if (req.query.actor_id) { where.push('l.actor_id = ?'); args.push(clean(req.query.actor_id, 32)); }
  if (req.query.object_type) { where.push('l.object_type = ?'); args.push(String(req.query.object_type)); }
  if (req.query.object_id) { where.push('l.object_id = ?'); args.push(clean(req.query.object_id, 32)); }
  if (req.query.action) { where.push("l.action LIKE ? ESCAPE '!'"); args.push(like(req.query.action)); }
  /* 关键字搜索：评审对象名称、专家/操作人名称、动作与详情文本。
     项目名不冗余进 audit_log，按 object_type 的对象 id 反查 project / assign_task→project；
     actor 名称用 EXISTS 而不是 JOIN，保证 count / facet / span 三条同源查询都不受连接行数影响。 */
  if (req.query.kw) {
    const k = like(clean(req.query.kw, 100));
    where.push(`(l.object_label LIKE ? ESCAPE '!'
      OR l.detail_json LIKE ? ESCAPE '!'
      OR l.action LIKE ? ESCAPE '!'
      OR EXISTS (SELECT 1 FROM account aa WHERE aa.id = l.actor_id AND aa.name LIKE ? ESCAPE '!')
      OR EXISTS (SELECT 1 FROM project p WHERE p.id = l.object_id AND p.title LIKE ? ESCAPE '!')
      OR EXISTS (SELECT 1 FROM assign_task t JOIN project p2 ON p2.id = t.project_id
                 WHERE t.id = l.object_id AND p2.title LIKE ? ESCAPE '!'))`);
    args.push(k, k, k, k, k, k);
  }
  if (req.query.from) { where.push('l.created_at >= ?'); args.push(clean(req.query.from, 32)); }
  if (req.query.to) { where.push('l.created_at <= ?'); args.push(clean(req.query.to, 32)); }
  const base = `FROM audit_log l WHERE ${where.join(' AND ')}`;
  /* 排序白名单：不拼接用户原值，避免 SQL 注入；默认按时间倒序。 */
  const SORT_COLS = { created_at: 'l.created_at', action: 'l.action', object_type: 'l.object_type', object_label: 'l.object_label', actor: 'a.name', batch: 'l.batch_id' };
  const sortKey = SORT_COLS[String(req.query.sort || '')] ? String(req.query.sort) : 'created_at';
  const sortDir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const orderSql = `${SORT_COLS[sortKey]} ${sortDir}, l.id ${sortDir}`;
  const [totalRow, facet, span] = await Promise.all([
    db.get(`SELECT COUNT(*) AS c ${base}`, args),
    /* 动作分布与时间跨度按"整个筛选条件"统计，不是按当前这一页：
       界面拿当前页数字当全量说"这一周主要做了 X"，翻页之后结论就变了 */
    db.all(`SELECT l.action, COUNT(*) AS c ${base} GROUP BY l.action ORDER BY c DESC LIMIT 12`, args),
    db.get(`SELECT MIN(l.created_at) AS first_at, MAX(l.created_at) AS last_at ${base}`, args),
  ]);
  const rows = await db.all(
    `SELECT l.*, a.name AS actor_name FROM audit_log l LEFT JOIN account a ON a.id = l.actor_id WHERE ${where.join(' AND ')} ORDER BY ${orderSql} LIMIT ? OFFSET ?`,
    [...args, size, offset]);
  ok(res, {
    logs: rows.map(x => {
      const detail = j(x.detail_json, {});
      return { ...x, detail, summary: auditSummary({ ...x, detail }) };
    }),
    total: totalRow?.c || 0, page, size,
    facets: { actions: facet.map(f => ({ action: f.action, count: Number(f.c) })), first_at: span?.first_at || null, last_at: span?.last_at || null },
  });
}));

/* 下拉只枚举最近日志，且按管辖范围缓存 30 秒：避免每次打开审计页都 DISTINCT 全表。
   缓存键包含管辖届次集合，授权变化立即换键，不会把 A 管理员的选项泄露给 B。 */
const ACTION_SCAN_LIMIT = 5000;
const ACTION_OPTION_LIMIT = 200;
const ACTION_CACHE_TTL_MS = 30000;
const actionCache = new Map();
const byText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

async function actionOptions(scope) {
  const key = scope.all ? 'all' : [...(scope.batchIds || [])].map(String).sort().join(',');
  const cached = actionCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (actionCache.size >= 64) actionCache.delete(actionCache.keys().next().value);
  const access = batchScopeSql('l', scope, 'batch_id');
  /* 先限量最近日志，再去重；单纯 DISTINCT ... LIMIT 仍会扫描整张审计表。 */
  const rows = await db.all(
    `SELECT l.action, l.object_type, l.actor_id, a.name AS actor_name, a.role AS actor_role
       FROM (SELECT action, object_type, actor_id, batch_id FROM audit_log l
             WHERE ${access.sql} ORDER BY l.created_at DESC, l.id DESC LIMIT ${ACTION_SCAN_LIMIT}) l
       LEFT JOIN account a ON a.id = l.actor_id`, access.args);
  const actions = new Set(), objectTypes = new Set(), actors = new Map();
  for (const row of rows) {
    actions.add(row.action); objectTypes.add(row.object_type);
    if (row.actor_id && !actors.has(row.actor_id)) {
      actors.set(row.actor_id, { id: row.actor_id, name: row.actor_name, role: row.actor_role });
    }
  }
  const value = {
    actions: [...actions].sort(byText).slice(0, ACTION_OPTION_LIMIT),
    object_types: [...objectTypes].sort(byText).slice(0, ACTION_OPTION_LIMIT),
    actors: [...actors.values()].sort((a, b) => byText(a.name || '', b.name || '') || byText(a.id, b.id)).slice(0, ACTION_OPTION_LIMIT),
  };
  actionCache.set(key, { value, expiresAt: Date.now() + ACTION_CACHE_TTL_MS });
  return value;
}

/** 动作字典：最近日志的有界枚举，响应字段与旧接口一致，供筛选下拉 */
r.get('/actions', admin, h(async (req, res) => {
  ok(res, await actionOptions(await requestAdminScope(req)));
}));

/** 单对象轨迹（项目详情/专家详情内嵌时间线）：默认最近 200 条，支持 page/size 分页。 */
r.get('/trace/:objectType/:objectId', admin, h(async (req, res) => {
  const objectType = clean(req.params.objectType, 32);
  const objectId = clean(req.params.objectId, 32);
  const { page, size, offset } = pageOf(req, 200, 500);
  const scope = await requestAdminScope(req);
  const where = ['l.object_type = ?', 'l.object_id = ?'];
  const args = [objectType, objectId];
  if (!scope.all) {
    const batchId = await resolveTraceBatchId(req.account, objectType, objectId);
    where.push('l.batch_id = ?'); args.push(batchId);
  }
  /* 内层先取当前页最近记录，外层恢复时间正序；旧调用方仍按原顺序展示。 */
  const [totalRow, rows] = await Promise.all([
    db.get(`SELECT COUNT(*) AS c FROM audit_log l WHERE ${where.join(' AND ')}`, args),
    db.all(
      `SELECT l.*, a.name AS actor_name
         FROM (SELECT * FROM audit_log l WHERE ${where.join(' AND ')}
               ORDER BY l.created_at DESC, l.id DESC LIMIT ? OFFSET ?) l
         LEFT JOIN account a ON a.id = l.actor_id ORDER BY l.created_at, l.id`, [...args, size, offset]),
  ]);
  ok(res, { trace: rows, total: Number(totalRow?.c || 0), page, size });
}));

export default r;
