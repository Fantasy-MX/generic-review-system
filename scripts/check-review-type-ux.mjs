/** 评审类型模板、简化向导默认值与旧版兼容回归。自带临时库，不写演示数据。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-review-type-ux-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'ux.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'review-type-ux-secret';
process.env.ADMIN_INIT_PASSWORD = 'ReviewTypeUx#2026';

const { createApp } = await import('../server/app.mjs');
const { db, migrate } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { ensureReviewTypes } = await import('../server/services/review-type.mjs');
const { REVIEW_TYPE_TEMPLATES, previewReviewTypeTemplate } = await import('../server/lib/review-type-templates.mjs');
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

async function call(method, url, body, cookie = '') {
  const headers = cookie ? { Cookie: cookie } : {};
  const init = { method, headers };
  if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(BASE + url, init);
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return { status: res.status, data: await res.json().catch(() => null), cookie: cookies.map(x => x.split(';')[0]).join('; ') || cookie };
}

try {
  const login = await call('POST', '/api/auth/login', { login_name: 'admin', password: 'ReviewTypeUx#2026' });
  ok('管理员登录', login.status === 200, login.status);

  head('1. 模板目录与纯配置校验');
  const catalog = await call('GET', '/api/review-types/templates', undefined, login.cookie);
  ok('模板目录返回 5 个业务模板', catalog.status === 200 && catalog.data?.templates?.length === 5, catalog.data?.templates?.length);
  for (const template of REVIEW_TYPE_TEMPLATES) {
    const preview = previewReviewTypeTemplate(template.code, { name: `${template.name}测试`, objectLabel: '对象', code: 'test_type' });
    ok(`${template.code} 模板配置合法`, preview.validation.ok, preview.validation.errors.join('；'));
  }

  head('2. 模板预览接口');
  const preview = await call('POST', '/api/review-types/templates/preview', { template: 'indicator_review', name: '指标评分测试', object_label: '项目', code: 'ux_indicator' }, login.cookie);
  ok('预览接口返回合法配置与摘要', preview.status === 200 && preview.data?.validation?.ok && preview.data?.summary?.fields?.length === 3,
    JSON.stringify(preview.data?.summary || {}));
  const bad = await call('POST', '/api/review-types/templates/preview', { template: 'not_exists', name: '错误模板' }, login.cookie);
  ok('未知模板返回 400', bad.status === 400, bad.status);

  head('3. 新自定义类型默认使用简单模板');
  const created = await call('POST', '/api/review-types', { code: 'ux_simple', name: '简单类型', description: '测试' }, login.cookie);
  ok('创建自定义类型', created.status === 200, created.data?.type?.code);
  const upper = await call('POST', '/api/review-types', { code: 'UX_UPPER', name: '大写编码测试' }, login.cookie);
  ok('类型编码自动去空格并转小写', upper.status === 200 && upper.data?.type?.code === 'ux_upper', upper.data?.type?.code);
  const version = await call('POST', '/api/review-types/ux_simple/versions', {}, login.cookie);
  const simple = version.data?.version?.config;
  ok('默认版本不是 legacy 成果奖配置', version.status === 200 && simple?.workflow?.mode === 'stage' && simple?.import_template?.legacy === false);
  ok('默认版本包含 3 个字段、2 种材料、1 个阶段', simple?.fields?.length === 3 && simple?.materials?.length === 2 && simple?.workflow?.stages?.length === 1,
    `${simple?.fields?.length}/${simple?.materials?.length}/${simple?.workflow?.stages?.length}`);
  ok('导入列由字段自动生成', simple?.import_template?.columns?.length === simple?.fields?.length && simple.import_template.columns.every(col => simple.fields.some(f => f.key === col.key)));
  ok('默认评分是整体打分', simple?.scoring?.response_mode === 'total_only' && simple?.summary?.default_strategy === 'plain_avg');

  head('4. 模板创建、保存与发布');
  const typed = await call('POST', '/api/review-types', { code: 'ux_indicator', name: '指标类型', description: '测试' }, login.cookie);
  const draft = await call('POST', '/api/review-types/ux_indicator/versions', { config: preview.data.config }, login.cookie);
  ok('按模板创建指标评分草稿', typed.status === 200 && draft.status === 200 && draft.data?.version?.config?.scoring?.response_mode === 'indicator');
  const published = await call('POST', '/api/review-types/ux_indicator/versions/1/publish', {}, login.cookie);
  ok('模板草稿可直接校验并发布', published.status === 200 && published.data?.version?.status === 'published', published.status);

  head('5. 旧成果奖兼容');
  const award = await db.get("SELECT config_json FROM review_type_version WHERE type_code='teaching_award' AND version_no=1");
  const awardConfig = JSON.parse(award.config_json);
  ok('成果奖仍保留 legacy 流程', awardConfig.workflow.mode === 'legacy');
  ok('成果奖仍保留 42 列导入模板', awardConfig.import_template.columns.length === 42, awardConfig.import_template.columns.length);

  head('6. 前端简化向导静态锁');
  const view = fs.readFileSync(path.join(process.cwd(), 'web/js/views/review-types.js'), 'utf8');
  ok('新建入口使用业务模板步骤', /选择模板/.test(view) && /templates\/preview/.test(view));
  ok('字段编辑使用紧凑折叠列表', /config-compact-list/.test(view) && /compactList\(c\.fields/.test(view));
  ok('导入列自动同步', /function syncImportColumns/.test(view) && /syncImportColumns\(c\)/.test(view));
  ok('基本信息页不再展示能力开关', /drawBasic\(\)[\s\S]*?function drawFields/.test(view) && !/drawBasic\(\)[\s\S]*?legacy_import[\s\S]*?function drawFields/.test(view));
  ok('表单输入回调接收字段值而不是事件对象', /oninput:\s*e\s*=>\s*oninput\(e\.target\.value\)/.test(view));

  console.log(`\n评审类型简化专项：${passed} 通过 / ${failed} 失败`);
} finally {
  server.close();
  await new Promise(resolve => setTimeout(resolve, 150));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 文件锁留给系统回收 */ }
}
process.exit(failed ? 1 : 0);
