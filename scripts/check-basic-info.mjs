/**
 * 「评审对象的基本信息」专项自检（任务 #85）
 *
 * 这一轮改的是"什么算评审对象的基本信息"这件地基：
 *   ① 导入模板与兄弟系统导出件《成果信息汇总表》前 41 列逐列同序同名，末尾追加本系统可选列「评审组」（共 42 列、单 sheet「表格视图」、不给示例行）；
 *   ② 入库的基本信息只有七项——评审对象名称、单位推荐序号、第一完成人姓名、成果完成人（按总人数拼接的姓名串）、
 *      类别代码、实践检验期（年）、是否为教改项目转化成果；推荐单位与成果参与单位不属于基本信息，
 *      但材料挂接与回避校验离不开，照常入库；
 *   ③ 工号、手机号、补充填空、是否联合申报、教改项目清单、提交时间/填写ID/答题时长/提交者一律不入库；
 *   ④ 主材料四章节彻底不再是系统字段（表、参数、录入页、专家端展示、导出列一并删除，正文只在 PDF 里读）；
 *   ⑤ 类别名称按代码现算，库里不存 category_name。
 * B 段专门走"旧库升级"：删列、删表、按 project_member 回填完成人、清废弃届次参数只发生在既有库上，
 * 光测新库等于没测迁移。
 *
 * 用法：node scripts/check-basic-info.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'grs-basic-'));
process.env.NODE_ENV = 'local';
process.env.DB_FILE = path.join(TMP, 'basic.db');
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_DIR = path.join(TMP, 'storage');
process.env.AUTH_SECRET = 'basic-test-secret';
process.env.PORT = String(19600 + (process.pid % 220));

const XLSX = await import('xlsx');
const { zip } = await import('../server/lib/zip.mjs');
const { simplePdf } = await import('../server/lib/pdf.mjs');
const { db, migrate, initDb, drainDb, schemaWarnings } = await import('../server/db/index.mjs');
const { bootstrap } = await import('../server/db/bootstrap.mjs');
const cfg = (await import('../server/config.mjs')).default;
const states = await import('../server/services/states.mjs');
const { IMPORT_COLUMNS } = await import('../server/services/xlsx-import.mjs');
const { buildImportTemplate, TEMPLATE_SHEET_NAME, TEMPLATE_HEADERS } = await import('../server/services/xlsx-export.mjs');

const inside = p => path.resolve(p).startsWith(path.resolve(TMP));
if (!inside(cfg.db.file) || !inside(cfg.storage.dir)) {
  console.error('\n\x1b[31m✗ 安全闸：库或存储不在临时目录内，已中止（db=' + cfg.db.file + '）\x1b[0m');
  process.exit(1);
}

let passed = 0, failed = 0;
const ok = (n, c, x = '') => { c ? (passed++, console.log('  \x1b[32m✔\x1b[0m ' + n + (x ? ' ' + x : ''))) : (failed++, console.log('  \x1b[31m✗\x1b[0m ' + n + (x ? ' ' + x : ''))); };
const head = t => console.log('\n\x1b[36m' + t + '\x1b[0m');
const show = v => JSON.stringify(v ?? null).slice(0, 240);

const headersOf = buf => {
  const wb = XLSX.read(buf, { type: 'buffer' });
  return { names: wb.SheetNames, row: (XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', blankrows: false })[0] || []) };
};

/* 落库的九列：七项基本信息 + 材料挂接与回避校验要用的推荐单位/成果参与单位（评审组是可选扩展列） */
const STORED_KEYS = ['recommend_seq', 'title', 'category_code', 'members_text', 'first_member_name',
  'recommend_unit', 'member_units', 'practice_years', 'is_reform_outcome'];
const DROPPED = ['category_name', 'member_total', 'unit_total', 'first_member_no', 'first_member_phone',
  'recommend_unit_fill', 'is_joint', 'reform_count', 'keywords', 'prize_items', 'reform_projects',
  'start_time', 'finish_time', 'apply_time'];

/* ================= A. 模板：与上传件逐列对齐（离线） ================= */
head('A. 导入模板与兄弟系统导出件逐列同序同名');
/**
 * 冻结的 41 列表头，逐字抄自《成果信息汇总表导入模板.xlsx》（问卷平台导出格式）。
 * 这里必须是硬编码字面量：模板与解析器同源，只改 IMPORT_COLUMNS 就能两头一起错，
 * 只有独立快照能发现列名被改动。
 */
const UPLOADED_HEADERS = [
  '提交时间', '填写ID', '答题时间(秒)', '提交者',
  '单位推荐序号', '推荐成果名称', '成果完成人总人数',
  '第一完成人姓名', '第一完成人工号', '第一完成人手机号',
  '第二完成人姓名', '第二完成人工号', '第三完成人姓名', '第三完成人工号',
  '第四完成人姓名', '第四完成人工号', '第五完成人姓名', '第五完成人工号',
  '第六完成人姓名', '第六完成人工号', '第七完成人姓名', '第七完成人工号',
  '第八完成人姓名', '第八完成人工号', '第九完成人姓名', '第九完成人工号',
  '第十完成人姓名', '第十完成人工号',
  '推荐单位（一般为成果第一完成人所在单位）', '推荐单位（一般为成果第一完成人所在单位）:补充填空',
  '是否多单位联合申报', '成果参与单位', '类别代码', '实践检验期（年）',
  '是否为教改项目转化成果', '依托的教改项目数量（最多填5项）',
  '相关教改项目1（立项年份、等级、项目类型及项目名称）',
  '相关教改项目2（立项年份、等级、项目类型及项目名称）',
  '相关教改项目3（立项年份、等级、项目类型及项目名称）',
  '相关教改项目4（立项年份、等级、项目类型及项目名称）',
  '相关教改项目5（立项年份、等级、项目类型及项目名称）',
];
{
  ok('冻结清单是 41 列', UPLOADED_HEADERS.length === 41, `${UPLOADED_HEADERS.length} 列`);
  const drift = UPLOADED_HEADERS.map((h, i) => (TEMPLATE_HEADERS[i] === h ? null : `第 ${i + 1} 列「${TEMPLATE_HEADERS[i]}」≠「${h}」`)).filter(Boolean);
  ok('模板前 41 列 = 冻结清单（逐字同序），第 42 列是本系统追加的「评审组」',
    JSON.stringify(TEMPLATE_HEADERS.slice(0, 41)) === JSON.stringify(UPLOADED_HEADERS)
    && TEMPLATE_HEADERS.length === 42 && TEMPLATE_HEADERS[41] === '评审组',
    drift.join(' / ') || `${TEMPLATE_HEADERS.length} 列，末列「${TEMPLATE_HEADERS[41]}」`);
  const gen = headersOf(buildImportTemplate());
  ok('生成的模板只有一个 sheet 且名为「表格视图」',
    gen.names.length === 1 && gen.names[0] === TEMPLATE_SHEET_NAME, gen.names.join(' | '));
  const refFile = path.join(ROOT, '成果信息汇总表导入模板.xlsx');
  if (fs.existsSync(refFile)) {
    const ref = headersOf(fs.readFileSync(refFile));
    ok('上传件在场且表头逐字一致', ref.names.length === 1 && JSON.stringify(ref.row) === JSON.stringify(UPLOADED_HEADERS),
      `${ref.names.join(' | ')} · ${ref.row.length} 列`);
  } else {
    console.log('  ·  上传件不在仓库根目录，比对以内置的 41 列冻结清单为准');
  }
  const ext = IMPORT_COLUMNS.filter(c => c.group === 'ext').map(c => c.header);
  ok('本系统独有的可选列只有「评审组」，且就排在模板最后一列（导入时同步完成分组）',
    ext.length === 1 && ext[0] === '评审组' && IMPORT_COLUMNS[IMPORT_COLUMNS.length - 1].key === 'group_name'
    && TEMPLATE_HEADERS[TEMPLATE_HEADERS.length - 1] === '评审组', ext.join(','));
  const ignored = IMPORT_COLUMNS.filter(c => c.kind === 'ignore');
  ok('不入库的列都登记了理由', ignored.every(c => /不入库|原系统导出列/.test(c.note || '')), `${ignored.length} 列标 ignore`);
  const read = IMPORT_COLUMNS.filter(c => c.kind !== 'ignore').map(c => c.key);
  const helper = /^(member([1-9]|10)_name|member_total|group_name)$/;
  ok('解析器读取的列只有「落库列 + 完成人姓名/总人数 + 评审组」，一个个人信息列都没多读',
    read.every(k => STORED_KEYS.includes(k) || helper.test(k)) && read.length === STORED_KEYS.length + 10,
    read.join(','));
  ok('不入库的列键名与落库列没有交集',
    ignored.every(c => !STORED_KEYS.includes(c.key) && !helper.test(c.key)),
    ignored.map(c => c.key).join(','));
}

/* ================= B. 旧库升级：删列、删表、回填完成人 ================= */
head('B. 旧库升级（migrate 的删列 / 删表 / 完成人回填 / 废弃参数清理）');
await initDb();
await migrate();
await bootstrap();
const LEGACY_BATCH = 'legacy-b1';
{
  const colsOf = async t => (await db.all(`SELECT * FROM pragma_table_info('${t}')`)).map(c => c.name);
  /* 把库"退回"改造前的样子：补回 14 列、建出 project_section、去掉 members_text、写入废弃届次参数 */
  for (const c of DROPPED) await db.exec(`ALTER TABLE project ADD COLUMN ${c}`);
  await db.exec(`CREATE TABLE project_section (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, code TEXT NOT NULL, title TEXT, body TEXT, char_count INTEGER, updated_at TEXT)`);
  await db.exec('ALTER TABLE project DROP COLUMN members_text');
  /* 完成人的敏感个人信息列也一并"退回存在"：等保二级要求个人信息采集最小化，这几列已随
     DROP_COLUMNS 撤下，这里就是验旧库升级时它们真的会被删掉（而不是留在库里骗下一个人）。 */
  const MEMBER_PII = ['birth', 'phone', 'mobile', 'email', 'address', 'awards', 'punishments'];
  for (const c of MEMBER_PII) await db.exec(`ALTER TABLE project_member ADD COLUMN ${c} TEXT`);
  await db.run("UPDATE project_member SET birth = '1978-03', phone = '13800000000' WHERE id = 'legacy-m0'");
  await db.run('INSERT INTO batch (id, year, code, name, level, status, review_start, review_end, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [LEGACY_BATCH, 2038, 'BASIC38', '2038年教学成果奖（基本信息自检）', '校级', 'importing', '2038-01-05T09:00', '2038-12-31T18:00', '2038-01-01 09:00:00']);
  await db.run('INSERT INTO project (id, batch_id, recommend_seq, title, category_code, first_member_name, recommend_unit, member_units, practice_years, is_reform_outcome, status, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ['legacy-p1', LEGACY_BATCH, 501, '旧库带来的评审对象', '05', '旧第一完成人', 'A学院', 'A学院', 3, 0, 'imported', 'import', '2038-01-01 09:00:00']);
  for (const [i, name] of ['甲', '乙', '丙'].entries()) {
    await db.run('INSERT INTO project_member (id, project_id, ordinal, name) VALUES (?,?,?,?)',
      [`legacy-m${i}`, 'legacy-p1', i + 1, `旧完成人${name}`]);
  }
  await db.run('INSERT INTO project_section (id, project_id, code, title, body) VALUES (?,?,?,?,?)',
    ['legacy-s1', 'legacy-p1', 'S1', '（一）成果简介及主要解决的教学问题', '旧正文']);
  for (const [k, v] of [['section1_max_chars', '2000'], ['keyword_max', '5'], ['reform_project_max', '5']]) {
    await db.run('INSERT INTO batch_param (id, batch_id, param_key, param_value, value_type) VALUES (?,?,?,?,?)',
      [`legacy-bp-${k}`, LEGACY_BATCH, k, v, 'int']);
  }
  const before = await colsOf('project');
  ok('退回旧库形态成功：14 列在场、members_text 不在',
    before.length >= DROPPED.length && DROPPED.every(c => before.includes(c)) && !before.includes('members_text'),
    `${before.length} 列`);

  await migrate();                                        // 真正的升级动作在这里发生
  const after = await colsOf('project');
  ok('14 个旧列已从 project 表删除', DROPPED.every(c => !after.includes(c)),
    DROPPED.filter(c => after.includes(c)).join(',') || `现余 ${after.length} 列`);
  ok('四章节表 project_section 已删除',
    !(await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='project_section'")));
  const memAfter = await colsOf('project_member');
  ok('旧库升级会把完成人的敏感列一并删掉（出生/手机/邮箱/住址/奖惩，共 7 列）',
    MEMBER_PII.every(c => !memAfter.includes(c)), memAfter.join(','));
  ok('members_text 补回并按 project_member 顺序回填',
    (await db.get('SELECT members_text AS t FROM project WHERE id = ?', ['legacy-p1'])).t === '旧完成人甲、旧完成人乙、旧完成人丙',
    show((await db.get('SELECT members_text AS t FROM project WHERE id = ?', ['legacy-p1'])).t));
  const keys = (await db.all('SELECT param_key AS k FROM batch_param WHERE batch_id = ?', [LEGACY_BATCH])).map(r => r.k);
  ok('废弃届次参数（正文/关键词/教改项目上限）被清掉',
    !keys.some(k => ['section1_max_chars', 'keyword_max', 'reform_project_max'].includes(k)), keys.join(',') || '无残留');
  /* 比集合不比顺序：升级路径靠 ALTER ADD COLUMN 补 members_text，它一定排在末尾，
     而全系统 SQL 都按列名取值，顺序没有契约意义 */
  ok('project 表列集合与基本信息口径一致（15 列）',
    JSON.stringify([...after].sort()) === JSON.stringify(['id', 'batch_id', 'recommend_seq', 'title', 'category_code',
      'members_text', 'first_member_name', 'recommend_unit', 'member_units', 'practice_years', 'is_reform_outcome',
      'status', 'source', 'created_at', 'updated_at'].sort()),
    after.join(','));
  const sqlSql = fs.readFileSync(path.join(ROOT, 'db', 'schema.sqlite.sql'), 'utf8');
  ok('建表脚本没有旧列与 project_section',
    !DROPPED.some(c => new RegExp(`^\\s*${c}\\b`, 'm').test(sqlSql)) && !/CREATE TABLE IF NOT EXISTS project_section/.test(sqlSql));
  /* 只按 project_member 那一段判，不能拿整份文件判：phone / email / address 在
     project_unit（单位经办人）里是合法列，整文件扫会误报成"没删干净"。 */
  const memberBlock = s => (s.match(/CREATE TABLE IF NOT EXISTS project_member \(([\s\S]*?)\n\)/) || [, ''])[1];
  ok('建表脚本的 project_member 都没有这 7 列（新库也不会再长出它们）',
    MEMBER_PII.every(c => !new RegExp(`\\b${c}\\b`, 'i').test(memberBlock(sqlSql)))
    && /contribution/.test(memberBlock(sqlSql)),
    memberBlock(sqlSql).replace(/\s+/g, ' ').slice(0, 150));
}

/* ================= B2. 旧库的 project 表级 UNIQUE(batch_id, recommend_seq) =================
 * 这条升级只对"带旧约束的存量库"生效：演示库被迁移过一次之后，影子副本都是从已无约束的库
 * VACUUM 出来的，没有这段手工造旧形态的夹具，dropLegacyProjectSeqUnique() 以后再也测不到。
 * 做法：按当前建表语句造一张带表级 UNIQUE 的旧形态表 → 换掉 project（外键关闭）→ 先证明
 * 它真的会挡同序号 → 跑 migrate() → 断言约束消失、同序号可插入、索引与行数不回退。
 * 反向对照：把 db/index.mjs 里的判据改回旧写法（只认建表语句里的内联唯一子句以外的情况），
 * 第一条"旧形态挡同序号"仍在，而"迁移后约束消失"会当场红。
 */
head('B2. 旧库的 project 表级唯一约束（迁移必须拆掉）');
{
  const ddlOf = async () => (await db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='project'")).sql;
  const hasSeqUnique = s => /unique\s*\(\s*(?:batch_id\s*,\s*recommend_seq|recommend_seq\s*,\s*batch_id)\s*\)/i.test(String(s || ''));
  const current = await ddlOf();
  const legacy = current
    .replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?["']?project["']?/i, 'CREATE TABLE project__legacy_probe')
    .replace(/\)\s*;?\s*$/, ',\n  UNIQUE (batch_id, recommend_seq)\n)');
  ok('能造出带表级 UNIQUE 的旧形态 project（对照前提）',
    hasSeqUnique(legacy) && !hasSeqUnique(current), hasSeqUnique(current) ? '现表仍有唯一约束' : '');

  const rowsBefore = Number((await db.get('SELECT COUNT(*) AS c FROM project')).c);
  await db.exec('PRAGMA foreign_keys = OFF');
  try {
    await db.tx(async t => {
      await t.run(legacy);
      await t.run('INSERT INTO project__legacy_probe SELECT * FROM project');
      await t.run('DROP TABLE project');
      await t.run('ALTER TABLE project__legacy_probe RENAME TO project');
    });
    let dupErr = null;
    try {
      await db.run(`INSERT INTO project (id, batch_id, recommend_seq, title, status, source, created_at)
        VALUES ('legacy-dup-probe', ?, 501, '同序号探针', 'imported', 'manual', '2038-01-01 09:00:00')`, [LEGACY_BATCH]);
    } catch (e) { dupErr = e; }
    ok('旧形态当场挡住同届次同序号（证明下面"拆掉"不是空跑）',
      !!dupErr && /UNIQUE|constraint/i.test(String(dupErr.message || '')), dupErr ? String(dupErr.message).slice(0, 60) : '竟然插进去了');

    await migrate();
    const after = await ddlOf();
    ok('迁移后表级 UNIQUE(batch_id, recommend_seq) 已消失', !hasSeqUnique(after),
      after.replace(/\s+/g, ' ').slice(-90));
    const idx = await db.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='project'");
    ok('拆约束后原有查询索引仍在（重建表没有漏索引）',
      ['idx_project_batch', 'idx_project_cat'].every(n => idx.some(x => x.name === n)), idx.map(x => x.name).join(','));
    await db.run(`INSERT INTO project (id, batch_id, recommend_seq, title, status, source, created_at)
      VALUES ('legacy-dup-probe', ?, 501, '同序号探针', 'imported', 'manual', '2038-01-01 09:00:00')`, [LEGACY_BATCH]);
    /* 回读条数才算证明：insert 不报错可能只是被 try/catch 吞了，库里到底有几行才说明约束真被拆掉 */
    const dupRows = Number((await db.get(
      'SELECT COUNT(*) AS c FROM project WHERE batch_id = ? AND recommend_seq = 501', [LEGACY_BATCH])).c);
    ok('拆约束后同届次可插入相同推荐序号', dupRows === 2, `序号 501 共 ${dupRows} 行`);
    await db.run('DELETE FROM project WHERE id = ?', ['legacy-dup-probe']);
    const rowsAfter = Number((await db.get('SELECT COUNT(*) AS c FROM project')).c);
    ok('迁移期间数据行数未变、foreign_key_check 干净',
      rowsAfter === rowsBefore && (await db.all('PRAGMA foreign_key_check')).length === 0,
      `${rowsBefore} → ${rowsAfter}`);
    ok('迁移没有把问题藏进 schema 警告', schemaWarnings().length === 0, show(schemaWarnings()));
  } finally {
    await db.exec('PRAGMA foreign_keys = ON');
  }
}

/* ================= 起服务：以下走真实接口 ================= */
const { createApp } = await import('../server/app.mjs');
const app = await createApp();
await migrate();
const server = app.listen(+process.env.PORT);
await new Promise((res, rej) => { server.once('listening', res); server.once('error', rej); });
const BASE = 'http://127.0.0.1:' + process.env.PORT;

let COOKIE = '';
async function api(method, p, body, opt = {}) {
  const query = opt.q ? (p.includes('?') ? '&' : '?') + new URLSearchParams(opt.q).toString() : '';
  const headers = { ...opt.headers };
  if (COOKIE) headers.Cookie = COOKIE;
  const init = { method, headers };
  if (opt.form) init.body = opt.form;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(BASE + p + query, init);
  for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) COOKIE = c.split(';')[0];
  if (opt.raw) return { status: res.status, buf: Buffer.from(await res.arrayBuffer()) };
  const ct = res.headers.get('content-type') || '';
  return { status: res.status, data: ct.includes('json') ? await res.json().catch(() => null) : await res.text().catch(() => null) };
}
async function adminPost(p, b) {
  const r = await api('POST', p, b);
  if (r.status !== 200) throw new Error(`${p} 失败：${r.status} ${show(r.data)}`);
  return r.data;
}
async function adminPut(p, b) {
  const r = await api('PUT', p, b);
  if (r.status !== 200) throw new Error(`${p} 失败：${r.status} ${show(r.data)}`);
  return r.data;
}
await adminPost('/api/auth/login', { login_name: 'admin', password: 'Admin@2026' });

head('C. 汇总表导入 → 七项基本信息');
const HEADER = IMPORT_COLUMNS.map(c => c.header);
const cell = (row, key, v) => { const i = IMPORT_COLUMNS.findIndex(c => c.key === key); if (i >= 0) row[i] = v; };
/** 一行《成果信息汇总表》：写法与兄弟系统导出件一致（含四列问卷冗余与不入库的工号手机号） */
function summaryRow(plan) {
  const row = HEADER.map(() => '');
  row[0] = '2038-03-15 10:20:00'; row[1] = `FILL-${plan.seq}`; row[2] = 1830; row[3] = '教务处转发';
  cell(row, 'recommend_seq', plan.seq);
  cell(row, 'title', plan.title);
  cell(row, 'member_total', plan.total ?? plan.members.length);
  plan.members.forEach((m, i) => {
    cell(row, `member${i + 1}_name`, m);
    if (plan.nos !== false) cell(row, `member${i + 1}_no`, `NO${plan.seq}0${i}`);
    if (i === 0) cell(row, 'member1_mobile', '13800000000');
  });
  cell(row, 'recommend_unit', plan.unit || UNIT);
  cell(row, 'recommend_unit_fill', '学院层面补充说明');
  cell(row, 'is_joint', plan.units && plan.units.length > 1 ? '是' : '否');
  cell(row, 'member_units', (plan.units || [plan.unit || UNIT]).join('、'));
  cell(row, 'category_code', plan.code || '05');
  cell(row, 'practice_years', plan.years ?? 3);
  cell(row, 'is_reform_outcome', plan.reform ? '是' : '否');
  cell(row, 'reform_count', plan.reform ? 2 : '');
  cell(row, 'reform1', '2021年 省级 重点 教改项目甲');
  cell(row, 'group_name', plan.group || '');
  return row;
}
function workbook(rows) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADER, ...rows]), TEMPLATE_SHEET_NAME);
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}
async function importBuf(buf, batchId, name = '表.xlsx') {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
  fd.append('batch_id', batchId);
  fd.append('dry_run', '0');
  const r = await api('POST', '/api/projects/import', undefined, { form: fd });
  if (r.status !== 200) throw new Error(`导入失败：${r.status} ${show(r.data)}`);
  return r.data;
}
const UNIT = '某某大学人工智能学院';
/* B 段的届次是手写 SQL 造出来的（没有自动建评分表），C 段另起一个走正常建届次接数的届次 */
const { id: batchId } = await adminPost('/api/batches', { year: 2039, code: 'BASIC39', name: '2039年教学成果奖（基本信息自检）', level: '校级',
  review_start: '2039-01-05T09:00', review_end: '2039-12-31T18:00' });
await adminPut(`/api/batches/${batchId}/params`, { params: { group_min_projects: 1, group_max_projects: 10, member_max: 10, unit_max: 5, title_max_chars: 60, practice_years_min: 1 } });
const tpls = (await api('GET', `/api/batches/${batchId}/templates`)).data.templates;
await api('POST', `/api/batches/${batchId}/templates/${tpls[0].id}/activate`, {});
const PLAN = [
  { seq: 1, title: '评审对象一：五个人但只登记三位', members: ['张三', '李四', '王五', '赵六', '钱七'], total: 3, group: '智能组' },
  { seq: 2, title: '评审对象二：多单位联合申报', members: ['孙八', '周九'], units: [UNIT, '产业学院', '实验教学中心'], code: '06', reform: true, group: '智能组' },
  { seq: 3, title: '评审对象三：总人数留空按姓名条数', members: ['吴十', '郑一', '王二', '冯三'], code: '13', group: '智能组', years: 2 },
];
const imp = await importBuf(workbook(PLAN.map(summaryRow)), batchId);
ok('三份评审对象一次导入成功', imp.imported === 3 && imp.failed === 0, show({ i: imp.imported, s: imp.skipped, f: imp.failed }));

const list = (await api('GET', '/api/projects', undefined, { q: { batch_id: batchId, size: 50 } })).data;
const bySeq = Object.fromEntries((list.projects || []).map(p => [p.recommend_seq, p]));
ok('评审对象列表行不含已删除字段',
  DROPPED.filter(c => c !== 'category_name').every(k => !(k in bySeq[1])),
  Object.keys(bySeq[1] || {}).join(','));
ok('成果完成人 = 表内「成果完成人总人数」决定前几位拼接',
  bySeq[1].members_text === '张三、李四、王五' && bySeq[3].members_text === '吴十、郑一、王二、冯三',
  `${bySeq[1].members_text} ｜ ${bySeq[3].members_text}`);
ok('第一完成人姓名取自「第一完成人姓名」列', bySeq[1].first_member_name === '张三', String(bySeq[1].first_member_name));
ok('完成人数与参与单位数由字符串现数', bySeq[1].member_count === 3 && bySeq[2].unit_count === 3,
  `${bySeq[1].member_count} 人 / ${bySeq[2].unit_count} 个单位`);
ok('类别名称按代码现算（库里不存名称）',
  bySeq[1].category_name === '重塑课程体系和教学内容' && bySeq[2].category_name === '“新工科”领域战略急需人才培养',
  `${bySeq[1].category_code}→${bySeq[1].category_name}`);
{
  const d1 = (await api('GET', `/api/projects/${bySeq[1].id}`)).data;
  ok('评审对象详情不再有 sections（四章节不是系统字段）',
    !d1.sections || !d1.sections.length, `sections=${(d1.sections || []).length}`);
  ok('完成人明细与基本信息同源且不含工号手机号',
    (d1.members || []).map(m => m.name).join('、') === d1.project.members_text
    && (d1.members || []).every(m => !m.staff_no && !m.mobile),
    show((d1.members || []).map(m => `${m.name}/${m.staff_no || ''}`)));
  await api('PATCH', `/api/projects/${bySeq[1].id}`, { members_text: '张三、李四', practice_years: 5, category_code: '13' });
  const p = (await api('GET', `/api/projects/${bySeq[1].id}`)).data.project;
  ok('基本信息七项都能编辑并回读',
    p.members_text === '张三、李四' && Number(p.practice_years) === 5 && p.category_code === '13'
    && p.category_name === '深化教育教学评价改革', show({ m: p.members_text, y: p.practice_years, c: p.category_code }));
  await api('PATCH', `/api/projects/${bySeq[1].id}`, { members_text: '张三、李四、王五', practice_years: 3, category_code: '05' });
  const defs = (await api('GET', '/api/batches/param-defs')).data.defs.map(d => d.key);
  ok('届次参数页不再下发正文/关键词上限（没有"能改但没人用"的项）',
    !defs.some(k => /section\d_max_chars|keyword_max|reform_project_max/.test(k)), defs.join(','));
}

head('C1b. 导入的同时完成分组（模板最后一列「评审组」）');
{
  /* 这一列是模板追加在第 42 位的本系统可选列：填了就当场建组归组，留空保持未分组。
     同名的行必须复用同一个组（不然一次导入长出十几个"智能组"）；
     重号被跳过的行绝不能顺手改掉已有评审对象的归组（下发后禁改分组那条闸门同样成立）。
     这里另起一个届次做旁证：C 段那个届次后面还要按"三项评审对象两份材料"派发与回读，
     往里多塞三项就把它的前提改了。 */
  const b2 = await adminPost('/api/batches', { year: 2040, code: 'BASIC40', name: '2040年教学成果奖（导入分组旁证）', level: '校级',
    review_start: '2040-01-05T09:00', review_end: '2040-12-31T18:00' });
  await adminPut(`/api/batches/${b2.id}/params`, { params: { group_min_projects: 1, group_max_projects: 10,
    member_max: 10, unit_max: 5, title_max_chars: 60, practice_years_min: 1 } });

  const rows = [
    summaryRow({ seq: 11, title: '评审对象十一：与前面同名复用', members: ['陈一'], group: '智能组' }),
    summaryRow({ seq: 12, title: '评审对象十二：另一个组', members: ['林二'], group: '基础组' }),
    summaryRow({ seq: 13, title: '评审对象十三：这一列留空', members: ['黄三'], group: '' }),
  ];
  const again = await importBuf(workbook(rows), b2.id);
  /* 第二份文件里把同一评审对象（序号 + 名称都相同）再传一遍（管理员"改了组名又传一遍"的真实动作）：
     这一行必须按「同一评审对象重复导入」跳过，而且绝不能顺手把已有评审对象的组改掉——
     下发之后改分组本来就被闸门拦住，导入这条通道也不能开后门。
     注意：序号本身允许重复（单位内部相对排序），判重必须带上评审对象名称。 */
  const redo = await importBuf(workbook([
    summaryRow({ seq: 11, title: '评审对象十一：与前面同名复用', members: ['吴四'], group: '基础组' }),
  ]), b2.id);
  const list2 = (await api('GET', '/api/projects', undefined, { q: { batch_id: b2.id, size: 50 } })).data;
  const bySeq2 = Object.fromEntries(list2.projects.map(p => [p.recommend_seq, p]));
  ok('导入一批：填组名的三行入库', again.imported === 3 && again.failed === 0, show({ i: again.imported, s: again.skipped, f: again.failed }));
  ok('同一评审对象（序号+名称）重复导入被跳过并给中文原因（不是英文数据库报错）',
    redo.skipped === 1 && /在本届次已存在/.test(JSON.stringify(redo)), show({ s: redo.skipped, i: redo.imported }));
  ok('导入结果行自带序号与归组（界面导完那张表不会把序号列空掉）',
    (again.rows || []).length === 3 && (again.rows || []).every(r => r.recommend_seq !== undefined && 'group_name' in r),
    show((again.rows || []).map(r => `${r.row_no}/${r.recommend_seq}/${r.group_name || '未分组'}`)));
  ok('填了组名的行导入即归组，同名的行复用同一个组',
    bySeq2[11]?.group_name === '智能组' && bySeq2[12]?.group_name === '基础组' && bySeq2[11]?.status === 'grouped',
    `11=${bySeq2[11]?.group_name}/${bySeq2[11]?.status} 12=${bySeq2[12]?.group_name}`);
  ok('被跳过的那行没有把已有评审对象的归组改走（导入通道不开"下发后改组"的后门）',
    bySeq2[11]?.group_name === '智能组', String(bySeq2[11]?.group_name));
  ok('「评审组」留空的行保持未分组，等管理员在分组页自由挑选',
    !bySeq2[13]?.group_name && bySeq2[13]?.status !== 'grouped', show({ g: bySeq2[13]?.group_name, s: bySeq2[13]?.status }));
  const gs = (await api('GET', '/api/groups', undefined, { q: { batch_id: b2.id } })).data.groups;
  ok('导入只建了两个组（按组名去重），组内评审对象数就是实际归进去的行数',
    gs.length === 2 && gs.find(g => g.name === '智能组')?.project_count === 1
    && gs.find(g => g.name === '基础组')?.project_count === 1,
    gs.map(g => `${g.name}:${g.project_count}`).join(' '));
  /* 需求：推荐序号是「单位内部」的相对排序，不同评审对象之间允许同号 */
  const sameSeqOther = await importBuf(workbook([
    summaryRow({ seq: 11, title: '评审对象十一之二：同序号不同评审对象', members: ['郑五'], group: '' }),
  ]), b2.id);
  const list3 = (await api('GET', '/api/projects', undefined, { q: { batch_id: b2.id, size: 50 } })).data;
  const n11 = (list3.projects || []).filter(p => Number(p.recommend_seq) === 11).length;
  ok('不同评审对象可以使用相同推荐序号（单位内部相对排序）', sameSeqOther.imported === 1 && n11 === 2,
    show({ i: sameSeqOther.imported, s: sameSeqOther.skipped, n11 }));
  /* 需求：推荐序号也可以不填——空号评审对象照常导入，重复导入仍按名称判重 */
  const blankRow = () => summaryRow({ seq: '', title: '评审对象十四：不填推荐序号', members: ['许六'], group: '' });
  const blankIn = await importBuf(workbook([blankRow()]), b2.id);
  const list4 = (await api('GET', '/api/projects', undefined, { q: { batch_id: b2.id, size: 50 } })).data;
  const rowBlank = (list4.projects || []).find(p => p.title === '评审对象十四：不填推荐序号');
  ok('推荐序号留空也能导入，入库为空而不是 0',
    blankIn.imported === 1 && blankIn.failed === 0 && rowBlank && rowBlank.recommend_seq === null,
    show({ i: blankIn.imported, f: blankIn.failed, seq: rowBlank?.recommend_seq }));
  const blankAgain = await importBuf(workbook([blankRow()]), b2.id);
  ok('留空序号的同一评审对象重复导入按名称判重跳过', blankAgain.skipped === 1,
    show({ s: blankAgain.skipped, i: blankAgain.imported }));
  const manBlank = await api('POST', '/api/projects', { batch_id: b2.id, title: '手工评审对象：不填推荐序号' });
  ok('手工新建也允许推荐序号留空', manBlank.status === 200, `status=${manBlank.status} ${show(manBlank.data)}`);
  ok('未分组的那一项出现在「未分组」清单里，可直接被挑进组',
    (await api('GET', '/api/groups/unassigned', undefined, { q: { batch_id: b2.id } })).data.projects
      .some(p => Number(p.recommend_seq) === 13), '');
  const del = await api('DELETE', `/api/batches/${b2.id}`, { confirm_code: 'BASIC40', ack: true });
  ok('旁证做完即清掉这个届次（不留没人要的测试数据）', del.status === 200, `status=${del.status} ${show(del.data)}`);
}

head('C2. 手工建项与旧写入通道');
{
  const bad = await api('PUT', `/api/projects/${bySeq[1].id}/sections`, { sections: { S1: { body: '正文' } } });
  ok('主材料正文写入接口已下线', bad.status === 404, `status=${bad.status}`);
  const gone = await api('GET', '/api/meta/sections');
  ok('四章节字典接口已下线', gone.status === 404, `status=${gone.status}`);
  const legacy = await api('POST', '/api/projects', { batch_id: batchId, title: '带旧字段的评审对象', recommend_seq: 801,
    member_total: 9, unit_total: 4, keywords: '["a"]', start_time: '2020-01', apply_time: '2026-01-01',
    members_text: '甲、乙', member_units: 'A、B' });
  ok('旧字段被忽略而不是报错', legacy.status === 200, `status=${legacy.status} ${show(legacy.data)}`);
  const row = (await api('GET', `/api/projects/${legacy.data.id}`)).data.project;
  ok('手工建项只按基本信息七项 + 挂接依据落库',
    row.members_text === '甲、乙' && row.first_member_name === '甲' && row.member_units === 'A、B'
    && DROPPED.filter(c => c !== 'category_name').every(c => !(c in row)), show(Object.keys(row)));
  await api('DELETE', `/api/projects/${legacy.data.id}`);
}

/* ================= D. 派发后专家端读到的仍是这七项 ================= */
head('D. 专家端「评审对象信息（评审参考）」');
/* 派发要过完整性校验这道闸：先把两份 PDF 按「推荐单位-第一完成人」挂上 */
const pdfOf = tag => Buffer.from(simplePdf({ title: 'BI ' + tag, lines: ['基本信息自检材料 ' + tag] }));
const matEntries = [];
for (const p of PLAN) {
  const dir = `${p.unit || UNIT}-${p.members[0]}`;
  matEntries.push({ name: `${dir}/${dir}-申报书.pdf`, data: pdfOf(`${p.seq}A`) });
  matEntries.push({ name: `${dir}/${dir}-附件.pdf`, data: pdfOf(`${p.seq}B`) });
}
const matFd = new FormData();
matFd.append('file', new Blob([zip(matEntries)], { type: 'application/zip' }), 'materials.zip');
matFd.append('batch_id', batchId);
const mat = await api('POST', '/api/projects/import-materials/commit', undefined, { form: matFd });
const afterMat = (await api('GET', '/api/projects', undefined, { q: { batch_id: batchId, size: 50 } })).data.projects;
ok('三份评审对象的两份 PDF 按「推荐单位-第一完成人」挂上',
  mat.status === 200 && afterMat.length === 3 && afterMat.every(p => Number(p.material_kinds) === 2),
  show(afterMat.map(p => `${p.recommend_seq}:${p.material_kinds}`)));const created = (await adminPost('/api/experts/batch', { experts: [
  { login_name: 'b_e1', name: '评委甲', org_name: '清华大学教务处', discipline: '新工科', avoid_orgs: [] }] })).created;
const expert = { id: created[0].id, pwd: created[0].initial_password };
const groups = (await api('GET', '/api/groups', undefined, { q: { batch_id: batchId } })).data.groups;
await api('PUT', `/api/assign/groups/${groups[0].id}/experts`, { expert_ids: [expert.id] });
await api('POST', `/api/assign/groups/${groups[0].id}/sync`, {});
{
  const adminCookie = COOKIE;
  COOKIE = '';
  await adminPost('/api/auth/login', { login_name: 'b_e1', password: expert.pwd });
  const tasks = (await api('GET', '/api/review/tasks', undefined, { q: { batch_id: batchId } })).data.tasks || [];
  ok('三项评审对象都派给了评委甲', tasks.length === 3, `n=${tasks.length}`);
  const t0 = tasks[0];
  const info = await api('GET', `/api/review/task/${t0.task_id}/project`);
  ok('专家能取到评审对象信息', info.status === 200 && !!info.data.project, show(info.status));
  const p = info.data.project || {};
  ok('专家看到的正是七项基本信息（没有关键词/获奖/起止/申请时间/人数列）',
    ['title', 'recommend_seq', 'first_member_name', 'members_text', 'category_code', 'practice_years', 'is_reform_outcome']
      .every(k => k in p)
    && [...DROPPED, 'sections'].every(k => !(k in p) || k === 'category_name'),
    Object.keys(p).join(','));
  ok('专家端不下发 sections', !(info.data.sections || []).length, `sections=${(info.data.sections || []).length}`);
  ok('专家端仍能读到完成人与完成单位明细（回避判定依据）',
    (info.data.members || []).length >= 1 && (info.data.units || []).length >= 1,
    `完成人 ${(info.data.members || []).length} · 单位 ${(info.data.units || []).length}`);
  const sheet = (await api('GET', `/api/review/task/${t0.task_id}`)).data;
  ok('评分表里的评审对象就是同一张 project 行（基本信息齐全且没有旧字段）',
    ['members_text', 'category_code', 'first_member_name', 'practice_years'].every(k => k in (sheet.project || {}))
    && DROPPED.filter(c => c !== 'category_name').every(k => !(k in (sheet.project || {}))),
    Object.keys(sheet.project || {}).join(','));
  COOKIE = adminCookie;
}

/* ================= E. 出表、域字典与界面文案 ================= */
head('E. 导出表列、域字典与前端只读展示');
{
  const r = await api('GET', '/api/export/projects', undefined, { q: { batch_id: batchId }, raw: true });
  const heads = headersOf(r.buf);
  ok('评审对象清单只有一个 sheet 且带「完成人」列',
    heads.names.length === 1 && heads.row.includes('完成人'), heads.row.join('|'));
  ok('导出列不再包含已移除字段',
    !['关键词', '曾获奖励', '起始时间', '完成时间', '申请时间', '联合申报', '教改项目数量', '正文']
      .some(w => heads.row.some(h => String(h).includes(w))), heads.row.join('|'));
  ok('清单同时给出代码与现算的类别名称',
    heads.row.includes('类别代码') && heads.row.includes('类别名称'));

  const tpl = headersOf((await api('GET', '/api/export/import-template', undefined, { raw: true })).buf);
  ok('界面下载的空白模板 = 上传件前 41 列 + 末列「评审组」（单 sheet，管理员填完直接传回来）',
    tpl.names.length === 1 && tpl.names[0] === TEMPLATE_SHEET_NAME
    && JSON.stringify(tpl.row.slice(0, 41)) === JSON.stringify(UPLOADED_HEADERS)
    && tpl.row.length === 42 && tpl.row[41] === '评审组', `${tpl.row.length} 列`);

  const dom = (await api('GET', '/api/meta/domain')).data.domain;
  ok('域字典下发基本信息七项且顺序就是界面顺序',
    Object.keys(dom.project_base_info.values).length === 7
    && dom.project_base_info.fields.map(f => f.key).join(',') === states.BASE_INFO_KEYS.join(','),
    (dom.project_base_info.fields || []).map(f => f.label).join('、'));
  ok('域字典下发 14 个类别代码', Object.keys(dom.category_14.values).length === 14, `${Object.keys(dom.category_14.values).length}`);
  ok('域字典不再下发 sections', !('sections' in dom), Object.keys(dom).join(','));
  ok('基本信息每一项都写清了来自表内哪一列',
    dom.project_base_info.fields.every(f => f.from && f.label),
    show(dom.project_base_info.fields.map(f => `${f.key}←${f.from}`)));

  const rd = (await api('GET', '/api/projects/readiness', undefined, { q: { batch_id: batchId } })).data;
  const keys = (rd.checks || []).map(c => c.key);
  ok('派发前校验用「完成人名单」替代了正文项', keys.includes('members') && !keys.includes('sections'), keys.join(','));

  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  ok('专家端评审对象信息页由字典驱动（不在前端抄七项清单）',
    /baseInfoFields\(\)/.test(read('web/js/views/console.js')) && !/曾获奖励|相关教改项目|申报时间/.test(read('web/js/views/console.js')));
  ok('管理端基本信息页同样读字典',
    /baseInfoFields\(\)/.test(read('web/js/views/projects.js')) && !/SECTION_DEF|section1_max_chars/.test(read('web/js/views/projects.js')));
  ok('前端兜底字典有 project_base_info、没有 sections',
    /project_base_info:/.test(read('web/js/domain.js')) && !/\n {2}sections:/.test(read('web/js/domain.js')));
  ok('前端不再调用主材料正文接口',
    !/\/sections/.test([
      'web/js/views/projects.js', 'web/js/views/console.js', 'web/js/views/mytasks.js', 'web/js/api.js', 'web/js/readiness.js',
    ].map(read).join('\n')));
  /* 注释里允许写"project_section 已删除"这类交代，扫描前先剥掉整行注释与块注释：
     这条守护要抓的是"还有代码在读已删除的表"，不是"还有人记得它存在" */
  const code = f => fs.readFileSync(path.join(ROOT, f), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*(?:\/\/|--)[^\n]*$/gm, ' ');
  ok('服务端与建表脚本已无 project_section / SECTION_DEF 残留',
    !/project_section|SECTION_DEF/.test([
      'server/modules/project.routes.mjs', 'server/modules/review.routes.mjs', 'server/services/xlsx-import.mjs',
      'server/services/xlsx-export.mjs', 'server/lib/params.mjs', 'server/services/states.mjs',
      'db/schema.sqlite.sql',
    ].map(code).join('\n')));
}

console.log(`\n评审对象基本信息自检：${passed} 通过 / ${failed} 失败`);
await drainDb();
server.close();
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用，留着临时目录不影响结论 */ }
process.exit(failed ? 1 : 0);
