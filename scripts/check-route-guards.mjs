/** 2026-11-30 交叉审查：管理路由必须有显式身份与数据范围守卫，防止新增路由漏挂即越权。 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const dir = path.join(ROOT, 'server', 'modules');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.routes.mjs') && !['auth.routes.mjs', 'meta.routes.mjs'].includes(f));
const problems = [];
const globalRoutes = new Set([
  'batch.routes.mjs:get /categories', 'batch.routes.mjs:get /param-defs', 'batch.routes.mjs:post /',
  'group.routes.mjs:get /panel-template', 'import-job.routes.mjs:get /limits', 'review-type.routes.mjs:get /',
]);
let checked = 0;
for (const file of files) {
  const src = fs.readFileSync(path.join(dir, file), 'utf8');
  const superOnly = /const\s+admin\s*=\s*requireSuperAdmin\s*\(/.test(src);
  const routes = [...src.matchAll(/r\.(get|post|put|patch|delete)\(/g)];
  for (let i = 0; i < routes.length; i++) {
    const start = routes[i].index;
    const end = i + 1 < routes.length ? routes[i + 1].index : src.length;
    const block = src.slice(start, end);
    const head = block.slice(0, block.indexOf('=>'));
    checked++;
    const routePath = (head.match(/['"]([^'"]+)['"]/) || [])[1] || '?';
    if (!/\b(admin|superAdmin|expert)\b|requireRole/.test(head)) {
      /* 材料流使用 bearer 预览票，不读会话身份；必须显式验签。 */
      if (!/verifyPreview\s*\(/.test(block)) problems.push(`${file}:${routes[i][1]} ${routePath} 缺少身份守卫`);
      continue;
    }
    if (superOnly || /\bsuperAdmin\b/.test(head) || /\bexpert\b/.test(head)) continue;
    if (globalRoutes.has(`${file}:${routes[i][1]} ${routePath}`)) continue;
    if (/requireRole/.test(head) && /canView\s*\(|expert_id = \?/.test(block)) continue;
    const scoped = /Access\b|assertBatchAccess|assertResourceAccess|assertProjectBatch|requestAdminScope|batchScopeSql/.test(block);
    if (!scoped) problems.push(`${file}:${routes[i][1]} ${routePath} 管理路由缺少届次/资源范围守卫`);
  }
}
if (problems.length) {
  console.error('路由守卫检查失败：\n' + problems.join('\n'));
  process.exit(1);
}
console.log(`路由守卫检查通过：${checked} 条路由均有身份与范围守卫`);
