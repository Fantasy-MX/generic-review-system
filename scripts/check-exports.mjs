/**
 * 导出物内容级校验（不是只看 HTTP 200）：
 *   1. 专家本人待评评审对象清单 —— 表头齐全、只含本人任务、不含他人分数
 *   2. 排名表 —— 「参与评审专家名单」「各专家评分」两列：本批有提交时为真实内容，无提交时如实为空
 *   3. 评分明细、实时评分、一键结果
 *
 * 样例专家与届次**一律从库里现取**（见第 1 节的 `panelOf`）：早先写死 lhm1002 / zyq1003，
 * 演示库一换批次就整片红，而红的原因与导出链无关。本批有没有人交过分记在 `HAS_SCORES` 里，
 * "明细表必须有行""两列必须有内容"这类断言只在有提交时才成立，无提交时按"空表且结构完好"判。
 *
 * 本脚本要在演示届次上 `POST /api/summary/run` 生成快照才能导出排名，而快照按设计"每次计算生成、
 * 不覆盖历史"——跑一次全量回归就多几份快照，演示届次的快照列表会被验收垃圾填满（任务 #149 第 3 条）。
 * 现在结束后**只删自己生成的那几份**：跑之前先读一次 `summary_snapshot` 的 id 集合，
 * 之后只删"新增的那几个 id"（按 snapshot_id 精确删 `summary_row` 再删 `summary_snapshot`），
 * 别人算出来的快照一份不碰；`audit_log` 里的 `summary.run` 留痕同样保留——删快照可以，
 * 删"有人算过一次快照"的凭证不行。
 *
 * 用法：node scripts/check-exports.mjs        （默认 127.0.0.1:8788 与本机演示库）
 *       PORT=8790 node scripts/check-exports.mjs
 *       FIXTURE_DB=.fixture/review.db PORT=8791 STORAGE_DIR=.fixture/storage BACKUP_DIR=.fixture/backups \
 *         ADMIN_PW=<副本实例口令> node scripts/check-exports.mjs      （影子副本，不动演示数据）
 */
import * as XLSX from 'xlsx';
import { ADMIN_LOGIN, ADMIN_PW } from './acceptance-cred.mjs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

/* 夹具库：默认是开发实例那份；想完全不动演示数据，就设 FIXTURE_DB=<VACUUM INTO 出的副本> 并配同名实例的 PORT。
   为什么必须支持副本：本脚本会写库——生成汇总快照（以及未评完时被引出的汇总动作），
   收尾还要自己开库连接删掉自己生成的那几份快照。默认那份就是本机演示库，
   不设 FIXTURE_DB 时它读写的就是演示数据；而"演示"要给人看的是真实的排名过程，
   验收脚本留下的快照与真实快照混在一起，就分不清哪份代表本届结果了。
   副本 = `VACUUM INTO` 一份库 + 拷一份 storage/，实例进程导 DB_FILE、脚本进程导 FIXTURE_DB，两边同一个 PORT。 */
const DB_FILE = process.env.FIXTURE_DB || fileURLToPath(new URL('../data/review.db', import.meta.url));
/* 本脚本只删"自己生成的快照"，删除清单 = summary_row（按 snapshot_id）+ summary_snapshot（按 id）两张；
   材料落哪、备份落哪由实例进程的 STORAGE_DIR / BACKUP_DIR 决定。 */
if (!process.env.FIXTURE_DB) {
  console.warn('⚠ 未设 FIXTURE_DB，本脚本正在写真实演示库 data/review.db（生成并清理汇总快照；影子副本跑法见 docs/05-开发与质量.md）');
  console.warn('  建议先 `node scripts/preflight.mjs --provision` 建副本并起独立端口实例，再按它给的 FIXTURE_DB / PORT / ADMIN_PW 跑本脚本。');
}
const withDb = (readOnly, fn) => {
  const raw = new DatabaseSync(DB_FILE, readOnly ? { readOnly: true } : {});
  raw.exec('PRAGMA foreign_keys = ON');
  try { return fn(raw); } finally { raw.close(); }
};
/** 快照 id 集合（用于"只删自己生成的那几份"） */
const snapshotIds = () => new Set(withDb(true, raw => raw.prepare('SELECT id FROM summary_snapshot').all().map(x => x.id)));
/** 只按 snapshot_id 精确删这几份快照及其明细行；别人的快照一律不动 */
const dropSnapshots = ids => withDb(false, raw => {
  let rows = 0, snaps = 0;
  for (const id of ids) {
    rows += raw.prepare('DELETE FROM summary_row WHERE snapshot_id = ?').run(id).changes;
    snaps += raw.prepare('DELETE FROM summary_snapshot WHERE id = ?').run(id).changes;
  }
  return { rows, snaps };
});

const BASE = `http://127.0.0.1:${process.env.PORT || 8788}`;
let pass = 0, fail = 0;
const ok = (name, cond, info = '') => {
  if (cond) { pass++; console.log(`  ✔ ${name}${info ? ' — ' + info : ''}`); }
  else { fail++; console.log(`  ✘ ${name}${info ? ' — ' + info : ''}`); }
};
/** 关键断言缺少夹具时按未覆盖失败处理，避免全量套件假绿。 */
const skip = (name, info = '') => { fail++; console.log(`  ⊘ 未覆盖 ${name}${info ? ' — ' + info : ''}`); };

/** 极简带 cookie 的客户端 */
function client() {
  const jar = new Map();
  const send = async (p, opt = {}) => {
    const headers = { ...(opt.body ? { 'content-type': 'application/json' } : {}), ...(opt.headers || {}) };
    if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(BASE + p, { ...opt, headers, body: opt.body ? JSON.stringify(opt.body) : undefined });
    for (const s of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [kv] = s.split(';');
      const i = kv.indexOf('=');
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
  return {
    json: async (p, opt) => { const r = await send(p, opt); return { status: r.status, data: await r.json().catch(() => null) }; },
    xlsx: async (p, opt) => {
      const r = await send(p, opt);
      if (r.status !== 200) return { status: r.status, sheets: null, message: await r.text().catch(() => '') };
      const buf = Buffer.from(await r.arrayBuffer());
      const wb = XLSX.read(buf, { type: 'buffer' });
      const sheets = {};
      for (const n of wb.SheetNames) sheets[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '' });
      return { status: 200, sheets, names: wb.SheetNames, bytes: buf.length };
    },
  };
}

const col = (row, headers, name) => row[headers.indexOf(name)];
const rowsOf = a => (a || []).slice(1).filter(r => r.some(x => String(x).trim() !== ''));

/* ---------------- 1. 专家本人清单 ----------------
   样例专家**从库里现取**，不写死登录号。早先这里钉着 lhm1002 / zyq1003，
   演示库一换成别的批次（2026-11-25 把线上库同步回来，账号变成 vm01~vm15），
   就变成"样例专家不存在 → 口令取空 → 登录 400 → 清单导出 0 行"的连环红：
   看着像导出链坏了，其实是夹具换了名字而脚本没跟着换。
   取数口径只用产品自己的接口：本批有生效任务的专家里，按"已交多、任务多"取前两位。
   本批有没有人真交过分还要单独记一笔（HAS_SCORES）——没有提交时明细表本就该是空表，
   断言要按"空表且结构完好"来判，不能拿"必须有行"去判一个库里根本没分的批次。 */
let experts = [];
let HAS_SCORES = false;
let batchId = '';
{
  const admin = client();
  const l = await admin.json('/api/auth/login', { method: 'POST', body: { login_name: ADMIN_LOGIN, password: ADMIN_PW } });
  ok('管理员登录', l.status === 200 && l.data?.user?.role === 'admin', String(l.status));
  /* 演示专家的初始口令已按人随机生成，不再有一份全库通用的 EXPERT_PW：
     从管理员凭据接口按登录号取回本人那份（同样走产品自己的「查看密码」通道）。 */
  const credOf = async login => {
    const list = await admin.json(`/api/experts?kw=${encodeURIComponent(login)}&size=50`);
    const row = (list.data?.experts || []).find(x => x.login_name === login);
    return row ? (await admin.json(`/api/experts/${row.id}/credential`)).data?.credential?.password || '' : '';
  };
  const b = await admin.json('/api/batches');
  const bs = b.data?.batches || [];
  /* 取"真正在评审中且有评审数据"的届次：草稿届次没有任务与快照，
     会让后面的导出断言全部以 0 行假失败（开发库里常留有带数据的草稿届次）。 */
  /* 本脚本验的是 legacy 的排名/明细/一键导出通道；通用类型应走 generic-result，不能混用夹具。 */
  const usable = x => x.workflow_mode === 'legacy' && Number(x.project_count) > 0 && Number(x.expert_count) > 0
    && ['reviewing', 'summarized', 'archived'].includes(x.status);
  const pickFallback = () => (bs.find(usable)
    || bs.find(x => x.workflow_mode === 'legacy' && Number(x.project_count) > 0 && Number(x.expert_count) > 0)
    || bs.find(x => x.workflow_mode === 'legacy' && Number(x.project_count) > 0)
    || bs.find(x => x.workflow_mode === 'legacy') || bs[0])?.id || '';

  /* 本批的专家池（`task_count` / `submitted_count` 由 /api/experts?batch_id= 现算，
     不必逐人登录去试）。全量回归是一串脚本共用同一个库跑下来的——前面的导入类脚本
     会造出只含评委甲/乙/丙的新届次，光看"有项目有专家"就会选中它，
     于是清单导出 0 行、报成导出的 bug（其实是选错了夹具）。
     所以拿"有没有人真有任务"当筛子选届次，再用同一份池子选样例专家。 */
  const panelOf = async id => (await admin.json(`/api/experts?batch_id=${id}&size=200`)).data?.experts || [];
  const candidates = bs.filter(usable);
  let chosen = '', pool = [];
  for (const c of candidates) {
    const p = (await panelOf(c.id)).filter(x => Number(x.task_count) > 0);
    if (p.length) { chosen = c.id; pool = p; break; }
  }
  batchId = chosen || pickFallback();
  if (!pool.length) pool = (await panelOf(batchId)).filter(x => Number(x.task_count) > 0);
  pool.sort((x, y) => Number(y.submitted_count) - Number(x.submitted_count) || Number(y.task_count) - Number(x.task_count));
  experts = pool.slice(0, 2).map(x => [x.login_name, '', x.name]);
  HAS_SCORES = pool.some(x => Number(x.submitted_count) > 0);
  /* 打乱/伪造用的 id：越权那条要传"别人真实的 id"，传一个不存在的 id 证明不了什么 */
  const expertIds = new Map(pool.map(x => [x.login_name, x.id]));
  ok('取得有数据的届次', !!batchId,
    `${batchId} / ${bs.length} 个届次 / status=${(bs.find(x => x.id === batchId) || {}).status}`
    + ` / 候选有数据的 ${candidates.length} 个${chosen ? `，按"有人真有任务"选中第 ${candidates.findIndex(c => c.id === chosen) + 1} 个` : '，一个都没有，退回旧口径'}`);
  /* L16：以前钉死"恰好两位"，本批只有一位有任务时红，是从"写死账号名"换成"写死数量"。
     样例清单只要至少一位就能验；两位越权的那条在下面单独跳过。 */
  ok('本批有任务的专家够用（样例清单至少一位）', experts.length >= 1,
    `${pool.length} 位：${pool.slice(0, 4).map(x => `${x.login_name}(任务 ${x.task_count}/已交 ${x.submitted_count})`).join('、') || '无'}`);
  for (const e of experts) e[1] = await credOf(e[0]);
  ok('样例专家口令可按人取回（不再共用一份演示口令）', experts.length >= 1 && experts.every(e => !!e[1]),
    experts.map(e => `${e[0]}:${e[1] ? '有' : '空'}`).join(' ') || '无样例专家');

  for (const [login, pwd] of experts) {
    const c = client();
    const r = await c.json('/api/auth/login', { method: 'POST', body: { login_name: login, password: pwd } });
    /* 401 一定要把服务端那句话一起打出来：这条用例最容易撞的不是口令错，而是**渐进式验证码闸**
       （同一份副本被多支脚本连打，失败计数攒到 2 次就开始要验证码，而本脚本的客户端不带验证码）。
       以前只打一个"401"，看着像导出链坏了，实际要去清的是夹具状态——一句话就能省掉这轮排查。
       副本准备工作已经会在建副本时把失败计数清零（`preflight --provision`），
       剩下"同一份副本连着跑多轮"的情况就靠这里把原因说清楚。 */
    ok(`专家登录 ${login}`, r.status === 200,
      `${r.status}${r.status === 200 ? '' : ' ' + String(r.data?.message || JSON.stringify(r.data || {}).slice(0, 60))}`);
    const mine = await c.xlsx(`/api/export/my-projects?batch_id=${batchId}`);
    ok(`导出本人清单 ${login}`, mine.status === 200 && !!mine.names?.length, `${mine.status} / ${(mine.names || []).join('+')}`);
    if (mine.status !== 200) { console.log('     ', String(mine.message).slice(0, 120)); continue; }
    const sheet = mine.sheets[mine.names[0]];
    const head = sheet[0] || [];
    const rows = rowsOf(sheet);
    const autoCol = (head || []).find(h => String(h).startsWith('自动档位'));
    ok('  含待填总分与自动档位列（档位不再由专家填）', head.some(h => /^待填总分（0~\d+ 分）$/.test(String(h)))
      && !!autoCol && !head.includes('待填档位'), head.join('|').slice(-58));
    /* 自动档位列必须真的等于"分数落在哪一档"，不是照抄旧草稿里的档位 */
    if (autoCol && mine.names.includes('分档区间')) {
      const bands = rowsOf(mine.sheets['分档区间']).map(r => ({ name: String(r[0]), lo: Number(r[1]), hi: Number(r[2]) }));
      const ti = head.findIndex(h => String(h).startsWith('待填总分'));
      const gi = head.indexOf(autoCol);
      const checked = rows.filter(r => String(r[ti] ?? '').trim() !== '' && Number.isFinite(Number(r[ti])));
      const bad = checked.filter(r => {
        const v = Number(r[ti]);
        const want = (bands.find(b => v >= b.lo && v <= b.hi) || {}).name || '未落档';
        return String(r[gi]) !== want;
      });
      ok('  自动档位与分档区间一致', bad.length === 0,
        `核对 ${checked.length} 行${bad.length ? `，不符：${bad.slice(0, 2).map(r => `${r[ti]}→${r[gi]}`).join(' / ')}` : ''}`);
    }
    /* 需求 §十：工作簿必须含「我的待评评审对象清单」主表 +「分档区间」「届次」两张附表。
       早先 SQL 漏选 s.template_id，「分档区间」恒缺失，此处按结构断言锁死。 */
    ok('  附表齐备（分档区间 + 届次）', mine.names.includes('分档区间') && mine.names.includes('届次'), mine.names.join('+'));
    if (mine.names.includes('分档区间')) {
      const bh = mine.sheets['分档区间'];
      const brows = rowsOf(bh);
      ok('  分档区间有真实档位', (bh[0] || []).length === 3 && brows.length >= 2
        && brows.every(r => String(r[0]).trim() && String(r[1]).trim() !== '' && String(r[2]).trim() !== ''),
      `${brows.length} 档：${brows.map(r => `${r[0]}(${r[1]}~${r[2]})`).join(' ')}`.slice(0, 90));
    }
    ok('  行数为本人任务数', rows.length > 0, `${rows.length} 行`);
    const titles = rows.map(r => String(r[1] || ''));
    ok('  评审对象名称非空', titles.every(t => t.length > 2), titles.length + ' 项');
    /* "只含本人任务"用**同一身份的两个出口**对账：导出行集必须逐项等于本人待评列表的行集。
       早先这里比的是"两位样例专家的任务集不同"——可一旦同组每个评审对象都派给全组，
       两位专家的任务集本就一模一样，断言在合法数据上必红（2026-11-26 复现：22 vs 22）。
       对账口径不依赖"两位专家恰好在不同的组"，换任何一份数据都成立。 */
    const g = await c.json(`/api/review/grid?batch_id=${batchId}`);
    const gridTitles = (g.data?.rows || []).map(r => String(r.title));
    const ownSet = new Set(gridTitles);
    ok('  清单行集与本人待评列表逐项一致（不混入他人任务）',
      g.status === 200 && ownSet.size === titles.length && titles.every(t => ownSet.has(t)),
      `导出 ${titles.length} 项 / 待评 ${ownSet.size} 项`);
    /* 行序也要一致：两条链共用 review.mjs 的 TASK_ORDER_BY（需重评置顶…）。
       早先导出自己写了一份 ORDER BY，漏了状态优先级——专家离线照着清单逐条记分，
       回到页面一对照，"第几个"两边对不上。顺序断言就是这条口径的看门人。 */
    const firstDiff = gridTitles.findIndex((t, i) => t !== titles[i]);
    ok('  行序与待评列表同序（离线对照不错位）',
      gridTitles.length === titles.length && firstDiff < 0,
      firstDiff < 0 ? `${titles.length} 行同序` : `第 ${firstDiff + 1} 行不同：导出「${String(titles[firstDiff]).slice(0, 18)}」/ 待评「${String(gridTitles[firstDiff]).slice(0, 18)}」`);
    const withScore = rows.filter(r => String(col(r, head, '当前有效分（分）') ?? '').trim() !== '');
    /* 有没有已交分取决于夹具（本批可能一份都还没交），不能拿它当"导出功能好不好"的判据：
       已交分就该看得见，一份没交就该如实为空——两种情形各按各的口径判。 */
    if (HAS_SCORES) ok('  已提交分可见', withScore.length > 0, `${withScore.length} 项已有有效分`);
    else ok('  本批尚无提交：当前有效分一列为空（不凭空补分）', withScore.length === 0, `${rows.length} 行均无有效分`);
    ok('  无他人姓名列', !head.some(h => String(h).includes('专家')), head.join('|').slice(0, 60));
  }

  /* 越权：本人清单一律以登录身份取数，传入他人 expert_id 必须被忽略。
     冒名者取同池另一位专家**真实的 id**（传一个不存在的 id 只能证明"查不到"，
     证明不了"忽略参数"）。若两位专家的任务集恰好相同（同组全派的情形），
     这条只能验证"不报错、不多吐数据"，如实写进提示里，不假称"已区分"。 */
  if (experts.length >= 2) {
    const other = client();
    await other.json('/api/auth/login', { method: 'POST', body: { login_name: experts[0][0], password: experts[0][1] } });
    const own = await other.json(`/api/review/grid?batch_id=${batchId}`);
    const ownTitles = new Set((own.data?.rows || []).map(r => String(r.title)));
    const peer = client();
    await peer.json('/api/auth/login', { method: 'POST', body: { login_name: experts[1][0], password: experts[1][1] } });
    const peerRows = await peer.json(`/api/review/grid?batch_id=${batchId}`);
    const peerTitles = new Set((peerRows.data?.rows || []).map(r => String(r.title)));
    const differs = peerTitles.size !== ownTitles.size || [...peerTitles].some(t => !ownTitles.has(t));
    const forgedId = expertIds.get(experts[1][0]) || '';
    const forged = forgedId
      ? await other.xlsx(`/api/export/my-projects?batch_id=${batchId}&expert_id=${encodeURIComponent(forgedId)}`)
      : { status: 0, names: [], sheets: {} };
    const forgedHead = forged.sheets?.[forged.names?.[0]]?.[0] || [];
    const forgedTitles = new Set(rowsOf(forged.sheets?.[forged.names?.[0]] || []).map(r => String(r[1] || '')));
    ok('expert_id 参数被忽略（不越权）',
      !!forgedId && forged.status === 200 && ownTitles.size === forgedTitles.size && [...forgedTitles].every(t => ownTitles.has(t)),
      `${experts[0][0]} 本人 ${ownTitles.size} 项 / 冒名 ${experts[1][0]}(${forgedId ? '真实 id' : '无可用 id'}) 导出 ${forgedTitles.size} 项`
      + `（两位任务集${differs ? '不同，本条可区分' : '相同，本条只验证不报错'}）`);
    void forgedHead;
  } else {
    /* L16：本批只有一位有任务的专家时没有"冒名的第二人"，明确跳过且不计失败——
       夹具不具备前提不等于产品越权失败。 */
    skip('expert_id 参数被忽略（不越权）', `本批只有 ${experts.length} 位有任务的专家，无第二人可冒名`);
  }
  const c4 = client();
  await c4.json('/api/auth/login', { method: 'POST', body: { login_name: ADMIN_LOGIN, password: ADMIN_PW } });
  const adminAsExpert = await c4.xlsx(`/api/export/my-projects?batch_id=${batchId}`);
  ok('管理员请求本人清单被拒', adminAsExpert.status === 403 || adminAsExpert.status === 401, String(adminAsExpert.status));

  /* ---------------- 1b. 按组导出项目清单：行序必须与列表页同序 ----------------
   列表页带 group_id 时按「组内序号 → 原始序号」排；导出若还按原始序号排，
   同一张表里「行号」与「组内序号」两列就会互相打脸（组内序号 3、1、2 地跳）。 */
{
  const admin = client();
  await admin.json('/api/auth/login', { method: 'POST', body: { login_name: ADMIN_LOGIN, password: ADMIN_PW } });
  const gs = await admin.json(`/api/groups?batch_id=${batchId}`);
  const groups = gs.data?.groups || [];
  const gid = (groups.find(g => Number(g.project_count) > 1) || groups[0] || {}).id || '';
  ok('取到一个有评审对象的评审组（按组导出的前提）', !!gid, `${groups.length} 个组 / ${groups.map(g => `${g.name}:${g.project_count}`).join(' ')}`.slice(0, 110));
  if (gid) {
    const xp = await admin.xlsx(`/api/export/projects?batch_id=${batchId}&group_id=${encodeURIComponent(gid)}`);
    const phead = xp.sheets?.[xp.names?.[0]]?.[0] || [];
    const prows = rowsOf(xp.sheets?.[xp.names?.[0]] || []);
    const gi = phead.findIndex(h => String(h).includes('组内序号'));
    const ti = phead.findIndex(h => String(h).includes('评审对象名称'));
    const seqs = prows.map(r => Number(r[gi]));
    /* 允许组内序号为空（历史脏数据），只要求"非空的那几行"单调不减 */
    const nums = seqs.filter(Number.isFinite);
    const mono = nums.every((v, i) => i === 0 || v >= nums[i - 1]);
    ok('按组导出的行序 = 组内序号升序（不按原始序号乱排）',
      xp.status === 200 && gi >= 0 && prows.length > 1 && mono,
      `${prows.length} 行 / 组内序号 ${nums.slice(0, 8).join(',')}${nums.length > 8 ? '…' : ''}`);
    /* 单调只说明"没乱"，真正要守的是**与列表页逐行一致**：
       界面上第 1 行是 A、导出第 1 行是 B，照样单调，但顺序已经不是同一件事了。 */
    const lp = await admin.json(`/api/projects?batch_id=${batchId}&group_id=${encodeURIComponent(gid)}&size=200`);
    const listTitles = (lp.data?.projects || []).map(x => String(x.title));
    const expTitles = prows.map(r => String(r[ti]));
    const diffAt = listTitles.findIndex((t, i) => t !== expTitles[i]);
    ok('按组导出的行序与评审对象列表页逐行一致（同一个组，界面与导出不漏行、不错位）',
      lp.status === 200 && ti >= 0 && listTitles.length === expTitles.length && diffAt < 0,
      diffAt < 0 ? `${expTitles.length} 行同序`
        : `第 ${diffAt + 1} 行不同：界面「${String(listTitles[diffAt]).slice(0, 16)}」/ 导出「${String(expTitles[diffAt]).slice(0, 16)}」`);
  }
}

/* ---------------- 2. 排名表：名单 + 逐人评分 ---------------- */
  /* 跑之前先记下"库里已有哪些快照"，收尾只删这次新增的那几份（别人的排名结果一份不碰） */
  const snapIdsBefore = snapshotIds();
  const run = await admin.json(`/api/summary/run`, { method: 'POST', body: { batch_id: batchId, strategy: 'plain_avg', drop_high: 0, drop_low: 0 } });
  const freshId = run.data?.snapshot_id || '';
  ok('生成新快照', run.status === 200 && !!freshId, `${run.status} ${run.data?.message || ''}`.slice(0, 70));
  const snaps = await admin.json(`/api/summary/snapshots/${batchId}`);
  const list = snaps.data?.snapshots || [];
  ok('快照列表可用', list.length > 0, `${list.length} 个`);
  if (freshId || list.length) {
    const sid = freshId || list[0].id;
    const rk = await admin.xlsx(`/api/export/ranking?batch_id=${batchId}&snapshot_id=${sid}`);
    ok('导出排名表', rk.status === 200, `${rk.status} / ${(rk.names || []).join('+')} / ${rk.bytes} 字节`);
    if (rk.status === 200) {
      const nm = rk.names.find(n => /排名|汇总|得分/.test(n)) || rk.names[0];
      const sheet = rk.sheets[nm];
      const head = sheet[0] || [];
      ok('  含「参与评审专家名单」列', head.some(h => String(h).includes('专家名单')), head.join('|').slice(0, 120));
      ok('  含「各专家评分」列', head.some(h => String(h).includes('各专家评分')));
      const rosterIdx = head.findIndex(h => String(h).includes('专家名单'));
      const scoreIdx = head.findIndex(h => String(h).includes('各专家评分'));
      const rr = rowsOf(sheet);
      const filled = rr.filter(r => String(r[rosterIdx] ?? '').trim().length > 1
        && /\d/.test(String(r[scoreIdx] ?? '')) && String(r[scoreIdx] ?? '').includes(String(r[rosterIdx]).split('、')[0]));
      /* 本批一份分都没交时，专家名单与各专家评分两列本就该是空的（不出假分），
         不能拿"必须有内容"去判一个空批次——两种状态各判各的。 */
      if (HAS_SCORES) ok('  两列有真实内容', filled.length > 0, `${filled.length}/${rr.length} 行`);
      else ok('  本批尚无提交：两列如实为空（不凭空造专家与分数）', rr.length > 0 && filled.length === 0,
        `${rr.length} 行成表 / 有内容 ${filled.length} 行`);
      if (filled[0]) console.log('     样例：', String(filled[0][rosterIdx]).slice(0, 40), '||', String(filled[0][scoreIdx]).slice(0, 60));
    }
  }

  /* ---------- 2b. 收尾：只清自己生成的快照（任务 #149 第 3 条） ----------
     判据是"跑之前不在、跑之后在"的 snapshot_id 集合差，而不是"这个届次的全部快照"——
     别人（管理员在界面上算的、别的脚本算的）的快照一律不碰。
     删两张：summary_row（按 snapshot_id 精确删）与 summary_snapshot（按 id）；
     audit_log 里的 summary.run 留痕保留：快照是过程产物可以清，"有人算过一次"的凭证不能清。 */
  const mineIds = [...snapshotIds()].filter(id => !snapIdsBefore.has(id));
  const removed = dropSnapshots(mineIds);
  const mineLeft = withDb(true, raw => {
    let c = 0;
    for (const id of mineIds) c += raw.prepare('SELECT COUNT(*) c FROM summary_snapshot WHERE id = ?').get(id).c;
    return c;
  });
  ok(`自己生成的快照已清理（删 ${removed.snaps} 份快照 / ${removed.rows} 行快照明细，别人生成的不动）`,
    mineIds.length > 0 && removed.snaps === mineIds.length && mineLeft === 0,
    `本次新增 ${mineIds.length} 份：${mineIds.map(x => x.slice(0, 8)).join(' ')}；库里残留 ${mineLeft} 份`);
  /* 保留策略（2026-10-20：`SUMMARY_SNAPSHOT_KEEP` 默认 10）之后，"跑前 38 份 → 跑后还是 38 份"
     不再是正确期望：这一次生成会把该届次按时间只留最新 10 份，清理自己那份后剩 9 份。
     仍然要守的是**"清理只删自己造的"**——跑后剩下的必须**全是跑前就存在的**（不新不换），
     份数等于 `min(跑前+1, keep) - 1`（自己那份占一个名额后被清掉）。keep 从 config 真读，不写死 10。 */
  const afterIds = snapshotIds();
  const foreignNew = [...afterIds].filter(id => !snapIdsBefore.has(id));
  const keep = Number((await import('../server/config.mjs')).default.summary.snapshotKeep) || 0;
  const expectLeft = keep ? Math.max(0, Math.min(snapIdsBefore.size + 1, keep) - 1) : snapIdsBefore.size;
  ok('未误删他人快照（剩下的全是跑前就存在的；份数只受保留策略影响）',
    foreignNew.length === 0 && afterIds.size === expectLeft,
    `跑前 ${snapIdsBefore.size} 份 → 跑后 ${afterIds.size} 份（保留上限 ${keep || '不限'}，期望 ${expectLeft}）；`
    + (foreignNew.length ? `多出非跑前的快照 ${foreignNew.length} 份` : '没有出现跑前不存在的快照'));

  /* ---------------- 3. 评分明细与意见：明细表必须有真实行 ----------------
     早先该表由 review_item 驱动，而评分简化后 review_item 不再写入 → 导出只剩表头。
     现改为以 review_submission 为主驱动，此处断言行数、列集与"含历史版本"。 */
  const det = await admin.xlsx(`/api/export/detail?batch_id=${batchId}`);
  ok('导出评分明细与意见', det.status === 200 && !!det.names?.length, `${det.status} / ${(det.names || []).join('+')}`);
  if (det.status === 200) {
    const dhead = det.sheets[det.names[0]][0] || [];
    const drows = rowsOf(det.sheets[det.names[0]]);
    /* 有提交 → 必须出真行；一份没交 → 就该是"只有表头"的空表（200 且列齐），
       两种情形都要判，但判据不同：本批可能一份分都还没交（2026-11-25 后的演示库就是这样）。 */
    if (HAS_SCORES) ok('  明细表非空（不再只有表头）', drows.length > 0, `${drows.length} 行`);
    else ok('  本批尚无提交：明细表按空表导出（只有表头，不是报错）', drows.length === 0 && dhead.length > 0,
      `${drows.length} 行 / ${dhead.length} 列`);
    ok('  明细列齐备', ['专家', '评审对象名称', '总分', '档位', '总体意见', '提交版本号', '是否为当前有效分', '来源']
      .every(h => dhead.some(x => String(x).includes(h))), dhead.join('|').slice(0, 110));
    ok('  每行都有专家名、评审对象与总分', drows.every(r => String(r[0]).trim() && String(r[3]).trim()
      && String(col(r, dhead, '总分') ?? '').trim() !== ''), `${drows.length} 行`);
    const notCurrent = drows.filter(r => String(col(r, dhead, '是否为当前有效分')) === '否').length;
    if (HAS_SCORES) ok('  有效分标记真实（存在历史版本行）', drows.some(r => String(col(r, dhead, '是否为当前有效分')) === '是'),
      `是=${drows.length - notCurrent} 否=${notCurrent}`);
    /* 反而要盯住"空批次不许凭空造出历史版本行"：没有提交却有"否"是明细链把旧版当提交了 */
    else ok('  无提交时没有"非当前有效分"行（不凭空造历史版本）', notCurrent === 0,
      `是=0 否=${notCurrent}`);
  }
}

/* ---------------- 4. 实时评分与一键结果导出（需求：不等评完也能看/导，评完后一步出表） ---------------- */
{
  const admin = client();
  await admin.json('/api/auth/login', { method: 'POST', body: { login_name: ADMIN_LOGIN, password: ADMIN_PW } });
  const live = await admin.json(`/api/summary/live?batch_id=${batchId}`);
  const d = live.data || {};
  const st = d.stats || {};
  ok('实时评分接口可用', live.status === 200 && st.projects > 0, JSON.stringify(st));
  ok('实时口径含每位评委的格子', (d.rows || []).every(r => Array.isArray(r.cells) && r.cells.length >= r.assigned),
    `${(d.rows || []).length} 项评审对象；含已移出名单的留痕格 ${(d.rows || []).filter(r => (r.off_panel_experts || []).length).length} 项`);
  ok('未评完如实标注（不抹平、不补 0）', (d.rows || []).some(r => r.submitted < r.assigned) === !st.complete
    || (d.rows || []).every(r => r.submitted === r.assigned), `未评完 ${st.unfinished_projects} 项`);
  ok('实时均分只按已交部分计算', (d.rows || []).filter(r => r.submitted > 0).every(r => Number.isFinite(r.live_avg)),
    `无可用分 ${(d.rows || []).filter(r => r.live_avg === null).length} 项`);

  /* 名单调整后收回的旧任务：分数留痕但不计入汇总（与界面提示同一口径） */
  const withOff = (d.rows || []).find(r => (r.off_panel_experts || []).length);
  if (!withOff) ok('已移出名单的分数不计入实时均分', true, '本届次无此类留痕分');
  else if (d.strategy !== 'plain_avg') ok('已移出名单的分数不计入实时均分', true, `策略 ${d.strategy}，跳过均值核对`);
  else {
    const kept = withOff.cells.filter(c => c.state === 'ok' && c.total !== null).map(c => c.total);
    const avg = kept.length ? kept.reduce((a, b) => a + b, 0) / kept.length : null;
    const same = (avg === null && withOff.live_avg === null)
      || (avg !== null && withOff.live_avg !== null && Math.abs(avg - withOff.live_avg) < 0.005);
    ok('已移出名单的分数不计入实时均分', same,
      `第 ${withOff.recommend_seq} 项：计入 ${kept.join('/') || '无'} → 均分 ${withOff.live_avg}；${withOff.off_panel_experts.join('、')} 留痕不计`);
    ok('  留痕格在表里可见（不静默消失）', withOff.cells.some(c => c.state === 'off_panel' && c.total !== null));
  }

  /* 排名复核：不拿导出件自己当基线。用界面上同一份 rows 现算密集名次
     （均分相同并列、没有可用分的行不参与），再与导出逐行比对——
     导出与快照必须给同一个名次，这一条就是防"两张表各排一套"。 */
  const rankProbe = (sheet, colName, byGroup) => {
    const hh = (sheet[0] || []).map(String);
    const iRank = hh.indexOf(colName), iAvg = hh.indexOf('实时均分'), iGrp = hh.indexOf('所在分组');
    if (iRank < 0 || iAvg < 0) return [`缺「${colName}」列`];
    const buckets = new Map();
    for (const r of (sheet || []).slice(1).filter(x => x.some(v => String(v).trim() !== ''))) {
      const g = byGroup ? String(r[iGrp] ?? '') : '';
      if (!buckets.has(g)) buckets.set(g, []);
      const rv = String(r[iRank] ?? ''), av = String(r[iAvg] ?? '');
      buckets.get(g).push({ seq: String(r[0]), rank: rv !== '' && Number.isFinite(Number(rv)) ? Number(rv) : null,
        avg: av !== '' && Number.isFinite(Number(av)) ? Number(av) : null });
    }
    const bad = [];
    for (const [g, list] of buckets) {
      const ranked = list.filter(x => x.rank !== null);
      const set = new Set(ranked.map(x => x.rank));
      /* 密集序列的正确判据是"出现的 rank 恰好铺满 1..K"，而**不是**"每行一个不同 rank"——
         均分相同就应并列（演示库里两项同为 89.67 就同为第 2 名），
         写成后者会把并列当成错，第一条数据一相等就假红。 */
      const distinct = [...set].sort((a, b) => a - b);
      if (!ranked.length || distinct[0] !== 1 || distinct[distinct.length - 1] !== distinct.length)
        bad.push(`${g || '整届'}名次没铺满 1..K（出现的名次：${distinct.join(',') || '空'}）`);
      for (const a of ranked) for (const b of ranked)
        if (a.avg !== null && b.avg !== null && a.avg > b.avg && a.rank >= b.rank)
          bad.push(`${g || '整届'}第 ${a.seq} 项均分 ${a.avg} 高于第 ${b.seq} 项 ${b.avg}，名次却 ${a.rank}≥${b.rank}`);
    }
    return bad;
  };

  const lv = await admin.xlsx(`/api/export/live-scores?batch_id=${batchId}`);
  ok('导出实时评分过程稿', lv.status === 200 && (lv.names || []).includes('说明'), `${(lv.names || []).join('+')}`);
  if (lv.status === 200) {
    ok('  工作簿结构：「实时评分」第一张（打开即见）、「说明」最后一张、「排名与等级」已撤下',
      lv.names[0] === '实时评分' && lv.names[lv.names.length - 1] === '说明' && !lv.names.includes('排名与等级'),
      lv.names.join('+'));
    const info = rowsOf(lv.sheets['说明']);
    const val = k => (info.find(r => String(r[0]).includes(k)) || [])[1] || '';
    ok('  「说明」写清数据性质与完成进度', /过程稿|评审结果/.test(val('数据性质')) && /\d+\/\d+/.test(val('完成进度')),
      `${val('数据性质')} · ${val('完成进度')}`);
    ok('  「说明」含明确口径与免责提示', /仅供过程参考|全部评委已完成提交/.test(val('说明')) && /平均/.test(val('实时均分口径')),
      String(val('说明')).slice(0, 40));
    ok('  「说明」交代所在分组与排名的口径', /评审时归属的评审组/.test(val('所在分组')) && /过程稿不出排名/.test(val('排名口径')),
      String(val('排名口径')).slice(0, 30));
    const head = lv.sheets['实时评分'][0] || [];
    const rows = rowsOf(lv.sheets['实时评分']);
    ok('  实时评分表一行一评审对象', rows.length === st.projects, `${rows.length} 行 / ${st.projects} 项`);
    ok('  列头含每位评委姓名', (d.experts || []).every(e => head.some(h => String(h) === e.name)),
      head.slice(4, 9).join('|'));
    ok('  「所在分组」列如实等于界面上的归属组', head.includes('所在分组')
      && (d.rows || []).every(r => { const row = rows.find(x => String(x[0]) === String(r.recommend_seq)); return !row || String(row[head.indexOf('所在分组')]) === String(r.group_name); }),
      head.slice(0, 5).join('|'));
    ok('  过程稿不出排名两列（未评完的名次看着像结果）', !head.map(String).includes('组内排名') && !head.map(String).includes('总排名'),
      head.slice(-4).join('|'));
    const flat = rows.flat().map(String);
    ok('  未提交的格写「未评」而非留空或 0', !st.complete ? flat.includes('未评') : true,
      `出现「未评」${flat.filter(x => x === '未评').length} 次`);
    if (!st.complete) ok('  过程稿附「未评完清单」', (lv.names || []).includes('未评完清单'),
      `${rowsOf(lv.sheets['未评完清单'] || []).length} 行`);
  }

  const fin = await admin.json(`/api/export/final?batch_id=${batchId}`);
  if (st.complete) {
    const fx = await admin.xlsx(`/api/export/final?batch_id=${batchId}`);
    ok('全部评完 → 一键导出评审结果', fx.status === 200 && ['实时评分', '评分明细与意见', '说明']
      .every(n => (fx.names || []).includes(n)), `${(fx.names || []).join('+')} / ${fx.bytes} 字节`);
    ok('  结果工作簿三张表且顺序为 实时评分 → 明细 → 说明（不再有排名 sheet）',
      (fx.names || []).join('+') === '实时评分+评分明细与意见+说明', (fx.names || []).join('+'));
    const fhead = (fx.sheets['实时评分'][0] || []).map(String);
    ok('  排名并入实时评分：含「组内排名」「总排名」两列',
      fhead.includes('组内排名') && fhead.includes('总排名') && !fhead.includes('名次'), fhead.slice(-6).join('|'));
    const tBad = rankProbe(fx.sheets['实时评分'], '总排名', false);
    ok('  总排名与界面均分同序、名次密集（独立重算比对）', tBad.length === 0, tBad.slice(0, 2).join(' | '));
    const gBad = rankProbe(fx.sheets['实时评分'], '组内排名', true);
    ok('  组内排名在各所在分组内同序、名次密集', gBad.length === 0, gBad.slice(0, 2).join(' | '));
  } else {
    ok('未评完 → 一键导出被拒并说明还差谁', fin.status === 409 && fin.data?.error === 'REVIEW_NOT_COMPLETE'
      && /尚未全部完成/.test(fin.data?.message || ''), String(fin.data?.message || '').slice(0, 60));
    ok('  拒绝响应带回进度', fin.data?.progress?.tasks_expected > 0 && fin.data?.progress?.tasks_submitted <= fin.data?.progress?.tasks_expected,
      JSON.stringify(fin.data?.progress || {}));
  }
}

console.log(`\n导出内容校验：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
