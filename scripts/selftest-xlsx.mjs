import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { IMPORT_COLUMNS, parseSummaryWorkbook, importProjects } from '../server/services/xlsx-import.mjs';
import { buildImportTemplate, TEMPLATE_SHEET_NAME, TEMPLATE_HEADERS, OFFICIAL_HEADER_COUNT } from '../server/services/xlsx-export.mjs';

/**
 * 离线自测（不依赖数据库）：
 *   1) buildImportTemplate 生成的模板与兄弟系统导出件《成果信息汇总表导入模板.xlsx》逐列同序同名
 *   2) 用问卷平台导出风格的真实表头造 4 行数据 → parseSummaryWorkbook 检查字段映射与「成果的基本信息」七项
 *   3) importProjects(dryRun) 确认不写库时也能返回逐行结果
 * 数据库此刻可能尚不存在，因此传入不存在的 batchId：解析应降级为 warning 而非抛错。
 *
 * #85 的口径：入库的只有七项基本信息（+ 推荐单位/成果参与单位两个挂接与回避依据、评审组可选列），
 * 工号、手机号、补充填空、是否联合申报、教改项目清单、提交时间/填写ID/答题时长/提交者一律不入库，
 * 申报书四章节彻底不再是系统字段。
 */
const ROOT = path.resolve(import.meta.dirname, '..');
const out = { pass: 0, fail: 0 };
const check = (name, cond, extra = '') => {
  out[cond ? 'pass' : 'fail'] += 1;
  console.log(`${cond ? '[OK]  ' : '[FAIL]'} ${name}${extra ? ` — ${extra}` : ''}`);
};

const NO_DB_BATCH = 'selftest-batch-not-exists';
/** 七项基本信息 + 两个功能性列 + 可选评审组列：这是 data 允许出现的全部键 */
const STORED_KEYS = ['recommend_seq', 'title', 'category_code', 'members_text', 'first_member_name',
  'recommend_unit', 'member_units', 'practice_years', 'is_reform_outcome', 'group_name'];
const IGNORED_KEYS = IMPORT_COLUMNS.filter(c => c.kind === 'ignore').map(c => c.key);

const readFirst = buf => XLSX.utils.sheet_to_json(XLSX.read(buf, { type: 'buffer' }).Sheets[TEMPLATE_SHEET_NAME],
  { header: 1, raw: true, defval: null, blankrows: false });

/* ---------- 1. 生成导入模板 ---------- */
const tplBuf = buildImportTemplate();
check('buildImportTemplate 返回 Buffer', Buffer.isBuffer(tplBuf) && tplBuf.length > 3000, `${tplBuf.length} bytes`);
const tplDir = path.join(ROOT, 'templates');
fs.mkdirSync(tplDir, { recursive: true });
const tplFile = path.join(tplDir, '成果信息汇总表-导入模板.xlsx');
/* 这份模板是自检的产物：每跑一次本脚本都会按 IMPORT_COLUMNS 重写一遍，
   文件 mtime 变化不代表有人手工改过表头——判断模板是否漂移只看下面的逐字比对。 */
fs.writeFileSync(tplFile, tplBuf);
const tplWb = XLSX.read(fs.readFileSync(tplFile), { type: 'buffer' });
check('模板只有一个 sheet 且名为「表格视图」', tplWb.SheetNames.length === 1 && tplWb.SheetNames[0] === TEMPLATE_SHEET_NAME,
  tplWb.SheetNames.join(' | '));
const tplMatrix = readFirst(fs.readFileSync(tplFile));
check('模板表头 = 官方 41 列 + 末尾可选列「评审组」（共 42 列）',
  tplMatrix[0].length === IMPORT_COLUMNS.length && TEMPLATE_HEADERS.length === IMPORT_COLUMNS.length
  && tplMatrix[0].length === OFFICIAL_HEADER_COUNT + 1 && tplMatrix[0][tplMatrix[0].length - 1] === '评审组',
  `表头 ${tplMatrix[0].length} 列 / 官方 ${OFFICIAL_HEADER_COUNT} 列 / 末列「${tplMatrix[0][tplMatrix[0].length - 1]}」`);
check('模板表头与 IMPORT_COLUMNS 逐字同序',
  JSON.stringify(tplMatrix[0]) === JSON.stringify(IMPORT_COLUMNS.map(c => c.header)));
check('模板不含示例数据行（拿回去直接填，不用先删两行）',
  !tplMatrix.slice(1).some(r => r && r.some(c => c !== null && c !== undefined && c !== '')),
  `多余行 ${tplMatrix.length - 1}`);

/* 兄弟系统导出件在场时逐列比对——这才是「与上传 Excel 完全一致」的硬证据。
   只比前 41 列：第 42 列「评审组」是本系统追加的可选列，官方表里没有。 */
const refFile = path.join(ROOT, '成果信息汇总表导入模板.xlsx');
if (fs.existsSync(refFile)) {
  const ref = readFirst(fs.readFileSync(refFile))[0] || [];
  check('前 41 列表头与上传件《成果信息汇总表导入模板.xlsx》逐字一致',
    ref.length === OFFICIAL_HEADER_COUNT && tplMatrix[0].slice(0, OFFICIAL_HEADER_COUNT).every((v, i) => v === ref[i]),
    `上传件 ${ref.length} 列`);
  const diff = tplMatrix[0].slice(0, OFFICIAL_HEADER_COUNT).map((v, i) => ({ i, ref: ref[i], gen: v })).filter(x => x.ref !== x.gen);
  diff.slice(0, 5).forEach(x => console.log(`   第 ${x.i} 列：上传件「${x.ref}」≠ 生成件「${x.gen}」`));
} else {
  console.log('（上传件不在仓库根目录，跳过逐字比对；官方 41 列表头以内置清单为准）');
}

/* 模板自身必须能被自己的解析器读回（模板↔解析器闭环） */
const roundTrip = await parseSummaryWorkbook(fs.readFileSync(tplFile), { batchId: NO_DB_BATCH });
check('空模板回读：0 个数据行、42 列全部识别（无「未识别列」提醒）',
  roundTrip.rows.length === 0 && !roundTrip.warnings.some(w => w.includes('未被识别')),
  JSON.stringify(roundTrip.warnings));
check('空模板回读：必填列齐全', !roundTrip.warnings.some(w => w.includes('缺少必填列')));

/* ---------- 2. 问卷平台导出风格表头 + 4 行数据 ---------- */
const surveyHeaders = [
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
  /* 旧问卷里还留着这几列：系统已不入库，必须落到「未识别列」提醒里而不是报错 */
  '成果关键词', '（一）成果简介及主要解决的教学问题', '（三）成果的创新点',
];

/** 完成人单元格：每人「姓名、工号」，第一人后面再多一格手机号 */
const memberCells = (n, first) => {
  const cells = [first ? first.name : '', first ? first.no : '', first ? first.mobile : ''];
  for (let i = 1; i < 10; i++) {
    const x = n > i ? { name: `完成人${i + 1}号`, no: `NO${1000 + i}` } : null;
    cells.push(x ? x.name : '', x ? x.no : '');
  }
  return cells;
};
const rowOf = ({ seq, title, members, declared, units, code, years, reform, cat }) => [
  '2026-03-15 10:20:00', `FILL-${seq}`, 1830, '教务处转发',
  seq, title, declared ?? members,
  ...memberCells(members, { name: '完成人1号', no: 'NO1000', mobile: '13800001000' }),
  units[0], '学院层面补充说明',
  units.length > 1 ? '是' : '否', units.join('、'), code ?? cat, years,
  reform ? '是' : '否', reform ? 2 : 0,
  reform ? '2021年 省级 重点 教改项目甲' : '', '2022年 校级 一般 教改项目乙', '', '', '',
  '甲关键词、乙关键词', '成果简介正文……', '创新点：三阶递进……',
];

const data = [
  surveyHeaders,
  /* 行1：总人数与姓名条数一致 → 完成人按表内 5 人拼接 */
  rowOf({ seq: 1, title: '成果甲：面向新医科的实践体系', members: 5, units: ['A大学', 'B医院', 'C研究所'], code: '07', years: 4, reform: true }),
  /* 行2：写了 5 人但只填到 2 个姓名 → 拼接与 project_member 都只留 2 人 */
  rowOf({ seq: 2, title: '成果乙：完成人总人数多于姓名条数', members: 2, declared: 5, units: ['D大学'], code: '01', years: 3 }),
  /* 行3：姓名 3 条但总人数写 8 → 只入库 3 人，并在 warnings 里说明差了多少 */
  rowOf({ seq: 3, title: '成果丙：总人数写 8 实际 3 人', members: 3, declared: 8, units: ['E大学'], cat: '提高教师教学能力', years: '2 年' }),
  /* 行4：推荐序号与行1 重复 → 允许（单位内部相对排序，不同成果可重复） */
  rowOf({ seq: 1, title: '成果丁：推荐序号与第一行重复', members: 2, units: ['F大学'], code: '14', years: 2 }),
  ['', '', '', '', '', '', '', ''],
];
const ws = XLSX.utils.aoa_to_sheet(data);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, '表格视图');
const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });

const parsed = await parseSummaryWorkbook(buf, { batchId: NO_DB_BATCH });
console.log('\n=== header_map（内部键 → 列位）===');
console.log(JSON.stringify(Object.fromEntries(Object.entries(parsed.header_map).map(([k, v]) => [k, v.col + 1]))));
console.log('\n=== warnings ===');
parsed.warnings.forEach(w => console.log(' -', w));

check('解析出 4 个数据行（空行已忽略）', parsed.rows.length === 4, `rows=${parsed.rows.length}`);
check('表头映射命中 单位推荐序号/推荐成果名称/类别代码',
  ['recommend_seq', 'title', 'category_code'].every(k => parsed.header_map[k]));
check('旧问卷列进「未识别列」提醒',
  parsed.warnings.some(w => w.includes('未被识别') && w.includes('成果关键词') && w.includes('成果简介')));

const r0 = parsed.rows[0];
const r1 = parsed.rows[1];
const r2 = parsed.rows[2];
console.log('\n=== 第 1 行 data ===');
console.log(JSON.stringify(r0.data, null, 1));
console.log('=== 第 1 行 _members ===', JSON.stringify(r0._members));
console.log('=== 第 1 行 _units ===', JSON.stringify(r0._units));
console.log('=== 第 1 行 issues ===', JSON.stringify(r0.issues), 'status=', r0.status);

check('data 的键恰好是七项基本信息 + 推荐单位/参与单位 + 评审组',
  JSON.stringify(Object.keys(r0.data).sort()) === JSON.stringify([...STORED_KEYS].sort()),
  Object.keys(r0.data).join(','));
check('不入库的列一个也没落进 data',
  IGNORED_KEYS.every(k => !(k in r0.data)), IGNORED_KEYS.filter(k => k in r0.data).join(','));
check('已删除的旧字段不再出现在 data',
  ['category_name', 'member_total', 'unit_total', 'keywords', 'prize_items', 'start_time', 'finish_time',
    'apply_time', 'is_joint', 'reform_count', 'reform_projects', 'first_member_no', 'first_member_phone',
    'recommend_unit_fill'].every(k => !(k in r0.data)));
check('第一完成人姓名 = 完成人名单第一位',
  r0.data.first_member_name === '完成人1号' && r0.data.members_text.startsWith('完成人1号、'),
  `${r0.data.first_member_name} / ${r0.data.members_text}`);
check('成果完成人按顿号拼接，人数由总人数决定',
  r0.data.members_text === '完成人1号、完成人2号、完成人3号、完成人4号、完成人5号'
  && r0._members.length === 5 && r0._members.every((x, i) => x.ordinal === i + 1),
  `${r0.data.members_text}｜${r0._members.length} 条`);
check('总人数 5、只填到 2 位姓名 → 拼接与明细都只留 2 人',
  r1.data.members_text === '完成人1号、完成人2号' && r1._members.length === 2,
  `${r1.data.members_text}｜${r1._members.length} 条`);
check('总人数 8、实际 3 位姓名 → 入库 3 人并在 warnings 里说明差额',
  r2._members.length === 3 && parsed.warnings.some(w => w.includes('完成人 8 人') && w.includes('只填到 3')),
  parsed.warnings.filter(w => w.includes('完成人')).join(' / '));
check('完成人明细不再带工号与手机号',
  r0._members.every(x => x.work_unit === '' && x.contribution === '' && !('no' in x) && !('mobile' in x)));
check('practice_years 为数字且能吃掉「年」字与单位空格',
  typeof r0.data.practice_years === 'number' && r0.data.practice_years === 4
  && r2.data.practice_years === 2, `${r0.data.practice_years} / ${r2.data.practice_years}`);
check('is_reform_outcome 由「是/否」转 1/0', r0.data.is_reform_outcome === 1 && r1.data.is_reform_outcome === 0);
check('类别代码既认代码也认名称，且不落 category_name',
  r0.data.category_code === '07' && r2.data.category_code === '12' && !('category_name' in r0.data),
  `${r0.data.category_code} / ${r2.data.category_code}`);
check('_units 按顿号拆出 3 个单位', r0._units.length === 3 && r0._units[2].name === 'C研究所');
check('四章节不再解析：行对象没有 _sections',
  r0._sections === undefined && !('sections' in r0.data));

const dup = parsed.rows[3];
check('文件内推荐序号重复不再拦截（不同成果允许重复）', dup.status === 'ok'
  && !dup.issues.some(i => i.field === 'recommend_seq'), JSON.stringify(dup.issues));
check('无 DB/无届次参数时降级为 warning 而非抛错',
  parsed.warnings.some(w => w.includes('数据库') || w.includes('届次参数')));

/* ---------- 3. dryRun 不写库 ---------- */
const dry = await importProjects(buf, { batchId: NO_DB_BATCH, actorId: null, dryRun: true, filename: '自测汇总表.xlsx' });
console.log('\n=== importProjects(dryRun) ===');
console.log(JSON.stringify({ imported: dry.imported, skipped: dry.skipped, failed: dry.failed, stats: dry.stats }, null, 1));
console.log(dry.rows.map(r => `  行${r.row_no} ${r.status} ${r.title} issues=${r.issues.length}`).join('\n'));
check('dryRun 统计：4 可导入 0 跳过（重复序号不再拦）', dry.imported === 4 && dry.skipped === 0 && dry.failed === 0);
check('dryRun 返回 material 计划（两份 PDF）且不落库',
  dry.rows[0].status === 'ok'
  && (dry.rows[0].material_plans || dry.rows[0].pending_materials || []).length === 2
  && (dry.rows[0].material_plans || dry.rows[0].pending_materials || []).map(x => x.kind).join(',') === 'application,annex',
  JSON.stringify((dry.rows[0].material_plans || []).map(x => x.kind)));

console.log(`\n自测结果：通过 ${out.pass} 项，失败 ${out.fail} 项；模板已写入 ${tplFile}`);
if (out.fail) process.exitCode = 1;
