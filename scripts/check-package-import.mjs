/**
 * 压缩包批量导入验收（需求 v1.3 第 11 条 / v1.5 §5.2 / v1.7 §5.2 按评审阶段分流）
 * 自建一次性届次 → 造一个含「脏数据」的真实 zip → 走 preview / commit 两个接口 →
 * 校验模糊匹配、缺失提示、覆盖需确认；并校验评审未开始时的同名覆盖是"就地替换、不记历史版本"，
 * 内容一致的文件一份也不写、已汇总的成果材料与标题都不动 → 最后级联删除届次还原数据。
 *
 * 评审已开始之后的"不改动已有文件"（kept）不在这里测：那需要派发与提交评分，见 check-import-by-stage.mjs。
 *
 * 用法：node scripts/check-package-import.mjs        （默认 127.0.0.1:8788）
 *       PORT=8790 node scripts/check-package-import.mjs
 */
import * as XLSX from 'xlsx';
import { ADMIN_PW } from './acceptance-cred.mjs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { zip } from '../server/lib/zip.mjs';

/* 夹具库：默认是开发实例那份；想完全不动演示数据，就设 FIXTURE_DB=<VACUUM INTO 出的副本> 并配同名实例的 PORT */
const DB_FILE = process.env.FIXTURE_DB || fileURLToPath(new URL('../data/review.db', import.meta.url));
/** 级联删掉一次性届次（外键已声明 ON DELETE CASCADE） */
const dropBatch = id => {
  try {
    const raw = new DatabaseSync(DB_FILE);
    raw.exec('PRAGMA foreign_keys = ON');
    const n = raw.prepare('DELETE FROM batch WHERE id = ?').run(id).changes;
    raw.close();
    return n;
  } catch { return 0; }
};

const BASE = `http://127.0.0.1:${process.env.PORT || 8788}`;
const TAG = String(Date.now()).slice(-6);
let pass = 0, fail = 0;
const ok = (name, cond, info = '') => {
  if (cond) { pass++; console.log(`  ✔ ${name}${info ? ' — ' + info : ''}`); }
  else { fail++; console.log(`  ✘ ${name}${info ? ' — ' + info : ''}`); }
};

function client() {
  const jar = new Map();
  const send = async (p, opt = {}) => {
    const headers = { ...(opt.headers || {}) };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + p, { ...opt, headers });
    for (const s of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = s.split(';');
      const i = kv.indexOf('=');
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  return {
    json: async (p, opt = {}) => {
      const r = await send(p, { ...opt, body: opt.body ? JSON.stringify(opt.body) : undefined,
        headers: { ...(opt.body ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) } });
      return { status: r.status, data: await r.json().catch(() => null) };
    },
    form: async (p, fd, extra = {}) => {
      const r = await send(p, { method: 'POST', body: fd, ...extra });
      return { status: r.status, data: await r.json().catch(() => null), text: null };
    },
  };
}

/** 最小可用 PDF（够 storage 与 preview 判定用） */
const pdf = label => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R%% ${label}>>\n%%EOF\n`, 'utf8');

function summaryWorkbook(rows) {
  const headers = ['单位推荐序号', '推荐成果名称', '成果完成人总人数', '第一完成人姓名', '第一完成人工号', '第一完成人手机号', '推荐单位', '类别代码', '评审组'];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), '成果信息汇总表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
}

const admin = client();
const login = await admin.json('/api/auth/login', { method: 'POST', body: { login_name: 'admin', password: ADMIN_PW } });
ok('管理员登录', login.status === 200, String(login.status));

const created = await admin.json('/api/batches', { method: 'POST', body: {
  year: 2099, code: `PKG${TAG}`, name: `材料包导入验收 ${TAG}`, level: '校级',
  review_start: '2099-01-05T09:00', review_end: '2099-02-05T18:00' } });
const batchId = created.data?.id || '';
ok('创建一次性届次', !!batchId, batchId);
if (!batchId) { console.log('无法继续：届次创建失败'); process.exit(1); }
/* 无论脚本以何种方式结束（断言失败、抛异常、提前 exit），都必须删掉这个一次性届次：
   否则 year=2099 的测试届次会留在开发库里，既污染界面列表，也会让后续检查取错届次。 */
process.on('exit', () => { dropBatch(batchId); });

/* ---------- 造包：3 行汇总 + 4 个文件夹（含脏数据与模糊命名） ---------- */
const rows = [
  [101, `${TAG}面向智能批改的课程评价体系重构`, 3, '张三', 'T01', '13800000001', '某某大学电子工程学院', '05', '验收一组'],
  [102, `${TAG}新工科课程项目化改造`, 2, '李四', 'T02', '13800000002', '计算机科学与技术学院', '06', '验收一组'],
  [103, `${TAG}混合式教学设计`, 1, '王五', 'T03', '13800000003', '某某大学经济与管理学院', '11', '验收一组'],
];
const U1 = '某某大学电子工程学院', N1 = '张三';
const U2 = '计算机科学与技术学院', N2 = '李 四';          /* 姓名内含空格 */
const U3 = '某某大学经济与管理学院', N3 = '王五';
const entries = [
  { name: `材料包/成果信息汇总表-${TAG}.xlsx`, data: summaryWorkbook(rows) },
  { name: `材料包/申报书文件夹/${U1}-${N1}/${U1}-${N1}-申报书.pdf`, data: pdf('a1') },
  { name: `材料包/申报书文件夹/${U1}-${N1}/${U1}-${N1}-附件.pdf`, data: pdf('a2') },
  /* 全角空格 + 普通空格 + 裸文件名 + 「申请书」同义 */
  { name: `材料包/申报书文件夹/${U2} - ${N2}/申报书.pdf`, data: pdf('b1') },
  { name: `材料包/申报书文件夹/${U2} - ${N2}/${U2}-${N2}-附件.pdf`, data: pdf('b2') },
  /* 机构后缀缺失 + 只给申报书，附件缺失 */
  { name: `材料包/申报书文件夹/某某大学经济与管理-${N3}/${U3}-申请书.pdf`, data: pdf('c1') },
  /* 多余文件夹：库中无对应行 → 应报未匹配 */
  { name: `材料包/申报书文件夹/外国语学院-赵六/外国语学院-赵六-申报书.pdf`, data: pdf('d1') },
  { name: `材料包/申报书文件夹/外国语学院-赵六/外国语学院-赵六-附件.pdf`, data: pdf('d2') },
  /* 系统垃圾文件：应被忽略并计入 warnings */
  { name: '材料包/申报书文件夹/.DS_Store', data: 'junk' },
  { name: '材料包/__MACOSX/._成果信息汇总表.xlsx', data: 'junk' },
  { name: '材料包/notes.txt', data: 'readme' },
];
const pkg = zip(entries);
ok('构造压缩包', pkg.length > 1000, `${pkg.length} 字节`);

const asForm = (buf, extra = {}) => {
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'application/zip' }), `pkg-${TAG}.zip`);
  fd.append('batch_id', batchId);
  for (const [k, v] of Object.entries(extra)) fd.append(k, String(v));
  return fd;
};

/* ---------- ① 预览：只读，绝不写库 ---------- */
const pv1 = await admin.form('/api/projects/import-package/preview', asForm(pkg));
const p1 = pv1.data || {};
const s1 = p1.summary || {};
ok('preview 返回计划', pv1.status === 200 && !!p1.summary, `${pv1.status}`);
ok('汇总表识别 3 行', s1.rows_total === 3, JSON.stringify(s1.rows_total));
ok('文件夹识别 4 个', s1.folders_total === 4, JSON.stringify(s1.folders_total));
ok('三条均可匹配入库', s1.will_create === 3, `will_create=${s1.will_create}`);
ok('首次导入无覆盖项', s1.will_overwrite === 0, `will_overwrite=${s1.will_overwrite}`);
ok('多余文件夹报未匹配', s1.unmatched_folders === 1, `unmatched=${s1.unmatched_folders}`);
ok('附件缺失被点名', s1.missing_files >= 1, `missing_files=${s1.missing_files}`);
const warnAll = (p1.warnings || []).join('|');
ok('总文件夹下钻有提示', /总文件夹/.test(warnAll), warnAll.slice(0, 60));
ok('垃圾文件被忽略并提示', /系统|临时|忽略/.test(warnAll), (p1.warnings || []).length + ' 条 warnings');
const r2 = (p1.rows || []).find(r => Number(r.recommend_seq) === 102) || {};
const folderNameOf = x => (x && typeof x === 'object' ? (x.name || x.path || '') : String(x || ''));
ok('含空格姓名仍可模糊命中', /李\s*四/.test(folderNameOf(r2.matched_folder)), `${r2.recommend_seq} → ${folderNameOf(r2.matched_folder)}（相似度 ${r2.matched_folder?.similarity ?? '—'}）`);
ok('后缀缺失仍可命中', /王五/.test(folderNameOf(((p1.rows || []).find(r => Number(r.recommend_seq) === 103) || {}).matched_folder)),
  folderNameOf(((p1.rows || []).find(r => Number(r.recommend_seq) === 103) || {}).matched_folder));
ok('每行匹配到的文件夹互不重复', new Set((p1.rows || []).map(r => folderNameOf(r.matched_folder)).filter(Boolean)).size === 3,
  (p1.rows || []).map(r => folderNameOf(r.matched_folder)).join(' / '));
ok('相似度已给出', (p1.folders || []).some(f => typeof f.similarity === 'number' && f.similarity > 0));
const previewProjects = await admin.json(`/api/projects?batch_id=${batchId}&size=50`);
ok('预览阶段零写入', (previewProjects.data?.total ?? previewProjects.data?.projects?.length ?? 0) === 0,
  `库中 ${previewProjects.data?.total ?? 0} 项`);

/* ---------- ② 未表态直接提交应被拒 ---------- */
const noDec = await admin.form('/api/projects/import-package/commit', asForm(pkg));
ok('未选覆盖方式时拒绝执行', noDec.status >= 400, `${noDec.status} ${noDec.data?.message || ''}`.slice(0, 60));

/* ---------- ①b 缺材料必须显式承认（回归：交叉检查 P1-8） ---------- */
{
  const needAck = p1.summary.needs_material_ack || 0;
  ok('预览给出缺材料行数', needAck >= 1, `needs_material_ack=${needAck}（103 缺附件）`);
  const refused = await admin.form('/api/projects/import-package/commit', asForm(pkg, { overwrite: 'none' }));
  ok('未承认缺材料时拒绝执行', refused.status === 400 && (refused.data?.needs_material_ack || 0) >= 1,
    `${refused.status} ${(refused.data?.message || '').slice(0, 46)}`);
  const afterRefuse = await admin.json(`/api/projects?batch_id=${batchId}&size=50`);
  ok('拒绝执行时不留任何残留', (afterRefuse.data?.total ?? 0) === 0, `残留 ${afterRefuse.data?.total ?? 0} 项`);
}

/* ---------- ③ 首次正式导入（decision=none） ---------- */
const c1 = await admin.form('/api/projects/import-package/commit', asForm(pkg, { overwrite: 'none', allow_missing_materials: 1 }));
const d1 = c1.data || {};
ok('首次导入成功', c1.status === 200, `${c1.status}`);
ok('新增 3 个项目', d1.created === 3, `created=${d1.created} skipped=${d1.skipped} failed=${d1.failed} ${JSON.stringify((d1.rows || []).map(x => x.action))}`);
ok('生成材料版本', Number(d1.stats?.versions_added) >= 5, `versions_added=${d1.stats?.versions_added}`);

/* ---------- ④ 再次预览：应识别为覆盖并等待确认 ---------- */
const pv2 = await admin.form('/api/projects/import-package/preview', asForm(pkg));
const s2 = pv2.data?.summary || {};
ok('二次预览识别已有成果', s2.will_overwrite === 3, `will_overwrite=${s2.will_overwrite}, will_create=${s2.will_create}`);
ok('待确认状态可见', (pv2.data?.rows || []).every(r => r.existing !== true || r.decision), 
  (pv2.data?.rows || []).map(r => r.decision).join(','));

/* ---------- ⑤ 选「跳过」：不写库 ---------- */
const cSkip = await admin.form('/api/projects/import-package/commit', asForm(pkg, { overwrite: 'none', allow_missing_materials: 1 }));
const dSkip = cSkip.data || {};
ok('选择跳过后不覆盖', cSkip.status === 200 && !dSkip.overwritten && !dSkip.created && dSkip.skipped === 3,
  `created=${dSkip.created} overwritten=${dSkip.overwritten} skipped=${dSkip.skipped}`);

/* ---------- ⑥ 选「覆盖」：结构化信息更新 + 同名文件就地替换（不记历史版本） ---------- */
/* 只把 102 的申报书换成内容不同的文件，其余文件与首轮完全一致：
   一次导入同时检验三种口径——initial（首轮已过去）、unchanged（内容一致）、replace（同名覆盖）。 */
const rows2 = rows.map(r => [r[0], `${r[1]}（修订版）`, r[2], r[3], r[4], r[5], r[6], r[7], r[8]]);
const isApp102 = name => name.startsWith(`材料包/申报书文件夹/${U2} - ${N2}/`) && /申报书\.pdf$/.test(name);
const entries2 = entries.map(e => e.name.endsWith('.xlsx')
  ? { ...e, data: summaryWorkbook(rows2) }
  : (isApp102(e.name) ? { ...e, data: pdf('b1-v2-内容已修改') } : e));
const pkg2 = zip(entries2);
{
  const pv2b = await admin.form('/api/projects/import-package/preview', asForm(pkg2));
  const s2b = pv2b.data?.summary || {};
  ok('预览区分同名覆盖与内容一致', Number(s2b.will_replace) === 1 && Number(s2b.will_keep) === 0,
    `will_replace=${s2b.will_replace} will_keep=${s2b.will_keep} 阶段=${s2b.batch_status}/${s2b.review_started ? '评审已开始' : '未开始'}`);
  const app102 = (pv2b.data?.rows || []).find(r => Number(r.recommend_seq) === 102)?.material_state?.application || {};
  ok('内容变化的同名文件判定为 replace', app102.action === 'replace', JSON.stringify(app102));
  const annex102 = (pv2b.data?.rows || []).find(r => Number(r.recommend_seq) === 102)?.material_state?.annex || {};
  ok('内容一致的文件判定为 unchanged', annex102.action === 'unchanged', JSON.stringify(annex102));
}
const cOver = await admin.form('/api/projects/import-package/commit', asForm(pkg2, { overwrite: 'all', allow_missing_materials: 1 }));
const dOver = cOver.data || {};
ok('覆盖模式执行成功', cOver.status === 200, `${cOver.status} ${cOver.data?.message || ''}`.slice(0, 50));
ok('3 项被覆盖', dOver.overwritten === 3, `overwritten=${dOver.overwritten} versions=${dOver.stats?.versions_added} failed=${dOver.failed}`);
/* 评审未开始的覆盖不留退路：既不追加版本，也不记历史——这是需求要的"改错了可以直接重传覆盖"，
   所以这里断言的是"真的没有多出版本"，而不是老口径的"版本链只增"。 */
ok('同名覆盖不追加版本（评审未开始）', Number(dOver.stats?.versions_added) === 0, `versions_added=${dOver.stats?.versions_added}`);
ok('就地替换计到 replaced_in_place', Number(dOver.stats?.replaced_in_place) === 1, `replaced_in_place=${dOver.stats?.replaced_in_place} replaced=${dOver.replaced}`);
ok('内容一致的文件一份也没动', Number(dOver.stats?.kept_untouched) === 0, `kept=${dOver.stats?.kept_untouched}`);
const list2 = await admin.json(`/api/projects?batch_id=${batchId}&size=50`);
const items = list2.data?.projects || [];
ok('标题已更新为修订版', items.length === 3 && items.every(p => /（修订版）/.test(p.title)), `${items.length} 项`);
const one = items.find(p => Number(p.recommend_seq) === 102) || items[0];
const detail = await admin.json(`/api/projects/${one.id}`);
const mats = detail.data?.materials || [];
const app = mats.find(m => m.kind === 'application');
const annex = mats.find(m => m.kind === 'annex');
ok('申报书覆盖后仍只有一个版本（不记历史）', (app?.version_count ?? 0) === 1, `${app?.version_count} 个版本`);
const vers = await admin.json(`/api/materials/${app.id}/versions`);
const vlist = vers.data?.versions || [];
ok('当前版已是包内新内容', vlist.length === 1 && Number(vlist[0].size_bytes) === pdf('b1-v2-内容已修改').length,
  `${vlist.length} 条 · size=${vlist[0]?.size_bytes}`);
ok('版本号不递增（就地替换同一条版本记录）', vlist[0]?.ver_no === 1, `ver_no=${vlist[0]?.ver_no}`);
ok('覆盖留痕写明不记历史', vlist.some(v => /不记录历史版本/.test(String(v.change_note || ''))),
  String(vlist[0]?.change_note || '').slice(0, 40));
const avers = await admin.json(`/api/materials/${annex.id}/versions`);
ok('附件未被内容一致的文件改写', (avers.data?.versions || []).length === 1 && Number(avers.data?.versions?.[0]?.size_bytes) === pdf('b2').length,
  `${(avers.data?.versions || []).length} 条 · size=${avers.data?.versions?.[0]?.size_bytes}`);
const row102 = (dOver.rows || []).find(r => Number(r.recommend_seq) === 102) || {};
ok('结果表逐份标出覆盖与一致', (row102.materials || []).some(m => m.status === 'replaced')
  && (row102.materials || []).some(m => m.status === 'unchanged'),
  (row102.materials || []).map(m => `${m.kind}:${m.status}`).join(' '));

/* ---------- ⑥b 覆盖导入不得抹掉汇总表不携带的字段（回归 P0-4） ---------- */
{
  const target = items.find(p => Number(p.recommend_seq) === 102) || items[1];
  const gone = await admin.json(`/api/projects/${target.id}/sections`, { method: 'PUT', body: {
    sections: [{ code: 'S1', body: '正文已不再入库，这一路应当 404。' }] } });
  ok('申报书正文写入接口已下线（404，四章节不再是系统字段）', gone.status === 404,
    `${gone.status} ${JSON.stringify(gone.data?.results || gone.data?.error || '')}`.slice(0, 60));

  const mem = await admin.json(`/api/projects/${target.id}/members`, { method: 'PUT', body: { members: [
    { name: '李四', staff_no: 'T02', last_edu: '博士', gov_duty: '院长助理', prof_title: '教授', contribution: '提出整体框架并主持实施' }] } });
  ok('手填完成人明细写入成功', mem.status === 200 && mem.data?.count === 1, `${mem.status} count=${mem.data?.count}`);
  ok('完成人名单同步进基本信息第 4 项', mem.data?.members_text === '李四', String(mem.data?.members_text));

  const mid = await admin.json(`/api/projects/${target.id}`);
  ok('成果详情不再下发 sections', !mid.data?.sections?.length,
    `sections=${(mid.data?.sections || []).length}`);
  ok('详情下发七项基本信息', ['recommend_seq', 'title', 'category_code', 'members_text',
    'first_member_name', 'practice_years', 'is_reform_outcome'].every(k => k in (mid.data?.project || {})),
    Object.keys(mid.data?.project || {}).join(','));

  /* 再来一次覆盖导入：汇总表带着七项基本信息与两份 PDF，但没有出生年月/贡献这些明细列 */
  const cRe = await admin.form('/api/projects/import-package/commit', asForm(pkg2, { overwrite: 'all', allow_missing_materials: 1 }));
  ok('第三次覆盖导入执行成功', cRe.status === 200 && cRe.data?.overwritten >= 1,
    `${cRe.status} overwritten=${cRe.data?.overwritten} ${JSON.stringify((cRe.data?.rows || []).map(x => x.action))}`.slice(0, 80));

  const after = await admin.json(`/api/projects/${target.id}`);
  const memAfter = after.data?.members || [];
  ok('覆盖导入后完成人未携带字段仍在',
    memAfter.some(m => /院长助理/.test(String(m.gov_duty || '')) && /整体框架/.test(String(m.contribution || ''))),
    memAfter.map(m => `${m.name}/${m.gov_duty || '空'}/${m.prof_title || '空'}`).join(' '));
  /* 等保二级"个人信息保护"：出生年月、手机、邮箱、住址、奖惩这几列已从库里撤下，
     老客户端即使继续把这些字段 POST 上来，也只会被静默丢弃，绝不再落库。 */
  ok('个人敏感字段不再入库（请求里带了也存不下）',
    memAfter.every(m => !('birth' in m) && !('phone' in m) && !('mobile' in m) && !('email' in m)
      && !('address' in m) && !('awards' in m) && !('punishments' in m)),
    Object.keys(memAfter[0] || {}).join(','));
  const piiPut = await admin.json(`/api/projects/${target.id}/members`, { method: 'PUT', body: { members: [
    { name: '李四', birth: '1978-03', phone: '13800000000', address: '某市某路 1 号' }] } });
  const piiBack = await admin.json(`/api/projects/${target.id}`);
  ok('补一次带敏感字段的写入也不报错、但不留痕（列不存在，写不进去）',
    piiPut.status === 200 && (piiBack.data?.members || []).every(m => !m.birth && !m.phone && !m.address),
    `${piiPut.status} ${JSON.stringify((piiBack.data?.members || [])[0] || {}).slice(0, 90)}`);
  ok('覆盖导入把七项基本信息按新表覆盖',
    after.data?.project?.members_text === (after.data?.members || []).map(m => m.name).join('、'),
    `${after.data?.project?.members_text} ｜ 明细 ${memAfter.map(m => m.name).join('、')}`);
}

/* ---------- ⑦ 已汇总的成果禁止覆盖（回归：预览提示了禁止但 commit 仍改写） ---------- */
{
  const target = items.find(p => Number(p.recommend_seq) === 101);
  const beforeTitle = String(target.title);
  const targetDetail = await admin.json(`/api/projects/${target.id}`);
  const groupId = targetDetail.data?.group?.id;
  const tpls = await admin.json(`/api/batches/${batchId}/templates`);
  const activeTpl = (tpls.data?.templates || []).find(t => t.status === 'active') || (tpls.data?.templates || [])[0];
  await admin.json(`/api/batches/${batchId}/templates/${activeTpl.id}/activate`, { method: 'POST', body: {} });
  const reviewing = await admin.json(`/api/batches/${batchId}/status`, { method: 'POST', body: { to: 'reviewing', force: true } });
  await admin.json(`/api/projects/${target.id}/status`, { method: 'POST', body: { to: 'reviewing' } });
  await admin.json(`/api/projects/${target.id}/status`, { method: 'POST', body: { to: 'done' } });
  const summary = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: batchId, group_id: groupId, strategy: 'plain_avg', missing_policy: 'exclude' } });
  const locked = summary.status === 200
    ? await admin.json(`/api/summary/snapshot/${summary.data.snapshot_id}/lock`, { method: 'POST', body: {} })
    : { status: 0 };
  ok('通过真实组级汇总快照建立锁定状态', reviewing.status === 200 && summary.status === 200 && locked.status === 200,
    `reviewing=${reviewing.status} summary=${summary.status} lock=${locked.status}`);
  const pv3 = await admin.form('/api/projects/import-package/preview', asForm(pkg2));
  const tRow = (pv3.data?.rows || []).find(r => Number(r.recommend_seq) === 101) || {};
  ok('已汇总成果在预览中标为 blocked', tRow.decision === 'blocked', `decision=${tRow.decision}`);
  ok('评审开始后其余成果不再计入覆盖', (pv3.data?.summary || {}).will_overwrite === 0,
    `will_overwrite=${pv3.data?.summary?.will_overwrite}`);
  const cLock = await admin.form('/api/projects/import-package/commit', asForm(pkg2, { overwrite: 'all', allow_missing_materials: 1 }));
  ok('锁定后整批导入被拒绝，已汇总成果不会被绕过', cLock.status === 409 && /锁定/.test(String(cLock.data?.message || '')),
    `status=${cLock.status} ${String(cLock.data?.message || '').slice(0, 50)}`);
  const repeatLocked = await admin.form('/api/projects/import-package/commit', asForm(pkg2, { overwrite: 'all', allow_missing_materials: 1 }));
  ok('锁定后重复导入同样不写任何文件', repeatLocked.status === 409, `status=${repeatLocked.status}`);
  const stillThere = await admin.json(`/api/projects?batch_id=${batchId}&size=50`);
  const after = (stillThere.data?.projects || []).find(p => p.id === target.id) || {};
  ok('已汇总成果标题未被再次改写', String(after.title) === beforeTitle, `${String(after.title).slice(0, 44)} vs ${beforeTitle.slice(0, 44)}`);
  /* 已汇总那项的材料必须一个字节都没动：blocked 只挡住结构化信息不算合格，材料写入在另一个循环里 */
  const tDetail = await admin.json(`/api/projects/${target.id}`);
  const tApp = (tDetail.data?.materials || []).find(m => m.kind === 'application') || {};
  const tVers = await admin.json(`/api/materials/${tApp.id}/versions`);
  ok('已汇总成果的材料版本未被改动', (tVers.data?.versions || []).length === 1 && Number((tVers.data?.versions || [])[0]?.size_bytes) === pdf('a1').length,
    `${(tVers.data?.versions || []).length} 条 · size=${(tVers.data?.versions || [])[0]?.size_bytes}`);
}

/* ---------- ⑦b 容器目录里只有一个申报书文件夹：仍要展开（交叉检查 P1-1） ---------- */
{
  const U4 = '某某大学马克思主义学院', N4 = '孙七', T4 = `${TAG}单文件夹容器回归`;
  const one = [
    { name: `单包/成果信息汇总表-${TAG}.xlsx`, data: summaryWorkbook([[104, T4, 1, N4, 'T04', '13800000004', U4, '05', '验收一组']]) },
    { name: `单包/申报书文件夹/${U4}-${N4}/${U4}-${N4}-申报书.pdf`, data: pdf('e1') },
    { name: `单包/申报书文件夹/${U4}-${N4}/${U4}-${N4}-附件.pdf`, data: pdf('e2') },
  ];
  const pvOne = await admin.form('/api/projects/import-package/preview', asForm(zip(one)));
  const rowOne = (pvOne.data?.rows || [])[0] || {};
  ok('容器里只有一个申报书文件夹时仍展开并挂上（不再把容器名当成果文件夹）',
    pvOne.status === 200 && /孙七/.test(folderNameOf(rowOne.matched_folder)) && !Number(rowOne.no_material),
    `${pvOne.status} folder=${folderNameOf(rowOne.matched_folder)} issues=${JSON.stringify((rowOne.issues || []).map(x => x.reason)).slice(0, 60)}`);
}

/* ---------- ⑦c 只导材料通道：同样的单文件夹容器也要展开（交叉检查 P1-1 另一半） ---------- */
{
  const U5 = '某某大学马克思主义学院', N5 = '周八', T5 = `${TAG}只导材料单文件夹`;
  const made = await admin.json('/api/projects', { method: 'POST', body: {
    batch_id: batchId, recommend_seq: 105, title: T5, first_member_name: N5, recommend_unit: U5, category_code: '05',
  } });
  const only = zip([
    { name: `申报书文件夹/${U5}-${N5}/${U5}-${N5}-申报书.pdf`, data: pdf('f1') },
    { name: `申报书文件夹/${U5}-${N5}/${U5}-${N5}-附件.pdf`, data: pdf('f2') },
  ]);
  const pvOnly = await admin.form('/api/projects/import-materials/preview', asForm(only));
  const rowOnly = made.status === 200 ? ((pvOnly.data?.rows || []).find(r => r.project_id === made.data?.id) || {}) : {};
  ok('只导材料通道：单文件夹容器同样展开并命中',
    pvOnly.status === 200 && /周八/.test(folderNameOf(rowOnly.matched_folder)),
    `${pvOnly.status} folder=${folderNameOf(rowOnly.matched_folder)} ${JSON.stringify((pvOnly.data?.folders || []).map(f => `${f.name}:${f.matched}`)).slice(0, 60)}`);
}

/* ---------- ⑦d 序号留空的成果也能走「表+材料」覆盖（交叉检查 P2-1） ---------- */
{
  const U6 = '某某大学马克思主义学院', N6 = '吴九', T6 = `${TAG}空号覆盖回归`;
  const made = await admin.json('/api/projects', { method: 'POST', body: {
    batch_id: batchId, title: T6, first_member_name: N6, recommend_unit: U6, category_code: '05',
  } });
  const entries6 = [
    { name: `空号包/成果信息汇总表-${TAG}.xlsx`, data: summaryWorkbook([['', T6, 1, N6, 'T06', '13800000006', U6, '05', '验收一组']]) },
    { name: `空号包/申报书文件夹/${U6}-${N6}/${U6}-${N6}-申报书.pdf`, data: pdf('g1') },
    { name: `空号包/申报书文件夹/${U6}-${N6}/${U6}-${N6}-附件.pdf`, data: pdf('g2') },
  ];
  const pv6 = await admin.form('/api/projects/import-package/preview', asForm(zip(entries6)));
  const row6 = (pv6.data?.rows || [])[0] || {};
  ok('序号留空的成果在「表+材料」通道仍能识别为仅补挂（不再被同一成果判重挡死）',
    made.status === 200 && pv6.status === 200 && row6.decision === 'attach_only' && row6.blocked === false,
    `${made.status}/${pv6.status} decision=${row6.decision} blocked=${row6.blocked} issues=${JSON.stringify((row6.issues || []).map(x => x.reason)).slice(0, 60)}`);
}

/* ---------- ⑧ 非 zip 文件给出中文提示 ---------- */
const badFd = new FormData();
badFd.append('file', new Blob([Buffer.from('not a zip')], { type: 'application/octet-stream' }), 'x.rar');
badFd.append('batch_id', batchId);
const bad = await admin.form('/api/projects/import-package/preview', badFd);
ok('非 zip 被拒并说明原因', bad.status >= 400 && /压缩包|zip/i.test(String(bad.data?.message || '')), `${bad.status} ${bad.data?.message}`);

/* ---------- 还原：级联删除一次性届次（exit 钩子再兜一次，保证不泄漏） ---------- */
const changed = dropBatch(batchId);
const after = await admin.json(`/api/projects?batch_id=${batchId}&size=5`);
ok('验收数据已清理', changed === 1 && (after.data?.total ?? 0) === 0, `删除届次 ${changed} 行，剩余项目 ${after.data?.total ?? 0}`);

console.log(`\n压缩包导入验收：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
