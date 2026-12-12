/**
 * 快照落后判定 / 允许撤回 / 汇总口径同源 的专项自检（任务 #147 与第 22、23 项）
 *
 * 验的是 2026-10-20 拍定那条决定落进代码之后的三件事：
 *   1) 不做「锁定即冻结打分」——专家在截止前可以撤回打分，所以**必须**有一处能说清
 *      "已生成的汇总快照还是不是实际"，并在导出时提醒（而不是 409 拦死）；
 *   2) 撤回之后评审对象状态不许"假装没变"——该回退的按状态机回退，不能回退的（已汇总/已锁定）
 *      由落后判定体现；
 *   3) 实时评分的口径与快照同源（缺失分不再硬编码 exclude），去极值的实际效果按库里
 *      真实评委数现算，剩 ≤1 个分时给阻断级提示。
 *
 * 断言一律**另算一份期望值**来对：均分与名次用 SQL 从副本库现算（oracleScope），
 * 而不是把接口当前输出抄成基线——那样实现改错了也会一起变绿。
 *
 * 用法（影子副本；副本环境由 preflight 统一准备，端口由它分配，本脚本不自己挑）：
 *   ① 造副本 + 起副本实例（一支命令做完，含健康探针与基线采集）
 *        node scripts/preflight.mjs --provision
 *   ② 跑本脚本，用 preflight 打印的那组环境变量（测试侧导 FIXTURE_DB / PORT / STORAGE_DIR /
 *        BACKUP_DIR / ADMIN_PW，**绝不导 DB_FILE**：脚本读的是"核对用的那份库"，
 *        实例写的才是"它自己开起来的那份"）
 *        FIXTURE_DB=<preflight 给的副本库> PORT=<preflight 给的端口> \
 *          ADMIN_PW=<现用管理员口令> node scripts/check-summary-staleness.mjs
 *   ③ 收台：`node scripts/preflight.mjs --down`（停实例、删副本目录，口令不落任何文件）
 *
 * 三道安全闸在开头执行，红就退出：必须显式给 FIXTURE_DB、不许打 8788 那台演示实例，
 * 并从 /api/health 回显的磁盘水位里读出**实例进程实际用的库目录**——它必须不是本机的 `data/`。
 * 端口这一栏过去写死"8821~8830"，那是并行开发时各支脚本各占一段的产物；副本由 preflight 统一建之后
 * 端口只有一个出处，再守一段死数字就会把合法的副本环境判成非法环境（写死数值的同一类错）。
 * 真正的护栏不是端口号，是"实例用的库确实是副本"那两条断言。
 * 口令一律从环境变量进（acceptance-cred.mjs），任何真实口令都不写进文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import * as XLSX from 'xlsx';
import { ADMIN_LOGIN, ADMIN_PW } from './acceptance-cred.mjs';
import { ROOT, DEMO_DB, isDemoDb } from './common.mjs';
import { zip } from '../server/lib/zip.mjs';

const PORT = Number(process.env.PORT || 0);
const FIXTURE_DB = path.resolve(ROOT, String(process.env.FIXTURE_DB || '').trim() || '.');
const HAS_FIXTURE = Boolean(String(process.env.FIXTURE_DB || '').trim());
const BASE = `http://127.0.0.1:${PORT || 8788}`;
const TAG = String(Date.now()).slice(-6);

let pass = 0, fail = 0;
const ok = (name, cond, info = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✔\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 190) : ''}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${name}${info ? ' — ' + String(info).slice(0, 240) : ''}`); }
};
const head = t => console.log(`\n\x1b[36m${t}\x1b[0m`);
const show = v => JSON.stringify(v ?? null).slice(0, 200);

/* 只读连接算期望值（PRAGMA 一律不设：只读库上改会话设置不是本用例要问的事） */
const sql = fn => { const raw = new DatabaseSync(FIXTURE_DB, { readOnly: true }); try { return fn(raw); } finally { raw.close(); } };
/* 可写连接只用于两件事：构造"已带分却换组"这种界面挡得住、库里却可能存在的状态，以及收台删自己造的届次账号 */
const sqlWrite = fn => {
  const raw = new DatabaseSync(FIXTURE_DB);
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec('PRAGMA busy_timeout = 8000');
  try { return fn(raw); } finally { raw.close(); }
};
const linkId = () => crypto.randomBytes(16).toString('hex');
const nowLocal = () => { const d = new Date(); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

head('0. 安全闸：本脚本只允许对着影子副本跑');
{
  ok('给了 FIXTURE_DB（没给就视为"即将写真实演示库"，直接拒跑）', HAS_FIXTURE, HAS_FIXTURE ? FIXTURE_DB : '未设 FIXTURE_DB');
  ok('副本库文件存在', HAS_FIXTURE && fs.existsSync(FIXTURE_DB), path.relative(ROOT, FIXTURE_DB));
  ok('FIXTURE_DB 不是演示库 data/review.db', HAS_FIXTURE && !isDemoDb(FIXTURE_DB), path.relative(ROOT, FIXTURE_DB));
  ok('本进程没有导 DB_FILE（脚本读副本用 FIXTURE_DB，实例写副本用 DB_FILE，两条通道分开）', !process.env.DB_FILE, `DB_FILE=${process.env.DB_FILE || '未设'}`);
  if (!HAS_FIXTURE || isDemoDb(FIXTURE_DB) || !PORT || PORT === 8788) {
    console.error(`\n\x1b[31m✗ 环境不合格（FIXTURE_DB=${HAS_FIXTURE ? '已给' : '未给'}，PORT=${PORT || '未设'}；不许打 8788 那台演示实例），已中止\x1b[0m`);
    process.exit(1);
  }
  ok('给了端口、且不是 8788（实例实际用的是不是副本库，由 0b 段从健康探针里核实）', PORT !== 8788, `PORT=${PORT}`);
}

/* =====================================================================
 * 客户端与会话（与 check-cross-review / check-perf-scale 同一写法）
 * ===================================================================== */
function client() {
  const jar = new Map();
  const send = async (p, opt = {}) => {
    const headers = { ...(opt.headers || {}) };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + p, { ...opt, headers });
    for (const s of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = s.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  return {
    json: async (p, opt = {}) => {
      const r = await send(p, { ...opt,
        headers: { ...(opt.body ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) },
        body: opt.body ? JSON.stringify(opt.body) : undefined });
      let d = null; try { d = await r.json(); } catch { /* 二进制或空响应 */ }
      return { status: r.status, data: d || {}, headers: r.headers };
    },
    form: async (p, fd) => { const r = await send(p, { method: 'POST', body: fd });
      let d = null; try { d = await r.json(); } catch { /* ignore */ } return { status: r.status, data: d || {} }; },
    raw: (p, opt = {}) => send(p, opt),
  };
}

const admin = client();
const anon = client();
/** 落后判定的语句条数是否随评审对象数增长：用 /api/health 回显的累计语句数做两次差（这台副本实例只被本脚本打） */
const stmtCount = async () => Number((await anon.json('/api/health')).data?.runtime?.db?.statements ?? -1);
/** 先标定"一次健康探针自己要几条语句"，再把它从两次差里扣掉，剩下的才是被测接口的条数 */
const calibrate = async () => { const a = await stmtCount(); const b = await stmtCount(); return b - a; };
const timed = async (fn, healthCost) => {
  const s0 = await stmtCount(); const t0 = Date.now();
  const r = await fn();
  const ms = Date.now() - t0; const s1 = await stmtCount();
  return { r, ms, stmts: s0 >= 0 && s1 >= 0 ? s1 - s0 - healthCost : -1 };
};

const login = await admin.json('/api/auth/login', { method: 'POST', body: { login_name: ADMIN_LOGIN, password: ADMIN_PW } });
ok('管理员登录副本实例（登录名来自 ADMIN_LOGIN、口令来自 ADMIN_PW，不落进文件）', login.status === 200, `${login.status} ${String(login.data?.message || '').slice(0, 40)}`);
if (login.status !== 200) { console.log('\n无法继续：管理员登录不上，先确认 ADMIN_PW 与副本实例是否在跑'); process.exit(1); }

head('0b. 实例用的确实是副本库（防"脚本对着副本核对、实例还在写演示库"）');
{
  const h = await anon.json('/api/health');
  /* 磁盘绝对路径已从免登录的 /api/health 撤下（2026-11-07 安全审阅），"实例开的是哪份库"这条核验
     改走管理员的 /api/health/detail——上面刚登进管理员，这里正好用同一个会话。 */
  const hd = await admin.json('/api/health/detail');
  const vols = (hd.data?.disk?.volumes || []).map(v => String(v.path).replace(/\\/g, '/').toLowerCase());
  const fixtureDir = path.dirname(FIXTURE_DB).replace(/\\/g, '/').toLowerCase();
  const demoDir = path.dirname(DEMO_DB).replace(/\\/g, '/').toLowerCase();
  ok('副本实例健康（ok:true）', h.status === 200 && h.data?.ok === true, `${h.status} ok=${h.data?.ok}`);
  ok('健康探针的磁盘水位里有副本目录（说明实例开的就是副本那份库）',
    hd.status === 200 && vols.some(v => v.includes(fixtureDir)), vols.join(' | ') || '探针未回磁盘块');
  ok('磁盘水位里没有本机 data/ 目录（演示库不是这个实例在用）',
    !vols.some(v => v === demoDir || v.endsWith('/data')), vols.join(' | '));
}

/* =====================================================================
 * A. 判据本身：去极值"剩几个分"与阻断判定（第 23 项，纯函数，不碰库）
 * ===================================================================== */
head('A. keptSamples 与 juryPlan：去极值的实际效果按评委数现算');
{
  const { keptSamples, juryPlan } = await import('../server/services/summary.mjs');
  const { dropExtreme } = await import('../server/services/scoring.mjs');
  let mismatch = [];
  for (const n of [1, 2, 3, 4, 5, 7]) {
    for (const [dh, dl] of [[0, 0], [1, 0], [1, 1], [2, 1], [2, 2]]) {
      const vals = Array.from({ length: n }, (_, i) => 60 + i);
      const real = n > dh + dl ? dropExtreme(vals, dh, dl).kept.length : n;
      if (keptSamples(n, dh, dl) !== real) mismatch.push(`${n}人 去${dh}/${dl}: 读数 ${keptSamples(n, dh, dl)} vs 实算 ${real}`);
    }
  }
  ok('keptSamples 与 dropExtreme 的留数逐格一致（界面报的"剩几个"就是真算进来的几个）', mismatch.length === 0, mismatch.join(' | '));

  const three = juryPlan([{ group_id: 'g1', group_name: '甲组', jury: 3 }], { strategy: 'drop_high_low', drop_high: 1, drop_low: 1 });
  ok('3 位评委 + 各去 1 个 → 剩 1 个算分，判成阻断', three.blocking === true && three.groups[0].min_kept === 1, three.groups[0].text);
  ok('阻断文案报的是真实数字（几位评委、去几个、剩几个、要补到几位）',
    /3 位评委/.test(three.blocking_message) && /剩 1 个/.test(three.blocking_message) && /补到 4 位/.test(three.blocking_message), three.blocking_message);
  const four = juryPlan([{ group_id: 'g1', group_name: '甲组', jury: 4 }], { strategy: 'drop_high_low', drop_high: 1, drop_low: 1 });
  ok('4 位评委 + 各去 1 个 → 剩 2 个，不阻断', four.blocking === false && four.groups[0].min_kept === 2, four.groups[0].text);
  const plain = juryPlan([{ group_id: 'g1', group_name: '甲组', jury: 2 }], { strategy: 'plain_avg', drop_high: 1, drop_low: 1 });
  ok('全部取平均时去掉个数不参与裁剪，因此不触发阻断', plain.blocking === false && /都算进来/.test(plain.groups[0].text), plain.groups[0].text);
  const two = juryPlan([{ group_id: 'a', group_name: '甲组', jury: 3 }, { group_id: 'b', group_name: '乙组', jury: 5 }],
    { strategy: 'drop_high_low', drop_high: 1, drop_low: 1 });
  ok('多组时逐组各算各的（3 位那组阻断、5 位那组不阻断）',
    two.groups.length === 2 && two.groups.find(g => g.group_id === 'a').blocking === true
    && two.groups.find(g => g.group_id === 'b').blocking === false, two.text);
  ok('没派发评委的评审对象不猜读数（jury=0 直接跳过，不编一个"本组 0 位评委"）',
    juryPlan([{ group_id: 'a', jury: 0 }], { strategy: 'drop_high_low', drop_high: 1, drop_low: 1 }).groups.length === 0);

  /* ---- 去掉个数合计 ≥ 评委数：一个都不剔，读数不许写成"去掉 3 个、剩 3 个" ---- */
  const { dropApplied } = await import('../server/services/summary.mjs');
  for (const [n, dh, dl] of [[3, 2, 1], [2, 1, 1], [1, 1, 1]]) {
    const vals = Array.from({ length: n }, (_, i) => 60 + i);
    const real = dropExtreme(vals, dh, dl).kept.length;
    ok(`dropApplied 与 dropExtreme 同源：${n} 人 去 ${dh}/${dl} → ${
      n > dh + dl ? '真剔' : '不剔'}`, dropApplied(n, dh, dl) === (n > dh + dl), `applied=${dropApplied(n, dh, dl)}`);
    if (real !== n) ok(`前提：${n} 人 去 ${dh}/${dl} 实际未剔除（留数 ${real}）`, false, '该用例其实剔了，断言前提已变');
  }
  const eq3 = juryPlan([{ group_id: 'g1', group_name: '甲组', jury: 3 }], { strategy: 'drop_high_low', drop_high: 2, drop_low: 1 });
  ok('3 位评委 + 去 2 高 1 低 → 一个都不剔，读数如实说"不剔除极值"',
    eq3.groups[0].sizes[0].applied === false && eq3.groups[0].sizes[0].kept === 3 && eq3.degraded === true
    && /不剔除极值/.test(eq3.groups[0].text) && !/剩 3 个算分/.test(eq3.groups[0].text), eq3.groups[0].text);
  ok('这种"配置没生效"不误判成阻断（结果仍是全取平均，不是一个人说了算）',
    eq3.blocking === false && /补到 4 位/.test(eq3.degraded_message), eq3.degraded_message);
  const eq2 = juryPlan([{ group_id: 'g1', group_name: '甲组', jury: 2 }], { strategy: 'drop_high_low', drop_high: 1, drop_low: 1 });
  ok('2 位评委 + 各去 1 个 → 同样不剔，提示要去掉个数合计小于评委数',
    eq2.groups[0].sizes[0].applied === false && eq2.groups[0].sizes[0].kept === 2 && eq2.degraded === true && eq2.blocking === false, eq2.groups[0].text);
  const one = juryPlan([{ group_id: 'g1', group_name: '甲组', jury: 1 }], { strategy: 'drop_high_low', drop_high: 1, drop_low: 1 });
  ok('1 位评委：既报"不剔极值"，也照旧阻断（1 个分决定均分，且建议里的个数不出现负数）',
    one.blocking === true && one.groups[0].degraded === true
    && /不超过 0 个/.test(one.blocking_message), one.blocking_message);
  const zeroDrop = juryPlan([{ group_id: 'g1', group_name: '甲组', jury: 3 }], { strategy: 'drop_high_low', drop_high: 0, drop_low: 0 });
  ok('策略选了去极值但个数全 0 → 按"全部取平均"表述，不写"去掉最高 0、最低 0"',
    zeroDrop.degraded === false && /都算进来/.test(zeroDrop.groups[0].text), zeroDrop.groups[0].text);
}

/* =====================================================================
 * 造数据的公共件
 * ===================================================================== */
const UNIT1 = '某某大学电子工程学院';
const UNIT2 = '某某大学数学学院';
const HDR = ['单位推荐序号', '推荐成果名称', '成果完成人总人数', '第一完成人姓名', '推荐单位', '类别代码', '评审组'];
const wbOf = rows => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HDR, ...rows]), '成果信息汇总表');
  return Buffer.from(XLSX.write(wb, { bookType: 'xlsx', type: 'array' }));
};
const createdBatches = [];
const createdAccounts = [];
process.on('exit', () => {
  try {
    sqlWrite(r => {
      for (const id of createdBatches) r.prepare('DELETE FROM batch WHERE id = ?').run(id);
      for (const id of createdAccounts.filter(Boolean)) {
        r.prepare('DELETE FROM expert_profile WHERE account_id = ?').run(id);
        r.prepare('DELETE FROM avoid_check_log WHERE expert_id = ?').run(id);
        r.prepare('DELETE FROM assign_gap WHERE expert_id = ?').run(id);
        r.prepare('DELETE FROM account WHERE id = ?').run(id);
      }
    });
  } catch { /* 副本目录由调用方整体删除，收台失败不影响结论 */ }
});

/** 一份最小可辨认的 PDF（派发前校验只看"材料齐不齐"，不看内容） */
const pdf = label => Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R%% ${label}>>\n%%EOF\n`, 'utf8');
/** 按「推荐单位-第一完成人」建目录，每人主材料 + 附件两份：这是派发前校验要求的齐备口径 */
const materialsZip = plan => zip(plan.flatMap(p => [
  { name: `${p.unit}-${p.who}/${p.unit}-${p.who}-申报书.pdf`, data: pdf(`${p.seq}-app`) },
  { name: `${p.unit}-${p.who}/${p.unit}-${p.who}-附件.pdf`, data: pdf(`${p.seq}-annex`) },
]));

async function buildBatch({ code, year, plan, params = {} }) {
  const b = await admin.json('/api/batches', { method: 'POST', body: {
    year, code, name: `${year}年落后判定验收 ${code}`, level: '校级',
    review_start: '2026-01-05T09:00', review_end: `${year}-12-31T18:00` } });
  const batchId = b.data?.id;
  if (!batchId) throw new Error('建届次失败：' + show(b.data));
  createdBatches.push(batchId);
  const put = await admin.json(`/api/batches/${batchId}/params`, { method: 'PUT', body: { params: {
    group_min_projects: 1, group_max_projects: 200, member_max: 10, unit_max: 5, title_max_chars: 60,
    practice_years_min: 1, summary_strategy: 'plain_avg', summary_drop_high: 0, summary_drop_low: 0,
    summary_missing_policy: 'exclude', summary_overdue_policy: 'exclude', disc_min_samples: 40, ...params } } });
  if (put.status !== 200) throw new Error('配参数失败：' + show(put.data));
  const tpls = await admin.json(`/api/batches/${batchId}/templates`);
  const tplId = (tpls.data.templates || [])[0]?.id;
  await admin.json(`/api/batches/${batchId}/templates/${tplId}/activate`, { method: 'POST', body: {} });
  const imp = await admin.form('/api/projects/import', (() => {
    const fd = new FormData();
    fd.append('file', new Blob([wbOf(plan.map(p => [p.seq, `${code} 评审对象 ${p.seq}`, 1, p.who, p.unit, '05', p.group]))],
      { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `${code}.xlsx`);
    fd.append('batch_id', batchId);
    return fd;
  })());
  if (imp.status !== 200) throw new Error('导入汇总表失败：' + show(imp.data));
  /* 派发前校验要求"每项评审对象材料齐备"（主材料 + 附件两份），不挂材料的届次一条任务都派不下去 */
  const mat = await admin.form('/api/projects/import-materials/commit', (() => {
    const fd = new FormData();
    fd.append('file', new Blob([materialsZip(plan)], { type: 'application/zip' }), `${code}-材料.zip`);
    fd.append('batch_id', batchId);
    return fd;
  })());
  if (mat.status !== 200) throw new Error('导入材料失败：' + show(mat.data));
  const adv = await admin.json(`/api/batches/${batchId}/status`, { method: 'POST', body: { to: 'reviewing' } });
  if (adv.status !== 200) throw new Error('推进到评审中失败：' + show(adv.data));
  const list = await admin.json(`/api/projects?batch_id=${batchId}&size=200`);
  const bySeq = Object.fromEntries((list.data.projects || []).map(p => [Number(p.recommend_seq), p]));
  const groups = await admin.json(`/api/groups?batch_id=${batchId}`);
  const gByName = Object.fromEntries((groups.data.groups || []).map(g => [g.name, g]));
  return { batchId, bySeq, gByName, code };
}
const expertPwds = {};
async function mkExperts(list) {
  const out = {};
  for (const [loginName, name, org] of list) {
    const r = await admin.json('/api/experts', { method: 'POST', body: { login_name: loginName, name, org_name: org } });
    out[loginName] = r.data?.id || null;
    expertPwds[loginName] = r.data?.initial_password;
    if (r.data?.id) createdAccounts.push(r.data.id);
  }
  return out;
}
const ec = {};
async function expertLogin(key) {
  if (!ec[key]) { ec[key] = client(); await ec[key].json('/api/auth/login', { method: 'POST', body: { login_name: key, password: expertPwds[key] } }); }
  return ec[key];
}

/**
 * 独立期望值：直接从副本库现算"这段范围内每项的均分与名次"。
 * 前提由本场景自己保证（没有材料版本 → 版本集恒等、截止在 2097 年 → 不逾期、没有替换评委），
 * 所以有效分就是 status='current' 的提交，均分 = AVG(total_score)，名次按 1224 制。
 */
function oracleScope(batchId, groupId = null) {
  const rows = sql(r => (groupId
    ? r.prepare(`SELECT p.id AS project_id,
              (SELECT COUNT(*) FROM review_submission s WHERE s.project_id = p.id AND s.status = 'current') AS subs,
              (SELECT AVG(s.total_score) FROM review_submission s WHERE s.project_id = p.id AND s.status = 'current') AS avg_raw,
              (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL AND t.status <> 'replaced') AS assigned
        FROM project p JOIN project_group_link l ON l.project_id = p.id AND l.group_id = ?
        WHERE p.batch_id = ?`).all(groupId, batchId)
    : r.prepare(`SELECT p.id AS project_id,
              (SELECT COUNT(*) FROM review_submission s WHERE s.project_id = p.id AND s.status = 'current') AS subs,
              (SELECT AVG(s.total_score) FROM review_submission s WHERE s.project_id = p.id AND s.status = 'current') AS avg_raw,
              (SELECT COUNT(*) FROM assign_task t WHERE t.project_id = p.id AND t.active_key IS NOT NULL AND t.status <> 'replaced') AS assigned
        FROM project p WHERE p.batch_id = ?`).all(batchId)));
  const withAvg = rows.map(x => ({ ...x, avg: Number(x.subs) > 0 ? Math.round(Number(x.avg_raw) * 100) / 100 : null }));
  const scored = withAvg.filter(x => x.avg !== null).sort((a, b) => b.avg - a.avg);
  let last = null, rank = 0;
  for (const x of scored) { if (x.avg !== last) { rank += 1; last = x.avg; } x.rank = rank; }
  return { byProject: new Map(withAvg.map(x => [x.project_id, x])), ranked: scored };
}
const snapRowsOf = snapshotId => sql(r => r.prepare(
  'SELECT project_id, rank_no, avg_total, expert_count, used_count FROM summary_row WHERE snapshot_id = ?').all(snapshotId));

/* =====================================================================
 * B. 场景：一届两组（甲组 3 位评委 2 项、乙组 4 位评委 1 项），交齐分并生成两份快照
 * ===================================================================== */
head('B. 生成快照后立刻比对：必须报"与实际一致"');
const B1 = await buildBatch({ code: `STL${TAG}`, year: 2097, plan: [
  { seq: 1, who: '甲一', unit: UNIT1, group: '甲组' }, { seq: 2, who: '甲二', unit: UNIT2, group: '甲组' },
  { seq: 3, who: '乙一', unit: UNIT1, group: '乙组' }] });
const EKEY = { e1: `st_e1_${TAG}`, e2: `st_e2_${TAG}`, e3: `st_e3_${TAG}`, e4: `st_e4_${TAG}` };
const EXP = await mkExperts([[EKEY.e1, '评委甲', '清华大学教务处'], [EKEY.e2, '评委乙', '浙江大学教师教学发展中心'],
  [EKEY.e3, '评委丙', '哈尔滨工业大学高等教育研究所'], [EKEY.e4, '评委丁', '南京大学教务处']]);
const gidA = B1.gByName['甲组'].id, gidB = B1.gByName['乙组'].id;
let globalSnap = '', groupASnap = '', changedAfterEdit = 0;
/** (评审对象, 专家) → 任务号：撤回/改分都要按这个找 */
const taskId = (projectId, expertId) => sql(r => r.prepare(
  'SELECT id FROM assign_task WHERE project_id = ? AND expert_id = ? AND active_key IS NOT NULL').get(projectId, expertId)?.id);
{
  ok('建 4 位专家账号', Object.values(EXP).every(Boolean), show(EXP));
  ok('导入表内两组自动建组（甲组 2 项、乙组 1 项）', !!gidA && !!gidB, `${B1.gByName['甲组'].name}/${B1.gByName['乙组'].name}`);
  await admin.json(`/api/assign/groups/${gidA}/experts`, { method: 'PUT', body: { expert_ids: [EXP[EKEY.e1], EXP[EKEY.e2], EXP[EKEY.e3]] } });
  await admin.json(`/api/assign/groups/${gidB}/experts`, { method: 'PUT', body: { expert_ids: [EXP[EKEY.e1], EXP[EKEY.e2], EXP[EKEY.e3], EXP[EKEY.e4]] } });
  const disp = await admin.json('/api/assign/by-group', { method: 'POST', body: { batch_id: B1.batchId } });
  ok('按组派发成功（甲组 2×3 + 乙组 1×4 = 10 条任务）', disp.status === 200 && Number(disp.data.assigned) === 10,
    `${disp.status} assigned=${disp.data.assigned} skipped=${disp.data.skipped} ${show(disp.data)}`);

  const SCORE = { [EKEY.e1]: 88, [EKEY.e2]: 79, [EKEY.e3]: 95, [EKEY.e4]: 70 };
  const tasks = sql(r => r.prepare('SELECT id, project_id, expert_id FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL').all(B1.batchId));
  let submitted = 0; const subErr = [];
  for (const t of tasks) {
    const key = Object.keys(EXP).find(k => EXP[k] === t.expert_id);
    const c = await expertLogin(key);
    const r = await c.json(`/api/review/task/${t.id}/submit`, { method: 'POST',
      body: { total_score: SCORE[key], overall_opinion: '落后判定验收', acknowledged: true } });
    if (r.status === 200) submitted += 1; else subErr.push(`${key}/${t.project_id.slice(0, 6)} ${r.status} ${String(r.data?.message || '').slice(0, 30)}`);
  }
  ok('10 条任务全部交分', submitted === 10, subErr.join(' | ') || `${submitted}/10`);

  const runAll = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, strategy: 'plain_avg' } });
  const runA = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, group_id: gidA, strategy: 'plain_avg' } });
  ok('生成整届次快照', runAll.status === 200 && !!runAll.data?.snapshot_id, `${runAll.status} rows=${runAll.data?.rows} ${String(runAll.data?.message || '').slice(0, 40)}`);
  ok('生成甲组快照', runA.status === 200 && !!runA.data?.snapshot_id, `${runA.status} rows=${runA.data?.rows}`);
  globalSnap = runAll.data.snapshot_id; groupASnap = runA.data.snapshot_id;
  ok('两份快照的行数与评审对象数一致（整届次 3 行、甲组 2 行）',
    snapRowsOf(globalSnap).length === 3 && snapRowsOf(groupASnap).length === 2,
    `${snapRowsOf(globalSnap).length}/${snapRowsOf(groupASnap).length}`);

  const st0 = (await admin.json(`/api/summary/snapshot/${globalSnap}`)).data.staleness || {};
  ok('刚生成的快照：与实际一致（stale=false，四项计数与 abort_now 全 0）',
    st0.stale === false && st0.changed === 0 && st0.added === 0 && st0.removed === 0 && st0.rank_changed === 0 && st0.abort_now === 0, show(st0));
  ok('compared = 本次比对覆盖的评审对象数', st0.compared === 3, `compared=${st0.compared}`);
  ok('一致时给的是"可以直接导"的中文并带数字', /一致/.test(String(st0.message || '')) && /3 项/.test(String(st0.message || '')), st0.message);
  ok('checked_at 带上本次核对时刻', /^\d{4}-\d{2}-\d{2} /.test(String(st0.checked_at || '')), st0.checked_at);
  ok('判定结果自带范围与口径（不会把整届次与组内混为一谈）',
    st0.scope_name === '整届次' && st0.group_id === null && st0.cfg?.strategy === 'plain_avg', show({ scope: st0.scope_name, cfg: st0.cfg }));

  const list0 = await admin.json(`/api/summary/snapshots/${B1.batchId}`);
  const byId = Object.fromEntries((list0.data.snapshots || []).map(s => [s.id, s.staleness]));
  ok('快照列表每份都带 staleness（不只最新那份）',
    !!(byId[globalSnap] && byId[groupASnap]) && byId[globalSnap].stale === false && byId[groupASnap].stale === false,
    show(Object.entries(byId).map(([k, v]) => [k.slice(0, 6), v?.stale])));
  ok('默认就算 staleness，并如实标出本次算没算（staleness=0 可跳过）',
    list0.data.staleness_computed === true, `staleness_computed=${list0.data.staleness_computed}`);
  const skip = await admin.json(`/api/summary/snapshots/${B1.batchId}?staleness=0`);
  ok('staleness=0 时不重算（只要 id 清单的调用方不必为判定付钱）',
    skip.status === 200 && skip.data.staleness_computed === false && (skip.data.snapshots || []).every(s => !s.staleness), `${(skip.data.snapshots || []).length} 份`);
}

head('C. 改一条分（撤回后重交不同分数）→ 落后判定报出 changed=1');
{
  const p1 = B1.bySeq[1];
  const c1 = await expertLogin(EKEY.e1);
  const t1 = taskId(p1.id, EXP[EKEY.e1]);
  const wd = await c1.json(`/api/review/task/${t1}/withdraw`, { method: 'POST', body: { reason: '改分' } });
  ok('截止前撤回被放行（这条决定的本体：不做"锁定即冻结打分"）',
    wd.status === 200 && wd.data?.withdrawn === true, `${wd.status} ${show(wd.data?.project_status || wd.data?.message)}`);
  const re = await c1.json(`/api/review/task/${t1}/submit`, { method: 'POST', body: { total_score: 61, overall_opinion: '改分后重交', acknowledged: true } });
  ok('撤回后重新提交（新分值 61）', re.status === 200 && Number(re.data?.total) === 61, `${re.status} ${show(re.data?.total)}`);

  const st = (await admin.json(`/api/summary/snapshot/${globalSnap}`)).data.staleness || {};
  changedAfterEdit = st.changed;
  ok('改一条分 → 整届次快照报出 changed=1', st.stale === true && st.changed === 1,
    show({ changed: st.changed, rank_changed: st.rank_changed, added: st.added, removed: st.removed }));
  ok('落后时说人话并报出具体数字', /1 项成绩已变化/.test(String(st.message || '')) && /与实际不一致/.test(String(st.message || '')), st.message);
  ok('建议给的是两条：先生成新快照，或确认按当前实时数据导',
    /先生成新快照/.test(String(st.message || '')) && /实时/.test(String(st.message || '')), String(st.message || '').slice(-120));

  const oracle = oracleScope(B1.batchId);
  const bad = snapRowsOf(globalSnap).filter(r => {
    const o = oracle.byProject.get(r.project_id);
    if (!o || Number(o.subs) === 0) return false;
    return Math.abs(Number(r.avg_total) - o.avg) > 0.005;
  });
  ok('接口报的变化项与 SQL 现算的变化项是同一批（不是自说自话）',
    bad.length === 1 && bad[0].project_id === p1.id, show(bad.map(b => [b.project_id.slice(0, 6), b.avg_total, oracle.byProject.get(b.project_id)?.avg])));
  /* 名次这一项要比的是"快照里记的名次"与"当前实际名次"，两者不同才是 rank_changed */
  const rankOracle = oracle.ranked.findIndex(x => x.project_id === p1.id) + 1;
  const rowP1 = (await admin.json(`/api/summary/snapshot/${globalSnap}`)).data.rows.find(x => x.project_id === p1.id);
  ok('名次挪动被单独数出来（与 changed 分开计数），且与 SQL 现算的实际名次对得上',
    st.rank_changed >= 1 && Number(rowP1?.rank_no) !== rankOracle && rankOracle > 0,
    `rank_changed=${st.rank_changed} 快照名次=${rowP1?.rank_no} 现算名次=${rankOracle}`);
  const stA = (await admin.json(`/api/summary/snapshot/${groupASnap}`)).data.staleness || {};
  ok('同一项评审对象在整届次与组内两份快照里都被报出（两份各自算各自的范围）', stA.stale === true && stA.changed === 1, show({ changed: stA.changed }));
}

head('D. 撤回一条且未重交 → 计入 changed；评审对象状态按状态机回退，不许"假装没变"');
const p2 = B1.bySeq[2];
{
  const before = sql(r => r.prepare('SELECT status FROM project WHERE id = ?').get(p2.id).status);
  const c2 = await expertLogin(EKEY.e2);
  const t2 = taskId(p2.id, EXP[EKEY.e2]);
  const wd = await c2.json(`/api/review/task/${t2}/withdraw`, { method: 'POST', body: { reason: '材料要补，先撤回未重交' } });
  const after = sql(r => r.prepare('SELECT status FROM project WHERE id = ?').get(p2.id).status);
  ok('撤回返回评审对象状态判据（判据收在一处函数里，界面与留痕读同一份）',
    wd.status === 200 && !!wd.data?.project_status, show(wd.data?.project_status));
  ok(`评委没交齐时按已声明的回退边把状态从「${before}」退回「reviewing」`,
    before === 'done' ? after === 'reviewing' : after === before, `${before} → ${after}`);
  ok('回退走的是 moveProject 并带上原因（PROJECT_ROLLBACK 不许裸 UPDATE）',
    wd.data?.project_status?.moved === true && /专家撤回评分/.test(String(wd.data?.project_status?.rollback_reason || '')),
    show({ moved: wd.data?.project_status?.moved, reason: wd.data?.project_status?.rollback_reason }));
  ok('已有汇总快照时如实标出来（has_summary 由同一处判据给出，不靠界面猜）',
    wd.data?.project_status?.has_summary === true, show(wd.data?.project_status?.snapshot_count));
  ok('撤回的返回值直接带出落后判定（不用管理员再去点一次）',
    wd.data?.summary_stale === true && /成绩已变化/.test(String(wd.data?.summary_staleness?.message || '')),
    String(wd.data?.note || '').slice(0, 150) || show(wd.data?.summary_staleness?.changed));
  const st = (await admin.json(`/api/summary/snapshot/${globalSnap}`)).data.staleness || {};
  ok('撤回未重交计入 changed（评委数与分个数都变了；均分恰好没变也一样算落后）',
    st.changed === changedAfterEdit + 1, `changed=${st.changed}（改分那项 +1）`);
  const o = oracleScope(B1.batchId);
  /* 拿"当前实时表"对，而不是拿快照行对：快照行记的就是生成那一刻的旧事实，用它当期望值等于自证 */
  const liveRow = ((await admin.json(`/api/summary/live?batch_id=${B1.batchId}`)).data.rows || []).find(x => x.project_id === p2.id);
  ok('撤回后这项实际只剩 2 个有效分（实时表与 SQL 现算一致）',
    Number(liveRow?.used_count) === Number(o.byProject.get(p2.id)?.subs) && Number(o.byProject.get(p2.id)?.subs) === 2,
    `实时 ${liveRow?.used_count} / SQL ${o.byProject.get(p2.id)?.subs} / 快照里仍是 ${(await admin.json(`/api/summary/snapshot/${globalSnap}`)).data.rows.find(x => x.project_id === p2.id)?.used_count}`);

  /* 缺失分「中止并报错」的快照：撤回未重交会让这项现在根本算不出均分。
     落后判定不能被这条抛错打崩（那等于把"提醒"变成"打不开"），要如实报 abort_now。 */
  const runZero = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, strategy: 'plain_avg', missing_policy: 'zero' } });
  ok('缺失分按 0 计入时仍能出快照（zero 分支不抛 TypeError）', runZero.status === 200, `${runZero.status} ${String(runZero.data?.message || '').slice(0, 40)}`);
  const zeroSt = (await admin.json(`/api/summary/snapshot/${runZero.data.snapshot_id}`)).data.staleness || {};
  ok('刚生成的 zero 快照与实际一致，且核对用的是它自己那份口径（不受届次参数后来改动影响）',
    zeroSt.stale === false && zeroSt.cfg?.missing_policy === 'zero', show({ stale: zeroSt.stale, cfg: zeroSt.cfg?.missing_policy }));

  const abortSnap = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, strategy: 'plain_avg', missing_policy: 'abort' } });
  ok('每项都还有分时可以按「缺失分中止」生成快照', abortSnap.status === 200, `${abortSnap.status} ${String(abortSnap.data?.message || '').slice(0, 50)}`);
  const c1b = await expertLogin(EKEY.e1);
  const c3b = await expertLogin(EKEY.e3);
  await c1b.json(`/api/review/task/${taskId(p2.id, EXP[EKEY.e1])}/withdraw`, { method: 'POST', body: { reason: '连带撤回' } });
  await c3b.json(`/api/review/task/${taskId(p2.id, EXP[EKEY.e3])}/withdraw`, { method: 'POST', body: { reason: '连带撤回' } });
  const stAb = (await admin.json(`/api/summary/snapshot/${abortSnap.data.snapshot_id}`)).data.staleness || {};
  ok('这项被撤到无可用分：abort 口径的快照不再 400 打不开，而是如实报 abort_now=1',
    stAb.abort_now === 1 && stAb.stale === true, show({ abort_now: stAb.abort_now, changed: stAb.changed, cfg: stAb.cfg?.missing_policy }));
  ok('abort_now 也在文案里点名（重新生成会被中止策略挡住这件事要说得出）',
    /算不出均分/.test(String(stAb.message || '')) && /1 项/.test(String(stAb.message || '')), String(stAb.message || '').slice(0, 180));
  const liveBlocked = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, strategy: 'plain_avg', missing_policy: 'abort' } });
  ok('同一时刻按 abort 口径重新生成会被中文拦下（提醒归提醒，策略本身照样生效；不是英文约束错也不是 500）',
    (liveBlocked.status === 400 || liveBlocked.status === 409) && /中止/.test(String(liveBlocked.data?.message || '')),
    `${liveBlocked.status} ${String(liveBlocked.data?.message || '').slice(0, 60)}`);

  /* 补齐那三条撤回未重交的评分（换一个分值）：让"一键导出"的完整性闸放行，
     同时保证上面的快照依旧落后——落后与"评没评完"是两件事，必须分开验。 */
  await c1b.json(`/api/review/task/${taskId(p2.id, EXP[EKEY.e1])}/submit`, { method: 'POST', body: { total_score: 90, overall_opinion: '重交', acknowledged: true } });
  await c2.json(`/api/review/task/${t2}/submit`, { method: 'POST', body: { total_score: 82, overall_opinion: '重交', acknowledged: true } });
  await c3b.json(`/api/review/task/${taskId(p2.id, EXP[EKEY.e3])}/submit`, { method: 'POST', body: { total_score: 71, overall_opinion: '重交', acknowledged: true } });
  const live2 = await admin.json(`/api/summary/live?batch_id=${B1.batchId}`);
  ok('补齐后实时口径为"已全部评完"（后面的导出要过完整性闸）',
    live2.data?.stats?.complete === true, show(live2.data?.stats));
  ok('补齐之后旧快照仍报落后（分数已经不同）',
    (await admin.json(`/api/summary/snapshot/${globalSnap}`)).data.staleness?.stale === true, '');

  /* 届次参数本身配成 abort 时，实时表（过程视图）不能被"中止"打不开 */
  await admin.json(`/api/batches/${B1.batchId}/params`, { method: 'PUT', body: { params: { summary_missing_policy: 'abort' } } });
  const liveAbort = await admin.json(`/api/summary/live?batch_id=${B1.batchId}`);
  const polAb = liveAbort.data?.policy || {};
  ok('缺失分策略为 abort 时实时表照样打得开，并如实说明这一条只在生成快照时生效',
    liveAbort.status === 200 && polAb.missing_policy === 'abort' && polAb.missing_policy_applied === 'exclude'
    && /生成快照/.test(String(polAb.text || '')), `${liveAbort.status} ${String(polAb.text || '').slice(0, 140)}`);
  const drift = (await admin.json(`/api/summary/snapshot/${globalSnap}`)).data.staleness || {};
  ok('届次参数改过之后，判定如实报出口径漂移（但仍不因它把 stale 改成真）',
    (drift.policy_drift || []).includes('缺失分处理策略') && drift.stale === true, show({ drift: drift.policy_drift }));
  await admin.json(`/api/batches/${B1.batchId}/params`, { method: 'PUT', body: { params: { summary_missing_policy: 'exclude' } } });
}

head('E. 导出闸门：服务端判一次、返回明确字段、不 409 拦死，且导出照常出文件');
{
  const g = await admin.json(`/api/summary/export-guard?batch_id=${B1.batchId}&snapshot_id=${globalSnap}`);
  ok('落后的快照：闸门 200 + allow:true（需求要的是提醒，不是把导出按钮打死）',
    g.status === 200 && g.data?.allow === true && g.data?.level === 'warn', `${g.status} allow=${g.data?.allow} level=${g.data?.level}`);
  ok('闸门返回明确字段并带具体数字',
    g.data?.stale === true && Number(g.data?.changed) >= 2 && typeof g.data?.checked_at === 'string',
    show({ stale: g.data?.stale, changed: g.data?.changed, rank_changed: g.data?.rank_changed }));
  ok('闸门文案可直接放进确认框（一句人话，含"建议先生成新快照"）',
    /建议先生成新快照/.test(String(g.data?.message || '')), String(g.data?.message || '').slice(0, 170));

  const freshList = await admin.json(`/api/summary/snapshots/${B1.batchId}?staleness=0`);
  const justNow = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, strategy: 'plain_avg' } });
  const gFresh = await admin.json(`/api/summary/export-guard?batch_id=${B1.batchId}&snapshot_id=${justNow.data.snapshot_id}`);
  ok('刚生成的那份：level=ok，不吵', gFresh.status === 200 && gFresh.data?.level === 'ok' && gFresh.data?.stale === false, show({ level: gFresh.data?.level }));
  void freshList;

  const gLive = await admin.json(`/api/summary/export-guard?batch_id=${B1.batchId}`);
  ok('不选快照（实时口径）也判一次：对照最近那份并说清本次导的是实时数据',
    gLive.status === 200 && gLive.data?.allow === true && /实时/.test(String(gLive.data?.message || '')),
    `${gLive.status} level=${gLive.data?.level} ${String(gLive.data?.message || '').slice(0, 90)}`);

  for (const [p, q, label] of [
    ['/api/export/final', { batch_id: B1.batchId }, '一键导出评审结果'],
    ['/api/export/ranking', { batch_id: B1.batchId, snapshot_id: globalSnap }, '排名表'],
    ['/api/export/score-matrix', { batch_id: B1.batchId, snapshot_id: globalSnap }, '得分表'],
    ['/api/export/detail', { batch_id: B1.batchId, snapshot_id: globalSnap }, '评分明细'],
  ]) {
    const r = await admin.raw(`${p}?${new URLSearchParams(q)}`);
    const buf = Buffer.from(await r.arrayBuffer());
    ok(`${label}：落后状态下仍导出成功（200 + 非空 xlsx，未被 409 拦死）`,
      r.status === 200 && buf.length > 2000 && buf.subarray(0, 2).toString() === 'PK', `${r.status} ${buf.length} 字节`);
  }
}

head('F. 跨届次 / 跨组不串：选错快照要如实说，别的组不被这项变化带上');
{
  const runB = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, group_id: gidB, strategy: 'plain_avg' } });
  const snapB = runB.data?.snapshot_id;
  ok('为乙组生成一份快照', runB.status === 200 && !!snapB, `${runB.status} rows=${runB.data?.rows}`);
  const stB = (await admin.json(`/api/summary/snapshot/${snapB}`)).data.staleness || {};
  ok('乙组快照与实际一致：甲组发生的改分/撤回没有串进乙组那段',
    stB.stale === false && stB.compared === 1 && stB.group_id === gidB, show({ stale: stB.stale, compared: stB.compared, scope: stB.scope_name }));

  const B2 = await buildBatch({ code: `STL2${TAG}`, year: 2098, plan: [{ seq: 11, who: '丙一', unit: UNIT1, group: '丙组' }] });
  const wrong = await admin.json(`/api/summary/export-guard?batch_id=${B2.batchId}&snapshot_id=${globalSnap}`);
  ok('把别的届次的快照配到本届次导出：如实报 scope_mismatch，不悄悄按另一段比',
    wrong.status === 200 && wrong.data?.scope_mismatch === true && /届次/.test(String(wrong.data?.message || '')),
    `${wrong.status} level=${wrong.data?.level} ${String(wrong.data?.message || '').slice(0, 110)}`);
  const wrongGroup = await admin.json(`/api/summary/export-guard?batch_id=${B1.batchId}&snapshot_id=${groupASnap}&group_id=${gidB}`);
  ok('按乙组导出却挑了甲组快照：同样如实指出范围不是同一段',
    wrongGroup.data?.scope_mismatch === true && /评审组/.test(String(wrongGroup.data?.message || '')), show(wrongGroup.data?.mismatch));
  const noGroupSel = await admin.json(`/api/summary/export-guard?batch_id=${B1.batchId}&snapshot_id=${groupASnap}`);
  ok('没按组过滤却挑了组内快照：报出来（这类"看着能导、其实差一段"最容易静默出错）',
    noGroupSel.data?.scope_mismatch === true, String(noGroupSel.data?.message || '').slice(0, 120));
  const cross = sql(r => r.prepare(
    `SELECT COUNT(*) AS c FROM summary_row r JOIN summary_snapshot s ON s.id = r.snapshot_id
      WHERE s.group_id = ? AND r.project_id NOT IN (SELECT project_id FROM project_group_link WHERE group_id = ?)`).get(gidB, gidB).c);
  ok('库里乙组快照没有混进别组评审对象（判定与导出同一段范围）', Number(cross) === 0, `跨范围行 ${cross}`);
}

head('G. 新增评审对象 → added；评审对象已不在本范围 → removed');
{
  const mk = await admin.json('/api/projects', { method: 'POST', body: {
    batch_id: B1.batchId, recommend_seq: 4, title: `${TAG} 新增的一项评审对象`, category_code: '05',
    members_text: '王五', first_member_name: '王五', recommend_unit: '东南大学', member_units: '东南大学', practice_years: 3 } });
  ok('手工新增一项评审对象（进入整届次范围，尚无分）', mk.status === 200 && !!mk.data?.id, `${mk.status} ${String(mk.data?.message || '').slice(0, 40)}`);
  const st = (await admin.json(`/api/summary/snapshot/${globalSnap}`)).data.staleness || {};
  ok('新增项被算进 added', st.added === 1, show({ added: st.added, compared: st.compared }));
  ok('文案点得出"1 项是新进入本范围的"', /1 项是新进入本范围的/.test(String(st.message || '')), String(st.message || '').slice(0, 160));
  const stB = (await admin.json(`/api/summary/snapshots/${B1.batchId}`)).data.snapshots.find(s => s.group_id === gidB)?.staleness || {};
  ok('乙组那份组内快照不因为整届次新增而误报（新增项还没归到乙组）',
    (stB.added || 0) === 0, show({ added: stB.added, compared: stB.compared }));

  /* 界面在"已带分"时会挡住换组/撤回分组（SCORED_LOCK），但库里这类状态是可能存在的：
     历史遗留、数据修复、或先撤分再换组。为验证判定本身，直接在副本库上撤销归组关系。 */
  const p1 = B1.bySeq[1];
  sqlWrite(r => r.prepare('DELETE FROM project_group_link WHERE project_id = ?').run(p1.id));
  const stG = (await admin.json(`/api/summary/snapshot/${groupASnap}`)).data.staleness || {};
  ok('甲组快照报出 removed（快照行还在、评审对象已不在这段范围）', stG.removed === 1, show({ removed: stG.removed, compared: stG.compared }));
  ok('removed 的文案说得清是什么事', /已不在本范围/.test(String(stG.message || '')), String(stG.message || '').slice(0, 160));
  const stAll = (await admin.json(`/api/summary/snapshot/${globalSnap}`)).data.staleness || {};
  ok('整届次那份不受影响（评审对象还在本届次里，只是不在甲组）', stAll.removed === 0, show({ removed: stAll.removed }));
  /* 还原归组关系时也要补组内序号：产品写入路径没有一条会留 NULL（一次性回填也只补历史空值），
     脚本裸写若漏了这一列，副本里就会永久留一条"无序号的关联行"，后面的排序断言都会被它带偏。 */
  sqlWrite(r => {
    const ord = Number(r.prepare('SELECT COALESCE(MAX(ordinal), 0) AS m FROM project_group_link WHERE group_id = ?').get(gidA)?.m || 0) + 1;
    r.prepare('INSERT INTO project_group_link (id, project_id, group_id, ordinal, created_at) VALUES (?,?,?,?,?)')
      .run(linkId(), p1.id, gidA, ord, nowLocal());
  });
  const stBack = (await admin.json(`/api/summary/snapshot/${groupASnap}`)).data.staleness || {};
  ok('归组关系还原后 removed 归零（判定只认库里真实范围，不留旧账）', stBack.removed === 0, show({ removed: stBack.removed }));
}

head('H. 重新生成快照 → 新那份 stale=false，旧那份仍如实报落后');
{
  const run2 = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, strategy: 'plain_avg' } });
  ok('再生成一份整届次快照', run2.status === 200 && !!run2.data?.snapshot_id, `${run2.status} seq=${run2.data?.seq_no}`);
  const stNew = (await admin.json(`/api/summary/snapshot/${run2.data.snapshot_id}`)).data.staleness || {};
  ok('新快照与实际一致（四项计数全 0）', stNew.stale === false && stNew.changed === 0 && stNew.added === 0 && stNew.removed === 0 && stNew.rank_changed === 0, show(stNew));
  ok('新快照覆盖到新增的那项（compared=4）', stNew.compared === 4, `compared=${stNew.compared}`);
  const list = await admin.json(`/api/summary/snapshots/${B1.batchId}`);
  const old = (list.data.snapshots || []).find(s => s.id === globalSnap);
  const fresh = (list.data.snapshots || []).find(s => s.id === run2.data.snapshot_id);
  ok('同一份列表里旧的报落后、新的报一致（两份判定互不污染）',
    old?.staleness?.stale === true && fresh?.staleness?.stale === false,
    show((list.data.snapshots || []).map(s => [s.seq_no, s.group_id ? '组' : '届', s.staleness?.stale])));
  const guardAfter = await admin.json(`/api/summary/export-guard?batch_id=${B1.batchId}&snapshot_id=${globalSnap}`);
  ok('旧快照在列表被核过一遍之后，单独查它仍然是落后（列表不吞掉判定）',
    guardAfter.data?.stale === true, show({ stale: guardAfter.data?.stale }));
}

head('I. 第 22 项：实时评分口径与快照同源；去极值读数按真实评委数（第 23 项）');
{
  await admin.json(`/api/batches/${B1.batchId}/params`, { method: 'PUT', body: { params: {
    summary_strategy: 'drop_high_low', summary_drop_high: 1, summary_drop_low: 1, summary_missing_policy: 'zero' } } });
  const live = await admin.json(`/api/summary/live?batch_id=${B1.batchId}`);
  const pol = live.data?.policy || {};
  ok('liveScores 的缺失分口径取届次参数（不再硬编码 exclude）',
    pol.missing_policy === 'zero' && /按 0 分计入/.test(String(pol.missing_policy_label || '')),
    show({ missing: pol.missing_policy, label: pol.missing_policy_label }));
  ok('生效口径整句由服务端下发：策略 / 去掉几个 / 缺失分怎么处理 / 逾期分怎么处理',
    /去掉最高 1 个、最低 1 个/.test(String(pol.text || '')) && /缺失分 按 0 分计入/.test(String(pol.text || '')) && /逾期分/.test(String(pol.text || '')),
    String(pol.text || ''));
  ok('口径中文来自枚举字典而不是界面写死（界面只渲染这一句）',
    pol.strategy_label === '去掉最高最低后平均' && pol.overdue_policy_label === '不计入', show({ s: pol.strategy_label, o: pol.overdue_policy_label }));
  const jury = live.data?.jury || {};
  ok('实时表带去极值读数：3 位评委那组剩 1 个算分（阻断）、4 位评委那组剩 2 个（不阻断）',
    jury.blocking === true && (jury.groups || []).length === 2
    && /3 位评委的评审对象 \d+ 项：去掉最高 1、最低 1，剩 1 个算分/.test(jury.text || '')
    && /4 位评委的评审对象 \d+ 项：去掉最高 1、最低 1，剩 2 个算分/.test(jury.text || ''), String(jury.text || '').slice(0, 220));
  ok('Z ≤ 1 的阻断文案给出去路，数字全部来自参数与库内评委数',
    /阻断/.test(String(jury.blocking_message || '')) && /补到 4 位/.test(String(jury.blocking_message || '')), String(jury.blocking_message || '').slice(0, 170));
  const row3 = (live.data.rows || []).find(r => Number(r.assigned) === 3);
  ok('每项都带回"裁掉极值前有几个分"（usable_count），界面不必自己数列',
    row3 && typeof row3.usable_count === 'number' && row3.usable_count === 3 && row3.used_count === 1,
    show({ usable: row3?.usable_count, used: row3?.used_count, assigned: row3?.assigned }));

  const jp = await admin.json(`/api/summary/jury-plan?batch_id=${B1.batchId}&group_id=${gidA}&strategy=drop_high_low&drop_high=1&drop_low=1`);
  ok('独立出口可查某一组的读数（届次参数页/评分表页共用同一份，不必自己数）',
    jp.status === 200 && jp.data?.jury?.blocking === true && (jp.data?.jury?.groups || []).length === 1, show(jp.data?.jury?.groups?.[0]?.text));
  const jp4 = await admin.json(`/api/summary/jury-plan?batch_id=${B1.batchId}&group_id=${gidB}&strategy=drop_high_low&drop_high=1&drop_low=1`);
  ok('同一届次另一组（4 位评委）不阻断（读数按组各算，不用全场最小值一刀切）',
    jp4.data?.jury?.blocking === false && jp4.data.jury.groups[0].min_kept === 2, show(jp4.data?.jury?.groups?.[0]?.text));
  const jp0 = await admin.json(`/api/summary/jury-plan?batch_id=${B1.batchId}&strategy=drop_high_low&drop_high=0&drop_low=0`);
  ok('去掉 0 个时不阻断（Z = 评委数本身）', jp0.data?.jury?.blocking === false, String(jp0.data?.jury?.text || '').slice(0, 140));
  /* 去掉个数合计 ≥ 评委数：接口必须自报"没剔"，且不许写出"去掉 3 个、剩 3 个"这种自相矛盾的话 */
  const jpDeg = await admin.json(`/api/summary/jury-plan?batch_id=${B1.batchId}&group_id=${gidA}&strategy=drop_high_low&drop_high=2&drop_low=1`);
  ok('去掉个数合计已达评委数：接口如实回 degraded，文案说"不剔除极值"，且不误判成阻断',
    jpDeg.status === 200 && jpDeg.data?.jury?.degraded === true && jpDeg.data?.jury?.blocking === false
    && /不剔除极值/.test(String(jpDeg.data?.jury?.text || '')) && !/剩 3 个算分/.test(String(jpDeg.data?.jury?.text || '')),
    String(jpDeg.data?.jury?.text || '').slice(0, 220));
  ok('这种情形的提醒给出补人出路（补到 去掉个数合计+1 位以上）',
    /补到 4 位/.test(String(jpDeg.data?.jury?.degraded_message || '')), String(jpDeg.data?.jury?.degraded_message || '').slice(0, 200));
  const pre = await admin.json(`/api/summary/precheck/${B1.batchId}`);
  ok('汇总前预检也带这份读数（管理员点"生成快照"之前就该看见）',
    pre.status === 200 && pre.data?.jury?.blocking === true, String(pre.data?.jury?.text || '').slice(0, 140));
  /* N-7 新契约：阻断口径不带 ack 在建快照前就被拒（一行数据都不落库）；
     显式带 ack 才放行，响应回传同一份护栏供界面如实标注。两步各断一次。 */
  const guardNoAck = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, strategy: 'drop_high_low', drop_high: 1, drop_low: 1 } });
  ok('阻断口径不带 ack 时拒绝建快照（need_ack，一行数据都不写）',
    (guardNoAck.status === 400 || guardNoAck.status === 409) && guardNoAck.data?.need_ack === true,
    `${guardNoAck.status} ${String(guardNoAck.data?.message || '').slice(0, 80)}`);
  const runGuard = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: B1.batchId, strategy: 'drop_high_low', drop_high: 1, drop_low: 1, jury_ack: true } });
  ok('带 ack 放行后响应回传同一份护栏（界面据此如实标注，不再让人误以为需要重新生成）',
    runGuard.status === 200 && runGuard.data?.jury_guard?.blocking === true, String(runGuard.data?.jury_guard?.blocking_message || '').slice(0, 150));
  await admin.json(`/api/batches/${B1.batchId}/params`, { method: 'PUT', body: { params: {
    summary_strategy: 'plain_avg', summary_drop_high: 0, summary_drop_low: 0, summary_missing_policy: 'exclude' } } });
  const liveBack = await admin.json(`/api/summary/live?batch_id=${B1.batchId}`);
  ok('参数改回原样后口径整句跟着变（不存在界面与库两套说法）',
    /全部取平均/.test(String(liveBack.data?.policy?.text || '')) && liveBack.data?.policy?.missing_policy === 'exclude',
    String(liveBack.data?.policy?.text || ''));
}

head('J. 便宜：判定不随评审对象数加查询，100 项级别仍在几十毫秒量级');
/* BIG 与 bigSnap 要留给 K 段（改截止时间的那两条）——同一份 100 项夹具复用，不再另造一届 */
let BIG = null, bigSnap = null;
{
  const N = 100;
  const plan = Array.from({ length: N }, (_, i) => ({ seq: 500 + i, who: `大${i}`, unit: i % 2 ? UNIT1 : UNIT2, group: '大盘组' }));
  BIG = await buildBatch({ code: `STL3${TAG}`, year: 2099, plan });
  const exps = await mkExperts([[`st_b1_${TAG}`, '评委戊', '武汉大学教务处'], [`st_b2_${TAG}`, '评委己', '吉林大学教务处'], [`st_b3_${TAG}`, '评委庚', '山东大学教务处']]);
  const bigGid = BIG.gByName['大盘组'].id;
  await admin.json(`/api/assign/groups/${bigGid}/experts`, { method: 'PUT', body: { expert_ids: Object.values(exps) } });
  const disp = await admin.json('/api/assign/by-group', { method: 'POST', body: { batch_id: BIG.batchId } });
  ok(`${N} 项评审对象 × 3 位评委派发成功（${N * 3} 条任务）`, disp.status === 200 && Number(disp.data.assigned) === N * 3, `assigned=${disp.data.assigned}`);

  const byExpert = {};
  for (const t of sql(r => r.prepare('SELECT id, expert_id FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL').all(BIG.batchId))) {
    (byExpert[t.expert_id] ||= []).push(t.id);
  }
  let bigSubmitted = 0; const bigErr = [];
  for (const [loginName, eid] of Object.entries(exps)) {
    const c = await expertLogin(loginName);
    const ids = (byExpert[eid] || []).sort();
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50).map((task_id, k) => ({ task_id, total_score: 65 + ((k + i) % 30), overall_opinion: '规模化交分' }));
      const r = await c.json('/api/review/grid/submit', { method: 'POST', body: { entries: chunk, acknowledged: true } });
      if (r.status === 200) bigSubmitted += Number(r.data?.submitted || 0);
      else bigErr.push(`${r.status} ${String(r.data?.message || '').slice(0, 40)}`);
    }
  }
  ok(`${N * 3} 份评分全部提交（批量通道每批 ≤50 条）`, bigSubmitted === N * 3, `${bigSubmitted}/${N * 3} ${bigErr.join(' | ')}`);
  const bigRun = await admin.json('/api/summary/run', { method: 'POST', body: { batch_id: BIG.batchId, strategy: 'plain_avg' } });
  ok(`生成 ${N} 项规模的快照`, bigRun.status === 200 && Number(bigRun.data?.rows) === N, `${bigRun.status} rows=${bigRun.data?.rows}`);
  bigSnap = bigRun.data.snapshot_id;
  const stClean = (await admin.json(`/api/summary/snapshot/${bigSnap}`)).data.staleness || {};
  ok(`${N} 项快照初始与实际一致（compared=${N}）`, stClean.stale === false && stClean.compared === N, `compared=${stClean.compared}`);

  const oneTask = sql(r => r.prepare('SELECT id, project_id, expert_id FROM assign_task WHERE batch_id = ? AND active_key IS NOT NULL LIMIT 1').get(BIG.batchId));
  const ln = Object.keys(exps).find(k => exps[k] === oneTask.expert_id);
  const cc = await expertLogin(ln);
  await cc.json(`/api/review/task/${oneTask.id}/withdraw`, { method: 'POST', body: { reason: '规模化验证：改分' } });
  const sub = await cc.json(`/api/review/task/${oneTask.id}/submit`, { method: 'POST', body: { total_score: 55, overall_opinion: '改后', acknowledged: true } });
  ok('规模化场景里那一条分改动成功', sub.status === 200, `${sub.status} ${show(sub.data?.total)}`);

  const healthCost = await calibrate();
  const m100 = await timed(() => admin.json(`/api/summary/export-guard?batch_id=${BIG.batchId}&snapshot_id=${bigSnap}`), healthCost);
  const m3 = await timed(() => admin.json(`/api/summary/export-guard?batch_id=${B1.batchId}&snapshot_id=${globalSnap}`), healthCost);
  const l100 = await timed(() => admin.json(`/api/summary/snapshots/${BIG.batchId}`), healthCost);
  ok('100 项级别的落后判定在几十毫秒量级（括号里是含 HTTP 往返与会话的端到端耗时）',
    m100.ms < 200, `${m100.ms}ms / ${N} 项 · 语句 ${m100.stmts} 条`);
  ok('查询条数与评审对象数无关：100 项与小规模两次差的语句数相同',
    m100.stmts >= 0 && m100.stmts === m3.stmts, `${N} 项 ${m100.stmts} 条 vs 小规模 ${m3.stmts} 条（健康探针基准 ${healthCost} 条/次）`);
  ok(`${N} 项里那一条改动被如实报出 changed=1（规模不掩盖差异）`,
    m100.r.data?.changed === 1 && m100.r.data?.stale === true, show({ changed: m100.r.data?.changed, compared: m100.r.data?.compared }));
  ok('快照列表（含每份 staleness）也便宜', l100.ms < 400, `${l100.ms}ms / ${N} 项`);
  const liveBig = await timed(() => admin.json(`/api/summary/live?batch_id=${BIG.batchId}`), healthCost);
  ok('同一份批量预载写法用在实时表上也没退化成逐项查询（100 项一条链）',
    liveBig.ms < 1500 && (liveBig.r.data.rows || []).length === N, `${liveBig.ms}ms · 语句 ${liveBig.stmts} 条`);
}

head('K. 落后那句出路要分"还在评审期内"与"已截止"两种说法');
/* 决定原文说的是"若在**评审截止前**导出汇总……需提醒"，所以尾巴不能不分情况硬写：
   截止前专家还能改，"按实时导"是一种合法选择；截止之后分数不会再动，
   落后的那份唯一正确处理就是重新生成。这一条把两句话分别钉住，并顺手确认
   "截止后撤回被拒"这条闸还在（#112 修的就是这类"字符串比较把当天算成已过期"的边界）。 */
{
  if (!BIG?.batchId || !bigSnap) {
    ok('K 段拿到了 J 段那届 100 项夹具与它的快照', false, `BIG=${JSON.stringify(BIG?.batchId)} snapshot=${JSON.stringify(bigSnap)}`);
  } else {
    const guardUrl = `/api/summary/export-guard?batch_id=${BIG.batchId}&snapshot_id=${bigSnap}`;
    const liveUrl = `/api/summary/export-guard?batch_id=${BIG.batchId}`;
    const before = (await admin.json(guardUrl)).data || {};
    ok('截止前：expired=false，出路里既有"先生成新快照"也留着"按实时导出"这一选',
      before.stale === true && before.expired === false && /建议先生成新快照再导/.test(before.message || '')
      && /或确认按当前实时数据导出/.test(before.message || ''), String(before.message || '').slice(-90));
    const beforeLive = (await admin.json(liveUrl)).data || {};
    ok('实时口径那一支也是同一句（同一判据两个出口，不许两套说法）',
      beforeLive.mode === 'live' && beforeLive.expired === false && /或确认按当前实时数据导出/.test(beforeLive.message || ''),
      String(beforeLive.message || '').slice(-70));

    const flip = await admin.json(`/api/batches/${BIG.batchId}`, { method: 'PATCH', body: { review_end: '2026-01-06T10:00' } });
    ok('把截止时间改到已经过去（改届次时间是管理员的合法动作，接口放行）',
      flip.status === 200, `${flip.status} ${show(flip.data?.message || flip.data)}`);
    const after = (await admin.json(guardUrl)).data || {};
    ok('截止后：expired=true，那句换成"分数不会再变：重新生成一份快照"',
      after.expired === true && /评审已于/.test(after.message || '') && /分数不会再变/.test(after.message || '')
      && !/或确认按当前实时数据导出/.test(after.message || ''), String(after.message || '').slice(-95));
    ok('截止后仍然只提醒不拦（allow:true）——需求方要的是提醒，不是把导出也关掉',
      after.allow === true && after.level === 'warn', show({ allow: after.allow, level: after.level }));
    const oneTask = sql(r => r.prepare(
      `SELECT t.id, t.expert_id, a.login_name FROM assign_task t JOIN account a ON a.id = t.expert_id
        WHERE t.batch_id = ? AND t.active_key IS NOT NULL AND t.status <> 'replaced' LIMIT 1`).get(BIG.batchId));
    const cAfter = await expertLogin(oneTask?.login_name);
    const wdAfter = await cAfter.json(`/api/review/task/${oneTask.id}/withdraw`, { method: 'POST', body: { reason: '截止后撤回' } });
    ok('截止之后撤回被拒（409），并说清是截止这件事',
      wdAfter.status === 409 && /截止/.test(String(wdAfter.data?.message || '')), `${wdAfter.status} ${show(wdAfter.data?.message)}`);

    const back = await admin.json(`/api/batches/${BIG.batchId}`, { method: 'PATCH', body: { review_end: '2099-12-31T18:00' } });
    const undone = (await admin.json(guardUrl)).data || {};
    ok('把截止时间改回去，那句立刻跟着换回截止前的说法（判定读的是当下届次行，不是某处缓存）',
      back.status === 200 && undone.expired === false && /或确认按当前实时数据导出/.test(undone.message || ''),
      String(undone.message || '').slice(-70));
  }
}

head('L. 快照保留：默认最多 10 份、留最新、已锁定永不删');
{
  /* 判据是纯函数，先单测四条边界（真打之前先把"删谁"这件事钉死） */
  const { planSnapshotPrune } = await import('../server/services/summary.mjs');
  const mk = (id, at, locked = 0, seq = 1) => ({ id, calc_at: at, locked, seq_no: seq });
  const sample = [mk('a', '2026-10-20 10:00:00', 0, 1), mk('b', '2026-10-20 10:01:00', 0, 2),
    mk('c', '2026-10-20 10:02:00', 1, 3), mk('d', '2026-10-20 10:03:00', 0, 4)];
  ok('判据①：保留 10 份时 4 份都不删', planSnapshotPrune(sample, 10).length === 0);
  ok('判据②：锁定的一份不占额度也不被删——保留 2 份时只留最新的两份未锁定，最旧的 a 被删',
    JSON.stringify(planSnapshotPrune(sample, 2)) === '["a"]', JSON.stringify(planSnapshotPrune(sample, 2)));
  ok('判据③：keep=0 表示不限（一份都不删）', planSnapshotPrune(sample, 0).length === 0);
  ok('判据④：同一秒生成的多份按 seq_no 稳定排序，删的永远是序号小的',
    JSON.stringify(planSnapshotPrune([mk('x', '2026-10-20 10:00:00', 0, 7), mk('y', '2026-10-20 10:00:00', 0, 8)], 1)) === '["x"]');

  /* 真打用 J 段那届 100 项：它是**单一范围**（整届次、没有按组快照），
     而保留额度是按届次算的——拿一个混着"整届次 + 各评审组"两种范围的届次来测，
     "谁最旧"就依赖前面段落造了多少份，断言的其实是夹具状态而不是保留策略（本轮踩过）。 */
  const bid = BIG?.batchId;
  if (!bid) {
    ok('L 段拿到了 J 段那届 100 项夹具', false, 'BIG 为空，真打部分跳过');
  } else {
    const snapCount = () => sql(r => r.prepare('SELECT COUNT(*) c FROM summary_snapshot WHERE batch_id = ?').get(bid).c);
    const runOnce = () => admin.json('/api/summary/run', { method: 'POST', body: { batch_id: bid, strategy: 'plain_avg' } });
    const idsBefore = sql(r => r.prepare('SELECT id FROM summary_snapshot WHERE batch_id = ? AND locked = 0').all(bid)).map(x => x.id);
    const oldestByTime = sql(r => r.prepare(`SELECT id FROM summary_snapshot WHERE batch_id = ? AND locked = 0
      ORDER BY calc_at ASC, seq_no ASC LIMIT 1`).get(bid))?.id || null;
    /* 定点跑够"把总数推过 10"的次数：每生成一份都会插一条再按额度删一条，
       到了 10 份之后总数会稳定在 10——**不能**用 `while (count < 11)`，那会永远转下去
       （本轮写测试时踩过：第一次跑就把脚本挂住了）。 */
    const startN = snapCount();
    const need = Math.max(1, 11 - startN);
    let last = null;
    for (let i = 0; i < need; i++) { last = await runOnce(); if (last.status !== 200) break; }
    ok('真打：连生成到 11 份后只剩 10 份（keep 默认 10）', snapCount() === 10, `实际 ${snapCount()} 份`);
    ok('清理发生的那一次在响应里如实回报 pruned（界面据此说一句实话）', Number(last?.data?.pruned) >= 1, show(last?.data?.pruned));
    const gone = idsBefore.filter(id => sql(r => r.prepare('SELECT COUNT(*) c FROM summary_snapshot WHERE id = ?').get(id).c) === 0);
    ok('被删的正好是"按时间最旧"的那一份（不多删、不误删）',
      gone.length === Math.max(1, idsBefore.length - 9) && (!oldestByTime || gone.includes(oldestByTime)),
      `删了 ${gone.length} 份：${gone.join(',')} · 最旧=${oldestByTime}`);

    const newest = sql(r => r.prepare('SELECT id FROM summary_snapshot WHERE batch_id = ? ORDER BY seq_no DESC LIMIT 1').get(bid));
    const lock = await admin.json(`/api/summary/snapshot/${newest.id}/lock`, { method: 'POST' });
    ok('锁定当前最新一份（用于验证"已锁定的永不删"）', lock.status === 200, `${lock.status} ${show(lock.data?.message)}`);
    for (let i = 0; i < 3; i++) await runOnce();
    ok('再生成 3 份后，已锁定的那份仍在',
      sql(r => r.prepare('SELECT COUNT(*) c FROM summary_snapshot WHERE id = ?').get(newest.id).c) === 1, '');
    ok('总份数 = 10 份未锁定 + 1 份锁定（锁定不占额度、也不被额度挤掉）', snapCount() === 11, `实际 ${snapCount()} 份`);
    ok('被删快照的明细行跟着清掉（不留孤儿 summary_row）',
      sql(r => r.prepare('SELECT COUNT(*) c FROM summary_row WHERE snapshot_id NOT IN (SELECT id FROM summary_snapshot)').get().c) === 0, '');
  }
}

console.log(`\n${fail ? '\x1b[31m' : '\x1b[32m'}快照落后判定自检：${pass} 通过 / ${fail} 失败\x1b[0m`);
console.log('  比对基准：均分与名次由 SQL 现算（oracleScope），不是把接口输出抄成基线');
process.exit(fail ? 1 : 0);
