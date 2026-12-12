import { Router } from 'express';
import { h, ok, idempotent } from '../lib/http.mjs';
import { requireSuperAdmin } from '../lib/auth.mjs';
import { clean } from '../lib/util.mjs';
import { notFound } from '../lib/errors.mjs';
import { unsealPassword } from '../lib/auth.mjs';
import { db } from '../db/index.mjs';
import { audit } from '../lib/audit.mjs';
import { listAdminAccounts, createDepartmentAdmin, updateDepartmentAdmin, resetDepartmentAdminPassword } from '../services/admin-account.mjs';

const r = Router();
const superAdmin = requireSuperAdmin();

r.get('/', superAdmin, h(async (req, res) => ok(res, { admins: await listAdminAccounts() })));

r.post('/', superAdmin, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const created = await createDepartmentAdmin(req.body || {});
    await audit(req, { action: 'admin.create', objectType: 'account', objectId: created.id, objectLabel: created.name,
      detail: { login_name: created.login_name, department_name: created.department_name, role: created.role } });
    return created;
  });
  ok(res, out);
}));

r.patch('/:id', superAdmin, h(async (req, res) => {
  const updated = await updateDepartmentAdmin(clean(req.params.id, 64), req.body || {});
  await audit(req, { action: 'admin.update', objectType: 'account', objectId: updated.id, objectLabel: updated.name,
    detail: { fields: Object.keys(req.body || {}), department_name: updated.department_name, status: updated.status } });
  ok(res, { admin: updated });
}));

r.post('/:id/reset-password', superAdmin, h(async (req, res) => {
  const out = await idempotent(req, async () => {
    const reset = await resetDepartmentAdminPassword(clean(req.params.id, 64));
    await audit(req, { action: 'admin.reset_password', objectType: 'account', objectId: reset.id, detail: {} });
    return reset;
  });
  ok(res, out);
}));

r.get('/:id/credential', superAdmin, h(async (req, res) => {
  const acc = await db.get("SELECT id,name,login_name,pwd_enc,pwd_updated_at FROM account WHERE id=? AND role='department_admin'", [clean(req.params.id, 64)]);
  if (!acc) throw notFound('部门管理员不存在');
  const password = unsealPassword(acc.pwd_enc);
  await audit(req, { action: 'admin.credential_view', objectType: 'account', objectId: acc.id, objectLabel: acc.name, detail: {} });
  ok(res, { credential: { id: acc.id, name: acc.name, login_name: acc.login_name, password, password_visible: !!password,
    note: password ? '初始口令可查看；管理员自行改密后不可解密' : '管理员已自行修改口令，只能重置' } });
}));

export default r;
