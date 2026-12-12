import { db } from '../db/index.mjs';
import { forbidden } from './errors.mjs';
import { nowStr } from './util.mjs';

const MANAGEMENT_ROLES = new Set(['admin', 'department_admin']);

export const isManagement = account => MANAGEMENT_ROLES.has(String(account?.role || ''));
export const isSuperAdmin = account => account?.role === 'admin';

/** 当前管理员的数据范围；超级管理员 all=true，部门管理员为空集合时绝不退化成全量。 */
export async function adminScope(account, runner = db) {
  if (!isManagement(account)) return { all: false, batchIds: [] };
  if (isSuperAdmin(account)) return { all: true, batchIds: null };
  const rows = await runner.all(
    `SELECT DISTINCT b.id FROM batch b
       LEFT JOIN batch_manager m ON m.batch_id = b.id AND m.account_id = ?
      WHERE b.created_by = ? OR m.account_id = ? ORDER BY b.id`,
    [account.id, account.id, account.id]);
  return { all: false, batchIds: rows.map(row => row.id) };
}

export async function canAccessBatch(account, batchId, runner = db, scope = null) {
  if (!batchId || !isManagement(account)) return false;
  if (isSuperAdmin(account)) return true;
  const allowed = scope || await adminScope(account, runner);
  return allowed.batchIds.includes(String(batchId));
}

export async function assertBatchAccess(account, batchId, runner = db, scope = null) {
  if (!await canAccessBatch(account, batchId, runner, scope)) throw forbidden('无权访问该届次及其下属数据');
  return true;
}

/** SQL 范围条件；调用方必须把 args 放在对应位置。空集合用 0=1，不能省略 WHERE。 */
export function batchScopeSql(alias, scope, column = 'id') {
  if (scope?.all) return { sql: '1=1', args: [] };
  const ids = (scope?.batchIds || []).map(String);
  if (!ids.length) return { sql: '0=1', args: [] };
  return { sql: `${alias}.${column} IN (${ids.map(() => '?').join(',')})`, args: ids };
}

export async function requestAdminScope(req, runner = db) {
  if (!req.adminScope) req.adminScope = await adminScope(req.account, runner);
  return req.adminScope;
}

const RESOURCE_BATCH_SQL = {
  project: 'SELECT batch_id AS batch_id FROM project WHERE id = ?',
  review_group: 'SELECT batch_id AS batch_id FROM review_group WHERE id = ?',
  assign_task: 'SELECT batch_id AS batch_id FROM assign_task WHERE id = ?',
  review_sheet: 'SELECT batch_id AS batch_id FROM review_sheet WHERE id = ?',
  review_submission: 'SELECT batch_id AS batch_id FROM review_submission WHERE id = ?',
  summary_snapshot: 'SELECT batch_id AS batch_id FROM summary_snapshot WHERE id = ?',
  import_job: 'SELECT batch_id AS batch_id FROM import_job WHERE id = ?',
  upload_session: 'SELECT batch_id AS batch_id FROM upload_session WHERE id = ?',
  reminder_plan: 'SELECT batch_id AS batch_id FROM reminder_plan WHERE id = ?',
  stage_decision: 'SELECT batch_id AS batch_id FROM stage_decision WHERE id = ?',
  assign_gap: 'SELECT batch_id AS batch_id FROM assign_gap WHERE id = ?',
  material: 'SELECT p.batch_id AS batch_id FROM material m JOIN project p ON p.id=m.project_id WHERE m.id=?',
  material_version: 'SELECT p.batch_id AS batch_id FROM material_version v JOIN material m ON m.id=v.material_id JOIN project p ON p.id=m.project_id WHERE v.id=?',
  audit_log: 'SELECT batch_id AS batch_id FROM audit_log WHERE id=?',
};

export async function resourceBatchId(resource, id, runner = db) {
  const sql = RESOURCE_BATCH_SQL[resource];
  if (!sql) throw new Error(`未登记的权限资源类型：${resource}`);
  const row = await runner.get(sql, [id]);
  return row?.batch_id || null;
}

export async function assertResourceAccess(account, resource, id, runner = db, scope = null) {
  const batchId = await resourceBatchId(resource, id, runner);
  if (!batchId) {
    if (isSuperAdmin(account)) return null;
    throw forbidden('无权访问该数据');
  }
  await assertBatchAccess(account, batchId, runner, scope);
  return batchId;
}

/** Express 中间件：按 query/body/params 中的届次号校验管辖范围。 */
export function requireBatchField(source = 'query', key = 'batch_id') {
  return async (req, res, next) => {
    try {
      const batchId = req[source]?.[key];
      /* 超级管理员的全局列表允许不带届次；部门管理员一旦进入届次守卫就必须明确届次，缺字段 fail-closed。 */
      if (!batchId) {
        if (isSuperAdmin(req.account)) return next();
        throw forbidden('请指定可访问的届次');
      }
      const scope = await requestAdminScope(req);
      await assertBatchAccess(req.account, batchId, db, scope); next();
    }
    catch (e) { next(e); }
  };
}

/** Express 中间件：按资源 ID 反查真实届次，不信任请求体自报的 batch_id。 */
export function requireResourceField(resource, param = 'id') {
  return async (req, res, next) => {
    try {
      /* 复用请求级 scope：一个请求可能同时经过批级与资源级两道守卫，不能各查一遍管辖届次 */
      const scope = await requestAdminScope(req);
      await assertResourceAccess(req.account, resource, req.params?.[param], db, scope); next();
    }
    catch (e) { next(e); }
  };
}

/** 创建人自动获得管辖；同一事务内写入，避免“届次已建但创建人无权访问”。 */
export async function grantCreatorScope(tx, batchId, account) {
  if (!isManagement(account) || !batchId) return;
  const at = nowStr();
  const old = await tx.get('SELECT relation FROM batch_manager WHERE batch_id=? AND account_id=?', [batchId, account.id]);
  if (!old) await tx.run('INSERT INTO batch_manager (batch_id,account_id,relation,assigned_by,created_at) VALUES (?,?,?,?,?)',
    [batchId, account.id, 'creator', account.id, at]);
  else if (old.relation !== 'creator') await tx.run("UPDATE batch_manager SET relation='creator' WHERE batch_id=? AND account_id=?", [batchId, account.id]);
}
