/** RSI 第 2 轮安全/性能/前端操作加固：独立临时库，不读写演示数据。 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import * as XLSX from 'xlsx';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-rsi2-hardening-'));
process.env.NODE_ENV = 'local';
process.env.ALLOW_UNSAFE_NODE = '1';
process.env.DB_FILE = path.join(TMP, 'rsi2.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.AUTH_SECRET = 'rsi2-hardening-test-secret';
process.env.PDF_LINEARIZE = '0';

const { initDb, migrate, drainDb, db } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const { seed } = await import('../server/db/seed.mjs');
const { hashPassword } = await import('../server/lib/auth.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { newId, nowStr } = await import('../server/lib/util.mjs');
const { loadSheet } = await import('../server/services/review.mjs');
const { calculateGenericSummary } = await import('../server/services/generic-summary.mjs');
const { getParams, checkProjectLimits } = await import('../server/lib/params.mjs');
const { IMPORT_COLUMNS, parseSummaryWorkbook } = await import('../server/services/xlsx-import.mjs');

let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✔ ${name}${detail ? ` · ${detail}` : ''}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` · ${detail}` : ''}`); }
};
const head = name => console.log(`\n[${name}]`);
const readSrc = rel => fs.readFileSync(path.resolve(import.meta.dirname, '..', rel), 'utf8');

function workbook(rows) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([IMPORT_COLUMNS.map(c => c.header), ...rows]), '表格视图');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}
function importRow(values) {
  const row = IMPORT_COLUMNS.map(() => '');
  const put = (key, value) => { row[IMPORT_COLUMNS.findIndex(c => c.key === key)] = value; };
  for (const [key, value] of Object.entries(values)) put(key, value);
  return row;
}

try {
  await initDb(); await migrate(); await bootstrap(); await seed({ force: true });
  const batch = await db.get('SELECT * FROM batch ORDER BY created_at LIMIT 1');
  const admin = await db.get("SELECT * FROM account WHERE role='admin' LIMIT 1");

  head('1. preview-file 慢传撤权后写库前重鉴权');
  {
    const materialSrc = readSrc('server/modules/material.routes.mjs');
    const route = materialSrc.slice(materialSrc.indexOf("r.post('/versions/:versionId/preview-file'"));
    ok('静态顺序：版本所属项目重鉴权位于 attachPreview 之前',
      route.indexOf("assertResourceAccess(req.account, 'project', ver.project_id)") >= 0
      && route.indexOf("assertResourceAccess(req.account, 'project', ver.project_id)") < route.indexOf('await attachPreview('));

    const password = 'Dept@2026';
    const { salt, hash } = hashPassword(password);
    const deptId = newId();
    await db.run(`INSERT INTO account (id,login_name,name,role,password_hash,password_salt,must_change_pwd,status,created_at)
      VALUES (?,?,?,?,?,?,0,'active',?)`, [deptId, 'rsi2_dept', 'RSI2部门管理员', 'department_admin', hash, salt, nowStr()]);
    await db.run("INSERT INTO batch_manager (batch_id,account_id,relation,assigned_by,created_at) VALUES (?,?,?,?,?)",
      [batch.id, deptId, 'assigned', admin.id, nowStr()]);
    const dept = await db.get('SELECT * FROM account WHERE id=?', [deptId]);
    const ver = await db.get(`SELECT v.* FROM material_version v JOIN material m ON m.id=v.material_id
      JOIN project p ON p.id=m.project_id WHERE p.batch_id=? AND v.is_current=1 ORDER BY v.ext,v.id LIMIT 1`, [batch.id]);
    ok('撤权竞态夹具存在', !!ver);

    const router = (await import('../server/modules/material.routes.mjs')).default;
    const app = express();
    app.use((req, _res, next) => { req.account = dept; next(); });
    app.use('/api/materials', router);
    app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.code || 'ERROR', message: err.message }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const send = () => {
      const fd = new FormData();
      fd.append('file', new File([simplePdf({ title: 'RSI2 preview', lines: ['撤权竞态测试'] })], 'rsi2-preview.pdf', { type: 'application/pdf' }));
      return fetch(`${url}/api/materials/versions/${ver.id}/preview-file`, { method: 'POST', body: fd });
    };
    try {
      const allowed = await send();
      const allowedBody = await allowed.json();
      ok('有管辖权的部门管理员仍可正常挂预览', allowed.status === 200, `status=${allowed.status}, ${allowedBody.message || ''}`);
      const before = await db.get('SELECT preview_key FROM material_version WHERE id=?', [ver.id]);
      const realReadFile = fs.promises.readFile;
      let revokedDuringRead = false;
      fs.promises.readFile = async (...args) => {
        const out = await realReadFile(...args);
        if (String(args[0]).includes(`${path.sep}.upload-tmp${path.sep}`)) {
          revokedDuringRead = true;
          await db.run('DELETE FROM batch_manager WHERE batch_id=? AND account_id=?', [batch.id, deptId]);
        }
        return out;
      };
      let denied;
      try { denied = await send(); }
      finally { fs.promises.readFile = realReadFile; }
      const after = await db.get('SELECT preview_key FROM material_version WHERE id=?', [ver.id]);
      const deniedBody = await denied.json();
      ok('multer 慢传期间撤权后返回 403 且不写 preview_key',
        revokedDuringRead && denied.status === 403 && after.preview_key === before.preview_key,
        `status=${denied.status}, revoked=${revokedDuringRead}, ${deniedBody.message || ''}`);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }

  head('2. 专家任务材料字段最小化');
  {
    const task = await db.get("SELECT id,expert_id,project_id FROM assign_task WHERE active_key IS NOT NULL AND status<>'replaced' LIMIT 1");
    const sheet = await loadSheet(task.id, task.expert_id);
    const mats = sheet.materials || [];
    ok('materials 不返回 preview_key', mats.length > 0 && mats.every(m => !Object.hasOwn(m, 'preview_key')), `materials=${mats.length}`);
    ok('前端所需版本字段仍保留', mats.every(m => ['id', 'kind', 'name', 'version_id', 'ver_no', 'file_name', 'size_bytes'].every(k => k in m)));
    const src = readSrc('server/services/review.mjs');
    ok('评分材料 SQL 已删除内部对象键列', !/v\.preview_key/.test(src));
  }

  head('3. 定性汇总策略同时受能力集合与类型声明约束');
  {
    const undeclared = await calculateGenericSummary({ batchId: batch.id, cfg: { strategy: 'consensus' },
      schema: { summary: { strategies: ['recommendation'] } } }).catch(e => e);
    ok('已实现但未在 schema.summary.strategies 声明的策略被拒绝', undeclared?.status === 400 && /未声明/.test(undeclared.message), undeclared?.message);
    const defaultUndeclared = await calculateGenericSummary({ batchId: batch.id, cfg: {},
      schema: { summary: { default_strategy: 'consensus', strategies: ['recommendation'] } } }).catch(e => e);
    ok('默认策略同样受声明列表约束', defaultUndeclared?.status === 400 && /未声明/.test(defaultUndeclared.message));
    const legacy = await calculateGenericSummary({ batchId: batch.id, cfg: { strategy: 'recommendation' },
      schema: { summary: { default_strategy: 'recommendation' } } });
    ok('历史配置缺 strategies 数组保持兼容', legacy.rows.length > 0 && legacy.strategy === 'recommendation', `rows=${legacy.rows.length}`);
    const unimplemented = await calculateGenericSummary({ batchId: batch.id, cfg: { strategy: 'plain_avg' },
      schema: { summary: { strategies: ['plain_avg'] } } }).catch(e => e);
    ok('仅配置声明不能放行未实现的定性能力', unimplemented?.status === 400 && /不支持/.test(unimplemented.message));
  }

  head('4. submissions 删除未使用的 expected_count 子查询');
  {
    const src = readSrc('server/services/generic-summary.mjs');
    ok('submissions SQL 不再携带 expected_count', !/expected_count/.test(src));
    ok('expected 仍来自批量 expectedRows', /const expectedRows =/.test(src) && /expectedByProject = new Map\(expectedRows/.test(src));
  }

  head('5. 500 行导入预载项目与参数，内存归一化判重');
  {
    const existingId = newId();
    await db.run("INSERT INTO project (id,batch_id,title,status,source,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
      [existingId, batch.id, '既有评审对象', 'imported', 'manual', nowStr(), nowStr()]);
    const rows = Array.from({ length: 500 }, (_, i) => importRow({
      title: i === 0 ? '既有 评审对象' : (i === 1 || i === 499 ? '新评审对象' : `性能评审对象${i}`),
      member_total: 1, member1_name: '甲', recommend_unit: '测试单位', member_units: '测试单位',
      category_code: '01', practice_years: 3,
    }));
    const before = db.dbStats().statements;
    const parsed = await parseSummaryWorkbook(workbook(rows), { batchId: batch.id });
    const sqlCount = db.dbStats().statements - before;
    ok('42 列全部识别且 500 行全部解析', IMPORT_COLUMNS.length === 42 && Object.keys(parsed.header_map).length === 42 && parsed.rows.length === 500,
      `columns=${Object.keys(parsed.header_map).length}, rows=${parsed.rows.length}`);
    ok('500 行校验仅新增 3 次 SQL（组、项目、参数各一次）', sqlCount === 3, `sql=${sqlCount}`);
    ok('空序号按名称归一化判重，库内与本表重复均跳过',
      parsed.rows.filter(r => r.status === 'skipped').length === 2
      && parsed.rows.filter(r => r.status === 'skipped').every(r => r.issues.some(i => i.code === 'same_project')),
      `skipped=${parsed.rows.filter(r => r.status === 'skipped').length}`);
    const params = await getParams(batch.id);
    const probe = { title: '短名称', member_count: 1, unit_count: 1, practice_years: 3 };
    const loaded = await checkProjectLimits(batch.id, probe, params);
    ok('checkProjectLimits 接受已加载参数且校验口径不变', loaded.ok && loaded.params === params);

    /* db 门面是 Proxy，不能靠覆盖 db.all 注错；在临时库里改名两张表，真实触发读取失败。 */
    await db.exec('ALTER TABLE project RENAME TO rsi_unavailable_project');
    await db.exec('ALTER TABLE batch_param RENAME TO rsi_unavailable_batch_param');
    let degraded;
    try { degraded = await parseSummaryWorkbook(workbook(rows.slice(0, 2)), { batchId: batch.id }); }
    finally {
      await db.exec('ALTER TABLE rsi_unavailable_batch_param RENAME TO batch_param');
      await db.exec('ALTER TABLE rsi_unavailable_project RENAME TO project');
    }
    const degradedWarnings = degraded.warnings.join(' | ');
    console.log(`    degraded warnings: ${degradedWarnings}`);
    ok('数据库不可用仍降级为 warning，不阻断纯数据解析',
      degraded.rows.length === 2 && degraded.warnings.some(w => w.includes('数据库不可用，已跳过重复导入校验'))
      && degraded.warnings.some(w => w.includes('届次参数不完整，已跳过超限校验')),
      `${degradedWarnings}; rows=${degraded.rows.length}`);
  }

  head('6. 前端日志深链与通用对象新建防重');
  {
    const src = readSrc('web/js/views/projects.js');
    ok('params.id 在清单加载后消费且只打开一次', /if \(!deepLinkConsumed && params\.id\)/.test(src) && /deepLinkConsumed = true/.test(src));
    ok('详情按编码后的 id 加载并核对所属届次', /openDetail\(ctx, String\(params\.id\), reloadList, ctx\.store\.batchId\)/.test(src)
      && /encodeURIComponent\(id\)/.test(src) && /String\(p\.batch_id\) !== String\(expectedBatchId\)/.test(src));
    const create = src.slice(src.indexOf('async function openGenericCreate'), src.indexOf('function openCreate('));
    ok('通用对象新建有提交闸、禁用按钮与 api.idem 请求号',
      /if \(submitting\) return/.test(create) && /submitting = true; createBtn\.disabled = true/.test(create)
      && /finally \{ submitting = false; createBtn\.disabled = false; \}/.test(create)
      && /api\.idem\('\/api\/projects'/.test(create) && !/api\.post\('\/api\/projects'/.test(create));
  }

  head('7. 第三轮边界：汇总指纹、状态筛选与弹层归属');
  {
    const schema = { summary: { default_strategy: 'recommendation' } };
    const first = await calculateGenericSummary({ batchId: batch.id, stageId: null, cfg: { strategy: 'recommendation' }, schema });
    const oldEnd = batch.review_end;
    const oldGroups = await db.all('SELECT id,review_end FROM review_group WHERE batch_id=?', [batch.id]);
    const oldStages = await db.all('SELECT id,review_end FROM batch_stage WHERE batch_id=?', [batch.id]);
    await db.run("UPDATE batch SET review_end='2020-01-01 00:00' WHERE id=?", [batch.id]);
    await db.run("UPDATE review_group SET review_end='2020-01-01 00:00' WHERE batch_id=?", [batch.id]);
    await db.run("UPDATE batch_stage SET review_end='2020-01-01 00:00' WHERE batch_id=?", [batch.id]);
    const changed = await calculateGenericSummary({ batchId: batch.id, stageId: null, cfg: { strategy: 'recommendation' }, schema });
    await db.run('UPDATE batch SET review_end=? WHERE id=?', [oldEnd, batch.id]);
    for (const g of oldGroups) await db.run('UPDATE review_group SET review_end=? WHERE id=?', [g.review_end, g.id]);
    for (const s of oldStages) await db.run('UPDATE batch_stage SET review_end=? WHERE id=?', [s.review_end, s.id]);
    ok('截止窗口变化会改变定性汇总指纹', first.fingerprint !== changed.fingerprint);
    const genericSrc = readSrc('server/services/generic-summary.mjs');
    ok('指纹包含材料版本、任务状态与截止窗口', /materials: \[/.test(genericSrc) && /windows: windows\.map/.test(genericSrc)
      && /s\.task_status/.test(genericSrc));
    const src = readSrc('web/js/views/projects.js');
    ok('状态筛选覆盖完整字典且不再硬截前五项', /Object\.entries\(PROJ_LABEL\)\.map/.test(src) && !/Object\.entries\(PROJ_LABEL\)\.slice/.test(src));
    const edit = src.slice(src.indexOf('function editDynamic'), src.indexOf('function editBasic'));
    ok('类型字段编辑只关闭自己的弹层', /const m = modal\(/.test(edit) && /onclick: \(\) => m\.close\(\)/.test(edit)
      && !/document\.querySelector\('\.modal-close'\)/.test(edit));
    const summarySrc = readSrc('web/js/views/summary.js');
    ok('快照深链初始化也加载 live policy，生成快照不回退 1/1', /api\.get\('\/api\/summary\/live'/.test(summarySrc)
      && /livePolicy = l\.policy \|\| null/.test(summarySrc));
    const panelSrc = readSrc('web/js/views/panel.js');
    const capAck = panelSrc.slice(panelSrc.indexOf('function askCapAck'), panelSrc.indexOf('const capAdjustOf'));
    ok('组上限确认主按钮绑定继续回调', /onclick: \(\) => \{ done\(true\); m\.close\(\); \}/.test(capAck));
    ok('材料待上传不再显示齐备绿字', /materialIncomplete/.test(src) && /仍有材料待上传或数量不符合要求/.test(src));
    const appSrc = readSrc('server/app.mjs');
    ok('公开健康检查隐藏原始数据库错误，管理员详情保留原文', /error: '数据库暂不可用'/.test(appSrc)
      && /db_probe: await dbProbe\(\)/.test(appSrc));
    const tasksSrc = readSrc('web/js/views/mytasks.js');
    ok('待评筛选空态随关键词和未评完条件更新', /const syncEmpty =/.test(tasksSrc) && /syncEmpty\(\); syncCount\(\)/.test(tasksSrc));
    const genericExportSrc = readSrc('server/services/generic-export.mjs');
    ok('通用结果导出批量取项目并明确“计入评委数”', /i \+= 400/.test(genericExportSrc) && /计入评委数/.test(genericExportSrc)
      && !/await db\.get\('SELECT title, recommend_seq FROM project WHERE id = \?'/.test(genericExportSrc));
    const suiteSrc = readSrc('scripts/suite-items.mjs');
    ok('回归清单与 package.json 双向校验', /const missing = declared\.filter/.test(suiteSrc) && /const unknown =/.test(suiteSrc));
  }
} finally {
  await drainDb().catch(() => {});
  await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {});
}
console.log(`\nRSI-2 hardening: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
