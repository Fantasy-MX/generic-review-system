import { db } from '../db/index.mjs';
import { newId, nowStr, clean } from '../lib/util.mjs';
import { badRequest, conflict, notFound, isUniqueClash } from '../lib/errors.mjs';
import { hashPasswordAsync, genPassword, sealPassword, invalidateAccountCache } from '../lib/auth.mjs';

export async function listAdminAccounts() {
  return db.all(`SELECT a.id, a.login_name, a.name, a.role, a.department_name, a.status, a.last_login_at, a.created_at,
      (SELECT COUNT(*) FROM batch_manager m WHERE m.account_id=a.id) AS managed_batches
    FROM account a WHERE a.role IN ('admin','department_admin') ORDER BY a.role, a.name, a.id`);
}

export async function createDepartmentAdmin(input = {}) {
  const login = clean(input.login_name, 64);
  const name = clean(input.name, 64);
  const department = clean(input.department_name, 120);
  if (login.length < 3) throw badRequest('登录账号至少 3 位');
  if (!name) throw badRequest('请填写管理员姓名');
  if (!department) throw badRequest('请填写所属部门');
  const initial = genPassword();
  const { salt, hash } = await hashPasswordAsync(initial);
  const id = newId(), at = nowStr();
  try {
    await db.tx(async tx => {
      if (await tx.get('SELECT id FROM account WHERE login_name=?', [login])) throw conflict(`登录账号「${login}」已存在`);
      await tx.run(`INSERT INTO account (id,login_name,name,role,department_name,password_hash,password_salt,pwd_enc,must_change_pwd,status,created_at,pwd_updated_at)
        VALUES (?,?,?,?,?,?,?,?,1,'active',?,?)`, [id, login, name, 'department_admin', department, hash, salt, sealPassword(initial), at, at]);
    });
  } catch (e) {
    if (isUniqueClash(e, 'login_name')) throw conflict(`登录账号「${login}」已存在`);
    throw e;
  }
  return { id, login_name: login, name, role: 'department_admin', department_name: department, initial_password: initial };
}

export async function updateDepartmentAdmin(id, input = {}) {
  const acc = await db.get("SELECT id, name FROM account WHERE id=? AND role='department_admin'", [id]);
  if (!acc) throw notFound('部门管理员不存在');
  const sets = [], args = [];
  if (input.name !== undefined) {
    const name = clean(input.name, 64);
    if (!name) throw badRequest('请填写管理员姓名');
    sets.push('name=?'); args.push(name);
  }
  if (input.department_name !== undefined) {
    const department = clean(input.department_name, 120);
    if (!department) throw badRequest('请填写所属部门');
    sets.push('department_name=?'); args.push(department);
  }
  if (input.status !== undefined) {
    if (!['active', 'disabled'].includes(input.status)) throw badRequest('状态只能是 active 或 disabled');
    sets.push('status=?'); args.push(input.status);
  }
  if (!sets.length) return acc;
  sets.push('updated_at=?'); args.push(nowStr(), id);
  await db.run(`UPDATE account SET ${sets.join(',')} WHERE id=? AND role='department_admin'`, args);
  invalidateAccountCache(id);
  return db.get('SELECT id,login_name,name,role,department_name,status FROM account WHERE id=?', [id]);
}

export async function resetDepartmentAdminPassword(id) {
  const acc = await db.get("SELECT id, name FROM account WHERE id=? AND role='department_admin'", [id]);
  if (!acc) throw notFound('部门管理员不存在');
  const pwd = genPassword();
  const { salt, hash } = await hashPasswordAsync(pwd);
  const at = nowStr();
  await db.run(`UPDATE account SET password_hash=?,password_salt=?,pwd_enc=?,must_change_pwd=1,failed_count=0,locked_until=NULL,pwd_updated_at=?,updated_at=? WHERE id=?`,
    [hash, salt, sealPassword(pwd), at, at, id]);
  invalidateAccountCache(id);
  return { id, initial_password: pwd };
}
