/** 超级管理员 / 部门管理员数据隔离专项回归。自带临时库，不写演示数据。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-role-scope-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'scope.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'role-scope-test-secret';
process.env.ADMIN_INIT_PASSWORD = 'RoleScope#2026';

const { createApp } = await import('../server/app.mjs');
const { db, migrate } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { ensureReviewTypes } = await import('../server/services/review-type.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const config = (await import('../server/config.mjs')).default;

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(config.db.file) || !inside(config.storage.dir)) {
  console.error(`安全闸：库或存储不在临时目录内（db=${config.db.file}）`);
  process.exit(1);
}

const app = await createApp();
await migrate();
await bootstrap();
await ensureReviewTypes();
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const BASE = `http://127.0.0.1:${server.address().port}`;

let passed = 0, failed = 0;
const ok = (name, cond, info = '') => {
  if (cond) { passed++; console.log(`  \x1b[32m✔\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 180) : ''}`); }
  else { failed++; console.log(`  \x1b[31m✗\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 220) : ''}`); }
};
const head = title => console.log(`\n\x1b[36m${title}\x1b[0m`);

async function call(method, url, body, cookie = '', isForm = false) {
  const headers = cookie ? { Cookie: cookie } : {};
  const init = { method, headers };
  if (body !== undefined) {
    if (isForm) init.body = body;
    else { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  }
  const res = await fetch(BASE + url, init);
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const type = res.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await res.json().catch(() => null) : null;
  return { status: res.status, data, cookie: cookies.map(x => x.split(';')[0]).join('; ') || cookie };
}
async function login(name, password) {
  const r = await call('POST', '/api/auth/login', { login_name: name, password });
  if (r.status !== 200) throw new Error(`登录失败 ${name}: ${r.status}`);
  return r.cookie;
}
async function makeBatch(cookie, code, name) {
  const r = await call('POST', '/api/batches', { year: 2026, code, name, level: '校级', review_start: '2026-01-01 00:00', review_end: '2026-12-31 23:59' }, cookie);
  if (r.status !== 200) throw new Error(`建届次失败 ${code}: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data.id;
}

try {
  const superCookie = await login('admin', 'RoleScope#2026');
  head('1. 部门管理员账号与全局功能边界');
  const created = await call('POST', '/api/admins', { login_name: 'dept_admin', name: '部门管理员', department_name: '教务处' }, superCookie);
  ok('超级管理员可创建部门管理员', created.status === 200 && created.data?.role === 'department_admin', created.data?.id);
  const deptCookie = await login('dept_admin', created.data.initial_password);
  const deptMe = await call('GET', '/api/auth/me', undefined, deptCookie);
  ok('/me 返回部门角色与空管辖范围', deptMe.data?.user?.role === 'department_admin' && Array.isArray(deptMe.data?.managed_batch_ids) && deptMe.data.managed_batch_ids.length === 0,
    JSON.stringify(deptMe.data?.managed_batch_ids));
  for (const url of ['/api/admins', '/api/experts', '/api/backups']) {
    const r = await call('GET', url, undefined, deptCookie);
    ok(`部门管理员不能访问全局 ${url}`, r.status === 403, r.status);
  }
  const typeCatalog = await call('GET', '/api/review-types', undefined, deptCookie);
  const typeDetail = await call('GET', '/api/review-types/teaching_award', undefined, deptCookie);
  ok('部门管理员可读取已发布类型目录用于新建届次', typeCatalog.status === 200 && typeCatalog.data?.types?.length >= 3
    && typeCatalog.data.types.every(t => !Object.hasOwn(t, 'latest_config_json')), typeCatalog.status);
  ok('部门管理员不能读取评审类型详细配置', typeDetail.status === 403, typeDetail.status);

  head('2. 自建届次自动获得管辖');
  const ownBatch = await makeBatch(deptCookie, 'DEPT-OWN', '部门自建届次');
  const otherBatch = await makeBatch(superCookie, 'SUPER-OTHER', '其他部门届次');
  const meAfter = await call('GET', '/api/auth/me', undefined, deptCookie);
  ok('自建届次出现在管辖范围', meAfter.data?.managed_batch_ids?.includes(ownBatch) && !meAfter.data.managed_batch_ids.includes(otherBatch),
    JSON.stringify(meAfter.data?.managed_batch_ids));
  const ownList = await call('GET', '/api/batches', undefined, deptCookie);
  ok('届次列表只返回管辖届次', ownList.status === 200 && ownList.data.batches.length === 1 && ownList.data.batches[0].id === ownBatch,
    ownList.data?.batches?.map(x => x.id).join(','));
  const otherDetail = await call('GET', `/api/batches/${otherBatch}`, undefined, deptCookie);
  ok('越权读取其他届次返回 403', otherDetail.status === 403, otherDetail.status);
  const ownParams = await call('GET', `/api/batches/${ownBatch}/params`, undefined, deptCookie);
  const crossParams = await call('PUT', `/api/batches/${otherBatch}/params`, { title_max_chars: 7 }, deptCookie);
  const untouchedParams = await call('GET', `/api/batches/${otherBatch}/params`, undefined, superCookie);
  ok('部门管理员不能跨届次修改参数', ownParams.status === 200 && crossParams.status === 403
    && untouchedParams.data?.params?.title_max_chars === 35, `${crossParams.status} / ${untouchedParams.data?.params?.title_max_chars}`);
  const ownParamsWrite = await call('PUT', `/api/batches/${ownBatch}/params`, { title_max_chars: 40 }, deptCookie);
  ok('部门管理员可修改管辖届次参数', ownParamsWrite.status === 200, ownParamsWrite.status);

  head('3. 下属项目、材料、汇总、导出与日志隔离');
  const ownProject = await call('POST', '/api/projects', { batch_id: ownBatch, title: '部门项目甲', recommend_seq: 1 }, deptCookie);
  ok('部门管理员可在管辖届次新建项目', ownProject.status === 200, ownProject.data?.id);
  const otherProject = await call('POST', '/api/projects', { batch_id: otherBatch, title: '越权项目' }, deptCookie);
  ok('部门管理员不能向其他届次新建项目', otherProject.status === 403, otherProject.status);
  const projectDetail = await call('GET', `/api/projects/${ownProject.data.id}`, undefined, deptCookie);
  ok('部门管理员可读取管辖项目详情', projectDetail.status === 200, projectDetail.status);
  const crossProject = await call('POST', '/api/projects', { batch_id: otherBatch, title: '超级管理员项目' }, superCookie);
  const crossDetail = await call('GET', `/api/projects/${crossProject.data.id}`, undefined, deptCookie);
  ok('部门管理员不能读取其他部门项目详情', crossDetail.status === 403, crossDetail.status);

  const ownDash = await call('GET', `/api/dashboard?batch_id=${ownBatch}`, undefined, deptCookie);
  const otherDash = await call('GET', `/api/dashboard?batch_id=${otherBatch}`, undefined, deptCookie);
  ok('部门管理员可读取管辖看板', ownDash.status === 200, ownDash.status);
  ok('部门管理员不能读取其他部门看板', otherDash.status === 403, otherDash.status);
  const ownAudit = await call('GET', `/api/audit?batch_id=${ownBatch}`, undefined, deptCookie);
  ok('部门管理员可读取管辖届次日志', ownAudit.status === 200, ownAudit.status);
  const otherAudit = await call('GET', `/api/audit?batch_id=${otherBatch}`, undefined, deptCookie);
  ok('部门管理员不能读取其他部门日志', otherAudit.status === 403, otherAudit.status);
  const ownExport = await call('GET', `/api/export/projects?batch_id=${ownBatch}`, undefined, deptCookie);
  const otherExport = await call('GET', `/api/export/projects?batch_id=${otherBatch}`, undefined, deptCookie);
  ok('部门管理员可导出管辖数据', ownExport.status === 200, ownExport.status);
  ok('部门管理员不能导出其他部门数据', otherExport.status === 403, otherExport.status);
  const ownSummary = await call('GET', `/api/summary/live?batch_id=${ownBatch}`, undefined, deptCookie);
  const otherSummary = await call('GET', `/api/summary/live?batch_id=${otherBatch}`, undefined, deptCookie);
  ok('部门管理员可查看管辖实时汇总', ownSummary.status === 200, ownSummary.status);
  ok('部门管理员不能查看其他部门实时汇总', otherSummary.status === 403, otherSummary.status);

  const mat = await call('POST', '/api/materials', { project_id: ownProject.data.id, kind: 'application', name: '主材料' }, deptCookie);
  ok('部门管理员可在管辖项目新建材料', mat.status === 200, mat.data?.material?.id);
  const fd = new FormData();
  fd.append('file', new Blob([simplePdf({ title: '部门材料' })], { type: 'application/pdf' }), '部门材料.pdf');
  fd.append('change_type', 'initial');
  const ver = await call('POST', `/api/materials/${mat.data.material.id}/versions`, fd, deptCookie, true);
  ok('部门管理员可上传管辖材料版本', ver.status === 200, ver.data?.version_id || ver.data?.id);
  const versionId = ver.data?.version_id || ver.data?.version?.id || ver.data?.id;
  const token = await call('GET', `/api/materials/versions/${versionId}/preview-token`, undefined, deptCookie);
  ok('部门管理员可签发管辖材料预览票据', token.status === 200 && !!token.data?.token, token.status);
  const streamPath = `/api/materials/stream/${versionId}?t=${encodeURIComponent(token.data.token)}`;
  const streamBefore = await call('GET', streamPath, undefined, deptCookie);
  const pwdBefore = await db.get('SELECT pwd_updated_at FROM account WHERE id=?', [created.data.id]);
  await db.run("UPDATE account SET pwd_updated_at=? WHERE id=?", ['2099-01-01 00:00:00', created.data.id]);
  const streamAfter = await call('GET', streamPath, undefined, deptCookie);
  await db.run('UPDATE account SET pwd_updated_at=? WHERE id=?', [pwdBefore?.pwd_updated_at || null, created.data.id]);
  ok('口令版本变化后旧预览票立即失效', streamBefore.status === 200 && streamAfter.status === 403,
    `${streamBefore.status} → ${streamAfter.status}`);

  head('4. 超级管理员分配管辖后可访问');
  const assign = await call('PUT', `/api/batches/${otherBatch}/managers`, { account_ids: [created.data.id] }, superCookie);
  ok('超级管理员可分配部门管理员管辖届次', assign.status === 200, assign.status);
  const meAssigned = await call('GET', '/api/auth/me', undefined, deptCookie);
  ok('被分配届次进入部门管理员范围', meAssigned.data?.managed_batch_ids?.includes(otherBatch), JSON.stringify(meAssigned.data?.managed_batch_ids));
  const assignedDetail = await call('GET', `/api/batches/${otherBatch}`, undefined, deptCookie);
  ok('部门管理员可读取被分配届次', assignedDetail.status === 200, assignedDetail.status);
  const deptAssign = await call('PUT', `/api/batches/${ownBatch}/managers`, { account_ids: [] }, deptCookie);
  ok('部门管理员不能修改届次管辖关系', deptAssign.status === 403, deptAssign.status);
  const revoke = await call('PUT', `/api/batches/${otherBatch}/managers`, { account_ids: [] }, superCookie);
  const revokedDetail = await call('GET', `/api/batches/${otherBatch}`, undefined, deptCookie);
  ok('超级管理员撤销管辖后立即拒绝访问', revoke.status === 200 && revokedDetail.status === 403, revokedDetail.status);
  const candidateOwn = await call('GET', `/api/assign/experts?batch_id=${ownBatch}`, undefined, deptCookie);
  const candidateOther = await call('GET', `/api/assign/experts?batch_id=${otherBatch}`, undefined, deptCookie);
  ok('部门管理员可读取管辖届次候选专家', candidateOwn.status === 200, candidateOwn.status);
  ok('部门管理员不能读取其他届次候选专家', candidateOther.status === 403, candidateOther.status);

  head('5. 旧管理员仍为超级管理员');
  const superMe = await call('GET', '/api/auth/me', undefined, superCookie);
  ok('现有 admin 身份保持超级管理员全量范围', superMe.data?.user?.role === 'admin' && superMe.data?.managed_batch_ids === null,
    JSON.stringify(superMe.data?.managed_batch_ids));
  const superList = await call('GET', '/api/batches', undefined, superCookie);
  ok('超级管理员仍可读取全部届次', superList.status === 200 && superList.data.batches.length >= 2, superList.data?.batches?.length);

  console.log(`\n角色数据隔离专项：${passed} 通过 / ${failed} 失败`);
} finally {
  server.close();
  await new Promise(resolve => setTimeout(resolve, 150));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 文件锁留给系统回收 */ }
}
process.exit(failed ? 1 : 0);
